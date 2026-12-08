import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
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
const { status, widget } = await import('./board.ts');
const { teamPanel } = await import('./panel.ts');
const { memberEntries, memberLines } = await import('./member-widget.ts');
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
function session(cwd: string, id: string, options: { team?: string; panelShown?: (columns: number, rows: number) => boolean } = {}) {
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
  const refresh = widget(pi, { team: options.team, panelShown: options.panelShown ?? (() => state.panel) });
  const emit = (name: string) => { for (const fn of events.get(name) ?? []) fn({}, ctx); };
  emit('session_start');
  return { refresh, state, stop: () => emit('session_shutdown'), lines: (width = 120) => render?.(width) ?? [] };
}
const plain = (line: string) => stripVTControlCharacters(line);
// Columns of every cell border on a line, counted in terminal columns (wide characters take two).
const borders = (line: string) => {
  const found: number[] = [];
  let col = 0;
  for (const ch of plain(line)) { if (ch === '│') found.push(col); col += visibleWidth(ch); }
  return found;
};
const clean = (s: ReturnType<typeof session>) => s.lines().slice(1);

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

test('one live member is a single board row: counts, key, label, step and age', t => {
  const cwd = checkout('one');
  const main = fixture('m-one', cwd, 'owner-one');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-one');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout', { task: 'Read docs', step: 'bash sleep 30', stepSince: Date.now() - 12_000 });
  s.refresh();
  const lines = s.lines();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^teams: /);
  assert.match(plain(lines[1]), /^1 working │ \S scout Read docs · bash sleep 30 1[2-9]s$/);
});

test('five live members fill two aligned rows, and a ninth cell turns into +N more', t => {
  const cwd = checkout('five');
  const main = fixture('m-five', cwd, 'owner-five');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-five');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  for (const [i, key] of ['scout-1', 'scout-2', 'scout-3', 'scout-4'].entries()) member(main, key, { startedAt: 1000 + i, task: `task ${i}` });
  member(main, 'scout-5', { startedAt: 2000, state: 'waiting' });
  s.refresh();
  const rows = clean(s);
  assert.equal(rows.length, 2);
  assert.match(plain(rows[0]), /^4▶ 1◆ │ /);
  assert.match(plain(rows[0]), /scout-1 task 0 · thinking/);
  // At work first: the waiting member comes last.
  assert.match(plain(rows[1]), /◆ scout-5/);
  assert.deepEqual(borders(rows[1]), borders(rows[0]).slice(0, borders(rows[1]).length));
  for (const key of ['scout-6', 'scout-7', 'scout-8', 'scout-9']) member(main, key, { startedAt: 3000, task: 'more' });
  pendingRun(main, 'r-abc-0123ab', 'reviewer', 'Check it');
  s.refresh();
  const full = clean(s);
  assert.equal(full.length, 2);
  assert.match(plain(full[0]), /^9▶ 1◆ │ /);
  assert.match(plain(full.join('\n')), /\+\d+ more$/);
});

test('a short terminal gets one row, and the shown count changes with it', t => {
  const cwd = checkout('short');
  const main = fixture('m-short', cwd, 'owner-short');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-short');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  for (let i = 0; i < 5; i++) member(main, `scout-${i + 1}`, { startedAt: 1000 + i });
  s.refresh();
  assert.equal(clean(s).length, 2);
  s.state.rows = 24;
  const rows = clean(s);
  assert.equal(rows.length, 1);
  assert.match(plain(rows[0]), /\+\d+ more$/);
  assert.ok(visibleWidth(rows[0]) <= 119);
});

test('counts split working from waiting, and starting runs count as working', () => {
  const entry = (state: string) => ({ key: state, state, activity: state });
  const head = (...states: string[]) => plain(memberLines(states.map(entry), 200)[0]).split(' │ ')[0].trim();
  assert.equal(head('working', 'waiting', 'idle'), '1 working · 2 waiting');
  assert.equal(head('waiting', 'idle'), '2 waiting');
  assert.equal(head('working', 'starting'), '2 working');
  assert.equal(plain(memberLines([entry('working'), entry('waiting')], 50)[0]).split(' │ ')[0].trim(), '1▶ 1◆');
});

test('a member whose test progress is on screen shows its clock once', t => {
  const cwd = checkout('progress');
  const main = fixture('m-progress', cwd, 'owner-progress');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-progress');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  const now = Date.now();
  member(main, 'task', { step: 'bash pytest', stepSince: now - 34_000,
    progress: { runner: 'pytest', done: 3, failed: 0, total: 10, startedAt: now - 34_000, updatedAt: now } });
  s.refresh();
  const row = plain(clean(s)[0]);
  assert.match(row, /pytest 3\/10 \(30%\)/);
  assert.doesNotMatch(row, /\d+s\s*$/);
  // Its own clock stands in for the step age, as in the panel.
  assert.equal(memberEntries(status(main))[0].seconds, undefined);
  assert.match(memberEntries(status(main))[0].activity, /0:3\d$/);
});

test('the board goes away while the team panel is on screen and comes back after', t => {
  const cwd = checkout('panel');
  const main = fixture('m-panel-w', cwd, 'owner-panel');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-panel');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout', { task: 'Read' });
  s.refresh();
  assert.equal(s.lines().length, 2);
  s.state.panel = true;
  assert.equal(s.lines().length, 1);
  assert.match(s.lines()[0], /^teams: .*waiting on 1/);
  s.state.panel = false;
  assert.equal(s.lines().length, 2);
});

test('the real team panel decides: on screen only when it is on and the terminal is big enough', async t => {
  const cwd = checkout('real-panel');
  const main = fixture('m-real', cwd, 'owner-real');
  setMainDisplaySession(main.session);
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  const pi = { on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    registerShortcut() {} } as unknown as ExtensionAPI;
  const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => 'owner-real' },
    ui: { custom: () => new Promise(() => {}), setWidget() {}, notify: (m: string) => assert.fail(m) } } as unknown as ExtensionContext;
  const panel = teamPanel(pi, undefined);
  t.after(() => { setMainDisplaySession(undefined); for (const fn of handlers.get('session_shutdown') ?? []) fn({}, ctx); });
  assert.equal(panel.shown(200, 50), false);
  panel.command('on', ctx);
  assert.equal(panel.shown(200, 50), true);
  assert.equal(panel.shown(90, 50), false, 'too narrow for the overlay');
  assert.equal(panel.shown(200, 16), false, 'too short for the overlay');
  // The widget asks the same function, so a small terminal keeps its board even with the panel on.
  const s = session(cwd, 'owner-real', { panelShown: (c, r) => panel.shown(c, r) });
  t.after(() => s.stop());
  member(main, 'scout', { task: 'Read' });
  s.refresh();
  assert.equal(s.lines().length, 1);
  s.state.columns = 90;
  assert.equal(s.lines().length, 2);
  s.state.columns = 200;
  panel.command('off', ctx);
  assert.equal(s.lines().length, 2);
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
  assert.equal(s.lines().length, 2);
  assert.match(plain(s.lines()[1]), /builder Mine · thinking$/);
});

test('every width, height and member count keeps the board inside its box with aligned cells', () => {
  const labels = ['한글로 된 아주 긴 작업 라벨입니다 🚀 계속 이어지는 설명', 'Read the docs', 'curl -H "Authorization: Bearer abc123" https://example.com', undefined];
  const states = ['working', 'waiting', 'working', 'idle', 'working'];
  const make = (count: number) => Array.from({ length: count }, (_, i) => ({
    key: i === 2 ? 'long-member-name-cannot-fit' : `scout-${i + 1}`, state: states[i % states.length],
    task: labels[i % labels.length], activity: i % 2 ? 'waiting for mail' : 'bash npm run build', seconds: i % 2 ? undefined : 75 + i,
  }));
  for (const width of [120, 80, 50, 40]) for (const rows of [24, 50]) for (const count of [0, 1, 2, 5, 9]) {
    const entries = make(count);
    const lines = memberLines(entries, width, rows);
    const label = `${width}x${rows} n=${count}`;
    assert.ok(lines.length <= (rows < 30 ? 1 : 2), `${label}: ${lines.length} lines`);
    assert.equal(lines.length === 0, count === 0, label);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${label}: ${plain(line)}`);
    if (lines.length === 2) {
      const first = borders(lines[0]);
      const second = borders(lines[1]);
      assert.ok(second.length >= 1, label);
      assert.deepEqual(second, first.slice(0, second.length), `${label}\n${plain(lines[0])}\n${plain(lines[1])}`);
    }
    // Members that do not fit are counted in the last cell.
    const text = lines.map(plain).join('\n');
    const shownKeys = entries.filter(e => text.includes(e.key.slice(0, 6))).length;
    if (count > shownKeys) assert.match(text, /\+\d+ more/, label);
    // The head says how many are at work; working members come before waiting ones.
    if (count) assert.match(plain(lines[0]), /^\d+ working|^\d+ waiting|^\d+▶|^\d+◆/, label);
  }
  const text = memberLines(make(3), 120, 50).map(plain).join('\n');
  assert.ok(!text.includes('abc123'));
  assert.deepEqual(memberLines([], 40, 50), []);
});
