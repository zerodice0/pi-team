import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The review and operations commands live in a Rust crate in this repository. It is built with
// `cargo build --release` the first time a tool needs it and again after its sources change (for example
// after `pi update`). Several sessions can start at once, so a lock directory lets one of them build while
// the others wait for the result. Nothing here blocks session startup: callers start the build in the
// background and await it only when a tool is called.
export const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
// PI_TEAM_TOOLS_DIR points the build at another crate; the tests use it to build a tiny one.
const crate = process.env.PI_TEAM_TOOLS_DIR ?? join(extensionRoot, 'tools');
const targetDir = join(crate, 'target');
export const binaryPath = join(targetDir, 'release', 'pi-team-tools');
const stampPath = join(targetDir, 'release', '.pi-team-tools.source');
const lockPath = join(targetDir, '.build.lock');
const failedPath = join(targetDir, '.build-failed.json');
const logPath = join(targetDir, 'build.log');
const buildLimitMs = Number(process.env.PI_TEAM_TOOLS_BUILD_TIMEOUT_MS ?? 20 * 60_000);
const staleLockMs = buildLimitMs + 60_000;
// A build that failed for a reason that may pass (no network, a registry that did not answer, a timeout) is
// tried again after this long, even though the sources did not change.
const retryAfterMs = Number(process.env.PI_TEAM_TOOLS_RETRY_MS ?? 10 * 60_000);

export type Ready = { ok: true; bin: string } | { ok: false; reason: string };

function sourceFiles(dir: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(dir).sort(); } catch { return []; }
  return names.flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : name.endsWith('.rs') ? [path] : [];
  });
}
// A digest of everything cargo reads to build the binary, and of the platform it is built for, so a binary
// that another operating system or architecture built in a shared folder is never taken for this one's.
export function sourceHash(root = crate) {
  const hash = createHash('sha256').update(`${process.platform}-${process.arch}\0`);
  for (const path of [join(root, 'Cargo.toml'), join(root, 'Cargo.lock'), ...sourceFiles(join(root, 'src'))]) {
    try { hash.update(`${path.slice(root.length)}\0`).update(readFileSync(path)).update('\0'); } catch { /* a missing file changes the digest anyway */ }
  }
  return hash.digest('hex');
}

const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };
function builtFor(hash: string) {
  return existsSync(binaryPath) && read(stampPath)?.trim() === hash;
}
function recordedFailure(hash: string) {
  if (process.env.PI_TEAM_TOOLS_REBUILD === '1') return;
  try {
    const failure = JSON.parse(read(failedPath) ?? '') as { hash?: string; reason?: string; transient?: boolean; at?: number };
    if (failure.hash !== hash || typeof failure.reason !== 'string') return undefined;
    if (failure.transient && !(typeof failure.at === 'number' && Date.now() - failure.at < retryAfterMs)) return undefined;
    return failure.reason;
  } catch { return undefined; }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// True when the build log shows a failure that is about the network or a timeout and not about the sources.
export function transientBuildFailure(log: string) {
  return /failed to download|unable to update|spurious network error|could not resolve host|couldn't resolve host|temporary failure in name resolution|network is unreachable|connection (?:refused|reset|timed out|closed)|operation timed out|timed out|failed to connect|ssl (?:error|connect)|offline mode/i.test(log);
}

function cargoAvailable() {
  return new Promise<boolean>(resolve => execFile('cargo', ['--version'], { timeout: 20_000 }, error => resolve(!error)));
}

// Takes the build lock, or returns undefined when another live process holds it.
function takeLock() {
  mkdirSync(targetDir, { recursive: true });
  try { mkdirSync(lockPath); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const pid = Number(read(join(lockPath, 'pid')));
    const age = Date.now() - (() => { try { return statSync(lockPath).mtimeMs; } catch { return 0; } })();
    // A holder that died, or one running far past the build limit, no longer owns the lock.
    if ((Number.isInteger(pid) && pid > 0 && !alive(pid)) || age > staleLockMs) { rmSync(lockPath, { recursive: true, force: true }); return takeLock(); }
    return undefined;
  }
  writeFileSync(join(lockPath, 'pid'), String(process.pid));
  return () => rmSync(lockPath, { recursive: true, force: true });
}

function cargoBuild(): Promise<{ code: number | null; timedOut: boolean }> {
  const fd = openSync(logPath, 'w');
  return new Promise(resolve => {
    const child = spawn('cargo', ['build', '--release', '--locked', '--manifest-path', join(crate, 'Cargo.toml')], {
      cwd: crate, stdio: ['ignore', fd, fd], detached: true,
      env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_TERM_COLOR: 'never' },
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, buildLimitMs);
    const done = (code: number | null) => { clearTimeout(timer); closeSync(fd); resolve({ code, timedOut }); };
    child.on('error', () => done(null));
    child.on('close', done);
  });
}

async function build(): Promise<Ready> {
  if (process.platform === 'win32') return { ok: false, reason: 'the repository tools are not supported on Windows' };
  if (!existsSync(join(crate, 'Cargo.toml'))) return { ok: false, reason: `the Rust crate is missing at ${crate}` };
  const deadline = Date.now() + buildLimitMs + 60_000;
  let checkedCargo = false;
  for (;;) {
    const hash = sourceHash();
    if (builtFor(hash)) return { ok: true, bin: binaryPath };
    const failure = recordedFailure(hash);
    if (failure) return { ok: false, reason: failure };
    if (!checkedCargo) {
      if (!await cargoAvailable()) return { ok: false, reason: 'cargo is not installed or not on PATH (install Rust from https://rustup.rs to enable the repository tools)' };
      checkedCargo = true;
    }
    const release = takeLock();
    if (!release) {
      if (Date.now() > deadline) return { ok: false, reason: 'another session has been building the tools for too long' };
      await sleep(1000);
      continue;
    }
    try {
      // The holder before us may have finished while we waited.
      if (builtFor(hash) || recordedFailure(hash)) continue;
      const { code, timedOut } = await cargoBuild();
      if (code === 0 && existsSync(binaryPath)) {
        writeFileSync(stampPath, `${hash}\n`);
        rmSync(failedPath, { force: true });
        return { ok: true, bin: binaryPath };
      }
      const lines = (read(logPath) ?? '').trim().split('\n');
      const detail = lines.slice(-12).join('\n').slice(-900);
      const reason = timedOut ? `cargo build did not finish within ${Math.round(buildLimitMs / 60_000)} minutes`
        : `cargo build --release failed (exit ${code ?? 'unknown'}); see ${logPath}\n${detail}`;
      const transient = timedOut || transientBuildFailure(read(logPath) ?? '');
      writeFileSync(failedPath, JSON.stringify({ hash, reason, at: Date.now(), ...(transient ? { transient: true } : {}) }));
      return { ok: false, reason };
    } finally { release(); }
  }
}

let pending: Promise<Ready> | undefined;
// One build per process; other processes coordinate through the lock directory.
export function ensureTools(): Promise<Ready> {
  pending ??= build().catch((e): Ready => ({ ok: false, reason: e instanceof Error ? e.message : String(e) })).finally(() => { pending = undefined; });
  return pending;
}

export type CliResult = { stdout: string; stderr: string; code: number | null };
const maxChars = 120_000;
export function runCli(bin: string, args: string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd: options.cwd, timeout: options.timeoutMs, signal: options.signal, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      if (error && code === null) {
        reject(new Error(error.killed ? `the command did not finish within ${Math.round(options.timeoutMs / 1000)} seconds` : error.message));
        return;
      }
      const clip = (value: string) => value.length > maxChars ? `${value.slice(0, maxChars)}\n[output cut at ${maxChars} characters]` : value;
      resolve({ stdout: clip(stdout), stderr: clip(stderr), code });
    });
  });
}
