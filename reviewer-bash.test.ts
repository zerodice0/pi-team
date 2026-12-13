import './test-isolation.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { memberToolGuard } from './child.ts';
import { reviewerBashEntry } from './presets.ts';
import defaults from './presets.default.json' with { type: 'json' };
import reviewerBash, { linuxHomeBinds, reviewerBashOperations, reviewerSandboxArgs } from './reviewer-bash.ts';

const playwrightBin = realpathSync(new URL('./node_modules/.bin', import.meta.url));

function guard() {
  const api = {
    on(_name: string, cb: typeof hook) { hook = cb; },
    getAllTools: () => [{ name: 'bash', sourceInfo: { path: source } }],
  };
  let hook: (e: unknown, ctx: unknown) => { block: true; reason: string } | undefined;
  let source = 'builtin:bash';
  memberToolGuard(api as unknown as ExtensionAPI, { mix: {
    scout: { models: [], readOnly: true }, reviewer: { models: [], readOnly: true }, planner: defaults.presets.base.roles.planner,
    'security-reviewer': { models: [], readOnly: true, tools: ['bash'] }, task: { models: [] },
  } });
  return (toolName: string, path?: string, role = 'scout', cwd = process.cwd(), from = 'builtin:bash') => {
    source = from;
    return hook({ toolName, input: { path } }, { cwd, model: { provider: 'team', id: `mix.${role}` } });
  };
}

test('read-only writes permit only regular files inside the report directory, without links', t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-team-test-home-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; rmSync(home, { recursive: true, force: true }); });
  assert.equal(homedir(), home);
  const base = join(home, '.cache', 'pi-team', 'reports');
  const call = guard();
  assert.equal(call('write', '~/ .cache/pi-team/reports/report.md')?.block, true);
  assert.equal(call('write', '~/.cache/pi-team/reports/report.md'), undefined, 'parent does not yet exist');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'notes.md'), 'first step');
  assert.equal(call('write', 'notes.md', 'scout', base), undefined);
  for (const path of ['~', `@${base}/notes.md`, `file://${base}/notes.md`, `${base}/new\u00a0notes.md`]) {
    assert.equal(call('write', path, 'scout', base)?.block, true, path);
  }
  assert.equal(call('edit', join(base, 'notes.md'))?.block, true);
  assert.equal(call('edit', 'notes.md', 'planner')?.block, true);
  assert.equal(call('write', 'plan.md', 'planner')?.block, true);
  assert.equal(call('write', join(base, 'plan.md'), 'planner'), undefined);
  for (const path of [base, `${base}/../other.md`, `${base}-other/escape.md`, join(home, 'outside.md')]) {
    assert.equal(call('write', path)?.block, true, path);
  }
  const outside = join(home, 'outside.md'); writeFileSync(outside, 'protected');
  symlinkSync(home, join(base, 'outside'));
  symlinkSync(outside, join(base, 'link.md'));
  symlinkSync(join(home, 'missing.md'), join(base, 'dangling.md'));
  linkSync(outside, join(base, 'hardlink.md'));
  for (const path of ['outside/new.md', 'link.md', 'dangling.md', 'hardlink.md']) assert.equal(call('write', join(base, path))?.block, true, path);
  rmSync(base, { recursive: true }); symlinkSync(home, base);
  assert.equal(call('write', join(base, 'escape.md'))?.block, true, 'report root itself is a symlink');
  assert.equal(call('write', outside, 'task'), undefined);
});

test('planner and reviewer require the sandbox extension, without changing security-reviewer bash', () => {
  const call = guard();
  for (const role of ['planner', 'reviewer']) {
    assert.match(call('bash', undefined, role)?.reason ?? '', /refusing to run unsandboxed/);
    assert.equal(call('bash', undefined, role, process.cwd(), reviewerBashEntry), undefined);
  }
  assert.equal(call('bash', undefined, 'security-reviewer'), undefined);
  let toolName: string | undefined;
  reviewerBash({ registerTool(tool: { name: string }) { toolName = tool.name; } } as unknown as ExtensionAPI);
  assert.equal(toolName, 'bash');
});

test('reviewer bash wraps the command and cleans scratch even if the wrapper fails', async () => {
  let scratch: string | undefined;
  const command = "echo 'probe'";
  const unsafe = Object.fromEntries(['BASH_ENV', 'BASH_FUNC_exec%%', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'LD_PRELOAD',
    'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'TMUX', 'DOCKER_HOST', 'CONTAINER_HOST', 'HERDR_SOCKET'].map(key => [key, 'probe']));
  const operations = reviewerBashOperations('linux', () => {}, async (tool, args, cwd, { env }) => {
    assert.equal(tool, '/usr/bin/bwrap');
    assert.equal(cwd, process.cwd());
    scratch = env?.TMPDIR;
    assert.ok(scratch && existsSync(scratch));
    assert.equal(env?.HOME, scratch);
    assert.equal(env?.PATH?.split(':')[0], playwrightBin);
    assert.equal(env?.NO_UPDATE_NOTIFIER, '1');
    for (const key of Object.keys(unsafe)) assert.equal(env?.[key], undefined, key);
    assert.deepEqual(args.slice(args.indexOf('--ro-bind'), args.indexOf('--ro-bind') + 3), ['--ro-bind', '/', '/']);
    assert.deepEqual(args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 3), ['--bind', scratch, scratch]);
    assert.deepEqual(args.slice(-5), ['/bin/bash', '--noprofile', '--norc', '-c', command]);
    return { exitCode: 1 };
  });
  const result = await operations.exec(command, process.cwd(), { env: unsafe, onData() {} });
  assert.equal(result.exitCode, 1);
  assert.ok(scratch && !existsSync(scratch));
  const env = { PATH: '/usr/bin:/bin' };
  const mac = reviewerSandboxArgs('darwin', '/repo', '/private/tmp/pi-review', 'echo ok', ['/Users/reviewer'], env);
  assert.equal(env.PATH, `${playwrightBin}:/usr/bin:/bin`);
  assert.equal(mac[0], '-p');
  assert.ok(mac[1].includes('(deny file-write*)\n(allow file-write* (subpath "/private/tmp/pi-review"))'));
  assert.ok(mac[1].includes('(deny mach-lookup mach-register appleevent-send)'));
  const allowScratch = '(allow network-outbound (remote unix-socket (subpath "/private/tmp/pi-review")))';
  for (const path of ['/Users/reviewer', '/private/tmp', '/tmp', '/private/var/folders', '/var/folders']) {
    const deny = mac[1].indexOf(`(deny network-outbound (remote unix-socket (subpath "${path}")))`);
    assert.ok(deny >= 0 && deny < mac[1].indexOf(allowScratch), path);
  }
  assert.match(mac[1], /deny process-exec \(subpath "\/private\/tmp\/pi-review"\).*\/bin\/launchctl.*\/usr\/bin\/osascript.*\/usr\/bin\/open/);
  assert.deepEqual(mac.slice(2), ['/bin/bash', '--noprofile', '--norc', '-c', 'echo ok']);
});

test('Linux reopens the bundled Playwright directories read-only and masks their sockets', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'pw-'));
  const server = createServer();
  t.after(async () => {
    try {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  const repo = join(home, 'repo');
  const install = join(home, 'pi');
  const scratch = join(home, 'scratch');
  for (const dir of [scratch, join(install, '.git'), join(repo, '.git')]) mkdirSync(dir, { recursive: true });
  const paths = ['.bin', '@playwright/cli', 'playwright', 'playwright-core'].map(name => join(install, 'node_modules', name));
  for (const path of paths) mkdirSync(path, { recursive: true });
  const socket = join(paths[3], 's');
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  for (const cwd of [repo, install]) {
    const args = linuxHomeBinds(cwd, scratch, [home], [], {}, paths);
    const hasReadOnly = (source: string, target = source) => args.some((arg, i) =>
      arg === '--ro-bind' && args[i + 1] === source && args[i + 2] === target);
    for (const path of cwd === repo ? paths : [install]) assert.ok(hasReadOnly(path), path);
    assert.ok(hasReadOnly('/dev/null', socket));
  }
});

test('Bash exits 127 when no CLI is on PATH', () => {
  const env = { PATH: '/dev/null', LC_ALL: 'C' };
  const args = reviewerSandboxArgs('darwin', '/repo', '/private/tmp/pi-review', 'playwright-cli --version', [], env, null);
  const result = spawnSync(args[2], args.slice(3), { env, encoding: 'utf8' });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /playwright-cli: command not found/);
});

test('reviewer bash refuses execution if the required sandbox is missing', async () => {
  const operations = reviewerBashOperations('linux', () => { throw new Error('ENOENT'); },
    async () => { assert.fail('the host shell must not be invoked'); });
  await assert.rejects(operations.exec('echo forbidden', process.cwd(), { onData() {} }), /sandbox executable.*unavailable/);
});

test('a cleanup failure is reported without replacing the command result or error', async () => {
  const messages: string[] = [];
  const probe = new Error('sandbox exited');
  const options = { onData(data: Buffer) { messages.push(data.toString()); } };
  const remove = (path: string) => { rmSync(path, { recursive: true, force: true }); throw new Error('cleanup probe'); };
  const success = reviewerBashOperations('linux', () => {}, async () => ({ exitCode: 23 }), remove);
  const failure = reviewerBashOperations('linux', () => {}, async () => { throw probe; }, remove);
  assert.deepEqual(await success.exec(':', process.cwd(), options), { exitCode: 23 });
  await assert.rejects(failure.exec(':', process.cwd(), options), error => error === probe);
  assert.equal(messages.length, 2);
  for (const message of messages) assert.match(message, /Reviewer bash could not remove .*cleanup probe/);
});

const platformTool = process.platform === 'linux' ? '/usr/bin/bwrap' : process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : '';
const skipRealSandbox = process.env.PI_TEAM_REVIEWER_SANDBOX_TEST !== '1' || !existsSync(platformTool);
test('the real sandbox can run the bundled Playwright CLI with no network', { skip: skipRealSandbox }, async t => {
  const cwd = mkdtempSync(join(realpathSync(userInfo().homedir), '.pr-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  const output: Buffer[] = [];
  const ops = reviewerBashOperations(process.platform, undefined, async (tool, args, cwd, { env, onData }) => {
    if (process.platform === 'linux') args.unshift('--unshare-net');
    else args[1] += '\n(deny network*)';
    const result = spawnSync(tool, args, { cwd, env, timeout: 10_000 });
    if (result.stdout) onData(result.stdout);
    if (result.stderr) onData(result.stderr);
    if (result.error) throw result.error;
    return { exitCode: result.status ?? 1 };
  });
  const r = await ops.exec(`test ! -e "$npm_config_cache" && playwright-cli --version && test ! -e "$npm_config_cache"`, cwd, {
    onData: data => output.push(data),
  });
  const text = Buffer.concat(output).toString().trim();
  assert.equal(r.exitCode, 0, text);
  assert.equal(text, manifest.dependencies['@playwright/cli']);
});

test('the real sandbox blocks repository writes and host IPC paths but allows scratch writes', { skip: skipRealSandbox }, async t => {
  const linux = process.platform === 'linux';
  const home = mkdtempSync(join(userInfo().homedir, '.pr-'));
  const tmp = mkdtempSync('/tmp/pi-r-ipc-');
  const cwd = join(home, 'checkout');
  const unreadable = join(cwd, 'unreadable');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  mkdirSync(unreadable);
  const servers: ReturnType<typeof createServer>[] = [];
  t.after(async () => {
    chmodSync(unreadable, 0o700);
    try {
      await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    } finally {
      for (const dir of [home, tmp]) rmSync(dir, { recursive: true, force: true });
    }
  });
  const listen = async (dir: string) => {
    const path = join(dir, 's.sock');
    const server = createServer(socket => socket.end());
    servers.push(server);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    assert.ok(existsSync(path));
    return path;
  };
  const homeSocket = await listen(home);
  const checkoutSocket = await listen(cwd);
  const tmpSocket = await listen(tmp);
  const unreadableSocket = await listen(unreadable);
  const checkUnreadable = linux && process.getuid?.() !== 0;
  if (checkUnreadable) chmodSync(unreadable, 0o111);
  const output: Buffer[] = [];
  const ops = reviewerBashOperations();
  const r = await ops.exec(`set -eu
if touch ./write-probe; then exit 91; fi
printf 'scratch-ok\\n' > "$TMPDIR/probe"
cat "$TMPDIR/probe"
${linux ? `test ! -e "$PROBE_TMP"
test ! -e "$PROBE_HOME"
test ! -S "$PROBE_CHECKOUT"
${checkUnreadable ? 'test -d ./unreadable && test ! -e "$PROBE_UNREADABLE" || exit 96' : ':'}
test ! -e /run/user/$(id -u)/bus` : `if /bin/launchctl help; then exit 92; fi
cp /usr/bin/true "$TMPDIR/copied"
status=0
"$TMPDIR/copied" || status=$?
test "$status" -eq 126`}
node -e 'const net = require("node:net");
const paths = process.platform === "linux" ? [[process.env.PROBE_HOME, "ENOENT"], [process.env.PROBE_CHECKOUT, "ECONNREFUSED"]]
  : [process.env.PROBE_HOME, process.env.PROBE_CHECKOUT, process.env.PROBE_TMP, process.env.PROBE_TMP_ALIAS].map(path => [path, "EPERM"]);
(async () => {
  for (const [path, code] of paths) {
    await new Promise((resolve, reject) => net.connect(path).once("connect", function () {
      this.destroy(); reject(new Error("host socket is reachable: " + path));
    }).once("error", error => error.code === code ? resolve() : reject(error)));
  }
  if (process.platform === "darwin") {
    const path = process.env.TMPDIR + "/local.sock";
    const server = net.createServer(peer => peer.end());
    server.listen(path, () => net.connect(path).once("end", () => server.close()).once("error", error => {
      console.error(error); process.exitCode = 97; server.close();
    }));
  }
})().catch(error => { console.error(error); process.exitCode = 95; });'`, cwd, {
    env: { ...process.env, PROBE_HOME: homeSocket, PROBE_CHECKOUT: checkoutSocket,
      PROBE_TMP: realpathSync(tmpSocket), PROBE_TMP_ALIAS: tmpSocket, PROBE_UNREADABLE: unreadableSocket },
    onData: data => output.push(data), timeout: 10,
  });
  const text = Buffer.concat(output).toString();
  assert.equal(r.exitCode, 0, text);
  assert.match(text, /scratch-ok/, text);
  assert.equal(existsSync(join(cwd, 'write-probe')), false);
  if (checkUnreadable) {
    await assert.rejects(ops.exec(':', unreadable, { onData() {} }),
      error => error instanceof Error && error.message.includes(unreadable) && error.message.includes('EACCES'));
  }
});
