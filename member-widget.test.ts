import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Participant, Team } from './registry.ts';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-member-widget-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { widget } = await import('./board.ts');
const { memberLines } = await import('./member-widget.ts');
const { processIdentity } = await import('./main-team.ts');

function checkout(name: string) {
  const cwd = join(temp, name);
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  return cwd;
}
function fixture(id: string, cwd: string, session?: string): Team {
  const team: Team = { id, repo: cwd, worktree: cwd, kind: session ? 'main' : undefined, session,
    icon: '🦁', preset: 'claude', branch: 'main', base: '', baseCommit: '', goal: '', createdAt: Date.now() };
  writeJson(join(teamDir(id), 'team.json'), team);
  writeJson(join(teamDir(id), 'lead.json'), { key: 'lead', role: 'orchestrator', pid: process.pid,
    sessionId: session, processIdentity: processIdentity(process.pid), at: Date.now(), state: 'idle', tokens: 0, sideEffects: false });
  return team;
}
function member(team: Team, key: string, extra: Partial<Participant> = {}) {
  writeJson(join(teamDir(team.id), 'members', `${key}.json`), { key, role: key.replace(/-\d+$/, ''), pid: process.pid,
    sessionId: key, at: Date.now(), state: 'working', tokens: 0, sideEffects: false, ...extra });
}
function pendingRun(team: Team, runId: string, role: string, label: string) {
  const dir = join(teamDir(team.id), 'runs', runId);
  writeJson(join(dir, 'spec.json'), { role, label, createdAt: Date.now() });
  writeJson(join(dir, 'status.json'), { state: 'starting', pid: process.pid, at: Date.now() });
}

// A session whose widget draws into `render`; `panel` says whether the team panel is on screen.
function session(cwd: string, id: string, options: { team?: string } = {}) {
  const events = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  let render: ((width: number) => string[]) | undefined;
  const state = { panel: false, columns: 200, rows: 50 };
  const pi = { on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) { events.set(name, [...(events.get(name) ?? []), fn]); } } as unknown as ExtensionAPI;
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => id },
    ui: {
      setWidget(_key: string, factory?: (tui: unknown) => { render(width: number): string[] }) {
        render = factory?.({ requestRender() {}, terminal: state }).render;
      },
      notify: (message: string) => assert.fail(message),
    } } as unknown as ExtensionContext;
  const refresh = widget(pi, { ...options, panelShown: () => state.panel });
  const emit = (name: string) => { for (const fn of events.get(name) ?? []) fn({}, ctx); };
  emit('session_start');
  return { refresh, state, stop: () => emit('session_shutdown'), lines: (width = 120) => render?.(width) ?? [] };
}

test('a main team with no live member draws only the summary line', t => {
  const cwd = checkout('none');
  const main = fixture('m-none', cwd, 'owner-none');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-none');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  s.refresh();
  assert.equal(s.lines().length, 1);
  member(main, 'scout', { state: 'done' });
  s.refresh();
  assert.equal(s.lines().length, 1);
  assert.match(s.lines()[0], /^teams: /);
});

test('one live member shows its role, label, step and age under the summary', t => {
  const cwd = checkout('one');
  const main = fixture('m-one', cwd, 'owner-one');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-one');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout', { task: 'Read the docs', step: 'bash sleep 30', stepSince: Date.now() - 12_000 });
  s.refresh();
  const lines = s.lines();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^teams: /);
  assert.equal(lines[1], 'members: 1 working');
  assert.match(lines[2], /^ {2}\S scout · Read the docs · bash sleep 30 1[2-9]s$/);
});

test('five live members draw three lines and +2 more, and a pending run counts as starting', t => {
  const cwd = checkout('five');
  const main = fixture('m-five', cwd, 'owner-five');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-five');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  for (const [i, key] of ['scout-1', 'scout-2', 'scout-3', 'scout-4'].entries()) member(main, key, { startedAt: 1000 + i, task: `task ${i}` });
  member(main, 'scout-5', { startedAt: 2000, state: 'waiting' });
  s.refresh();
  const lines = s.lines();
  assert.equal(lines.length, 1 + 1 + 3 + 1);
  assert.equal(lines[1], 'members: 5 working');
  assert.match(lines[2], /scout-1 · task 0 · thinking$/);
  assert.equal(lines[5], '  +2 more');
  pendingRun(main, 'r-abc-0123ab', 'reviewer', 'Check it');
  s.refresh();
  assert.equal(s.lines()[1], 'members: 6 working');
  assert.equal(s.lines().at(-1), '  +3 more');
});

test('the member lines go away while the team panel is on screen and come back after', t => {
  const cwd = checkout('panel');
  const main = fixture('m-panel-w', cwd, 'owner-panel');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-panel');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout', { task: 'Read' });
  s.refresh();
  assert.equal(s.lines().length, 3);
  s.state.panel = true;
  assert.equal(s.lines().length, 1);
  assert.match(s.lines()[0], /^teams: .*waiting on 1/);
  s.state.panel = false;
  assert.equal(s.lines().length, 3);
});

test('another team in the same checkout keeps the one-line summary', t => {
  const cwd = checkout('other');
  const mine = fixture('w-mine', cwd);
  const theirs = fixture('w-theirs', cwd);
  const s = session(cwd, 'lead-session', { team: mine.id });
  t.after(() => s.stop());
  member(theirs, 'scout', { task: 'Not mine' });
  s.refresh();
  assert.equal(s.lines().length, 1);
  assert.match(s.lines()[0], /w-theirs/);
  member(mine, 'builder', { task: 'Mine' });
  s.refresh();
  assert.equal(s.lines().length, 3);
  assert.match(s.lines()[2], /builder · Mine · thinking$/);
});

test('member lines fit narrow terminals and wide Korean labels, and mask secrets', () => {
  const entries = [
    { key: 'scout', state: 'working', task: '한글로 된 아주 긴 작업 라벨입니다 🚀 계속 이어지는 설명', activity: 'bash npm run build', seconds: 75 },
    { key: 'reviewer', state: 'waiting', task: 'curl -H "Authorization: Bearer abc123" https://example.com', activity: 'waiting for mail' },
    { key: 'a-very-long-member-key-that-cannot-fit', state: 'idle', activity: 'idle' },
  ];
  for (const width of [120, 60, 40, 20, 8, 1, 0]) {
    const lines = memberLines(entries, width);
    assert.equal(lines.length, 4);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
  }
  const wide = memberLines(entries, 40);
  // The step and its age survive; the label gives way.
  assert.match(wide[1], /scout · .*… · bash npm run build 1m 15s$|scout · bash npm run build 1m 15s$/);
  assert.ok(!memberLines(entries, 120).join('\n').includes('abc123'));
  assert.deepEqual(memberLines([], 40), []);
});
