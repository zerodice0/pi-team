import './test-isolation.ts';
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
const { delegate, readTargets } = await import('./aliases.ts');
const { readPresets } = await import('./presets.ts');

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

test('Gemini start and new delegates refuse unavailable agy before creating a worktree', t => {
  const repo = repository('agy-refusals');
  const aliasesPath = join(root, 'aliases.json');
  writeJson(aliasesPath, { studio: { preset: 'gemini', names: ['Studio'], description: 'Gemini implementation' } });
  const targets = readTargets(repo, readPresets(repo));
  const params = { preset: 'gemini', name: 'agy-start', goal: 'Implement' };
  t.after(() => rmSync(aliasesPath, { force: true }));
  const bridge = () => 'agy is unavailable: bridge rejected hello';
  // The optional agy role is never listed: a bridge refusal names only the roles the preset cannot run without.
  const needed = { gemini: 'task, frontend-dev, mobile-dev, game-dev, cloud-dev', 'mix-gemini': 'task' };
  for (const [preset, roles] of Object.entries(needed)) {
    const reason = (e: unknown) => e instanceof Error && e.message.includes(`Preset ${preset} runs ${roles} through Antigravity CLI (agy): agy is unavailable: bridge rejected hello.`);
    assert.throws(() => start(repo, { ...params, preset, agy: bridge }), reason);
    assert.throws(() => delegate(repo, targets, preset, 'Implement', false, {}, undefined, bridge), reason);
  }
  assert.throws(() => delegate(repo, targets, 'studio', 'Implement', false, {}, undefined, bridge), /bridge rejected hello/);
  assert.deepEqual(worktrees(repo), [`worktree ${repo}`]);
  assert.equal(git(repo, 'branch', '--list', 'pi-team/*'), '');
  assert.match(start(repo, params), /Created agy-start/);
  assert.match(delegate(repo, targets, 'studio', 'Initial task'), /Created studio/);
  assert.match(delegate(repo, targets, 'studio', 'Follow-up task', false, {}, undefined, bridge), /Task sent to existing team studio/);
  assert.match(start(repo, { ...params, preset: 'mix-gemini', name: 'mix-gemini-start', agy: () => undefined }), /Created mix-gemini-start/);
  assert.equal(getTeam('mix-gemini-start')?.preset, 'mix-gemini');
  // A preset whose only ACP role is the optional agy still starts without the bridge; agy is just hidden.
  const hostPresets = join(root, 'presets.json');
  t.after(() => rmSync(hostPresets, { force: true }));
  writeJson(hostPresets, { version: 2, presets: { 'mix-image': {
    extends: 'mix', description: 'mix with only the optional agy role.',
    roles: { agy: { description: 'Image generation with agy.', runtime: 'acp:agy' } } } } });
  assert.equal(readPresets(repo)['mix-image'].agy.runtime, 'acp:agy');
  assert.match(start(repo, { ...params, preset: 'mix-image', name: 'agy-optional', agy: bridge }), /Created agy-optional/);
  closeTeam('agy-optional', false, true);
  closeTeam('mix-gemini-start', false, true);
  closeTeam('studio', false, true);
  closeTeam('agy-start', false, true);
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

const { closePlan } = await import('./lifecycle.ts');
const { closeFacts, closeHint, goneTeams } = await import('./team-closure.ts');
const { writeTeam } = await import('./registry.ts');
function worktreeTeam(id: string) {
  const repo = repository(id);
  start(repo, { preset: 'claude', name: id, goal: 'finish the team goal' });
  return getTeam(id)!;
}
const commit = (cwd: string) => git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'work');
const archiveFor = (id: string) => join(root, 'archive', id);

test('incident: git removes a merged worktree and branch, then pi-team lists and archives the team', () => {
  const team = worktreeTeam('external-cleanup');
  const { repo, worktree, branch, id } = team;
  commit(worktree);
  git(repo, 'merge', '--ff-only', branch);
  git(repo, 'worktree', 'remove', '--force', worktree);
  git(repo, 'branch', '-d', branch);
  const remaining = join(teamDir(id), 'artifacts', 'evidence.txt');
  mkdirSync(join(teamDir(id), 'artifacts'));
  writeFileSync(remaining, 'evidence');
  assert.deepEqual(goneTeams([team]).map(entry => entry.team.id), [id]);
  assert.equal(closeHint(team)?.kind, 'gone');
  assert.match(closePlan(id), /already removed outside pi-team[^]*already deleted[^]*Nothing is left to remove in Git/);
  assert.match(closeTeam(id, false, false), /already removed outside pi-team[^]*Skipped Git worktree removal[^]*skipped branch deletion/);
  assert.equal(getTeam(id), undefined);
  assert.ok(existsSync(join(archiveFor(id), 'team.json')));
  assert.equal(readFileSync(join(archiveFor(id), 'artifacts', 'evidence.txt'), 'utf8'), 'evidence');
});

test('a missing directory drops only the stale worktree registration and deletes its merged branch', () => {
  const { id, repo, worktree, branch } = worktreeTeam('stale-checkout');
  const other = join(temp, 'other-checkout');
  git(repo, 'worktree', 'add', '-q', '--detach', other);
  rmSync(worktree, { force: true, recursive: true });
  assert.match(closePlan(id), /Drops the stale Git worktree registration/);
  assert.match(closeTeam(id, false, false), /Dropped the stale Git worktree registration[^]*Deleted merged branch/);
  assert.deepEqual(worktrees(repo), [`worktree ${repo}`, `worktree ${other}`]);
  assert.equal(git(repo, 'branch', '--list', branch), '');
});

test('gone worktrees retain unmerged branches without unmerged confirmation', () => {
  const { id, repo, worktree, branch } = worktreeTeam('gone-unmerged');
  commit(worktree);
  git(repo, 'worktree', 'remove', worktree);
  assert.match(closePlan(id), /NOT merged[^]*Retains the branch/);
  assert.match(closeTeam(id, false, false), /Unmerged branch retained/);
  assert.equal(git(repo, 'branch', '--list', branch), branch);
});

test('an existing worktree with a renamed branch is display only and retains the close checks', () => {
  const team = worktreeTeam('renamed-branch');
  git(team.worktree, 'branch', '-m', 'new-name');
  assert.equal(closeHint(team)?.kind, 'branch-missing');
  assert.equal(goneTeams([team]).length, 0);
  assert.throws(() => closeTeam(team.id, false, false), /Branch .* no longer exists.*--keep-worktree/);
  assert.match(closeTeam(team.id, false, false, true), /Kept the worktree/);
  assert.equal(git(team.worktree, 'branch', '--show-current'), 'new-name');
});

test('a moved checkout is neither a display nor bulk-close candidate and is not archived explicitly', () => {
  const team = worktreeTeam('moved-checkout');
  const moved = join(temp, 'moved into this path');
  git(team.repo, 'worktree', 'move', team.worktree, moved);
  assert.equal(closeHint(team), undefined);
  assert.equal(goneTeams([team]).length, 0);
  assert.throws(() => closeTeam(team.id, false, true), /checked out at.*moved into this path/);
  assert.ok(getTeam(team.id));
  assert.equal(git(moved, 'branch', '--show-current'), team.branch);
});

test('missing base gives a deliberate refusal, not a raw Git error', () => {
  const repo = repository('missing-base');
  git(repo, 'branch', 'old-base');
  start(repo, { preset: 'claude', name: 'no-base', base: 'old-base', goal: 'goal' });
  git(repo, 'branch', '-d', 'old-base');
  assert.match(closePlan('no-base'), /merge state unknown; base refs\/heads\/old-base no longer exists/);
  assert.throws(() => closeTeam('no-base', false, false), /Base refs\/heads\/old-base no longer exists/);
  assert.match(closeTeam('no-base', false, true), /Branch retained/);
});

test('Git failures are unknown and do not qualify for bulk close', t => {
  const team = worktreeTeam('close-unknown');
  git(team.repo, 'worktree', 'remove', team.worktree);
  const bin = join(temp, 'bin-close-unknown');
  mkdirSync(bin);
  const wrapper = join(bin, 'git');
  withPath(t, bin);
  for (const command of ['rev-parse', 'worktree']) {
    script(wrapper, `if [ "$1" = ${command} ]; then exit 128; fi\nexec ${realGit} "$@"`);
    assert.equal(closeFacts(team).gone, false);
    assert.deepEqual(goneTeams([team]), []);
    assert.throws(() => closeTeam(team.id, false, true), /Git could not verify/);
    assert.ok(getTeam(team.id));
  }
});

test('a new team, an active merged team and a main team are not signalled as finished', () => {
  const team = worktreeTeam('merged-hints');
  const now = Date.now();
  assert.equal(closeHint(team, now), undefined);
  commit(team.worktree);
  git(team.repo, 'merge', '--ff-only', team.branch);
  writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', state: 'working', pid: process.pid });
  assert.equal(closeHint(team, now + 31_000), undefined);
  rmSync(join(teamDir(team.id), 'lead.json'));
  assert.equal(closeHint(team, now + 31_001)?.kind, 'merged-idle');
  assert.equal(closeHint({ ...team, kind: 'main' }), undefined);
  assert.deepEqual(goneTeams([team]), []);
});

test('gone teams still need explicit approval while a lead is live', () => {
  const team = worktreeTeam('gone-live-lead');
  git(team.repo, 'worktree', 'remove', team.worktree);
  writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', state: 'idle', pid: process.pid });
  assert.throws(() => closeTeam(team.id, false, false), /lead is still live or starting/);
  assert.match(closeTeam(team.id, true, false), /Closed gone-live-lead/);
});

test('intact Herdr worktrees use Herdr removal after lead confirmation', async t => {
  for (const mode of ['present', 'workspace-missing']) await t.test(mode, t => {
    const team = worktreeTeam(`intact-${mode}`);
    const id = `w-${mode}`;
    writeTeam({ ...team, workspace: id, pane: `${id}:p1` });
    writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', state: 'working', pid: process.pid });
    const bin = join(temp, `bin-intact-${mode}`);
    mkdirSync(bin);
    const calls = join(bin, 'calls');
    const remove = mode === 'present'
      ? `${realGit} worktree remove '${team.worktree}' && echo '{"result":{}}'`
      : `echo '{"error":{"code":"workspace_not_found"}}' >&2; exit 1`;
    script(join(bin, 'herdr'), `echo "$*" >> '${calls}'
[ "$*" = 'worktree remove --workspace ${id}' ] || exit 1
${remove}`);
    withPath(t, bin);
    assert.match(closePlan(team.id), /Lead: live/);
    assert.throws(() => closeTeam(team.id, false, false), /lead is still live or starting/);
    assert.ok(!existsSync(calls));
    assert.match(closeTeam(team.id, true, false), /Closed intact-/);
    assert.equal(readFileSync(calls, 'utf8').trim(), `worktree remove --workspace ${id}`);
    assert.ok(!existsSync(team.worktree));
    assert.ok(existsSync(join(archiveFor(team.id), 'team.json')));
  });
});

test('Herdr closes only the verified gone-team workspace, including with keep-worktree', async t => {
  for (const mode of ['idle', 'deleted', 'literal-deleted', 'keep', 'missing', 'vanished', 'other-path', 'label', 'own', 'busy', 'shell-and-command', 'other-cwd', 'extra-pane']) {
    await t.test(mode, t => {
      const team = worktreeTeam(`herdr-${mode}`);
      git(team.repo, 'worktree', 'remove', team.worktree);
      const id = `w-${mode}`, pane = `${id}:p1`;
      writeTeam({ ...team, workspace: id, pane, createdAt: 1 });
      const bin = join(temp, `bin-${mode}`);
      mkdirSync(bin);
      const calls = join(bin, 'calls');
      const worktree = mode === 'label' ? undefined : { is_linked_worktree: true, checkout_path: mode === 'other-path' ? team.repo : team.worktree, repo_key: join(team.repo, '.git') };
      const workspace = { workspace_id: id, label: 'other workspace', worktree, tab_count: 1, pane_count: mode === 'extra-pane' ? 2 : 1 };
      const output = (result: unknown) => `printf '%s\\n' '${JSON.stringify({ result })}'`;
      const notFound = `echo '{"error":{"code":"workspace_not_found"}}' >&2; exit 1`;
      const cwd = mode === 'other-cwd' ? team.repo : ['deleted', 'literal-deleted'].includes(mode) ? `${team.worktree} (deleted)` : team.worktree;
      if (mode === 'literal-deleted') mkdirSync(cwd);
      script(join(bin, 'herdr'), `echo "$*" >> '${calls}'
case "$1 $2" in
  'workspace get') ${mode === 'missing' ? notFound : output({ workspace })};;
  'pane list') ${output({ panes: [{ pane_id: pane, cwd, foreground_cwd: cwd }] })};;
  'pane process-info') ${output({ process_info: { shell_pid: 100, foreground_process_group_id: mode === 'busy' ? 101 : 100, foreground_processes: ['busy', 'shell-and-command'].includes(mode) ? [{ pid: 101, name: 'other-pi' }] : [{ pid: 100, name: 'shell' }] } })};;
  'workspace close') ${mode === 'vanished' ? notFound : output({})};;
  *) exit 1;;
esac`);
      withPath(t, bin, { HERDR_WORKSPACE_ID: mode === 'own' ? id : undefined });
      const note = closeTeam(team.id, false, false, mode === 'keep');
      const commands = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
      const closes = ['idle', 'deleted', 'keep', 'vanished'].includes(mode);
      assert.equal(commands.includes(`workspace close ${id}`), closes, note);
      const detail = { idle: /Closed Herdr workspace/, deleted: /Closed Herdr workspace/, 'literal-deleted': /different directory/,
        keep: /Skipped Git cleanup[^]*Closed Herdr workspace/,
        missing: /already closed/, vanished: /already closed/, 'other-path': /different checkout/, label: /identity could not be verified/,
        own: /this session’s workspace/, busy: /running other-pi/, 'shell-and-command': /running other-pi/, 'other-cwd': /different directory/, 'extra-pane': /2 panes/ }[mode]!;
      assert.match(note, detail);
      assert.ok(existsSync(join(archiveFor(team.id), 'team.json')));
      assert.equal(!!git(team.repo, 'branch', '--list', team.branch), mode === 'keep');
    });
  }
});
