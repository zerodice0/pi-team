import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { reporterInvocation } from './progress-command.ts';

type Invocation = NonNullable<ReturnType<typeof reporterInvocation>>;
const unknown = (e: unknown) => !['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
function read(path: string, limit = 32_768) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('Unsupported version metadata file');
    return readFileSync(fd, 'utf8').trim();
  } catch (e) { if (unknown(e)) throw e; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function json(path: string, limit?: number): Record<string, unknown> | undefined {
  const text = read(path, limit);
  if (text === undefined) return;
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid version metadata');
  return data as Record<string, unknown>;
}
function atLeast(version: unknown, min: readonly number[]) {
  if (typeof version !== 'string') return false;
  const tag = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version.trim());
  if (!tag) return false;
  for (let i = 0; i < 3; i++) {
    const n = Number(tag[i + 1]);
    if (!Number.isSafeInteger(n)) return false;
    if (n !== min[i]) return n > min[i];
  }
  return !tag[4];
}
function* parents(cwd: string) {
  for (;;) {
    yield cwd;
    const parent = dirname(cwd);
    if (parent === cwd) return;
    cwd = parent;
  }
}
function executable({ executable, cwd, env }: Invocation) {
  const search = executable.includes('/') ? [resolve(cwd, executable)]
    : env.PATH?.split(delimiter).map(prefix => resolve(cwd, prefix, executable)) ?? [];
  for (const path of search) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return realpathSync(path);
    } catch { /* PATH lookup continues after missing or non-executable entries. */ }
  }
}
function flutterSdk(dir: string) {
  const version = read(join(dir, 'version'));
  const resolved = version ?? (() => {
    const cache = json(join(dir, 'bin', 'cache', 'flutter.version.json'));
    return cache?.frameworkVersion ?? cache?.flutterVersion;
  })();
  if (resolved !== undefined) return { version: resolved, key: `flutter:${realpathSync(dir)}` };
}
const supportedFlutter = (sdk: ReturnType<typeof flutterSdk>) => sdk && atLeast(sdk.version, [3, 10, 0]) ? sdk.key : undefined;

function fvmCache({ cwd, env }: Invocation) {
  const home = env.HOME || homedir();
  if (env.FVM_CACHE_PATH || env.FVM_HOME) return resolve(cwd, env.FVM_CACHE_PATH || env.FVM_HOME!);
  const config = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME || join(home, '.config');
  const saved = config && json(join(config, 'fvm', '.fvmrc'));
  if (saved && saved.cachePath !== undefined) {
    if (typeof saved.cachePath !== 'string' || !saved.cachePath) throw new Error('Invalid FVM cache path');
    return resolve(cwd, saved.cachePath);
  }
  return join(home, 'fvm');
}

function fvmFlutter(inv: Invocation) {
  for (const dir of parents(inv.cwd)) {
    const modern = json(join(dir, '.fvmrc'));
    const legacy = modern === undefined ? json(join(dir, '.fvm', 'fvm_config.json')) : undefined;
    if (!modern && !legacy) continue;
    const pin = modern ? modern.flutter : legacy?.flutterSdkVersion;
    // Named channels, custom forks and unparseable pins do not confirm compatibility.
    if (!atLeast(pin, [3, 10, 0]) || typeof pin !== 'string') return;
    const sdkDir = resolve(fvmCache(inv), 'versions', pin.trim());
    let identity = sdkDir;
    try { identity = realpathSync(sdkDir); } catch { /* FVM may install the pinned release on demand. */ }
    return `flutter:${identity}`;
  }
  // `fvm global` stores a link named `default` in the selected cache. Do not infer that an SDK
  // on PATH is the default: FVM may resolve a different version or fall back to no SDK at all.
  return supportedFlutter(flutterSdk(join(fvmCache(inv), 'default')));
}
function dartTest({ cwd }: Invocation) {
  for (const dir of parents(cwd)) {
    const path = join(dir, '.dart_tool', 'package_config.json');
    const config = json(path, 4 * 1024 * 1024);
    if (!config) continue;
    if (!Array.isArray(config.packages)) return;
    const tests = config.packages.filter(pkg => pkg && typeof pkg === 'object' && pkg.name === 'test');
    if (tests.length !== 1 || typeof tests[0].rootUri !== 'string') return;
    const root = fileURLToPath(new URL(tests[0].rootUri, pathToFileURL(path)));
    // Package config identifies the exact resolved package but normally has no version field.
    // Read that package's manifest, rather than a possibly stale lockfile or a cache path name.
    const manifest = read(join(root, 'pubspec.yaml'), 256 * 1024);
    const match = /^version:[ \t]*(['"]?)([^\s'"#]+)\1[ \t]*(?:#.*)?$/m.exec(manifest?.replace(/^\uFEFF/, '') ?? '');
    return atLeast(match?.[2], [1, 11, 0]) ? `dart:${realpathSync(dir)}` : undefined;
  }
}
function compatible(inv: Invocation) {
  try {
    if (inv.tool === 'dart') return dartTest({ ...inv, cwd: realpathSync(inv.cwd) });
    if (inv.fvm) return fvmFlutter({ ...inv, cwd: realpathSync(inv.cwd) });
    const path = executable(inv);
    if (!path) return;
    const bin = dirname(path);
    const sdk = basename(bin) === 'bin' ? flutterSdk(dirname(bin)) : undefined;
    return supportedFlutter(sdk ?? flutterSdk(bin));
  } catch { /* Absent, ambiguous or unreadable metadata cannot establish support. */ }
}

export function createReporterGate(ttlMs = 5_000) {
  const rejected = new Set<string>();
  const cache = new Map<string, { until: number; identity?: string }>();
  return {
    lookup(script: string, cwd: string, env = process.env) {
      if (env.PI_TEAM_TEST_REPORTER === 'off' || env.BASH_ENV) return;
      const inv = reporterInvocation(script, cwd, env);
      if (!inv || inv.env.PI_TEAM_TEST_REPORTER === 'off') return;
      const key = JSON.stringify([inv.tool, inv.fvm, inv.executable, inv.cwd, inv.env.PATH, inv.env.HOME,
        inv.env.XDG_CONFIG_HOME, inv.env.APPDATA, inv.env.FVM_CACHE_PATH, inv.env.FVM_HOME]);
      const now = Date.now();
      let found = cache.get(key);
      if (!found || found.until <= now) {
        found = { until: now + ttlMs, identity: compatible(inv) };
        cache.delete(key);
        cache.set(key, found);
        if (cache.size > 128) cache.delete(cache.keys().next().value!);
      }
      return found.identity && !rejected.has(found.identity) ? found.identity : undefined;
    },
    reject(identity: string) { rejected.add(identity); },
  };
}
export const reporterGate = createReporterGate();

// Match actual option diagnostics, not a usage listing that merely mentions the option.
export function rejectedFileReporter(text: string) {
  if (!text.includes('file-reporter')) return false;
  const output = stripVTControlCharacters(text);
  return /(?:could not find (?:an? )?(?:option|flag) named|(?:unknown|unrecogni[sz]ed|unexpected|invalid|unsupported|no such) (?:command[- ]line )?(?:argument|option|flag)s?)\s*:?\s*['"`‘’“”]?(?:--)?file-reporter(?=$|[\s='"`‘’“”,.])/im.test(output) ||
    /(?:\b(?:option|flag)\s+['"`‘’“”]?(?:--)?|['"`‘’“”]--)file-reporter['"`‘’“”]?\s+(?:is not (?:recognized|supported)|was(?:n't| not) expected|(?:was )?unexpected)/i.test(output);
}
