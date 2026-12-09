import { createBashToolDefinition, type BashOperations, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { constants as osConstants, homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const tools: Partial<Record<NodeJS.Platform, string>> = { linux: '/usr/bin/bwrap', darwin: '/usr/bin/sandbox-exec' };
const privateDirs = ['/tmp', '/var/tmp', '/run/user', '/run/dbus', '/run/docker', '/run/podman', '/run/containerd', '/run/crio', '/run/libvirt'];
const hostSockets = ['/run/docker.sock', '/run/crio.sock', '/run/snapd.socket', '/run/snapd-snap.socket', '/run/systemd/private'];
const existing = (paths: string[], type: 'isDirectory' | 'isSocket') => [...new Set(paths.flatMap(path =>
  statSync(path, { throwIfNoEntry: false })?.[type]() ? [realpathSync(path)] : []))];

function inside(path: string, parent: string) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function reviewerHomes() {
  const account = realpathSync(userInfo().homedir);
  if (account === '/') throw new Error('Reviewer bash cannot hide the account home at the filesystem root.');
  return existing([account, homedir()], 'isDirectory').filter(path => path !== '/');
}

// The checkout's .git file may refer to a linked worktree. Only reopen a standard
// .git/worktrees/<name> and its common .git directory, not arbitrary pointer targets.
function checkoutPaths(cwd: string) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    const stat = statSync(dot, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return [dir];
    if (stat?.isFile()) {
      const pointer = /^gitdir: (.+)$/.exec(readFileSync(dot, 'utf8').trim())?.[1];
      if (pointer) {
        const git = resolve(dir, pointer);
        const common = dirname(dirname(git));
        if (basename(common) === '.git' && dirname(git) === join(common, 'worktrees') &&
            statSync(git, { throwIfNoEntry: false })?.isDirectory() && realpathSync(git) === git) return [dir, common];
      }
      return [dir];
    }
    if (dir === dirname(dir)) return [cwd];
  }
}

function bundledPlaywrightPaths() {
  try {
    const modules = realpathSync(new URL('./node_modules', import.meta.url));
    // Open only the npm bin directory and the packages its Playwright links need.
    const dirs = ['.bin', '@playwright/cli', 'playwright', 'playwright-core'].map(name => join(modules, name));
    for (const dir of dirs) {
      if (!statSync(dir).isDirectory() || realpathSync(dir) !== dir) return null;
      accessSync(dir, constants.R_OK | constants.X_OK);
    }
    const bin = join(dirs[0], 'playwright-cli');
    accessSync(bin, constants.X_OK);
    return statSync(bin).isFile() && realpathSync(bin) === join(dirs[1], 'playwright-cli.js') ? dirs : null;
  } catch {
    return null;
  }
}

export function linuxHomeBinds(cwd: string, scratch: string, homes: string[], privateDirs: string[], env: NodeJS.ProcessEnv,
  playwright: string[]) {
  const atHome = (path: string) => homes.some(home => inside(path, home));
  const paths = new Set<string>();
  const installed = new Set<string>();
  const add = (path: string, { required = false, toolCache = false } = {}) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory() && !stat?.isFile()) return;
    const real = realpathSync(path);
    if (!atHome(real)) return;
    if (homes.some(home => inside(home, real)) || privateDirs.some(dir => inside(real, dir))) {
      if (required) throw new Error(`Reviewer bash cannot reopen the checkout at ${real}.`);
      return;
    }
    paths.add(real);
    if (toolCache && !inside(cwd, real)) installed.add(real);
  };
  for (const path of checkoutPaths(cwd)) add(path, { required: true });
  for (const path of playwright) add(path);
  const playwrightBinds = playwright.filter(path => paths.has(path));
  for (const home of homes) add(join(home, '.agents', 'skills'));
  if (env.PLAYWRIGHT_BROWSERS_PATH && isAbsolute(env.PLAYWRIGHT_BROWSERS_PATH)) {
    add(env.PLAYWRIGHT_BROWSERS_PATH, { toolCache: basename(env.PLAYWRIGHT_BROWSERS_PATH) === 'ms-playwright' });
  }

  let rustup = false;
  if (env.PATH !== undefined) env.PATH = env.PATH.split(':').flatMap(path => {
    if (!isAbsolute(path)) return [path];
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return atHome(path) ? [] : [path];
    const real = realpathSync(path);
    if (!atHome(path) && !atHome(real)) return [path];
    if (basename(real) !== 'bin' && basename(real) !== 'sbin') return [];
    const has = (name: string) => !!statSync(join(real, name), { throwIfNoEntry: false })?.isFile();
    if (!homes.some(home => real === join(home, '.local', 'bin') || real === join(home, '.cargo', 'bin')) &&
        !['node', 'npm', 'npx', 'cargo', 'rustup', 'pi'].some(has)) return [];
    add(real);
    // Follow the tool's own symlink, including npm's package, but not unrelated home trees.
    for (const name of ['node', 'npm', 'npx']) {
      if (!has(name)) continue;
      const executable = join(real, name);
      const target = realpathSync(executable);
      const npm = dirname(dirname(target));
      add(name !== 'node' && basename(npm) === 'npm' ? npm : target);
    }
    rustup ||= has('rustup');
    return [real];
  }).join(':');
  if (rustup) {
    const root = resolve(env.RUSTUP_HOME || join(homes[0], '.rustup'));
    const local = join(scratch, '.rustup');
    mkdirSync(local);
    // Rustup creates bookkeeping directories on startup, even for read-only commands.
    for (const name of ['settings.toml', 'toolchains']) {
      const path = join(root, name);
      if (!statSync(path, { throwIfNoEntry: false })) continue;
      add(path, { toolCache: name === 'toolchains' });
      symlinkSync(realpathSync(path), join(local, name));
    }
    env.RUSTUP_HOME = local;
  }

  const candidates = [...paths];
  const roots = candidates.filter(path => !candidates.some(parent => parent !== path && inside(path, parent)));
  const sockets: string[] = [];
  const unreadable: string[] = [];
  const binds = new Set(roots);
  const dirs = [...new Set([...roots.filter(path => statSync(path).isDirectory()), ...playwrightBinds])];
  // Inspect the reopened CLI packages even when a checkout bind would skip node_modules.
  // Otherwise do not follow symlinks or walk large dependency, Git metadata or installed tool trees.
  while (dirs.length) {
    const dir = dirs.pop()!;
    if (installed.has(dir) || basename(dir) === 'node_modules' || basename(dir) === '.git') continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      if (code !== 'EACCES' && code !== 'EPERM') {
        throw new Error(`Reviewer bash could not inspect ${dir}: ${String(error)}`, { cause: error });
      }
      if (inside(cwd, dir)) throw new Error(`Reviewer bash cannot inspect its working directory under ${dir}: ${code}.`);
      // A searchable directory may contain a socket even when it cannot be listed.
      // Leave an unreadable bind root hidden, or cover a nested directory after binding its parent.
      if (!binds.delete(dir)) unreadable.push(dir);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (entry.isSocket()) sockets.push(path);
    }
  }
  return [
    ...[...binds].flatMap(path => ['--ro-bind', path, path]),
    ...sockets.flatMap(path => ['--ro-bind', '/dev/null', path]),
    ...unreadable.flatMap(path => ['--tmpfs', path, '--remount-ro', path]),
  ];
}

export function reviewerSandboxArgs(platform: NodeJS.Platform, cwd: string, scratch: string, command: string,
  homes = reviewerHomes(), env: NodeJS.ProcessEnv = {}, playwright = bundledPlaywrightPaths()) {
  const shell = () => {
    if (playwright) {
      env.PATH = `${playwright[0]}:${env.PATH || '/usr/bin:/bin'}`;
      // The pinned CLI otherwise calls npm to check for updates when it opens a browser.
      env.NO_UPDATE_NOTIFIER = '1';
    }
    return ['/bin/bash', '--noprofile', '--norc', '-c', command];
  };
  if (platform === 'linux') {
    const atRun = (paths: string[]) => [...paths, ...paths.filter(path => path.startsWith('/run/')).map(path => `/var${path}`)];
    const privatePaths = existing(atRun(privateDirs), 'isDirectory');
    const dirs = [...privatePaths, ...homes].filter((path, i, all) =>
      all.indexOf(path) === i && !all.some(parent => parent !== path && inside(path, parent)));
    const sockets = existing(atRun(hostSockets), 'isSocket').filter(path => !dirs.some(dir => inside(path, dir)));
    return [
      '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session',
      '--ro-bind', '/', '/', '--dev', '/dev', '--remount-ro', '/dev', '--proc', '/proc', '--remount-ro', '/proc',
      ...dirs.flatMap(path => ['--tmpfs', path]), ...sockets.flatMap(path => ['--ro-bind', '/dev/null', path]),
      ...linuxHomeBinds(cwd, scratch, homes, privatePaths, env, playwright ?? []),
      // Scratch is writable even when it lives inside one of the masked paths.
      '--bind', scratch, scratch, ...dirs.flatMap(path => ['--remount-ro', path]), '--chdir', cwd, '--', ...shell(),
    ];
  }
  if (platform === 'darwin') return ['-p', `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath ${JSON.stringify(scratch)}))
(allow file-write-data (literal "/dev/null"))
(deny mach-lookup mach-register appleevent-send)
${[...homes, '/private/tmp', '/tmp', '/private/var/folders', '/var/folders'].map(path =>
    `(deny network-outbound (remote unix-socket (subpath ${JSON.stringify(path)})))`).join('\n')}
(allow network-outbound (remote unix-socket (subpath ${JSON.stringify(scratch)})))
(deny process-exec (subpath ${JSON.stringify(scratch)}) (literal "/bin/launchctl") (literal "/usr/bin/osascript") (literal "/usr/bin/open"))`, ...shell()];
  throw new Error(`Reviewer bash requires a sandbox; ${platform} is not supported.`);
}

type BashOptions = Parameters<BashOperations['exec']>[2];
type SandboxRunner = (tool: string, args: string[], cwd: string, options: BashOptions) => ReturnType<BashOperations['exec']>;
// Pi tracks its shell's detached groups on shutdown. Its tracker is not public,
// so keep this wrapper's macOS groups registered while a command is active.
const macGroups = new Set<number>();
const shutdownSignals = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
const killGroup = (pid: number) => {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* the group may have exited */ }
};
const killMacGroups = () => { for (const pid of macGroups) killGroup(pid); };
const onShutdownSignal = (signal: NodeJS.Signals) => {
  killMacGroups();
  // In a standalone caller with no Pi handler, preserve Node's default signal exit.
  if (process.listenerCount(signal) === 1) {
    process.removeListener(signal, onShutdownSignal);
    process.kill(process.pid, signal);
  }
};
function trackMacGroup(pid: number) {
  if (!macGroups.size) {
    for (const signal of shutdownSignals) process.on(signal, onShutdownSignal);
    process.on('exit', killMacGroups);
  }
  macGroups.add(pid);
  return () => {
    if (!macGroups.delete(pid) || macGroups.size) return;
    for (const signal of shutdownSignals) process.removeListener(signal, onShutdownSignal);
    process.removeListener('exit', killMacGroups);
  };
}

const runSandbox: SandboxRunner = (tool, args, cwd, { onData, env, signal, timeout }) => {
  if (signal?.aborted) throw new Error('aborted');
  const ms = timeout === undefined ? undefined : timeout * 1000;
  if (ms !== undefined && (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647)) throw new Error('Invalid bash timeout.');
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { if (child.pid) killGroup(child.pid); };
    const untrack = tool === tools.darwin && child.pid ? trackMacGroup(child.pid) : undefined;
    let timedOut = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const timer = ms === undefined ? undefined : setTimeout(() => { timedOut = true; stop(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', () => {
      // Linux bwrap reaps its PID namespace. On macOS kill any remaining members of our group.
      if (tool === tools.darwin) {
        stop();
        untrack?.();
        // A detached child may still hold the pipes; give buffered output time to drain.
        drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 100);
      }
    });
    const clear = () => { untrack?.(); clearTimeout(timer); clearTimeout(drain); signal?.removeEventListener('abort', stop); };
    child.once('error', error => { clear(); reject(new Error(`Reviewer bash could not start ${tool}: ${error.message}`)); });
    child.once('close', (code, sig) => {
      clear();
      if (signal?.aborted) reject(new Error('aborted'));
      else if (timedOut) reject(new Error(`timeout:${timeout}`));
      else resolve({ exitCode: code ?? (sig ? 128 + osConstants.signals[sig] : 1) });
    });
  });
};

const inheritedSocketKeys = new Set([
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'TMUX', 'TMUX_PANE', 'TMUX_TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT',
  'CONTAINER_HOST', 'PODMAN_HOST', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'PULSE_SERVER', 'PIPEWIRE_REMOTE', 'SWAYSOCK',
  'I3SOCK', 'HYPRLAND_INSTANCE_SIGNATURE', 'NIRI_SOCKET', 'KITTY_LISTEN_ON', 'NVIM', 'NVIM_LISTEN_ADDRESS', 'VSCODE_IPC_HOOK_CLI',
  'VSCODE_GIT_IPC_HANDLE', 'HERDR_SOCKET', 'PWTEST_SOCKETS_DIR',
]);
const startupEnv = /^(?:BASH_FUNC_.*|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|LD_.*|DYLD_.*)$/;

export function reviewerBashOperations(platform = process.platform, check = (path: string) => accessSync(path, constants.X_OK),
  run = runSandbox, remove = (path: string) => rmSync(path, { recursive: true, force: true })): BashOperations {
  return { async exec(command, cwd, options) {
    const tool = tools[platform];
    if (!tool) throw new Error(`Reviewer bash requires a sandbox; ${platform} is not supported.`);
    try { check(tool); } catch { throw new Error(`Reviewer bash refused: sandbox executable ${tool} is unavailable.`); }
    // The macOS per-user TMPDIR can be too long for Playwright's Unix socket paths.
    const scratch = mkdtempSync(join(realpathSync(platform === 'darwin' ? '/tmp' : tmpdir()), 'pi-r-'));
    try {
      const env = { ...(options.env ?? process.env) };
      for (const key of Object.keys(env)) if (key.startsWith('DBUS_') || inheritedSocketKeys.has(key) || startupEnv.test(key)) delete env[key];
      // Keep the installed browser binaries readable, but put npm, Playwright and browser state in scratch.
      const homes = reviewerHomes();
      const home = homes[0];
      const cache = platform === 'darwin' ? join(home, 'Library', 'Caches') : env.XDG_CACHE_HOME || join(home, '.cache');
      env.PLAYWRIGHT_BROWSERS_PATH ||= join(cache, 'ms-playwright');
      Object.assign(env, { HOME: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
        XDG_CACHE_HOME: join(scratch, '.cache'), XDG_CONFIG_HOME: join(scratch, '.config'),
        XDG_DATA_HOME: join(scratch, '.local', 'share'), XDG_STATE_HOME: join(scratch, '.local', 'state'),
        XDG_RUNTIME_DIR: scratch, npm_config_cache: join(scratch, '.npm') });
      const workdir = realpathSync(cwd);
      return await run(tool, reviewerSandboxArgs(platform, workdir, scratch, command, homes, env), workdir, { ...options, env });
    } finally {
      try { remove(scratch); }
      catch (error) { options.onData(Buffer.from(`\nReviewer bash could not remove ${scratch}: ${String(error)}\n`)); }
    }
  } };
}

export default function reviewerBash(pi: ExtensionAPI) {
  pi.registerTool(createBashToolDefinition(process.cwd(), {
    operations: reviewerBashOperations(), exposeSessionEnvironment: false,
  }));
}
