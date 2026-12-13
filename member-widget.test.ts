import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Pending } from './decision-store.ts';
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
const registry = await import('./registry.ts');
const { setMainDisplaySession, teamDir, writeJson } = registry;
const { makeSlug, savePage, writeData } = await import('./decision-store.ts');
const { status, widget } = await import('./board.ts');
const { openRuns } = await import('./runtime/index.ts');
const { teamLines, teamPanel } = await import('./panel.ts');
const { row } = await import('./frame.ts');
const { memberEntries, memberLines } = await import('./member-widget.ts');
import type { MemberEntry } from './member-widget.ts';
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
function pendingRun(team: Team, runId: string, role: string, label: string, createdAt = Date.now()) {
  const dir = join(teamDir(team.id), 'runs', runId);
  writeJson(join(dir, 'spec.json'), { role, label, createdAt });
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

test('one live member shows its role without its key, with a label, action and age', t => {
  const cwd = checkout('one');
  const main = fixture('m-one', cwd, 'owner-one');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-one');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'reviewer-7', { task: 'v0.10.0 코드 검토', tool: 'bash', step: 'sleep 30', stepSince: Date.now() - 12_000 });
  s.refresh();
  const lines = s.lines();
  assert.equal(lines.length, 2);
  // The board owns the own team's state, so the line keeps only its name.
  assert.match(plain(lines[0]), /^teams: \S+ main team · \S+ · claude$/);
  assert.match(plain(lines[1]), /^1 working │ \S reviewer · v0\.10\.0 코드 검토 · run 1[2-9]s$/);
  assert.doesNotMatch(plain(lines[1]), /reviewer-7|sleep/);
});

test('cells give the full label first claim on space and never show partial filenames', () => {
  const entry: MemberEntry = { key: 'reviewer-7', role: 'reviewer', state: 'working', task: 'v0.10.0 코드 검토', step: 'read foo.ts', seconds: 12 };
  const cells = (e: MemberEntry, widths: number[]) => widths.map(w => plain(memberLines([e], w + 5, 30, 1000)[0]).split(' │ ')[1]);
  const widths = [28, 32, 36, 44];
  assert.deepEqual(cells({ ...entry, step: 'run' }, widths), [
    '⠙ reviewer · v0.10.0 코드…',
    '⠙ reviewer · v0.10.0 코드 검토',
    '⠙ reviewer · v0.10.0 코드 검토 · run',
    '⠙ reviewer · v0.10.0 코드 검토 · run 12s',
  ]);
  assert.deepEqual(cells(entry, widths), [
    '⠙ reviewer · v0.10.0 코드…',
    '⠙ reviewer · v0.10.0 코드 검토',
    '⠙ reviewer · v0.10.0 코드 검토',
    '⠙ reviewer · v0.10.0 코드 검토 · read 12s',
  ]);
  const long = { ...entry, task: 'v0.10.0 릴리스 전 전체 코드 검토와 회귀 위험 분석', step: 'read very-long-component-name.ts', seconds: 75 };
  const labels = cells(long, widths);
  assert.deepEqual(labels, [
    '⠙ reviewer · v0.10.0 릴리스…',
    '⠙ reviewer · v0.10.0 릴리스 전…',
    '⠙ reviewer · v0.10.0 릴리스 전 전체…',
    '⠙ reviewer · v0.10.0 릴리스 전 전체 코드 검…',
  ]);
  assert.ok(labels.every((label, i) => visibleWidth(label) >= widths[i] - 2));
  assert.deepEqual(cells({ ...entry, state: 'waiting', step: 'waiting', seconds: undefined }, widths), [
    '◆ reviewer · v0.10.0 코드…', '◆ reviewer · v0.10.0 코드 검토',
    '◆ reviewer · v0.10.0 코드 검토', '◆ reviewer · v0.10.0 코드 검토 · waiting',
  ]);
  assert.deepEqual(cells({ key: 'scout-1', role: 'scout', state: 'working', task: 'Investigate why the parser drops final lines', step: 'search', seconds: 3 }, widths), [
    '⠙ scout · Investigate why t…', '⠙ scout · Investigate why the p…',
    '⠙ scout · Investigate why the parse…', '⠙ scout · Investigate why the parser drops…',
  ]);
  assert.equal(plain(memberLines([entry], 80, 30, 1000)[0]), '1 working │ ⠙ reviewer · v0.10.0 코드 검토 · read foo.ts 12s');
  assert.match(cells(entry, [19])[0], /reviewer v0\.10\.0…$/);
  const grid = memberLines([{ ...entry, startedAt: 1 },
    { ...entry, key: 'reviewer-12', startedAt: 2, task: '보안 점검', step: 'search', seconds: 5 },
    { key: 'scout-1', role: 'scout', state: 'working', task: 'API 조사', step: 'edit bar.ts' }], 80, 30, 1000);
  assert.deepEqual(plain(grid[0]).split(' │ ').slice(1), ['⠙ reviewer 1 · v0.10.0 코드 검토', '⠙ reviewer 2 · 보안 점검']);
  assert.equal(visibleWidth(plain(grid[0]).split(' │ ')[1]), 32);
});

test('roles are numbered only for siblings visible in the grid', () => {
  const entry = (key: string, task: string, startedAt: number): MemberEntry => ({ key, task, startedAt, role: 'reviewer', state: 'working', step: 'run' });
  const entries = [entry('reviewer-7', 'First', 1), entry('reviewer-12', 'Second', 2)];
  const visible = memberLines(entries, 120, 30, 1000).map(plain).join('\n');
  assert.match(visible, /reviewer 1 · First/);
  assert.match(visible, /reviewer 2 · Second/);
  assert.doesNotMatch(visible, /reviewer-(7|12)/);
  const short = plain(memberLines(entries, 26, 24, 1000)[0]);
  assert.match(short, /reviewer First.*\+1$/);
  assert.doesNotMatch(short, /reviewer 1|Second/);
});

test('the teams line says the board’s counts in its words while the board is hidden', t => {
  const cwd = checkout('line');
  const main = fixture('m-line', cwd, 'owner-line');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-line');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout-1', { startedAt: 1 });
  member(main, 'scout-2', { startedAt: 2 });
  member(main, 'scout-3', { startedAt: 3, state: 'waiting' });
  member(main, 'scout-4', { startedAt: 4, state: 'idle' });
  s.refresh();
  s.state.panel = true;
  const hidden = s.lines();
  assert.equal(hidden.length, 1);
  assert.match(hidden[0], / claude 2 working · 1 waiting · 1 idle$/);
  s.state.panel = false;
  assert.doesNotMatch(s.lines()[0], /working|waiting|idle/);
});

test('a decision request stays on the teams line, with the counts beside it only while the board is hidden', t => {
  const cwd = checkout('decision');
  const main = fixture('m-decision', cwd, 'owner-decision');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-decision');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  member(main, 'scout-1', { startedAt: 1 });
  member(main, 'scout-2', { startedAt: 2, state: 'waiting' });
  member(main, 'scout-3', { startedAt: 3 });
  member(main, 'scout-4', { startedAt: 4 });
  member(main, 'scout-5', { startedAt: 5 });
  const slug = makeSlug();
  const store = join(registry.root, 'decision-pages');
  const url = `http://127.0.0.1:9/${slug}/`;
  savePage(store, { slug, owner: 'main:owner-decision', page: { title: 'Pick one' } as Pending['page'], published: Date.now(), url, transport: { builtIn: { bind: '127.0.0.1', port: 9 } } });
  writeData(join(store, 'owners', `${createHash('sha256').update('main:owner-decision').digest('hex')}.json`), slug);
  s.refresh();
  // Board on screen: the teams line, the link line and the board's two rows make four rows at most.
  const shown = s.lines().map(plain);
  assert.equal(shown.length, 4);
  assert.match(shown[0], /^teams: \S+ main team · \S+ · claude \? needs you$/);
  assert.equal(shown[1], `? needs you: ${url}`);
  s.state.panel = true;
  const hidden = s.lines().map(plain);
  assert.deepEqual(hidden, [`${shown[0]} · 4 working · 1 waiting`, shown[1]]);
});

test('five live members fill two aligned rows with one symbol per state, and overflow ends in +N', t => {
  const cwd = checkout('five');
  const main = fixture('m-five', cwd, 'owner-five');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-five');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  for (const [i, key] of ['scout-1', 'scout-2', 'scout-3'].entries()) member(main, key, { startedAt: 1000 + i, task: `task ${i}` });
  member(main, 'scout-5', { startedAt: 2000, state: 'idle' });
  member(main, 'scout-4', { startedAt: 2001, state: 'waiting' });
  s.refresh();
  const rows = clean(s);
  assert.equal(rows.length, 2);
  assert.match(plain(rows[0]), /^3\S 1◆ 1○ │ /);
  assert.match(plain(rows[0]), /scout 1 · task 0 · thinking/);
  // At work first, then waiting, then idle; every working cell and the counts share one spinner frame.
  assert.match(plain(rows[1]), /◆ scout 5 · waiting.*│ ○ scout 4 · idle/);
  assert.deepEqual(borders(rows[1]), borders(rows[0]).slice(0, borders(rows[1]).length));
  assert.equal(new Set(plain(rows.join('')).match(/[\u2800-\u28ff]/g)).size, 1);
  for (const key of ['scout-6', 'scout-7', 'scout-8', 'scout-9']) member(main, key, { startedAt: 3000, task: 'extra' });
  pendingRun(main, 'r-abc-0123ab', 'reviewer', 'Check it');
  s.refresh();
  const full = clean(s);
  assert.equal(full.length, 2);
  assert.match(plain(full[0]), /^8\S 1◆ 1○ │ /);
  assert.match(plain(full.join('\n')), /\+\d+$/);
  assert.ok(!plain(full.join('\n')).includes('more'));
});

test('a starting run shows its role and gets a display number only when it shares a role', t => {
  const cwd = checkout('pending');
  const main = fixture('m-pending', cwd, 'owner-pending');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-pending');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  const runId = 'r-abc-0123ab';
  pendingRun(main, runId, 'reviewer', 'Check it', 2);
  s.refresh();
  assert.match(plain(clean(s)[0]), /^1 working │ \S reviewer · Check it · starting$/);
  member(main, 'reviewer-9', { task: 'Later', startedAt: 4 });
  s.refresh();
  assert.match(plain(clean(s)[0]), /reviewer 2 · Later.*reviewer 1 · Check it · starting$/);
  member(main, 'reviewer-3', { task: 'Check it', startedAt: 3, runId });
  s.refresh();
  assert.match(plain(clean(s)[0]), /reviewer 1 · Check it.*reviewer 2 · Later/);
});

test('a short terminal gets one row, and overflow ends in +N', t => {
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
  assert.match(plain(rows[0]), /\+\d+$/);
  assert.ok(visibleWidth(rows[0]) <= 119);
});

test('counts split working, waiting and idle with the cells’ own symbols; starting runs count as working', () => {
  const entry = (state: string) => ({ key: state, state, step: state });
  const head = (width: number, ...states: string[]) => plain(memberLines(states.map(entry), width)[0]).split(' │ ')[0].trim();
  assert.equal(head(200, 'working', 'waiting', 'idle'), '1 working · 1 waiting · 1 idle');
  assert.equal(head(200, 'waiting', 'idle'), '1 waiting · 1 idle');
  assert.equal(head(200, 'idle', 'idle'), '2 idle');
  assert.equal(head(200, 'working', 'starting'), '2 working');
  assert.match(head(50, 'working', 'waiting', 'idle'), /^1[\u2800-\u28ff] 1◆ 1○$/);
});

test('a member running tests shows the runner and one clock', t => {
  const cwd = checkout('progress');
  const main = fixture('m-progress', cwd, 'owner-progress');
  setMainDisplaySession(main.session);
  const s = session(cwd, 'owner-progress');
  t.after(() => { setMainDisplaySession(undefined); s.stop(); });
  const now = Date.now();
  member(main, 'task-8', { tool: 'bash', step: 'pytest', stepSince: now - 34_000,
    progress: { runner: 'pytest', done: 3, failed: 0, total: 10, startedAt: now - 34_000, updatedAt: now } });
  s.refresh();
  const row = plain(clean(s)[0]);
  assert.match(row, /pytest 3\ds$/);
  assert.doesNotMatch(row, /\d:\d\d|%|failed/);
  assert.equal(memberEntries(status(main))[0].step, 'pytest');
  assert.match(plain(s.lines()[0]), /^task pytest/);
  assert.doesNotMatch(plain(s.lines()[0]), /task-8/);
});

test('agy adds token and quota details while a pi run keeps its existing RunView and widget output', () => {
  const cwd = checkout('agy-usage');
  const piOnly = fixture('agy-usage-pi', cwd);
  const mixed = fixture('agy-usage-mixed', cwd);
  const now = Date.now();
  const piRun = 'r-task-012345';
  const agyRun = 'r-agy-012345';
  const usage = { input: 1200, output: 34, cacheRead: 500, cacheWrite: 0, cost: 0, turns: 2 };
  const run = (team: Team, id: string, role: string, runtime?: string) => {
    const dir = join(teamDir(team.id), 'runs', id);
    writeJson(join(dir, 'spec.json'), { role, label: 'test run', createdAt: now, ...(runtime ? { runtime } : {}) });
    writeJson(join(dir, 'status.json'), { state: 'running', pid: process.pid, identity: processIdentity(process.pid), at: now,
      usage, quota: { remainingFraction: 0.42, at: now } });
    member(team, role, { runId: id, task: 'test run', step: 'read', stepSince: now });
  };
  run(piOnly, piRun, 'task');
  run(mixed, piRun, 'task');
  run(mixed, agyRun, 'agy', 'acp:agy');
  const regular = { runId: piRun, role: 'task', label: 'test run', startedAt: now, state: 'running', live: true };
  assert.deepEqual(openRuns(piOnly.id, now), [regular]);
  const mixedRuns = openRuns(mixed.id, now);
  assert.deepEqual(mixedRuns.find(r => r.runId === piRun), regular);
  assert.deepEqual(mixedRuns.find(r => r.runId === agyRun)?.acp, { tokens: 1234, remainingFraction: 0.42 });
  const before = status(piOnly);
  assert.ok(!Object.hasOwn(before, 'acpRuns'));
  const after = status(mixed);
  assert.deepEqual(memberEntries(after, now).filter(e => e.key === 'task'), memberEntries(before, now));
  const widgetLine = (entries: MemberEntry[]) => memberLines(entries, 120, 50, now).map(plain).join('\n');
  const piText = widgetLine(memberEntries(after, now).filter(e => e.key === 'task'));
  assert.equal(piText, widgetLine(memberEntries(before, now)));
  assert.doesNotMatch(piText, /tok|%/);
  assert.match(widgetLine(memberEntries(after, now)), /1,234 tok 42%/);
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
  // With the board gone the line says what the board would have said.
  assert.match(s.lines()[0], /^teams: .* claude 1 working$/);
  s.state.panel = false;
  assert.equal(s.lines().length, 2);
});

test('the real panel, grid and teams line keep the same ordinals when the panel or member states change', t => {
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
  const now = Date.now();
  const first = { task: 'First', startedAt: 1, tool: 'bash' };
  const second = { task: 'Second', startedAt: 2, tool: 'bash',
    progress: { runner: 'pytest' as const, done: 3, failed: 0, total: 10, startedAt: now - 5000, updatedAt: now } };
  member(main, 'reviewer-7', { ...first, state: 'waiting' });
  member(main, 'reviewer-12', second);
  s.refresh();
  const teamsLine = () => plain(s.lines()[0]);
  const panelText = () => teamLines(status(main), 56, now).map(line => plain(row(line, 60))).join('\n');
  assert.equal(s.lines().length, 1);
  assert.match(teamsLine(), /^reviewer 2 pytest/);
  assert.match(panelText(), /reviewer 1 · waiting[^\n]*\n[^\n]*First/);
  assert.match(panelText(), /reviewer 2 · pytest[^\n]*\n[^\n]*Second/);

  s.state.columns = 90;
  assert.equal(s.lines().length, 2);
  const grid = () => plain(s.lines()[1]);
  assert.match(grid(), /reviewer 2 · Second · pytest.*reviewer 1 · First · waiting/);
  s.state.columns = 200;
  panel.command('off', ctx);
  assert.match(grid(), /reviewer 2 · Second.*reviewer 1 · First/);
  assert.match(teamsLine(), /^reviewer 2 pytest/);

  member(main, 'reviewer-7', first);
  member(main, 'reviewer-12', { ...second, state: 'waiting' });
  s.refresh();
  assert.match(grid(), /reviewer 1 · First · run.*reviewer 2 · Second · waiting/);
  assert.match(teamsLine(), /^reviewer 2 pytest/);
  panel.command('on', ctx);
  assert.equal(s.lines().length, 1);
  assert.match(panelText(), /reviewer 1 · run[^\n]*\n[^\n]*First/);
  assert.match(panelText(), /reviewer 2 · pytest[^\n]*\n[^\n]*Second/);
  assert.match(teamsLine(), /^reviewer 2 pytest/);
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
  const make = (count: number): MemberEntry[] => Array.from({ length: count }, (_, i) => ({
    key: i === 2 ? 'long-member-name-cannot-fit-1' : `scout-${i + 1}`,
    role: i === 2 ? 'long-member-name-cannot-fit' : 'scout', state: states[i % states.length],
    task: labels[i % labels.length], step: states[i % states.length] === 'working' ? 'read long-file-name.ts' : states[i % states.length],
    seconds: states[i % states.length] === 'working' ? 75 + i : undefined,
  }));
  const cells = (lines: string[]) => lines.join('').split('│').length - 1;
  for (const width of [120, 80, 50, 40]) for (const rows of [24, 50]) for (const count of [0, 1, 2, 5, 9]) {
    const entries = make(count);
    const lines = memberLines(entries, width, rows);
    const label = `${width}x${rows} n=${count}`;
    const text = lines.map(plain).join('\n');
    assert.ok(lines.length <= (rows < 30 ? 1 : 2), `${label}: ${lines.length} lines`);
    assert.equal(lines.length === 0, count === 0, label);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${label}: ${plain(line)}`);
    if (lines.length === 2) {
      const first = borders(lines[0]);
      const second = borders(lines[1]);
      assert.ok(second.length >= 1, label);
      assert.deepEqual(second, first.slice(0, second.length), `${label}\n${plain(lines[0])}\n${plain(lines[1])}`);
    }
    // Overflow is a short +N at the end of the last cell, never a row of its own; no clipped label keeps a space before its ellipsis.
    assert.ok(!text.includes('more'), label);
    assert.ok(!/ …/.test(text), label);
    const capacity = cells(lines);
    if (count > capacity) assert.match(text, new RegExp(`\\+${count - capacity}$`), label);
    else assert.doesNotMatch(text, /\+\d+$/, label);
    // A narrow terminal still shows several members, and each state keeps its own symbol.
    if (width === 50 && rows === 50) assert.ok(capacity >= Math.min(count, 4), `${label}: only ${capacity} cells\n${text}`);
    assert.ok(new Set(text.match(/[\u2800-\u28ff]/g)).size <= 1, label);
    assert.ok(!/…\s*$/m.test(text.split('\n')[0].split('│')[0]), label);
  }
  const text = memberLines(make(3), 120, 50).map(plain).join('\n');
  assert.ok(!text.includes('abc123'));
  assert.deepEqual(memberLines([], 40, 50), []);
});
