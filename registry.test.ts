import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-registry-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { RegistryLockBusy, appendLedger, diffStatAsync, diffStat, identityDiffers, isLive, ledger, locked, log, pidLive, processIdentity, processIdentityAsync, recentIdentity, refreshIdentity, takeLedgerWarnings, teamDir } = await import('./registry.ts');

// A well-formed fingerprint of a different process, in the format this platform records.
// (A lookup can time out on a loaded machine, so it is repeated until it answers.)
const ownIdentity = () => { for (let i = 0; i < 20; i++) { const identity = processIdentity(process.pid); if (identity) return identity; } };
const otherIdentity = () => ownIdentity()?.startsWith('ps1:') ? 'ps1:Thu Jan 1 00:00:00 1970' : '00000000-0000-0000-0000-000000000000:1';
const makeOld = (path: string) => utimesSync(path, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

function ledgerPath(team: string) {
  mkdirSync(teamDir(team), { recursive: true });
  return join(teamDir(team), 'ledger.jsonl');
}

test('a damaged ledger line is skipped, reported once and does not hide later entries', () => {
  takeLedgerWarnings();
  const path = ledgerPath('damaged');
  log('damaged', { event: 'sent', at: 1, id: 'a' });
  appendFileSync(path, '{"event":"sent","at":2,"id"\n'); // a half written append followed by more entries
  log('damaged', { event: 'sent', at: 3, id: 'c' });
  for (let i = 0; i < 3; i++) assert.deepEqual(ledger('damaged').map(e => e.id), ['a', 'c']);
  assert.equal(takeLedgerWarnings().length, 1, 'repeated reads report the same damage once');
  appendFileSync(path, 'null\n');
  log('damaged', { event: 'sent', at: 4, id: 'd' });
  assert.deepEqual(ledger('damaged').map(e => e.id), ['a', 'c', 'd']);
  assert.equal(takeLedgerWarnings().length, 1, 'new damage is reported, old damage is not');
  appendFileSync(path, '{"event":"sent"'); // an append still in progress is not damage
  assert.deepEqual(ledger('damaged').map(e => e.id), ['a', 'c', 'd']);
  assert.deepEqual(takeLedgerWarnings(), []);
});

test('the ledger cache follows appends and file replacement', () => {
  const path = ledgerPath('cached');
  assert.deepEqual(ledger('cached'), []);
  appendLedger(teamDir('cached'), [{ event: 'sent', at: 1, id: 'a' }]);
  const first = ledger('cached');
  first.pop(); // a caller changing its copy must not change what later calls see
  assert.deepEqual(ledger('cached').map(e => e.id), ['a']);
  appendLedger(teamDir('cached'), [{ event: 'sent', at: 2, id: 'b' }]);
  assert.deepEqual(ledger('cached').map(e => e.id), ['a', 'b']);
  writeFileSync(path, JSON.stringify({ event: 'sent', at: 9, id: 'z' }) + '\n');
  assert.deepEqual(ledger('cached').map(e => e.id), ['z']);
  rmSync(path);
  assert.deepEqual(ledger('cached'), []);
});

function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid!;
  return new Promise<number>(done => child.on('exit', () => done(pid)));
}

test('a lock left by a dead owner is reclaimed, a live owner is respected', async () => {
  const path = join(temp, 'locks', 'dead.lock');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  writeFileSync(path, String(await deadPid())); // an older lock file that holds only a PID
  assert.equal(locked(path, () => 'ran', 0), 'ran');
  assert.equal(existsSync(path), false);

  writeFileSync(path, JSON.stringify({ pid: await deadPid(), identity: 'whatever' }));
  assert.equal(locked(path, () => 'ran again', 0), 'ran again');

  writeFileSync(path, JSON.stringify({ pid: process.pid, identity: ownIdentity() }));
  assert.throws(() => locked(path, () => 'never', 2), RegistryLockBusy);
  assert.ok(existsSync(path), 'a live owner keeps its lock');
  writeFileSync(path, 'not an owner');
  assert.throws(() => locked(path, () => 'never', 0), RegistryLockBusy);
  rmSync(path);
});

test('a lock whose PID now belongs to another process is reclaimed', { skip: !ownIdentity() }, () => {
  const path = join(temp, 'locks', 'reused.lock');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: process.pid, identity: otherIdentity() }));
  makeOld(path);
  assert.equal(locked(path, () => 'ran', 0), 'ran');
  assert.equal(existsSync(path), false);
});

test('a freshly taken lock is not checked for PID reuse, an unreadable identity format is never proof', { skip: !ownIdentity() }, () => {
  const path = join(temp, 'locks', 'fresh.lock');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: process.pid, identity: otherIdentity() }));
  assert.throws(() => locked(path, () => 'never', 0), RegistryLockBusy, 'a lock held only moments is left alone');
  makeOld(path);
  writeFileSync(path, JSON.stringify({ pid: process.pid, identity: 'Mon Jan  5 10:00:00 2026' })); // written by an older version
  makeOld(path);
  assert.throws(() => locked(path, () => 'never', 0), RegistryLockBusy, 'an older format cannot be compared, so the owner counts as alive');
  rmSync(path);
});

test('the same process has the same identity under any locale and time zone', () => {
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, TZ: process.env.TZ };
  try {
    const seen = new Set<string | undefined>();
    for (const env of [{ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }, { LC_ALL: 'ko_KR.UTF-8', LANG: 'ko_KR.UTF-8', TZ: 'Asia/Seoul' },
      { LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8', TZ: 'America/New_York' }, { LC_ALL: 'ja_JP.UTF-8', LANG: 'ja_JP.UTF-8', TZ: 'Pacific/Auckland' }]) {
      Object.assign(process.env, env);
      seen.add(ownIdentity());
    }
    assert.equal(seen.size, 1);
    assert.ok([...seen][0]);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('the asynchronous identity lookup agrees with the synchronous one and refreshes the cache', async () => {
  assert.equal(await processIdentityAsync(process.pid), ownIdentity());
  assert.equal(await processIdentityAsync(await deadPid()), undefined);
  await refreshIdentity(process.pid);
  assert.equal(isLive({ key: 'lead', pid: process.pid, state: 'idle', processIdentity: ownIdentity() }), true);
});

test('fingerprints in different or unknown formats are never judged different', () => {
  const own = ownIdentity();
  assert.ok(own);
  assert.equal(identityDiffers(own, own), false);
  assert.equal(identityDiffers(own, otherIdentity()), true);
  assert.equal(identityDiffers('Mon Jan  5 10:00:00 2026', own), false);
  assert.equal(identityDiffers('another start time', 'ps1:Thu Jan 1 00:00:00 1970'), false);
  assert.equal(identityDiffers('ps1:Thu Jan 1 00:00:00 1970', '00000000-0000-0000-0000-000000000000:1'), false);
});

test('a stale reclaim guard does not block recovery', async () => {
  const path = join(temp, 'locks', 'guarded.lock');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  const dead = await deadPid();
  writeFileSync(path, String(dead));
  writeFileSync(path + '.reclaim', String(dead));
  assert.equal(locked(path, () => 'ran', 3), 'ran');
  assert.equal(existsSync(path + '.reclaim'), false);
});

test('concurrent processes never share a lock', async () => {
  const path = join(temp, 'locks', 'race.lock');
  const out = join(temp, 'locks', 'race.log');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  const script = `
    import { locked } from ${JSON.stringify(new URL('./registry.ts', import.meta.url).href)};
    import { appendFileSync, readFileSync } from 'node:fs';
    for (let i = 0; i < 20; i++) locked(${JSON.stringify(path)}, () => {
      appendFileSync(${JSON.stringify(out)}, 'in\\n');
      const inside = readFileSync(${JSON.stringify(out)}, 'utf8').split('\\n').filter(Boolean);
      if (inside.at(-1) !== 'in') process.exit(3);
      appendFileSync(${JSON.stringify(out)}, 'out\\n');
    }, 2000);`;
  const run = () => new Promise<number | null>(done => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: process.env, stdio: 'ignore' });
    child.on('exit', code => done(code));
  });
  assert.deepEqual(await Promise.all([run(), run(), run()]), [0, 0, 0]);
  const lines = readFileSync(out, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 120);
  lines.forEach((line, i) => assert.equal(line, i % 2 ? 'out' : 'in'));
});

// Ledger writers outside the mail lock exist (route changes, model fallbacks), so several processes append
// at once. Each append is one write to a file opened for append, which the OS places whole at the end.
test('concurrent unlocked appends from several processes never mix lines', async () => {
  const dir = join(temp, 'ledger-race');
  mkdirSync(dir, { recursive: true });
  const script = `
    import { appendLedger } from ${JSON.stringify(new URL('./registry.ts', import.meta.url).href)};
    const [dir, who] = process.argv.slice(1);
    const body = who.repeat(5000);
    for (let i = 0; i < 150; i++) appendLedger(dir, [{ event: 'route', at: i, id: who + i, body }, { event: 'fallback', at: i, id: who + i + 'b', body }]);`;
  const run = (who: string) => new Promise<number | null>(done => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, who], { env: process.env, stdio: 'ignore' });
    child.on('exit', code => done(code));
  });
  assert.deepEqual(await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(run)), [0, 0, 0, 0, 0, 0]);
  const lines = readFileSync(join(dir, 'ledger.jsonl'), 'utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 6 * 150 * 2);
  for (const line of lines) {
    const entry = JSON.parse(line) as { id: string; body: string };
    assert.equal(entry.body, entry.id[0].repeat(5000), 'a line holds one writer\'s entry whole');
  }
});

test('a lead whose PID was reused by another process is not live, members keep the PID check', { skip: !ownIdentity() }, () => {
  const lead = { key: 'lead', pid: process.pid, state: 'idle' as const };
  assert.equal(isLive(lead), true);
  assert.equal(isLive({ ...lead, processIdentity: ownIdentity() }), true);
  assert.equal(isLive({ ...lead, processIdentity: otherIdentity() }), false);
  assert.equal(isLive({ ...lead, processIdentity: 'another start time' }), true, 'an unknown format is no proof of reuse');
  assert.equal(isLive({ key: 'task-1', pid: process.pid, state: 'working', processIdentity: otherIdentity() }), true);
});

test('a stale cached identity is never proof that a PID was reused, in every judgement', { skip: !ownIdentity() }, async () => {
  const lead = { key: 'lead', pid: process.pid, state: 'idle' as const, processIdentity: otherIdentity() };
  const path = join(temp, 'locks', 'stale-cache.lock');
  mkdirSync(join(temp, 'locks'), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: process.pid, identity: otherIdentity() }));
  makeOld(path);
  await refreshIdentity(process.pid);
  assert.equal(isLive(lead), false, 'a fresh value that differs proves reuse');
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000; // the cached value is now far older than the cache time
  try {
    assert.equal(recentIdentity(process.pid), undefined, 'a stale value is not handed out');
    assert.equal(isLive(lead), true, 'isLive');
    assert.throws(() => locked(path, () => 'never', 0), RegistryLockBusy, 'lockOwnerGone');
    assert.ok(existsSync(path));
    await refreshIdentity(process.pid);
    assert.equal(recentIdentity(process.pid), ownIdentity());
    assert.equal(isLive(lead), false, 'the refreshed value decides again');
    assert.equal(locked(path, () => 'ran', 0), 'ran');
  } finally { Date.now = realNow; }
});

test('the cached identity of a PID that is no longer live is dropped', { skip: !ownIdentity() }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  const pid = child.pid!;
  const gone = new Promise(done => child.on('exit', done));
  assert.ok(recentIdentity(pid), 'a live process has an identity');
  child.kill('SIGKILL');
  await gone;
  assert.equal(pidLive(pid), false);
  assert.equal(recentIdentity(pid), undefined, 'the dead PID does not keep its old identity');
});

const initSignalable = () => { try { process.kill(1, 0); return true; } catch { return false; } };
test('a PID held by another user is not one of ours and does not throw', { skip: process.platform === 'win32' || initSignalable() }, () => {
  // PID 1 is init or launchd, owned by root, so signalling it as a normal user fails with EPERM. Where it can be
  // signalled (root, or a container whose init is ours) there is nothing to check.
  assert.equal(pidLive(1), false);
});

test('the async diff summary matches the synchronous one', async () => {
  const dir = join(temp, 'repo');
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(await diffStatAsync(dir, base), 'clean');
  writeFileSync(join(dir, 'new.txt'), 'x');
  assert.equal(await diffStatAsync(dir, base), await diffStat(dir, base));
  assert.equal(await diffStatAsync(dir, base), '1 untracked');
  await assert.rejects(diffStatAsync(join(temp, 'missing'), base));
});
