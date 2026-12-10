import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-lifecycle-')));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { getTeam, processIdentity, root, teamDir, writeJson } = await import('./registry.ts');
const { closeTeam, findSummary, start } = await import('./lifecycle.ts');

const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function repository(name: string) {
  const repo = join(temp, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  return repo;
}
function withPath(t: TestContext, dir: string, env: Record<string, string | undefined> = {}) {
  for (const [key, value] of Object.entries({ PATH: `${dir}:${process.env.PATH}`, ...env })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}
function script(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
const worktrees = (repo: string) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree '));

test('a team summary shown as a message carries no terminal control characters', () => {
  const dir = teamDir('summary-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'summary.md'), '# Done\x1b[2J\n\x07ok\ttab\r\nnext\n');
  assert.equal(findSummary('summary-team'), '# Done\uFFFD[2J\n\uFFFDok\ttab\nnext\n', 'a CRLF line end becomes a plain line feed');
  assert.equal(findSummary('no-such-summary'), undefined);
});

test('a failed Herdr worktree creation leaves no worktree, branch or team record behind', t => {
  const repo = repository('herdr-fail');
  const bin = join(temp, 'bin-herdr');
  mkdirSync(bin);
  // `worktree create` makes the worktree and then fails, as when Herdr dies after Git finished.
  script(join(bin, 'herdr'), `
if [ "$1 $2" = "workspace list" ]; then echo '{"result":{"workspaces":[]}}'; exit 0; fi
if [ "$1 $2" = "worktree create" ]; then
  while [ $# -gt 0 ]; do case "$1" in --branch) b=$2;; --base) c=$2;; --path) p=$2;; esac; shift; done
  ${realGit} worktree add -q -b "$b" "$p" "$c"
  echo '{"error":{"message":"herdr crashed after creating the worktree"}}'; exit 1
fi
echo '{"result":{}}'`);
  withPath(t, bin, { HERDR_PANE_ID: 'test-pane' });
  assert.throws(() => start(repo, { preset: 'claude', name: 'orphan-check', goal: 'goal' }), /herdr crashed/);
  assert.deepEqual(worktrees(repo), [`worktree ${repo}`]);
  assert.equal(git(repo, 'branch', '--list', 'pi-team/*'), '');
  assert.equal(existsSync(teamDir('orphan-check')), false);
  assert.equal(existsSync(join(temp, 'worktrees', 'herdr-fail', 'team-orphan-check')), false);
});

test('failed team creation cannot roll back a member worktree with the same slug', async t => {
  const { gitFixture } = await import('./tests/git-fixture.ts');
  const { createRunWorktree } = await import('./runtime/native/worktree.ts');
  const { repo, git } = gitFixture(t);
  const member = await createRunWorktree(repo, 'team-guard');
  writeFileSync(join(member.path, 'untracked'), 'must remain');
  const bin = join(temp, 'bin-member-guard');
  mkdirSync(bin);
  const teamCheckout = join(member.path, '..', '..', 'team-guard');
  const used = join(bin, 'used-path');
  script(join(bin, 'herdr'), `
if [ "$1 $2" = "workspace list" ]; then echo '{"result":{"workspaces":[]}}'; exit 0; fi
if [ "$1 $2" = "worktree create" ]; then
  while [ $# -gt 0 ]; do case "$1" in --branch) b=$2;; --base) c=$2;; --path) p=$2;; esac; shift; done
  printf '%s' "$p" > "${used}"
  ${realGit} worktree add -q -b "$b" "$p" "$c"
  echo '{"error":{"message":"herdr failed after checkout"}}'; exit 1
fi
echo '{"result":{}}'`);
  withPath(t, bin, { HERDR_PANE_ID: 'test-pane' });
  assert.throws(() => start(repo, { preset: 'claude', name: 'guard', goal: 'goal' }), /herdr failed after checkout/);
  assert.equal(readFileSync(used, 'utf8'), teamCheckout);
  assert.notEqual(member.path, teamCheckout);
  assert.equal(existsSync(teamCheckout), false);
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes(`worktree ${member.path}`));
  assert.equal(git(repo, 'branch', '--list', 'team-guard').trim().replace(/^\+ /, ''), 'team-guard');
  assert.equal(readFileSync(join(member.path, 'untracked'), 'utf8'), 'must remain');
});

test('a failed creation keeps a branch that moved on from the base commit', t => {
  const repo = repository('herdr-fail-moved');
  const bin = join(temp, 'bin-herdr-moved');
  mkdirSync(bin);
  script(join(bin, 'herdr'), `
if [ "$1 $2" = "workspace list" ]; then echo '{"result":{"workspaces":[]}}'; exit 0; fi
if [ "$1 $2" = "worktree create" ]; then
  while [ $# -gt 0 ]; do case "$1" in --branch) b=$2;; --base) c=$2;; --path) p=$2;; esac; shift; done
  ${realGit} worktree add -q -b "$b" "$p" "$c"
  ${realGit} -C "$p" -c user.name=t -c user.email=t@t commit -q --allow-empty -m work
  echo '{"error":{"message":"late failure"}}'; exit 1
fi
echo '{"result":{}}'`);
  withPath(t, bin, { HERDR_PANE_ID: 'test-pane' });
  assert.throws(() => start(repo, { preset: 'claude', name: 'moved-branch', goal: 'goal' }), /late failure/);
  assert.deepEqual(worktrees(repo), [`worktree ${repo}`]);
  assert.match(git(repo, 'branch', '--list', 'pi-team/*'), /pi-team\/moved-branch/);
});

test('closing a team does not hold the participants lock while Git runs, and archives the team', t => {
  const repo = repository('close');
  const created = start(repo, { preset: 'claude', name: 'close-me', goal: 'goal' });
  assert.match(created, /Created close-me/);
  const log = join(temp, 'git-calls.log');
  const lock = join(root, '.participants-close-me.lock');
  const bin = join(temp, 'bin-git');
  mkdirSync(bin);
  script(join(bin, 'git'), `if [ -e "${lock}" ]; then echo "held $*" >> "${log}"; else echo "free $*" >> "${log}"; fi\nexec ${realGit} "$@"`);
  withPath(t, bin);
  const message = closeTeam('close-me', false, false);
  assert.match(message, /Closed close-me/);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.some(c => c.startsWith('free worktree remove')), calls.join('\n'));
  assert.deepEqual(calls.filter(c => c.startsWith('held')), []);
  assert.equal(getTeam('close-me'), undefined);
  assert.ok(existsSync(join(root, 'archive', 'close-me', 'team.json')));
  assert.deepEqual(worktrees(repo), [`worktree ${repo}`]);
});

test('closing a team records mail whose sender died before its ledger entry as undelivered', () => {
  const repo = repository('close-mail');
  start(repo, { preset: 'claude', name: 'close-mail', goal: 'goal' });
  const recorded = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const unrecorded = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const inbox = join(teamDir('close-mail'), 'inbox', 'coder-1');
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(teamDir('close-mail'), 'inbox', '.DS_Store'), 'not a receiver');
  mkdirSync(join(teamDir('close-mail'), 'inbox', 'Not A Key'), { recursive: true });
  const message = (id: string) => ({ v: 1, id, team: 'close-mail', from: 'lead@close-mail', to: 'coder-1@close-mail', body: `body ${id}`, hops: 0, sentAt: Date.now() });
  for (const id of [recorded, unrecorded]) writeJson(join(inbox, `${id}.json`), message(id));
  // Only the first has a ledger entry: the sender of the second died between the two writes.
  const { body, ...entry } = { ...message(recorded), event: 'sent', at: Date.now() };
  writeFileSync(join(teamDir('close-mail'), 'ledger.jsonl'), `${JSON.stringify({ ...entry, body })}\n`);
  closeTeam('close-mail', false, false);
  const events = readFileSync(join(root, 'archive', 'close-mail', 'ledger.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  for (const id of [recorded, unrecorded]) {
    assert.deepEqual(events.filter(e => e.id === id).map(e => e.event), ['sent', 'undelivered'], id);
  }
  assert.equal(events.find(e => e.id === unrecorded && e.event === 'sent').body, `body ${unrecorded}`);
});

test('a run whose pid now belongs to another process does not block closing the team', () => {
  const repo = repository('ghost-run');
  start(repo, { preset: 'claude', name: 'ghost-run', goal: 'goal' });
  const run = join(teamDir('ghost-run'), 'runs', 'r-abcdefgh-000001');
  mkdirSync(run, { recursive: true });
  const record = (identity?: string) => writeJson(join(run, 'status.json'), { v: 1, state: 'running', pid: process.pid, at: Date.now(), ...(identity ? { identity } : {}) });
  record();
  assert.throws(() => closeTeam('ghost-run', false, false), /still live: r-abcdefgh-000001\./);
  const real = processIdentity(process.pid)!;
  assert.ok(real);
  record(real.replace(/.$/, c => c === '0' ? '1' : '0'));
  assert.match(closeTeam('ghost-run', false, false), /Closed ghost-run/);
});

test('a team whose worktree removal fails is restored, and a live member blocks closing', t => {
  const repo = repository('close-fail');
  start(repo, { preset: 'claude', name: 'stay-open', goal: 'goal' });
  const bin = join(temp, 'bin-git-fail');
  mkdirSync(bin);
  script(join(bin, 'git'), `case "$1 $2" in "worktree remove") echo "cannot remove" >&2; exit 1;; esac\nexec ${realGit} "$@"`);
  withPath(t, bin);
  assert.throws(() => closeTeam('stay-open', false, false), /cannot remove/);
  assert.ok(getTeam('stay-open'), 'the team record is back');
  assert.equal(existsSync(join(root, 'archive', 'stay-open')), false);
  writeJson(join(teamDir('stay-open'), 'members', 'task-1.json'), { key: 'task-1', role: 'task', pid: process.pid, sessionId: 's', at: Date.now(), state: 'working', tokens: 0, sideEffects: false });
  assert.throws(() => closeTeam('stay-open', false, false), /still live/);
  assert.ok(getTeam('stay-open'));
});

test('a failed restore after a failed worktree removal keeps the original error and says where the team is', t => {
  const repo = repository('close-restore-fail');
  start(repo, { preset: 'claude', name: 'stuck-closed', goal: 'goal' });
  const bin = join(temp, 'bin-git-restore');
  mkdirSync(bin);
  const mailLock = join(root, '.mail.lock');
  // While the worktree removal fails, another live process (this one) takes the mail lock the restore needs.
  script(join(bin, 'git'), `case "$1 $2" in "worktree remove") echo '{"pid":${process.pid}}' > "${mailLock}"; echo "cannot remove" >&2; exit 1;; esac\nexec ${realGit} "$@"`);
  withPath(t, bin);
  t.after(() => rmSync(mailLock, { force: true }));
  assert.throws(() => closeTeam('stuck-closed', false, false), (error: Error) => {
    assert.match(error.message, /cannot remove/);
    assert.match(error.message, /could not be put back.*Registry lock busy/s);
    assert.ok(error.message.includes(join(root, 'archive', 'stuck-closed')));
    assert.match(String((error.cause as Error)?.message), /cannot remove/);
    return true;
  });
  assert.ok(existsSync(join(root, 'archive', 'stuck-closed', 'team.json')), 'the archive is intact');
});
