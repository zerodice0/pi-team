import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { Team } from './registry.ts';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-icons-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { defaultIcons, getTeam, pickTeamIcon, root, teamDir, teamIcon, teamIconReservationPath, writeJson, writeTeam } = await import('./registry.ts');
const { mainRecord, mainTeamId, saveMainTeam, writeMainState } = await import('./main-team.ts');
const { writeLoadedRoleSkills } = await import('./role-skill-tool.ts');
assert.equal(root, join(temp, 'agent', 'teams'));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const first = (id: string, count: number = defaultIcons.length) => createHash('sha256').update(id).digest()[0] % count;
function findName(prefix: string, matches: (name: string) => boolean) {
  for (let i = 0; i < 10000; i++) {
    const name = `${prefix}-${i}`;
    if (matches(name)) return name;
  }
  throw new Error(`No matching ID for ${prefix}`);
}
const worktreeRecord = (id: string, icon: string): Team => ({
  id, icon, repo: join(temp, 'another-repo'), worktree: join(temp, 'another-worktree'), preset: 'claude',
  branch: `pi-team/${id}`, base: 'HEAD', baseCommit: '', goal: '', createdAt: Date.now(),
});

test('the 62 default animals are distinct and each occupies two pi-tui columns', () => {
  assert.equal(defaultIcons.length, 62);
  assert.equal(new Set(defaultIcons).size, 62);
  for (const icon of defaultIcons) assert.equal(visibleWidth(icon), 2, icon);
});

test('icon selection is stable for an ID and used set, and reuses the hash pick only when full', () => {
  const id = 'stable';
  const index = first(id);
  const next = (index + 1) % defaultIcons.length;
  const last = (index + defaultIcons.length - 1) % defaultIcons.length;
  const used = new Set<string>([defaultIcons[index], defaultIcons[(index + 2) % defaultIcons.length]]);
  assert.equal(pickTeamIcon(id, used), defaultIcons[next]);
  assert.equal(pickTeamIcon(id, new Set([...used].reverse())), defaultIcons[next]);
  assert.equal(pickTeamIcon(id, new Set(defaultIcons.filter((_, i) => i !== last))), defaultIcons[last]);
  assert.equal(pickTeamIcon(id, new Set(defaultIcons)), defaultIcons[index]);
});

test('a new main team skips retained worktree and iconless main records, even with no running members', () => {
  const session = findName('new-main', name => first(mainTeamId(name)) < 14);
  const team = mainRecord(session, temp, 'claude');
  const index = first(team.id);
  writeTeam(worktreeRecord('finished-work', defaultIcons[index]));
  const legacy = mainRecord(findName('stopped-main', name => first(mainTeamId(name), 16) === index + 1), temp, 'claude');
  writeJson(join(teamDir(legacy.id), 'team.json'), legacy);
  const archived = worktreeRecord('archived-work', defaultIcons[index + 2]);
  writeJson(join(root, 'archive', archived.id, 'team.json'), archived);

  saveMainTeam(team);
  assert.equal(getTeam(team.id)?.icon, defaultIcons[index + 2]);
  assert.equal(getTeam(legacy.id)?.icon, undefined);
  rmSync(teamDir('finished-work'), { recursive: true });
  saveMainTeam(team);
  assert.equal(getTeam(team.id)?.icon, defaultIcons[index + 2], 'a saved choice is not reassigned');
});

test('legacy main teams retain their displayed icon on activation, state, and role writes', () => {
  const legacyIcons = [...'🦊🐙🦉🐝🦀🐳🦄🐢🦜🐧🦋🐬🦔🐞🦁🐼'];
  for (const mode of ['activation', 'state', 'roles']) {
    const session = findName(`legacy-${mode}`, name => first(mainTeamId(name)) >= legacyIcons.length);
    const team = mainRecord(session, temp, 'claude');
    const old = legacyIcons[first(team.id, 16)];
    writeTeam(worktreeRecord(`duplicate-${mode}`, old));
    writeJson(join(teamDir(team.id), 'team.json'), team);
    assert.equal(teamIcon(getTeam(team.id)!), old);
    assert.equal(getTeam(team.id)?.icon, undefined);

    const claim = { pid: process.pid, startedAt: Date.now(), sessionId: session };
    writeJson(join(teamDir(team.id), 'lead.json'), claim);
    if (mode === 'activation') saveMainTeam(team);
    if (mode === 'state') assert.equal(writeMainState(team.id, claim, { phase: 'done' }), true);
    if (mode === 'roles') assert.equal(writeLoadedRoleSkills(team.id, claim, ['task']), true);
    assert.equal(getTeam(team.id)?.icon, old, mode);
  }
});

test('overlapping worktree and main creation with the same hash pick reserves different icons', async () => {
  const repo = join(temp, 'repo');
  const hooks = join(temp, 'hooks');
  const ready = join(temp, 'ready');
  const release = join(temp, 'release');
  mkdirSync(repo);
  mkdirSync(hooks);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('config', 'core.hooksPath', hooks);
  git('-c', 'user.name=Icon Test', '-c', 'user.email=icons@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Base');
  // Pause the real worktree creation after the icon is reserved, but before team.json is published.
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\n: > "$ICON_TEST_READY"\ni=0\nwhile [ ! -f "$ICON_TEST_RELEASE" ]; do\n  [ "$i" -lt 500 ] || exit 1\n  i=$((i + 1))\n  sleep 0.02\ndone\n', { mode: 0o700 });
  const conflictingMain = mainRecord('worktree-session', temp, 'claude');
  const id = conflictingMain.id;
  const index = first(id);
  const session = findName('concurrent-main', name => first(mainTeamId(name)) === index);
  const main = mainRecord(session, temp, 'claude');
  const work = promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    const { start } = await import(${JSON.stringify(new URL('./lifecycle.ts', import.meta.url).href)});
    start(process.argv[1], { preset: 'claude', name: process.argv[2], goal: 'Allocate an icon.' });
  `, repo, id], { env: { ...process.env, HERDR_PANE_ID: '', ICON_TEST_READY: ready, ICON_TEST_RELEASE: release } });
  try {
    const deadline = Date.now() + 8000;
    await Promise.race([work.then(() => assert.fail('Worktree creation finished before the hook paused it')), (async () => {
      while (!existsSync(ready)) {
        assert.ok(Date.now() < deadline, 'worktree creation reached the checkout hook');
        await setTimeout(10);
      }
    })()]);
    assert.equal(getTeam(id), undefined);
    assert.throws(() => saveMainTeam(conflictingMain), /already in use/);
    saveMainTeam(main);
    assert.equal(getTeam(main.id)?.icon, defaultIcons[(index + 1) % defaultIcons.length]);
  } finally {
    writeFileSync(release, '');
    await work;
  }
  assert.equal(getTeam(id)?.icon, defaultIcons[index]);
  assert.equal(existsSync(teamIconReservationPath(id)), false);
});
