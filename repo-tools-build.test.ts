import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// These tests build tiny crates named like the real one, so they take seconds and exercise the same build
// path as the real crate: first build, rebuild after a source change, a failed build, a missing cargo and
// concurrent sessions. They need cargo; without it they stop early.
const temp = mkdtempSync(join(tmpdir(), 'pi-team-tools-build-'));
assertTempRegistry((await import('./registry.ts')).root, process.env.PI_CODING_AGENT_DIR ?? '');
after(() => rmSync(temp, { recursive: true, force: true }));

// The isolated HOME hides the rustup toolchain, so point cargo at the real one.
const home = userInfo().homedir;
process.env.CARGO_HOME ??= join(home, '.cargo');
process.env.RUSTUP_HOME ??= join(home, '.rustup');
process.env.PATH = `${join(home, '.cargo', 'bin')}:${process.env.PATH}`;
let cargo = true;
try { execFileSync('cargo', ['--version'], { stdio: 'ignore' }); } catch { cargo = false; }

const crate = join(temp, 'crate');
process.env.PI_TEAM_TOOLS_DIR = crate;
process.env.PI_TEAM_TOOLS_BUILD_TIMEOUT_MS = '120000';
const manifest = '[package]\nname = "pi-team-tools"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n';
const program = (text: string) => `fn main() { println!("${text}"); }\n`;
const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const { ensureTools, binaryPath, sourceHash, runCli } = await import('./repo-tools/build.ts');
const build = join(crate, 'target');

test('the first use builds the crate, an unchanged crate is not rebuilt and a changed one is', { skip: !cargo }, async () => {
  write(join(crate, 'Cargo.toml'), manifest);
  write(join(crate, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "pi-team-tools"\nversion = "0.0.0"\n');
  write(join(crate, 'src', 'main.rs'), program('one'));
  const first = await ensureTools();
  assert.deepEqual(first, { ok: true, bin: binaryPath });
  assert.equal((await runCli(binaryPath, [], { cwd: temp, timeoutMs: 10_000 })).stdout.trim(), 'one');
  const builtAt = statSync(binaryPath).mtimeMs;
  await ensureTools();
  assert.equal(statSync(binaryPath).mtimeMs, builtAt);
  const before = sourceHash(crate);
  write(join(crate, 'src', 'main.rs'), program('two'));
  assert.notEqual(sourceHash(crate), before);
  assert.deepEqual(await ensureTools(), { ok: true, bin: binaryPath });
  assert.equal((await runCli(binaryPath, [], { cwd: temp, timeoutMs: 10_000 })).stdout.trim(), 'two');
  assert.ok(!existsSync(join(build, '.build.lock')), 'the lock is released');
});

test('a failed build is reported with its reason, remembered for the same sources and cleared once they change', { skip: !cargo }, async () => {
  write(join(crate, 'src', 'main.rs'), 'fn main() { let = ; }\n');
  const failed = await ensureTools();
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? '' : failed.reason, /cargo build --release failed/);
  const log = statSync(join(build, 'build.log')).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await ensureTools(), failed);
  assert.equal(statSync(join(build, 'build.log')).mtimeMs, log, 'no second build for the same broken sources');
  write(join(crate, 'src', 'main.rs'), program('fixed'));
  assert.deepEqual(await ensureTools(), { ok: true, bin: binaryPath });
});

test('a session waits for another session that is building and takes over a dead holder\'s lock', { skip: !cargo }, async () => {
  write(join(crate, 'src', 'main.rs'), program('three'));
  const lock = join(build, '.build.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'pid'), String(process.pid));
  const timer = setTimeout(() => rmSync(lock, { recursive: true, force: true }), 1500);
  const started = Date.now();
  assert.deepEqual(await ensureTools(), { ok: true, bin: binaryPath });
  clearTimeout(timer);
  assert.ok(Date.now() - started >= 1000, 'it waited for the holder');
  write(join(crate, 'src', 'main.rs'), program('four'));
  const gone = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString();
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'pid'), gone);
  utimesSync(lock, new Date(), new Date());
  assert.deepEqual(await ensureTools(), { ok: true, bin: binaryPath });
});

test('without cargo the tools are reported off with an install hint', async () => {
  write(join(crate, 'src', 'main.rs'), program('five'));
  const empty = join(temp, 'empty-bin');
  mkdirSync(empty);
  const path = process.env.PATH;
  process.env.PATH = empty;
  try {
    const result = await ensureTools();
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.reason, /cargo is not installed.*rustup/);
  } finally { process.env.PATH = path; }
});
