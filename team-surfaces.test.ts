import './test-isolation.ts';
import { fileURLToPath } from 'node:url';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import type { MainState } from './main-state.ts';
import { after, test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext, Skill } from '@earendil-works/pi-coding-agent';
import type { Participant, Team } from './registry.ts';
import type { Catalog, Presets } from './presets.ts';
import type { RunStat } from './stats.ts';

const temp = mkdtempSync(join(tmpdir(), 'pts-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { displayTeams, getLead, getTeam, ledger, locked, log, mainConfigPath, readJson, root, setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { headline, row } = await import('./frame.ts');
// Load registry consumers after setting the isolated agent directory above.
const { herdrStatus, mainHerdrState, nowToken } = await import('./herdr-status.ts');
const { mainTeamId, processIdentity } = await import('./main-team.ts');
const { mainMode } = await import('./main.ts');
const { presetCatalog } = await import('./presets.ts');
const { formatSkillsForPrompt, loadSkills } = await import('@earendil-works/pi-coding-agent');
const { default: piTeam, registerTeamReport, startNotes } = await import('./index.ts');
const { mainCloseTool } = await import('./close-actions.ts');
// Members start as a stand-in for pi that reports to its run folder and exits.
process.env.PI_TEAM_PI_COMMAND = JSON.stringify([process.execPath, join(dirname(new URL(import.meta.url).pathname), 'runtime/native/fixtures/fake-pi.mjs')]);
const { closeGuide, closeTeam, criteriaGuide, leadPrompt, reviewDepthGuide, reworkGuide, roleBriefGuide, start } = await import('./lifecycle.ts');
const { loadStats, statsDir, trackRun } = await import('./stats.ts');
const { retroAsk, retroDraft, retroReport } = await import('./stats-report.ts');
const { board, status, widget } = await import('./board.ts');
const { teamLines, teamPanel } = await import('./panel.ts');
const { readOverrides, setOverride, teamRoutes } = await import('./overrides.ts');
const { writeLoadedRoleSkills } = await import('./role-skill-tool.ts');
const { focusTeamPane, herdrEnvironment } = await import('./herdr-focus.ts');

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
  return team;
}
function lead(team: Team, overrides: Partial<Participant> = {}) {
  writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', role: 'orchestrator', pid: process.pid,
    sessionId: team.session, processIdentity: processIdentity(process.pid), at: Date.now(), state: 'idle', tokens: 0, sideEffects: false, ...overrides });
}
function herdrEnv(t: TestContext, env: Record<string, string | undefined> = {}) {
  const next = { HERDR_ENV: '1', HERDR_PANE_ID: 'test-pane', HERDR_SOCKET_PATH: join(temp, 'herdr.sock'),
    HERDR_WORKSPACE_ID: undefined, HERDR_BIN_PATH: join(fakeBin, 'herdr'), ...env };
  for (const [key, value] of Object.entries(next)) {
    const set = (value?: string) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    const previous = process.env[key];
    set(value);
    t.after(() => set(previous));
  }
}
const fakeBin = join(temp, 'bin');
mkdirSync(fakeBin);
writeFileSync(join(fakeBin, 'herdr'), `#!/bin/sh
printf '%s\\n' '{"result":{"pane":{"workspace_id":"test-workspace","tokens":{"alias":"test-alias"}}}}'
`, { mode: 0o700 });
function member(team: Team, state: Participant['state'] = 'done') {
  writeJson(join(teamDir(team.id), 'members', 'task-1.json'), { key: 'task-1', role: 'task', pid: process.pid,
    sessionId: 'member', at: Date.now(), state, tokens: 0, sideEffects: true });
}

test('the display scope lists the viewer’s empty main team first, and hides it from another viewer', t => {
  t.after(() => setMainDisplaySession(undefined));
  const cwd = checkout('scope');
  const main = fixture('m-own', cwd, 'owner');
  lead(main);
  const work = fixture('a-work', cwd);
  const other = fixture('m-other', cwd, 'other');
  const all = [other, work, main];
  lead(other);
  setMainDisplaySession('owner');
  assert.deepEqual(displayTeams(cwd, { session: 'owner' }, all).here, [main, work]);
  assert.deepEqual(displayTeams(cwd, { session: 'other' }, all).here, [work]);
  assert.deepEqual(displayTeams(cwd, { session: 'spectator' }, all).here, [work]);
  member(main, 'working');
  assert.deepEqual(displayTeams(cwd, { team: work.id }, [main, work, other]).here, [work, main]);
  const outside = displayTeams(temp, { session: 'owner' }, all);
  assert.deepEqual(outside.here, [main]);
  assert.deepEqual(outside.elsewhere, [work]);
  setMainDisplaySession(undefined);
  assert.deepEqual(displayTeams(cwd, { session: 'owner' }, all).here, [work]);
  assert.deepEqual(displayTeams(cwd, { session: 'spectator' }, all).here, [work, main]);
});

test('the empty main panel card has details, routes, and an explanation instead of an idle lead row', () => {
  const cwd = checkout('panel');
  const main = fixture('m-panel', cwd, 'viewer');
  lead(main);
  setOverride({ main: 'viewer' }, 'task', { level: 'low' });
  const lines = teamLines(status(main), 56, Date.now(), 'detail', [main], teamRoutes(main), true);
  assert.deepEqual(lines.map(l => l.left.map(([s]) => s).join('').trim()), [
    '✓ 🦁 main team · panel', 'panel · main · claude', 'routes: task low', 'no members yet · delegated work shows here',
  ]);
  assert.equal(lines[0].right?.[0][0], 'this session');
  assert.equal(lines.at(-1)?.left.at(-1)?.[1], 'dim');
});

test('the main panel uses role names, while the Team detail keeps the actual member keys', async t => {
  const cwd = checkout('main-panel-member-display');
  const session = 'member-display-owner';
  setMainDisplaySession(session);
  t.after(() => setMainDisplaySession(undefined));
  const team = fixture(mainTeamId(session), cwd, session);
  lead(team);
  const now = Date.now();
  const member = (key: string, overrides: Partial<Participant>) => writeJson(join(teamDir(team.id), 'members', `${key}.json`), {
    key, role: 'reviewer', pid: process.pid, sessionId: key, at: now, state: 'working', tokens: 0, sideEffects: false, ...overrides,
  });
  member('reviewer-7', { startedAt: 1, task: 'v0.10.0 코드 검토', tool: 'read', path: 'lib/foo.ts', step: 'read lib/foo.ts', stepSince: now - 12_000 });
  const panel = (limit = Infinity) => teamLines(status(team), 56, now, 'detail', [team], undefined, false, limit)
    .slice(0, limit).map(line => stripVTControlCharacters(row(line, 60))).join('\n');
  assert.match(panel(), /reviewer · read foo\.ts/);
  assert.match(panel(), /v0\.10\.0 코드 검토 · 12s/);
  assert.doesNotMatch(panel(), /reviewer-7|lib\//);
  member('reviewer-9', { startedAt: 2, task: 'Second check', state: 'waiting' });
  assert.match(panel(), /reviewer 1 · read foo\.ts/);
  assert.match(panel(), /reviewer 2 · waiting/);
  assert.doesNotMatch(panel(), /reviewer-[79]/);
  assert.match(panel(5), /reviewer · read foo\.ts/);
  assert.doesNotMatch(panel(5), /reviewer \d|reviewer · waiting/);

  const u = overlay(cwd, session);
  const running = board(u.ctx, team.id);
  try {
    const detail = u.render().join('\n');
    assert.match(detail, /reviewer-7/);
    assert.match(detail, /reviewer-9/);
  } finally { u.close(); await running; }

  const longTask = 'v0.10.0 릴리스 전 전체 코드 검토와 회귀 위험 분석을 함께 진행';
  member('reviewer-7', { startedAt: 1, task: longTask, model: 'provider/sonnet-4', tool: 'read',
    path: 'lib/very-long-component-name-for-panel-display.ts', stepSince: now - 75_000 });
  assert.match(panel(), /reviewer 1 · read +sonnet-4/);
  assert.match(panel(), /v0\.10\.0 릴리스 전 전체 코드 검토와 회귀 위험 분석…/);
  assert.doesNotMatch(panel(), /very-long|1m 15s/);
});

test('panel and board show member tokens, runs still starting, quiet tools and results not yet delivered', () => {
  const cwd = checkout('runs-view');
  const team = fixture('runs-view', cwd);
  lead(team, { state: 'working', tokens: 120_000 });
  const now = Date.now();
  const run = (runId: string, label: string, status: object, delivery?: object) => {
    const dir = join(teamDir(team.id), 'runs', runId);
    writeJson(join(dir, 'spec.json'), { v: 1, runId, team: team.id, role: label.split(' ')[0], preset: 'claude', label, cwd, ownerSession: 'x', background: true, createdAt: now - 60_000 });
    writeJson(join(dir, 'status.json'), { v: 1, at: now, ...status });
    if (delivery) writeJson(join(dir, 'delivery.json'), { v: 1, at: now, ...delivery });
  };
  run('r-aaaaaaaa-00000a', 'task fix the timeout', { state: 'running', pid: process.pid, startedAt: now - 60_000,
    attention: { tool: 'bash', since: now - 12 * 60_000, callId: 'c1' } });
  run('r-aaaaaaaa-00000b', 'scout read the logs', { state: 'starting', at: now });
  run('r-aaaaaaaa-00000c', 'reviewer check the diff', { state: 'done', endedAt: now });
  run('r-aaaaaaaa-00000d', 'task old work', { state: 'done', endedAt: now }, { state: 'delivered' });
  writeJson(join(teamDir(team.id), 'members', 'task-1.json'), { key: 'task-1', role: 'task', runId: 'r-aaaaaaaa-00000a', pid: process.pid,
    sessionId: 'task-session', at: now, startedAt: now - 60_000, state: 'working', tool: 'bash', task: 'Fix the timeout', tokens: 45_300, sideEffects: true });
  const d = status(team);
  assert.deepEqual(d.pending.map(r => r.runId), ['r-aaaaaaaa-00000b']);
  assert.deepEqual(d.undelivered.map(r => r.runId), ['r-aaaaaaaa-00000c']);
  const text = (lines: { left: [string, ...unknown[]][] }[]) => lines.map(l => l.left.map(([t]) => t).join('').trim());
  const panel = text(teamLines(d, 60, now, 'detail', [team], undefined, true));
  assert.ok(panel.some(l => /task-1\s+bash · quiet 12m/.test(l)), panel.join('\n'));
  assert.ok(panel.some(l => /Fix the timeout · .*45k tok/.test(l)), panel.join('\n'));
  assert.ok(panel.some(l => /scout\s+starting/.test(l)), panel.join('\n'));
  assert.ok(panel.includes('⧗ 1 result on the way: reviewer'), panel.join('\n'));
  assert.match(JSON.stringify(teamLines(d, 60, now, 'summary')[0].right), /2 live · 0 finished · 165k tok/);
});

test('the main headings keep the full state label and only the owner sees the clipped question', () => {
  const main = fixture('m-heading', checkout('heading'), 'viewer');
  lead(main);
  main.mainState = { phase: 'waiting', count: 10 };
  const heading = teamLines(status(main), 56, Date.now(), 'detail', [main], undefined, true)[0];
  assert.match(stripVTControlCharacters(row(heading, 60)), /this session · ⏳ waiting on 10/);
  assert.deepEqual(heading.right?.at(-1), ['⏳ waiting on 10', 'ok']);
  assert.equal(nowToken(status(main), true, main.mainState), '⏳ waiting on 10');
  assert.equal(nowToken(undefined, true, main.mainState), '⏳ waiting on 10');

  main.mainState = { phase: 'needs-you', question: { summary: '날개 각도를 25/6으로 할까요', options: ['Yes', 'No', 'Later'] } };
  const key = (line: ReturnType<typeof teamLines>[number]) => line.left.map(([text]) => text).join('');
  const own = teamLines(status(main), 56, Date.now(), 'detail', [main], undefined, true);
  assert.deepEqual(own[0].right?.at(-1), ['? needs you', 'warn']);
  assert.equal(key(own[1]), '  ? 날개 각도를 25/6으로 할까요 (a/b/c)');
  const narrow = key(teamLines(status(main), 21, Date.now(), 'detail', [main], undefined, true)[1]);
  assert.ok(visibleWidth(narrow) <= 21);
  assert.match(narrow, /… \(a\/b\/c\)$/);
  const other = teamLines(status(main), 56, Date.now(), 'summary');
  assert.deepEqual(other[0].right, [['? needs you', 'warn']]);
  assert.equal(key(other[1]), '  heading · main · claude');
});

test('a dead main session falls back to live-member counts and drops its stale question', () => {
  const team = fixture('m-offline', checkout('offline'), 'offline-owner');
  for (const mainState of [{ phase: 'working' }, { phase: 'waiting', count: 7 },
    { phase: 'needs-you', question: { summary: 'Stale question?', options: [] } }] as const) {
    const record = { ...team, mainState } as Team;
    lead(team, { pid: 0, state: 'working' });
    member(team, 'working');
    const offline = status(record);
    assert.equal(headline(offline).summary, '⏳ waiting on 1');
    assert.ok(!JSON.stringify(teamLines(offline, 56, Date.now(), 'detail', [record], undefined, true)).includes('Stale question?'));
    // Even a surviving process can stop heartbeating if off could not acquire the registry lock.
    lead(team, { state: 'working', at: Date.now() - 11_000 });
    assert.equal(headline(status(record)).summary, '⏳ waiting on 1');
    member(team);
    assert.equal(headline(status(record)).summary, '✓ done');
  }
});

test('Herdr pairs blocked events, gates signals outside Herdr, and only plays requested sounds', t => {
  herdrEnv(t, { HERDR_ENV: undefined });
  const signals: unknown[] = [];
  const api = { events: { emit: (...args: unknown[]) => signals.push(args) } } as unknown as ExtensionAPI;
  const notify = (...args: unknown[]) => signals.push(args);
  const ask: MainState = { phase: 'needs-you', question: { summary: 'Approve?', options: [] } };
  const disabled = mainHerdrState(api, notify);
  disabled(ask, true);
  disabled({ phase: 'done' }, true);
  assert.deepEqual(signals, []);

  process.env.HERDR_ENV = '1';
  delete process.env.HERDR_SOCKET_PATH;
  mainHerdrState(api, notify)(ask, true);
  assert.deepEqual(signals, []);
  process.env.HERDR_SOCKET_PATH = join(temp, 'herdr.sock');
  delete process.env.HERDR_PANE_ID;
  mainHerdrState(api, notify)(ask, true);
  assert.deepEqual(signals, []);
  process.env.HERDR_PANE_ID = 'test-pane';
  const signal = mainHerdrState(api, notify);
  signal(ask, true);
  signal(ask);
  signal({ phase: 'needs-you', question: { summary: 'Proceed?', options: [] } });
  signal({ phase: 'waiting', count: 1 }, true);
  signal({ phase: 'done' });
  signal({ phase: 'done' }, true);
  signal();
  assert.deepEqual(signals, [
    ['herdr:blocked', { active: true, label: 'Approve?' }], ['? needs you', 'Approve?', 'request'],
    ['herdr:blocked', { active: false }], ['herdr:blocked', { active: true, label: 'Proceed?' }],
    ['herdr:blocked', { active: false }], ['✓ done', 'Main team', 'done'],
  ]);
});

const sessionPresets: Presets = { test: {
  orchestrator: { models: ['mock/main:off'] }, task: { models: ['mock/member:off'], core: ['test-role-skill'] },
  scout: { models: ['mock/member:off'], readOnly: true }, reader: { models: ['mock/member:off'], tools: ['read'] },
  editor: { models: ['mock/member:off'], tools: ['read', 'edit'] },
} };
function session(cwd: string, key: string, installMain = true,
  load: () => Pick<Catalog, 'presets' | 'problems' | 'warnings' | 'dropped'> = () => ({ presets: sessionPresets, problems: {}, warnings: {}, dropped: {} }),
  preset: string | null = 'test') {
  const handlers = new Map<string, ((event: any, context: ExtensionContext) => unknown)[]>();
  const listeners = new Map<string, (event: unknown) => void>();
  const blocked: unknown[] = [];
  const notices: [string, string][] = [];
  const sent: { customType: string; content: string }[] = [];
  const commands = new Map<string, (input: string, ctx: ExtensionContext) => unknown>();
  const registrations: string[] = [];
  const tools = new Map<string, { name: string; execute(id: string, args: object, signal?: AbortSignal, update?: unknown, ctx?: ExtensionContext): Promise<{ content: { text: string }[] }> }>();
  let active: string[] = [];
  let idle = true;
  let registerHandlers = installMain;
  const pi = {
    on(name: string, handler: (event: any, context: ExtensionContext) => unknown) {
      if (!registerHandlers) return;
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    events: {
      emit(name: string, value: unknown) {
        if (name === 'herdr:blocked') blocked.push(value);
        listeners.get(name)?.(value);
      },
      on(name: string, f: (event: unknown) => void) { listeners.set(name, f); return () => listeners.delete(name); },
    },
    registerTool(tool: { name: string }) { registrations.push(tool.name); tools.set(tool.name, tool as ReturnType<typeof tools.get> & object); },
    registerCommand(name: string, command: { handler: (input: string, ctx: ExtensionContext) => unknown }) { commands.set(name, command.handler); },
    getActiveTools: () => active,
    getAllTools: () => [...tools.values()],
    getCommands: () => [],
    setActiveTools: (names: string[]) => { active = names; },
    getThinkingLevel: () => 'off', setThinkingLevel() {}, setModel: async () => true,
    appendEntry() {},
    sendMessage(message: { customType: string; content: string }) { sent.push(message); },
  };
  const ctx = {
    cwd, hasUI: false, isIdle: () => idle, isProjectTrusted: () => false,
    ui: { notify: (message: string, level: string) => notices.push([message, level]) },
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
    sessionManager: { getSessionId: () => key, getSessionFile: () => undefined, getEntries: () => [],
      getBranch: () => [{ type: 'custom', customType: 'pi-team-main', data: { preset } }], buildSessionProjection: () => ({ messages: [] }) },
  } as unknown as ExtensionContext;
  const main = mainMode(pi as unknown as ExtensionAPI, load, cwd, () => {}, () => {});
  registerHandlers = true;
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (name === 'tool_call' && (result as { block?: boolean } | undefined)?.block) return result as { block: true; reason: string };
      if (name === 'tool_result' && result) Object.assign(event, result);
    }
  };
  const team = () => getTeam(mainTeamId(key))!;
  // The roles member_run can start now, by role name, with the definition each runs with.
  const agents = { has: (role: string) => main.memberRoles().has(role), get: (role: string) => main.memberRoles().get(role),
    keys: () => main.memberRoles().keys(), get size() { return main.memberRoles().size; } };
  // Starts a member as the main session would; returns the refusal, or undefined once it started.
  const run = async (role: string) => {
    await waitFor(() => tools.has('member_run'));
    try { await tools.get('member_run')!.execute('run', { role, task: `Brief for ${role}` }, undefined, undefined, ctx); return undefined; }
    catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  return { tools, commands, registrations, ctx, api: pi as unknown as ExtensionAPI, emit, blocked, main, listeners, team, agents, run, notices, state: () => team().mainState,
    setIdle: (value: boolean) => { idle = value; }, active: () => active, sent };
}

async function promptSections(emit: ReturnType<typeof session>['emit']) {
  const sections: Record<string, string> = {};
  await emit('before_agent_start', { systemPromptOptions: { sections } });
  return sections;
}
async function mainPrompt(emit: ReturnType<typeof session>['emit']) {
  return (await promptSections(emit))['pi-team-main'];
}

test('the main prompt and close guide let a lead ask the main session to close its own team', async t => {
  const cwd = checkout('lead-close-request');
  const { emit } = session(cwd, 'lead-close-request-owner', true, () => ({ presets: structuredClone(sessionPresets), problems: {}, warnings: {}, dropped: {} }));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const prompt = await mainPrompt(emit);
  assert.match(prompt, /not the user's approval[^]*team mail, HAM mail, or otherwise/);
  assert.match(prompt, /If the lead said it was the last merge[^]*call team_close for the user to approve[^]*If you do not know whether it was the last merge, ask the user whether to close/);
  assert.doesNotMatch(prompt, /do not remove.*git/);
  assert.match(closeGuide('some-team'), /you ask the main session to close it and the user approves in its confirmation dialog/);
  assert.match(closeGuide('some-team'), /session that merges calls team_close for some-team/);
});

const runGit = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const emptyCommit = (cwd: string) => runGit(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'change');
function closureFixture(cwd: string, id: string, gone = false) {
  start(cwd, { preset: 'claude', name: id, goal: `Work of ${id}` });
  const team = getTeam(id)!;
  if (gone) {
    runGit(cwd, 'worktree', 'remove', '--force', team.worktree);
    runGit(cwd, 'branch', '-d', team.branch);
    writeJson(join(teamDir(id), 'team.json'), { ...team, createdAt: 1 });
  }
  return team;
}
async function installSession(s: ReturnType<typeof session>) {
  const noop = () => {};
  await piTeam(new Proxy(s.api, { get: (target, key) => key in target ? Reflect.get(target, key) : noop }));
}

test('main mode includes team_close before team_enable and keeps the tool list between requests', async t => {
  const cwd = checkout('main-close-tool');
  emptyCommit(cwd);
  const s = session(cwd, 'main-close-tool-owner', false, undefined, 'claude');
  await installSession(s);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  assert.ok(s.active().includes('team_close'));
  assert.equal(s.tools.has('team_start'), false);
  await mainPrompt(s.emit);
  const tools = [...s.active()];
  await s.emit('turn_start', { turnIndex: 1 });
  await mainPrompt(s.emit);
  assert.deepEqual(s.active(), tools);
  await s.commands.get('team')!('main off', { ...s.ctx, hasUI: true } as ExtensionContext);
  assert.ok(!s.active().includes('team_close'));
  await s.tools.get('team_enable')!.execute('enable', {}, undefined, undefined, s.ctx);
  assert.ok(s.active().includes('team_close'));
  assert.equal(s.registrations.filter(name => name === 'team_close').length, 1);
});

test('gone teams appear in status and at startup, not as stale or repeated on reload', async t => {
  const cwd = checkout('close-startup');
  emptyCommit(cwd);
  const team = closureFixture(cwd, 'startup-gone', true);
  const s = session(cwd, 'close-startup-owner', false, undefined, 'claude');
  await installSession(s);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  const info = status(team);
  assert.equal(headline(info).summary, 'to close · worktree removed');
  assert.ok(teamLines(info, 80, Date.now(), 'summary')[0].right?.some(([text]) => text.includes('to close')));
  const notes = startNotes(s.ctx, 'startup');
  assert.ok(notes.some(([note]) => note.includes(`${team.id}: worktree removed`) && note.includes('/team close --gone')));
  assert.ok(!notes.some(([note]) => note.includes('Resume with') && note.includes(team.id)));
  for (const reason of ['startup', 'resume', 'reload']) await s.emit('session_start', { reason });
  assert.equal(s.sent.filter(message => message.customType === 'pi-team-close-hint').length, 1);
  await s.tools.get('team_enable')!.execute('enable', {}, undefined, undefined, s.ctx);
  for (const params of [{ team: team.id }, {}]) {
    const reply = await s.tools.get('team_status')!.execute('status', params, undefined, undefined, s.ctx);
    const payload = JSON.parse(reply.content[0].text);
    const item = Array.isArray(payload) ? payload.find(row => row.id === team.id) : payload;
    assert.equal(item.close, 'gone');
    assert.equal(item.closeReason, 'worktree removed');
  }
});

test('Git and Herdr bash results report each newly merged tip and gone state once', async t => {
  const cwd = checkout('close-notices');
  emptyCommit(cwd);
  const team = closureFixture(cwd, 'notice-team');
  lead(team, { state: 'working' });
  const s = session(cwd, 'close-notices-owner', false, undefined, 'claude');
  await installSession(s);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const result = async (command: string, isError = false) => {
    const event = { toolName: 'bash', input: { command }, isError, content: [{ type: 'text', text: 'script result' }] };
    await s.emit('tool_result', event);
    return event.content.map(block => block.text).join('');
  };
  const gitStatus = '/usr/bin/git -C . status';
  assert.equal(await result(gitStatus), 'script result');
  for (let n = 0; n < 2; n++) {
    emptyCommit(team.worktree);
    runGit(cwd, 'merge', '--ff-only', team.branch);
    assert.equal(await result('./script'), 'script result', 'unrelated bash results do not sample the merge');
    assert.match(await result(gitStatus, n > 0), /now merged into refs\/heads\/main[^]*ask the user whether to close/);
    assert.equal(await result(gitStatus), 'script result');
    assert.equal(status(team).closing, undefined, 'merging does not signal that the active team is finished');
    assert.ok(getTeam(team.id));
  }
  runGit(cwd, 'worktree', 'remove', '--force', team.worktree);
  runGit(cwd, 'branch', '-d', team.branch);
  assert.equal(await result('echo target'), 'script result');
  assert.match(await result('herdr worktree list'), /worktree was removed outside pi-team[^]*gone: true/);
  assert.equal(await result(gitStatus), 'script result');
  assert.ok(getTeam(team.id));
});

test('bulk close has one dialog, tracks each request, and isolates skips and failures', async t => {
  const cwd = checkout('bulk-close');
  const otherRepo = checkout('bulk-other');
  emptyCommit(cwd); emptyCommit(otherRepo);
  const failed = closureFixture(cwd, 'bulk-a-fail', true);
  const done = closureFixture(cwd, 'bulk-b-close', true);
  const busy = closureFixture(cwd, 'bulk-live', true);
  const renamed = closureFixture(cwd, 'bulk-renamed');
  const elsewhere = closureFixture(otherRepo, 'bulk-different-repo', true);
  runGit(renamed.worktree, 'branch', '-m', 'renamed');
  lead(busy, { state: 'working' });
  mkdirSync(join(root, 'archive', failed.id), { recursive: true });
  const s = session(cwd, 'bulk-close-owner', false, undefined, 'claude');
  await installSession(s);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const active = [failed, done, busy, renamed, elsewhere];
  const pending = (id: string) => join(root, 'pending', `bulk-close-owner--${id}.json`);
  const tool = s.tools.get('team_close')!;
  const run = async (ctx: ExtensionContext = s.ctx) => (await tool.execute('close', { gone: true }, undefined, undefined, ctx)).content[0].text;
  const noUI = await run();
  assert.match(noUI, /Nothing closed/);
  assert.match(noUI, /bulk-a-fail[^]*bulk-b-close/);
  for (const team of active) assert.ok(getTeam(team.id));
  let dialogs = 0;
  let approved = false;
  const ctx = { ...s.ctx, hasUI: true, ui: { ...s.ctx.ui, async confirm(title: string, plan: string) {
    ++dialogs;
    assert.match(title, /Close 2 gone teams/);
    for (const team of [failed, done]) {
      assert.ok(plan.includes(`(${team.id})`));
      assert.ok(plan.includes(`Worktree ${team.worktree}: already removed`));
      assert.ok(plan.includes(`Archives the team record and any remaining team artifacts under ${join(root, 'archive', team.id)}`));
      assert.ok(existsSync(pending(team.id)));
    }
    for (const team of [busy, renamed, elsewhere]) assert.ok(!existsSync(pending(team.id)));
    assert.match(plan, /bulk-live: skipped[^]*bulk-different-repo: another repository/);
    assert.doesNotMatch(plan, /bulk-renamed/);
    return approved;
  } } } as ExtensionContext;
  assert.match(await run(ctx), /Not approved; nothing closed/);
  assert.equal(dialogs, 1);
  for (const team of active) { assert.ok(getTeam(team.id)); assert.ok(!existsSync(pending(team.id))); }
  approved = true;
  await s.commands.get('team')!('close --gone', ctx);
  assert.equal(dialogs, 2, 'the slash command also asks only once');
  assert.match(s.notices.at(-1)![0], /bulk-a-fail: close failed[^]*Closed bulk-b-close[^]*bulk-live: skipped[^]*another repository/);
  for (const team of [failed, busy, renamed, elsewhere]) assert.ok(getTeam(team.id));
  for (const team of active) assert.ok(!existsSync(pending(team.id)));
  assert.equal(getTeam(done.id), undefined);
});

test('bulk close cannot archive a team whose branch is checked out again during confirmation', async () => {
  const cwd = checkout('bulk-changed');
  emptyCommit(cwd);
  const team = closureFixture(cwd, 'bulk-changed-team', true);
  const s = session(cwd, 'bulk-changed-owner', false);
  const { bulk } = mainCloseTool(s.api, () => {});
  const result = await bulk({ ...s.ctx, hasUI: true, ui: { ...s.ctx.ui, async confirm() {
    runGit(cwd, 'worktree', 'add', '-q', '-b', team.branch, join(cwd, 'new-checkout'));
    return true;
  } } } as ExtensionContext);
  assert.match(result, /no longer qualifies as gone/);
  assert.ok(getTeam(team.id));
});

test('a team_close dialog reports one Herdr blocked span, closed once however it ends', async t => {
  const saved = { ...process.env };
  t.after(() => { for (const key of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'HERDR_BIN_PATH']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  const cwd = checkout('close-blocked');
  emptyCommit(cwd);
  closureFixture(cwd, 'blocked-single');
  closureFixture(cwd, 'blocked-gone', true);
  Object.assign(process.env, { HERDR_ENV: '1', HERDR_PANE_ID: 'close-pane', HERDR_SOCKET_PATH: join(temp, 'close.sock'), HERDR_BIN_PATH: join(temp, 'no-herdr') });
  const s = session(cwd, 'close-blocked-owner', false, undefined, 'claude');
  await installSession(s);
  await s.emit('session_start', { reason: 'startup' });
  const tool = s.tools.get('team_close')!;
  const dialog = (confirm: (title: string) => Promise<boolean>) => ({ ...s.ctx, hasUI: true, ui: { ...s.ctx.ui, confirm } }) as ExtensionContext;
  const close = (ctx: ExtensionContext, input: object = { team: 'blocked-single' }) => tool.execute('close', input, undefined, undefined, ctx);
  const active = () => (s.blocked as { active: boolean }[]).map(b => b.active);
  const open = (id: string) => existsSync(join(root, 'pending', `close-blocked-owner--${id}.json`));

  // Refusal and cancellation both come back as false; each opens and closes one span.
  let seen: boolean[] = [];
  assert.match((await close(dialog(async title => { seen.push(open('blocked-single')); assert.deepEqual(s.blocked, [{ active: true, label: title }]); return false; }))).content[0].text, /Not approved/);
  assert.deepEqual(seen, [true]);
  assert.deepEqual(active(), [true, false]);
  assert.match((s.blocked[0] as { label: string }).label, /Close team blocked-single\?$/);
  assert.ok(!open('blocked-single'));

  // An exception closes the span too and still releases the request record.
  s.blocked.length = 0;
  await assert.rejects(close(dialog(async () => { throw new Error('dialog broke'); })), /dialog broke/);
  assert.deepEqual(active(), [true, false]);
  assert.ok(!open('blocked-single'));

  // Bulk close from the tool is a turn dialog; the same close from the slash command is not.
  s.blocked.length = 0;
  assert.match((await close(dialog(async () => false), { gone: true })).content[0].text, /Not approved/);
  assert.deepEqual(active(), [true, false]);
  assert.match((s.blocked[0] as { label: string }).label, /Close 1 gone team/);
  s.blocked.length = 0;
  await s.commands.get('team')!('close --gone', dialog(async () => false));
  assert.deepEqual(s.blocked, []);

  // Without a UI nothing waits for the user, so nothing is reported.
  await assert.rejects(close(s.ctx), /needs the user's confirmation/);
  assert.match((await close(s.ctx, { gone: true })).content[0].text, /Nothing closed/);
  assert.deepEqual(s.blocked, []);

  // The session ends with the dialog open: its span closes then, and the late answer adds nothing
  // that could cancel a span another dialog has opened since.
  let answer!: (ok: boolean) => void;
  const pending = close(dialog(() => new Promise<boolean>(resolve => { answer = resolve; })));
  await waitFor(() => s.blocked.length === 1);
  await s.emit('session_shutdown', { reason: 'reload' });
  assert.deepEqual(active(), [true, false]);
  s.api.events.emit('herdr:blocked', { active: true, label: 'Next session asks' });
  answer(true);
  assert.match((await pending).content[0].text, /Not approved/);
  assert.deepEqual(active(), [true, false, true]);
  assert.ok(getTeam('blocked-single'), 'a dialog answered after shutdown does not close the team');

  // Outside Herdr nothing is sent.
  delete process.env.HERDR_ENV;
  s.blocked.length = 0;
  await close(dialog(async () => false));
  assert.deepEqual(s.blocked, []);
});

test('only the main prompt gives one line of guidance on delegating worktree branches', async t => {
  const cwd = checkout('worktree-prompt');
  const { emit } = session(cwd, 'worktree-prompt-owner', true);
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const prompt = await mainPrompt(emit);
  const guide = '- To split one goal into parallel branches, give each member_run its own worktree. Do not open a separate session or team per branch unless the user asks for one or the pieces are unrelated.';
  const lines = prompt.split('\n');
  assert.deepEqual(lines.filter(line => line.includes('parallel branches')), [guide]);
  assert.match(lines[lines.indexOf(guide) - 1], /^- Delegate when work spans several steps or files:/);
  assert.ok(!leadPrompt({ ...fixture('worktree-lead-prompt', cwd), preset: 'test' }, sessionPresets).includes(guide));
});

test('main mode appends a fixed agy section without changing the ordinary prompt, and retries on reload', async t => {
  const cwd = checkout('agy-prompt');
  const key = 'agy-prompt-owner';
  const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
  const { readSpec, readStatus, runDir, runIds } = await import('./runtime/native/store.ts');
  const load = () => ({ presets: sessionPresets, problems: {}, warnings: {}, dropped: {} });
  const baseline = session(cwd, 'agy-baseline-owner', true, load);
  let hellos = 0;
  baseline.listeners.set(ACP_HELLO, () => { hellos++; });
  const sections = async (emit: ReturnType<typeof session>['emit']) => {
    const text: Record<string, string> = {};
    await emit('before_agent_start', { systemPromptOptions: { sections: text } });
    return text;
  };
  await baseline.emit('session_start', { reason: 'startup' });
  const before = await sections(baseline.emit);
  assert.deepEqual(Object.keys(before), ['pi-team-main']);
  assert.equal(hellos, 0);
  await baseline.emit('session_shutdown', { reason: 'quit' });

  let available = false;
  let description = 'Edits code.';
  const make = () => {
    const s = session(cwd, key, true, () => ({ ...load(), presets: { test: { ...sessionPresets.test,
      agy: { runtime: 'acp:agy', models: [], description } } } }));
    s.listeners.set(ACP_HELLO, value => {
      const event = value as import('./runtime/acp/contract.ts').AcpHello;
      hellos++;
      event.reply = { version: 1, bridgeVersion: 'mock', hostCommand: JSON.parse(process.env.PI_TEAM_PI_COMMAND!),
        agents: [{ id: 'agy', available, reason: 'Antigravity CLI is not installed here.' }] };
    });
    return s;
  };
  const s = make();
  await s.emit('session_start', { reason: 'startup' });
  assert.equal(hellos, 0);
  const first = await sections(s.emit);
  assert.equal(first['pi-team-main'], before['pi-team-main']);
  assert.equal(first['pi-team-agy'], undefined);
  available = true;
  assert.match(await s.run('agy') ?? '', /Antigravity CLI is not installed here\./);
  assert.deepEqual(await sections(s.emit), first);
  assert.equal(hellos, 1);
  await s.emit('session_shutdown', { reason: 'reload' });
  const reload = make();
  t.after(() => reload.emit('session_shutdown', { reason: 'quit' }));
  await reload.emit('session_start', { reason: 'reload' });
  const next = await sections(reload.emit);
  assert.equal(next['pi-team-main'], before['pi-team-main']);
  assert.match(next['pi-team-agy'], /- agy: Edits code\./);
  description = 'New description.';
  assert.deepEqual(await sections(reload.emit), next);
  assert.equal(hellos, 2);
  assert.equal(await reload.run('agy'), undefined);
  const [run] = runIds(reload.team().id);
  await waitFor(() => readStatus(reload.team().id, run)?.state === 'done');
  const spec = readSpec(reload.team().id, run)!;
  assert.equal(spec.runtime, 'acp:agy');
  const { argv, env } = JSON.parse(readFileSync(join(runDir(reload.team().id, run), 'args.json'), 'utf8'));
  assert.deepEqual(argv, ['-e', fileURLToPath(new URL('./child.ts', import.meta.url)), '--session', spec.sessionFile, '--cwd', cwd]);
  assert.equal(env.PI_TEAM_ID, reload.team().id);
  assert.equal(hellos, 2);
});

test('Gemini presets keep the task routing guidance in lead and main prompts with a working bridge', async t => {
  const cwd = checkout('agy-task-guidance');
  const catalog = presetCatalog(cwd);
  const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
  const { attachNativeLead } = await import('./native-lead.ts');
  for (const preset of ['gemini', 'mix-gemini']) {
    const s = session(cwd, `agy-guidance-${preset}`, true, () => catalog, preset);
    s.listeners.set(ACP_HELLO, value => {
      (value as import('./runtime/acp/contract.ts').AcpHello).reply = { version: 1, bridgeVersion: 'mock',
        agents: [{ id: 'agy', available: true }], hostCommand: ['mock-agy-host'] };
    });
    await s.emit('session_start', { reason: 'startup' });
    t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
    const taskGuide = /^- task: implementation, debugging and fixes/m;
    const lead = session(cwd, `lead-agy-guidance-${preset}`, false);
    lead.listeners.set(ACP_HELLO, s.listeners.get(ACP_HELLO)!);
    const team = { ...fixture(`lead-agy-guidance-${preset}`, cwd), preset };
    await attachNativeLead(lead.api, team, catalog.presets, { row: () => undefined });
    t.after(() => lead.emit('session_shutdown', { reason: 'quit' }));
    const leadAgy = (await promptSections(lead.emit))['pi-team-agy'];
    assert.match(leadAgy, taskGuide, preset);
    const sections = await promptSections(s.emit);
    assert.match(sections['pi-team-main'], taskGuide, preset);
    assert.match(sections['pi-team-agy'], /^- task:/m, preset);
    for (const agySection of [leadAgy, sections['pi-team-agy']]) {
      if (preset === 'mix-gemini') assert.match(agySection, /^- agy: Generate and edit images.*delegate implementation to task/m);
      else assert.doesNotMatch(agySection, /^- agy:/m);
    }
  }
});

test('ordinary built-in presets neither probe the bridge nor add an ACP prompt section', async t => {
  const cwd = checkout('native-default-prompts');
  const catalog = presetCatalog(cwd);
  const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
  for (const preset of ['mix', 'claude', 'codex']) {
    const s = session(cwd, `native-default-${preset}`, true, () => catalog, preset);
    let hellos = 0;
    s.listeners.set(ACP_HELLO, () => { hellos++; });
    await s.emit('session_start', { reason: 'startup' });
    t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
    const sections = await promptSections(s.emit);
    assert.match(sections['pi-team-main'], /^- task:/m, preset);
    assert.equal(sections['pi-team-agy'], undefined, preset);
    assert.doesNotMatch(await s.run('agy') ?? '', /Use one of:.*\bagy\b/, preset);
    assert.equal(hellos, 0, preset);
  }
});

test('restored mix-gemini hides unavailable ACP roles but shows diagnostics without another hello', async t => {
  const cwd = checkout('agy-preset-switch');
  const s = session(cwd, 'agy-preset-switch-owner', false, undefined, 'mix-gemini');
  const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
  let hellos = 0;
  s.listeners.set(ACP_HELLO, value => {
    hellos++;
    (value as import('./runtime/acp/contract.ts').AcpHello).reply = { error: 'Unsupported pi version 1.9.0' };
  });
  await installSession(s);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  assert.equal(s.team().preset, 'mix-gemini');
  assert.equal(hellos, 0);
  Object.assign(s.ctx, { hasUI: true });
  const command = (args: string) => s.commands.get('team')!(args, s.ctx);
  const sections = async () => {
    const text: Record<string, string> = {};
    await s.emit('before_agent_start', { systemPromptOptions: { sections: text } });
    return text;
  };
  const restored = await sections();
  assert.equal(restored['pi-team-agy'], undefined);
  assert.doesNotMatch(restored['pi-team-main'], /Unsupported pi version|^- (task|agy):/m);
  assert.deepEqual(await sections(), restored);
  const reason = /Antigravity CLI: .*Unsupported pi version 1\.9\.0/;
  assert.equal(s.notices.filter(([text, kind]) => kind === 'warning' && /Roles task of this preset.*Unsupported pi version 1\.9\.0/.test(text)).length, 1);
  assert.equal(hellos, 1);
  await command('routes --text');
  const routes = s.notices.at(-1)![0];
  assert.match(routes, /^agy\s+acp:agy \(unavailable\)$/m);
  assert.match(routes, /^task\s+acp:agy\/gemini-4-neon:high \(unavailable\)$/m);
  assert.match(routes, reason);
  assert.match(await s.run('agy') ?? '', /Unsupported pi version 1\.9\.0/);
  await command('preset show mix-gemini --text');
  assert.match(s.notices.at(-1)![0], /agy: acp:agy \(unavailable\)/);
  assert.match(s.notices.at(-1)![0], reason);
  await command('preset show gemini --text');
  assert.match(s.notices.at(-1)![0], /task: acp:agy.*\(unavailable\)/);
  assert.match(s.notices.at(-1)![0], reason);

  await command('main mix');
  const mix = await sections();
  assert.equal(mix['pi-team-agy'], undefined);
  assert.match(mix['pi-team-main'], /^- task:/m);
  await command('routes --text');
  assert.doesNotMatch(s.notices.at(-1)![0], /^agy\s|Unsupported pi version/m);
  for (const preset of ['mix-gemini', 'gemini']) {
    await command(`main ${preset}`);
    assert.match(s.notices.at(-1)![0], new RegExp(`Preset ${preset} runs task.*Unsupported pi version`));
    assert.equal(s.team().preset, 'mix');
    assert.deepEqual(await sections(), mix);
  }
  assert.equal(hellos, 1, 'prompt, commands, and views use the same hello result');
});

test('an unavailable Gemini default can start main mode without probing until the first prompt', async t => {
  const cwd = checkout('agy-startup-default');
  const s = session(cwd, 'agy-default-owner', true, () => presetCatalog(cwd));
  Object.assign(s.ctx.sessionManager, { getBranch: () => [] });
  Object.assign(s.ctx, { hasUI: true });
  const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
  let hellos = 0;
  writeJson(mainConfigPath, { preset: 'gemini', keep: 1 });
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  t.after(() => rmSync(mainConfigPath, { force: true }));
  s.listeners.set(ACP_HELLO, value => {
    hellos++;
    (value as import('./runtime/acp/contract.ts').AcpHello).reply = { error: 'Unsupported pi version 1.9.0' };
  });
  await s.emit('session_start', { reason: 'startup' });
  assert.equal(s.main.preset(), 'gemini');
  assert.equal(hellos, 0);
  assert.equal((await promptSections(s.emit))['pi-team-agy'], undefined);
  assert.match(s.notices.at(-1)![0], /Roles task.*Unsupported pi version 1.9.0/);
  assert.equal(hellos, 1);
  assert.match(await s.main.command('mix-gemini --default', s.ctx), /Host default set to mix-gemini/);
  assert.match(s.notices.at(-1)![0], /Default saved.*Unsupported pi version 1.9.0/);
  assert.equal(s.main.preset(), 'gemini');
  assert.deepEqual(readJson(mainConfigPath), { preset: 'mix-gemini', keep: 1 });
  assert.equal(hellos, 1);
});

test('main mode reconciles added and removed roles without restarting', async t => {
  const cwd = checkout('live-roles');
  let presets = structuredClone(sessionPresets);
  const { agents, emit, main, run } = session(cwd, 'live-roles-owner', true, () => ({ presets, problems: {}, warnings: {}, dropped: {} }));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const prompt = () => mainPrompt(emit);
  assert.match(await prompt(), /^- scout\b/m);
  assert.ok(agents.has('scout'));

  const { scout, ...remaining } = presets.test;
  presets = { test: { ...remaining, artist: { models: scout.models, description: 'Illustrates.' } } };
  const refreshed = await prompt();
  assert.doesNotMatch(refreshed, /^- scout\b/m);
  assert.match(refreshed, /^- artist: Illustrates\./m);
  assert.ok(!agents.has('scout'));
  assert.ok(agents.has('artist'));
  assert.equal(main.preset(), 'test');
  assert.match(await run('scout') ?? '', /^Role scout is not available in preset test\. Use one of: .*artist/);

  // A preset edit between the prompt and a tool call must take effect too.
  delete presets.test.artist;
  assert.match(await run('artist') ?? '', /^Role artist is not available in preset test/);
  assert.ok(!agents.has('artist'));
  assert.ok(agents.has('task'));
});

test('main mode gives the reason when its active preset becomes invalid or missing', async t => {
  const cwd = checkout('live-preset-errors');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const writePreset = (roles: object) => writeJson(file, { version: 2, presets: { test: { roles } } });
  const orchestrator = { models: ['mock/main:off'] };
  const scout = { models: ['mock/member:off'], description: 'Inspect.' };
  writePreset({ orchestrator, scout });
  const { agents, emit, run } = session(cwd, 'live-preset-errors-owner', true, () => presetCatalog(cwd));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  assert.ok(agents.has('scout'));

  writePreset({ orchestrator: { models: ['@missing'] }, scout });
  const invalid = 'Preset test is invalid: role orchestrator uses slot @missing, which this preset does not define';
  assert.ok((await mainPrompt(emit)).includes(invalid));
  assert.equal(agents.size, 0);
  assert.equal(await run('scout'), `${invalid}. Check the preset, then run /reload or /team main test.`);

  writeJson(file, { version: 3 });
  const unreadable = `Cannot read preset test: Unsupported presets version in ${file}: 3`;
  assert.ok((await run('scout'))?.includes(unreadable));
  assert.ok((await mainPrompt(emit)).includes(unreadable));

  rmSync(file);
  assert.match(await run('scout') ?? '', /^Unknown preset: test\. Check the preset/);
  assert.match(await mainPrompt(emit), /Unknown preset: test\. Delegation is unavailable/);
  writePreset({ orchestrator, scout });
  await mainPrompt(emit);
  assert.ok(agents.has('scout'));
});

test('main mode refuses a formerly registered role when a live preset edit drops it', async t => {
  const cwd = checkout('live-preset-warnings');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const retired = { models: ['mock/member:off'], readOnly: true };
  const writePatch = (description?: string) => writeJson(file, { version: 2, presets: {
    mix: { roles: { retired: { ...retired, description } } },
  } });
  writePatch('A temporary role.');
  const { agents, ctx, emit, notices, run } = session(cwd, 'live-preset-warnings-owner', true, () => presetCatalog(cwd), 'mix');
  ctx.hasUI = true;
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  assert.ok(agents.has('retired'));
  assert.equal(notices.length, 0);

  writePatch();
  const reason = presetCatalog(cwd).dropped.mix?.retired;
  assert.ok(reason);
  assert.equal(await run('retired'), reason);
  assert.doesNotMatch(reason, /\/reload/);
  assert.ok(!agents.has('retired'));
  assert.ok(agents.has('scout'));
  assert.deepEqual(notices, [[`Warning: ${reason}`, 'warning']]);
});

test('main mode hides host skills from the active preset only in the prompt', async t => {
  const cwd = checkout('host-skill-filter');
  const hostFile = join(root, 'presets.json');
  const projectFile = join(cwd, '.pi/teams/presets.json');
  const names = ['cloudflare', 'reference-to-3d', 'host-optional-fixture', 'host-core-fixture', 'other-preset-fixture',
    'lead-only-fixture', 'herdr-agent-messenger', 'fluent-korean', 'bitwarden-agent', 'remote-adb', 'report-page', 'herdr-gpui-browser'];
  const home = checkout('host-skill-filter-home');
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(hostFile, { force: true });
  });
  const skillDir = join(home, '.agents/skills');
  for (const name of names) {
    const dir = join(skillDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture ${name}.\n---\nWorkflow for ${name}.\n`);
  }
  writeJson(hostFile, { version: 2, presets: {
    mix: { roles: { orchestrator: { skills: ['lead-only-fixture'] }, 'cloud-dev': { optionalSkills: ['host-optional-fixture'] } } },
    other: { extends: 'mix', roles: { 'cloud-dev': { skills: ['other-preset-fixture'] } } },
  } });
  const writeRoles = (roles: object) => writeJson(projectFile, { version: 2, presets: { mix: { roles } } });
  writeRoles({ 'cloud-dev': { core: ['host-core-fixture'] } });
  const load = () => presetCatalog(cwd);
  const runtime = session(cwd, 'host-skill-filter-owner', true, load, 'mix');
  const ordinary = session(cwd, 'no-skill-filter-owner', true, load, null);
  const original = loadSkills({ cwd, agentDir: join(temp, 'agent'), skillPaths: [skillDir], includeDefaults: false }).skills;
  Object.freeze(original);
  const turn = async ({ emit }: typeof runtime, skills: Skill[] = original) => {
    const options = { sections: {}, skills };
    await emit('before_agent_start', { systemPromptOptions: options });
    return { skills: options.skills, text: formatSkillsForPrompt(options.skills) };
  };
  t.after(async () => {
    await runtime.emit('session_shutdown', { reason: 'quit' });
    await ordinary.emit('session_shutdown', { reason: 'quit' });
  });
  await ordinary.emit('session_start', { reason: 'startup' });
  assert.equal((await turn(ordinary)).skills, original);
  await runtime.emit('session_start', { reason: 'startup' });
  const hidden = ['cloudflare', 'reference-to-3d', 'host-optional-fixture', 'host-core-fixture'];
  const first = await turn(runtime);
  assert.match(first.text, /<available_skills>/);
  assert.deepEqual(first.skills, original.filter(skill => !hidden.includes(skill.name)));
  assert.deepEqual([...first.text.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]), first.skills.map(skill => skill.name));
  assert.equal((await turn(runtime)).text, first.text);

  const cloud = runtime.agents.get('cloud-dev')!;
  for (const name of ['cloudflare', 'host-optional-fixture']) assert.ok(cloud.skills.includes(name));
  assert.match(cloud.systemPrompt, /Core skill host-core-fixture:.*\n\nWorkflow for host-core-fixture\./);
  assert.ok(runtime.agents.get('modeler')!.skills.includes('reference-to-3d'));
  const loaded = await runtime.tools.get('team_role_skills')!.execute('load-cloud', { action: 'load', role: 'cloud-dev' });
  assert.match(loaded.content[0].text, /Loaded cloud-dev skills:/);
  assert.match(loaded.content[0].text, /Core skill host-core-fixture/);
  assert.match(loaded.content[0].text, /- cloudflare: Fixture cloudflare\./);
  assert.match(loaded.content[0].text, /- host-optional-fixture: Fixture host-optional-fixture\./);
  assert.equal((await turn(runtime)).text, first.text);

  writeRoles({ 'cloud-dev': { description: 'Updated description.', core: ['host-core-fixture'] } });
  assert.equal((await turn(runtime)).text, first.text);
  writeRoles({});
  const changed = await turn(runtime);
  assert.deepEqual(changed.skills, original.filter(skill => !hidden.slice(0, 3).includes(skill.name)));
  assert.equal((await turn(runtime)).text, changed.text);
  writeRoles({ 'cloud-dev': null });
  assert.deepEqual((await turn(runtime)).skills, original.filter(skill => skill.name !== 'reference-to-3d'));
  await runtime.main.command('off', runtime.ctx);
  assert.equal((await turn(runtime)).skills, original);
});

test('lead and main prompts list planner and route features through plan review before implementation', async t => {
  const preset = 'mix';
  const cwd = checkout('planner-prompt');
  const catalog = presetCatalog(cwd);
  const s = session(cwd, 'planner-prompt-owner', true, () => catalog, preset);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const team = { ...fixture('planner-prompt-lead', cwd), preset };
  const lead = leadPrompt(team, catalog.presets);
  const main = await mainPrompt(s.emit);
  assert.ok(s.agents.has('planner'));
  const description = catalog.presets[preset].planner.description;
  assert.ok(lead.split('\n').includes(`- planner (read-only): ${description}`));
  assert.ok(main.split('\n').includes(`- planner: ${description}`));
  const route = /^- planner: for features spanning multiple files or steps, get a plan, then have reviewer check it against the goal and done criteria before delegating implementation\. Skip this sequence for small fixes\.$/m;
  for (const prompt of [lead, main]) assert.match(prompt.split('When to use the common roles:\n')[1] ?? '', route);
  delete catalog.presets[preset].planner;
  const leadBefore = leadPrompt(team, catalog.presets);
  const mainBefore = await mainPrompt(s.emit);
  assert.doesNotMatch(leadBefore, /^- planner\b/m);
  assert.doesNotMatch(mainBefore, /^- planner\b/m);
  assert.equal(lead.replace(/^- planner\b.*\n/gm, ''), leadBefore);
  assert.equal(main.replace(`- planner: ${description}\n\n`, '').replace(/^- planner\b.*\n/gm, ''), mainBefore);
});

test('lead and main prompts share one review-depth and rework rule that keeps independent review for high risk', async t => {
  const cwd = checkout('review-depth');
  const catalog = presetCatalog(cwd);
  const s = session(cwd, 'review-depth-owner', true, () => catalog, 'mix');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const lead = leadPrompt({ ...fixture('review-depth-lead', cwd), preset: 'mix' }, catalog.presets);
  const main = await mainPrompt(s.emit);
  for (const prompt of [lead, main]) {
    assert.ok(prompt.includes(reviewDepthGuide) && prompt.includes(reworkGuide) && prompt.includes(criteriaGuide));
    assert.match(prompt, /Keep independent review of code a member changed[^\n]+For low risk, the reviewer checks the changed parts and the verification evidence the implementer reported\. For high risk, it reviews independently and runs the verification itself\./);
    assert.match(prompt, /re-review only the fixes, passing the earlier findings and the changed files/);
    assert.match(prompt, /files and evidence checked \(paths\), checks run and their results, earlier findings, and what changed since[^\n]+keeps failing, recheck the brief and the approach/);
    assert.match(prompt, /^- reviewer: after a member changes code and before you report it to the user as done\./m);
    assert.doesNotMatch(prompt, /no separate reviewer|high-risk change/);
  }
  assert.match(lead, /Review and verification go to reviewer, qa-tester or vision\./);
  // The shared criteria rule names the runtime inputs and keeps decisions, facts and judgments apart.
  assert.match(criteriaGuide, /member_run `criteria`[^\n]+`criteriaFrom: <run id>`[^\n]+never retype it/);
  assert.match(criteriaGuide, /what the user approved \(quote it\) and verified facts \(path:line[^\n]+`Judgment:`[^\n]+never carry a condition the user did not give; the unstated-conditions rule comes first\./);
  assert.match(criteriaGuide, /member_resume keeps the criteria its run had and cannot change them[^\n]+do not resume: start a new member_run with new `criteria`[^\n]+never an earlier one\'s\./);
  assert.match(reworkGuide, /Name this round's cause[^\n]+keep the shared criteria unless the user changed the request\.$/);
  // Rework follows P0 and P1 (unmet criteria included); P2 is optional and never hides a real defect.
  assert.match(reworkGuide, /one rework round for all P0 and P1 findings together: bugs, regressions, security flaws and unmet criteria must be fixed\. P2 is optional: do not start a round for P2 alone[^\n]+never dismiss a real defect because of its label\. A request unrelated to the earlier work is not rework: give it new criteria\. A change or addition the user makes to the same task is rework with cause requirement-change \(delegate it with new criteria[^\n]+a P2 fix the user chooses to adopt is rework with cause optional-improvement\./);
  assert.doesNotMatch(reworkGuide, /Defect/);
  assert.match(roleBriefGuide, /^- Implement: [^\n]+evidence per done-when criterion, and checks not run with the reason\.$/m);
  assert.match(roleBriefGuide, /^- Review: [^\n]+P0 and P1 must be fixed \(unmet criteria included\), P2 is optional\.$/m);
  // Role-by-role briefs are main-mode guidance; a worktree lead keeps its eight headings and gets the criteria link instead.
  assert.ok(main.includes(roleBriefGuide) && !lead.includes(roleBriefGuide));
  for (const label of ['Investigate', 'Plan', 'Implement', 'Review', 'Rework']) assert.match(roleBriefGuide, new RegExp(`^- ${label}: `, 'm'));
  assert.doesNotMatch(main, /^## (?:Goal|Done when) - /m);
  assert.match(lead, /^## Goal - one sentence\.$/m);
  assert.match(lead, /^The shared criteria you pass with member_run criteria or criteriaFrom are the request-wide Goal, Do not/m);
  assert.doesNotMatch(main, /^The shared criteria you pass with member_run/m);
});

test('game roles run without experience-engine and only ux-reviewer lists it when model-invocable', async t => {
  const cwd = checkout('experience-engine');
  const load = () => presetCatalog(cwd);
  const s = session(cwd, 'experience-engine-owner', true, load, 'mix');
  const name = 'experience-engine';
  const skillDir = join(temp, 'agent', 'skills', name);
  const roles = ['game-dev', 'ux-reviewer'];
  t.after(async () => {
    await s.emit('session_shutdown', { reason: 'quit' });
    rmSync(skillDir, { recursive: true, force: true });
  });
  await s.emit('session_start', { reason: 'startup' });
  const guide = /^- ux-reviewer: start a fresh member to evaluate game design; do not have the game-dev that implemented it evaluate its own work\.$/m;
  assert.match(await mainPrompt(s.emit), guide);
  const { presets } = load();
  const team = { ...fixture('experience-engine-lead', cwd), preset: 'mix' };
  assert.match(leadPrompt(team, presets), guide);
  assert.doesNotMatch(leadPrompt(team, { mix: { 'game-dev': presets.mix['game-dev'] } }), guide);
  assert.equal(presets.mix['ux-reviewer'].readOnly, true);
  for (const role of roles) {
    assert.equal(s.agents.get(role)?.skills.includes(name), false, role);
    const task = `Handle a request for ${role}`;
    const result = await s.tools.get('member_run')!.execute('missing-experience-engine', { role, task, background: false }, undefined, undefined, s.ctx);
    assert.ok(result.content[0].text.includes(`echo: ${task}`), result.content[0].text);
  }
  mkdirSync(skillDir, { recursive: true });
  for (const disabled of [true, false]) {
    writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: Test fixture.${disabled ? '\ndisable-model-invocation: true' : ''}\n---\nFixture body.\n`);
    await mainPrompt(s.emit);
    assert.ok(!s.agents.get('game-dev')?.skills.includes(name));
    assert.equal(s.agents.get('ux-reviewer')?.skills.includes(name), !disabled);
  }
});

test('main mode keeps repository skill scoping and treats skills at home as host skills', async t => {
  const name = 'team-retro-review'; // The shipped preset assigns this name to task, not reviewer.
  const hostName = 'host-assigned-fixture';
  const hostPresetFile = join(root, 'presets.json');
  writeJson(hostPresetFile, { version: 2, presets: { mix: { roles: { task: { optionalSkills: [hostName] } } } } });
  t.after(() => rmSync(hostPresetFile, { force: true }));
  const previousHome = process.env.HOME;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const home = checkout('skill-home');
  process.env.HOME = home;
  for (const cwd of [checkout('skill-project'), home]) {
    const isHome = cwd === home;
    const files = [name, hostName].map(skill => {
      const dir = join(cwd, isHome ? '.agents/skills' : '.pi/skills', skill);
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'SKILL.md');
      writeFileSync(filePath, `---\nname: ${skill}\ndescription: A fixture skill.\n---\nContent.\n`);
      return { name: skill, filePath };
    });
    const { agents, emit } = session(cwd, isHome ? 'skills-home-owner' : 'skills-project-owner', true, () => presetCatalog(cwd), 'mix');
    t.after(() => emit('session_shutdown', { reason: 'quit' }));
    const promptSkills = async () => {
      const options = { sections: {}, skills: files };
      await emit('before_agent_start', { systemPromptOptions: options });
      return options.skills.map(s => s.name);
    };
    await emit('session_start', { reason: 'startup' });
    assert.deepEqual(await promptSkills(), isHome ? [] : [name, hostName]);
    assert.ok(agents.get('reviewer')?.skills.includes(name));
    assert.ok(agents.get('reviewer')?.skills.includes(hostName));
    const localPresetFile = join(cwd, '.pi/teams/presets.json');
    if (!isHome) {
      mkdirSync(dirname(localPresetFile), { recursive: true });
      symlinkSync(hostPresetFile, localPresetFile);
      assert.deepEqual(await promptSkills(), [name, hostName]);
      assert.ok(agents.get('reviewer')?.skills.includes(hostName));
      rmSync(localPresetFile);
    }
    writeJson(localPresetFile, { version: 2, presets: { mix: { roles: { task: { skills: [name] } } } } });
    assert.deepEqual(await promptSkills(), isHome ? [] : [hostName]);
    assert.equal(agents.get('reviewer')?.skills.includes(name), isHome);
    assert.ok(agents.get('reviewer')?.skills.includes(hostName));
    assert.ok(agents.get('task')?.skills.includes(name));
  }
});

test('restored main mode keeps mix members and does not repeat a dropped-role warning after reload', async t => {
  const cwd = checkout('restored-mix');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const load = () => presetCatalog(cwd);
  const expected = Object.keys(load().presets.mix).filter(role => role !== 'orchestrator' && role !== 'image')
    .sort();
  const models = ['anthropic/claude-opus-5-5:max'];
  writeJson(file, { version: 2, presets: { mix: { roles: { modeler: { models }, 'mech-modeler': { models } } } } });
  const make = () => {
    const runtime = session(cwd, 'restored-mix-owner', true, load, 'mix');
    runtime.ctx.hasUI = true;
    t.after(() => runtime.emit('session_shutdown', { reason: 'quit' }));
    return runtime;
  };
  const first = make();
  await first.emit('session_start', { reason: 'startup' });
  const reason = load().dropped.mix?.['mech-modeler'];
  assert.ok(reason?.startsWith(`${file}: preset mix dropped role mech-modeler`));
  assert.equal(first.main.preset(), 'mix');
  assert.deepEqual([...first.agents.keys()].sort(), expected);
  assert.deepEqual(first.notices, [[`Warning: ${reason}`, 'warning']]);
  assert.doesNotMatch(await mainPrompt(first.emit), /^- mech-modeler\b/m);
  await mainPrompt(first.emit);
  assert.equal(first.notices.length, 1);
  await first.emit('session_shutdown', { reason: 'reload' });
  assert.equal(first.agents.size, 0);

  const reloaded = make();
  await reloaded.emit('session_start', { reason: 'reload' });
  assert.equal(reloaded.main.preset(), 'mix');
  assert.deepEqual([...reloaded.agents.keys()].sort(), expected);
  const refusal = await reloaded.run('mech-modeler');
  assert.equal(refusal, reason);
  assert.match(refusal!, /Add a one-line description or remove the role from that file\./);
  assert.doesNotMatch(refusal!, /\/reload/);
  await mainPrompt(reloaded.emit);
  await mainPrompt(reloaded.emit);
  assert.deepEqual(reloaded.notices, []);
});

test('main mode rebuilds a kept role only when its definition changes', async t => {
  const cwd = checkout('live-role-definition');
  const presets = structuredClone(sessionPresets);
  const { agents, emit } = session(cwd, 'live-role-definition-owner', true, () => ({ presets, problems: {}, warnings: {}, dropped: {} }));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const editor = agents.get('editor')!;
  const scout = agents.get('scout')!;
  await mainPrompt(emit);
  assert.equal(agents.get('editor'), editor);

  presets.test.editor = { ...presets.test.editor, readOnly: true, prompt: 'Inspect the change without editing.' };
  await mainPrompt(emit);
  const updated = agents.get('editor')!;
  assert.notEqual(updated, editor);
  assert.ok(!updated.tools.includes('edit'));
  assert.ok(updated.excludeTools.includes('edit'));
  assert.match(updated.systemPrompt, /Inspect the change without editing\./);
  assert.equal(agents.get('scout'), scout);
  await mainPrompt(emit);
  assert.equal(agents.get('editor'), updated);
});

test('both coordinator prompts delegate command-heavy work and consolidate user reports', async t => {
  const cwd = checkout('command-work');
  const { emit } = session(cwd, 'command-work-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const sections: Record<string, string> = {};
  await emit('before_agent_start', { systemPromptOptions: { sections } });
  const main = sections['pi-team-main'];
  const lead = leadPrompt({ ...fixture('lead-command-work', cwd), preset: 'test' }, sessionPresets);
  assert.match(main, /Do it yourself when it is quick:[^\n]+a single command\.$/m);
  assert.match(main, /Give each member a complete brief [^\n]+a report path if you want to choose one/);
  assert.match(lead, /Do it yourself when it is small:[^\n]+a git or file command with short output/);
  assert.match(lead, /## Report - [^\n]+name a path under artifacts\/ if the report should be archived with the team/);
  assert.match(lead, /Always delegate builds, tests[^\n]+even a single command/);
  for (const prompt of [main, lead]) {
    assert.match(prompt, /Delegate work that needs several commands, such as host deploys or rollouts, usage or log analysis, build checks, or scripts across hosts\.[^\n]+task or the specialist[^\n]+keep the result, not the raw command output/);
    assert.match(prompt, /use each result to move to the next step without reporting it to the user\. Report once at the end, summarizing from the members' report files or concise answers\./);
    assert.match(prompt, /Report immediately if a step fails or blocks, the user must decide or approve something, or the user is giving feedback on drafts\./);
  }
});

test('the lead prompt puts approved decisions and done criteria before editing guidance and the brief form', () => {
  const team = { ...fixture('lead-editing', checkout('lead-editing')), preset: 'test' };
  const prompt = leadPrompt(team, sessionPresets);
  assert.deepEqual(prompt.split('\n').filter(line => /read-only roles.*~\/\.cache\/pi-team\/reports\//i.test(line)).map(line => line.split(' - ')[0]), ['## Report']);
  assert.match(prompt, /Do not introduce conditions the user did not give when editing a brief or report\./);
  assert.match(prompt, /state the user's decisions and done criteria before supporting detail\.[^\n]+120 tests passed; no live session was checked\."\nBefore revising,[^\n]+checks not run\.[^\n]+\nEvery member task uses these headings/);
});

function retroFixture(id: string) {
  const cwd = checkout(id);
  execFileSync('git', ['-c', 'user.name=Retro Test', '-c', 'user.email=retro@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Base'], { cwd });
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const team = { ...fixture(id, cwd), preset: 'test', baseCommit };
  writeJson(join(teamDir(id), 'team.json'), team);
  const { api, tools } = session(cwd, `${id}-owner`, false);
  let done = 0;
  registerTeamReport(api, team, () => { done++; });
  const recordRun = (watchBash: number) => writeJson(join(statsDir, `${id}-lead.json`), {
    v: 1, team: id, preset: team.preset, repo: cwd, role: 'orchestrator', key: 'lead', sessionId: 'retro-lead',
    startedAt: 1, endedAt: 2, state: 'done', resumed: false, models: [], turns: 4, cost: 0, maxContext: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, skills: { listed: [], listedChars: 0, read: [] }, watchBash,
  } satisfies RunStat);
  const execute = async (status = 'done', quality?: object[]) =>
    (await tools.get('team_report')!.execute('report', { summary: 'Finished.', status, ...(quality && { quality }) })).content[0].text;
  return { team, recordRun, execute, done: () => done, summaryPath: join(teamDir(id), 'summary.md'), retroPath: join(teamDir(id), 'retro.md') };
}

test('team_report saves the full draft but does not ask for review without a signal', async () => {
  const { team, recordRun, execute, done, summaryPath, retroPath } = retroFixture('retro-no-signal');
  recordRun(9);
  assert.equal(await execute('working'), summaryPath);
  assert.equal(existsSync(retroPath), false);
  assert.equal(done(), 0);

  assert.equal(await execute(), [summaryPath, '', `Retrospective saved to ${retroPath}: no signals.`, `- ${closeGuide(team.id)}`].join('\n'));
  assert.equal(done(), 1);
  const full = readFileSync(retroPath, 'utf8');
  assert.match(full, /## Runs\n- lead [^\n]+watch calls 9\n\n## Signals\n- Nothing stands out\.\n$/);
  assert.equal(full, `${retroReport(team.id)}\n`);
});

test('team_report returns the full draft and review instructions when there is a signal', async () => {
  const { team, recordRun, execute, summaryPath, retroPath } = retroFixture('retro-with-signal');
  recordRun(10);
  const result = await execute();
  const full = retroReport(team.id);
  assert.match(full, /## Signals\n- The lead \(lead\) watched processes or logs in 10 shell calls:/);
  assert.equal(result, [summaryPath, '', full, '', retroAsk, `- ${closeGuide(team.id)}`].join('\n'));
  assert.equal(readFileSync(retroPath, 'utf8'), `${full}\n`);
});

test('team_report records quality before writing the draft, while member resumes keep it without inferring rework', async t => {
  const { team, execute, retroPath } = retroFixture('worktree-quality');
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const brief = 'Fix the timeout for the scheduled upload.';
  const track = async (key: string, sessionId: string, reason: 'startup' | 'resume', task = brief) => {
    const p: Participant = { key, role: 'task', state: 'working', pid: 0, at: now, sessionId, sideEffects: false, tokens: 0 };
    const { emit, api } = session(team.worktree, sessionId, false);
    trackRun(api, team, () => p);
    await emit('session_start', { reason });
    await emit('before_agent_start', { messageType: 'user', prompt: task, systemPrompt: '' });
    now += 100;
    p.result = '## Result: Adjusted the timeout.\n## Checks: None run.\n## Open issues: None.\n## Changed files: upload.ts\n## Artifacts: None.';
    p.state = 'done';
    writeJson(join(teamDir(team.id), 'members', `${key}.json`), p);
    await emit('agent_settled');
    return emit;
  };
  const state = (key: string) => loadStats().find(r => r.team === team.id && r.key === key);
  const shutdown = await track('task-1', 'quality-first', 'startup');
  assert.equal(state('task-1')?.quality?.coordinator, undefined);
  assert.match(await execute('done', [{ member: 'task-1', firstResultAccepted: false, reworkRounds: 2 }]), /Recorded quality for task-1/);
  assert.match(readFileSync(retroPath, 'utf8'), /## Quality\n- worktree.*accepted 0 yes, 1 no, 0 unknown; rework rounds 2.*user rejected or reverted 0 yes, 0 no, 1 unknown/);
  await shutdown('session_shutdown'); // The member's last save must not overwrite the lead's input.
  now += 100;
  await track('task-1', 'quality-first', 'resume', 'Apply the requested adjustment.');
  assert.deepEqual(state('task-1')?.quality?.coordinator, {
    firstResultAccepted: { value: false, source: 'team_report', at: 200 }, reworkRounds: { value: 2, source: 'team_report', at: 200 },
  });
  assert.equal(state('task-1')?.quality?.automatic?.resumeCount, 1);
  assert.equal(state('task-1')?.quality?.automatic?.candidateReworkCount, 0);
  assert.equal(state('task-1')?.quality?.automatic?.firstResultAt, 200);
  assert.equal(loadStats().filter(r => r.team === team.id && r.role === 'task').length, 1);
  now += 100;
  await track('task-2', 'quality-repeated', 'startup');
  now += 100;
  await track('task-3', 'quality-pointer', 'startup', 'Read `/tmp/brief.md` in full and do the work it describes.');
  assert.equal(state('task-2')?.quality?.automatic?.candidateReworkCount, 1);
  assert.equal(state('task-2')?.quality?.coordinator, undefined);
  assert.equal(state('task-3')?.quality?.automatic?.candidateReworkCount, undefined);
  assert.match(await execute('done', [{ member: 'task-2', followUp: true }]), /Recorded quality for task-2/);
  assert.equal(state('task-2')?.quality?.coordinator?.followUp?.value, true);
  assert.match(await execute('done', [{ member: 'task-2', reworkRounds: 4 }]), /Record task outcomes on the first run/);
  assert.equal(state('task-2')?.quality?.coordinator?.reworkRounds, undefined);
  assert.match(readFileSync(retroPath, 'utf8'), /accepted 0 yes, 1 no, 1 unknown; rework rounds 2 \(1 recorded, 1 unknown\); user rejected or reverted 0 yes, 0 no, 2 unknown; 1 confirmed follow-up run not applicable/);
  assert.match(await execute('done', [{ member: 'task-2', followUp: false }]), /Recorded quality for task-2/);
  assert.doesNotMatch(readFileSync(retroPath, 'utf8'), /confirmed follow-up/);
  // Causes belong to the confirmed rounds of the first run; a bad call changes nothing and the report still saves.
  assert.match(await execute('done', [{ member: 'task-1', reworkCauses: ['brief', 'implementation-defect', 'environment'] }]), /Quality recording did not complete: .*3 rework causes for 2 rework rounds/);
  assert.equal(state('task-1')?.quality?.coordinator?.reworkCauses, undefined);
  assert.match(await execute('done', [{ member: 'task-1', reworkCauses: ['brief'] }]), /Recorded quality for task-1/);
  assert.deepEqual(state('task-1')?.quality?.coordinator?.reworkCauses?.value, ['brief']);
  assert.match(readFileSync(retroPath, 'utf8'), /\n  Rework causes \(coordinator-stated\): brief 1; unknown 1 of 2 rounds\./);
  assert.match(leadPrompt(team, sessionPresets), /^- In your final team_report, include quality outcomes you know for delegated tasks\.\n- For each rework round whose cause you know, add its main cause to reworkCauses/m);
});

test('invalid optional quality does not block a final report or its retrospective', async () => {
  const { team, execute, done, summaryPath, retroPath } = retroFixture('invalid-report-quality');
  const unfinished: Participant = { key: 'task-1', role: 'task', state: 'failed', pid: 0, at: Date.now(), sessionId: 'failed-quality', sideEffects: false, tokens: 0 };
  const unsaved = { ...unfinished, key: 'task-2', state: 'done' as const };
  for (const p of [unfinished, unsaved]) writeJson(join(teamDir(team.id), 'members', `${p.key}.json`), p);
  assert.match(await execute('done', [{ member: unfinished.key, firstResultAccepted: false }]), /Quality recording did not complete: No finished member task-1/);
  assert.equal(done(), 1);
  assert.match(readFileSync(summaryPath, 'utf8'), /Status: done/);
  assert.ok(existsSync(retroPath));
  assert.match(await execute('done', [{ member: unsaved.key, firstResultAccepted: true }]), /Quality recording did not complete: No finished run record for task-2/);
  assert.equal(done(), 2);
});

test('closing the team refreshes the full draft before archiving it', async () => {
  const { team, recordRun, execute } = retroFixture('retro-close-refresh');
  recordRun(9);
  await execute();
  recordRun(10);
  closeTeam(team.id, false, false, true);
  const archived = readFileSync(join(root, 'archive', team.id, 'retro.md'), 'utf8');
  assert.match(archived, /## Signals\n- The lead \(lead\) watched processes or logs in 10 shell calls:/);
  assert.equal(archived, `${retroReport(team.id)}\n`);
});

test('the lead prompt gives the same retrospective guidance before and after a signal', () => {
  const { team, recordRun } = retroFixture('retro-static-prompt');
  assert.deepEqual(retroDraft(team.id), { text: `No run records for team ${team.id}.`, hasSignals: false });
  const prompt = leadPrompt(team, sessionPresets);
  assert.match(prompt, /^- When you finish with team_report status done, it saves a retrospective draft built from the run records\. Follow the review instructions briefly if it returns them; if it reports no signals, skip the review\.$/m);

  recordRun(9);
  assert.equal(retroDraft(team.id).hasSignals, false);
  assert.equal(leadPrompt(team, sessionPresets), prompt);
  recordRun(10);
  assert.equal(retroDraft(team.id).hasSignals, true);
  assert.equal(leadPrompt(team, sessionPresets), prompt);
});

test('scout telemetry saves distinct successful read paths without merging resumed reads', async t => {
  const cwd = checkout('scout-reads');
  const team = fixture('scout-reads', cwd);
  const { emit, api } = session(cwd, 'scout-reads-session', false);
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  const p: Participant = { key: 'scout-1', role: 'scout', state: 'done', pid: process.pid, at: Date.now(),
    sessionId: 'scout-reads-session', sideEffects: false, tokens: 0,
    result: '## Result: Read the code.\n## Checks: Source inspection.\n## Open issues: None.' };
  trackRun(api, team, () => p, role => role !== 'scout');
  await emit('session_start', { reason: 'startup' });
  const before = (prompt: string) => emit('before_agent_start', { systemPrompt: '', messageType: 'user', prompt });
  const read = async (path: string, isError = false) => {
    const event = { toolName: 'read', toolCallId: path };
    await emit('tool_execution_start', { ...event, args: { path } });
    await emit('tool_execution_end', { ...event, result: { content: [] }, isError });
  };
  await before('Goal: Inspect the repository.');
  await read('a.ts');
  await read(join(cwd, 'a.ts'));
  await read('b.ts', true);
  await read('/home/user/.pi/agent/teams/other-team/runs/r-abc12345-0000ff/result.md');
  await before('You are reviving a previous subagent conversation. Original run: scout-1');
  await read('c.ts');
  await emit('agent_settled');
  const run = loadStats().find(r => r.team === team.id);
  assert.equal(run?.resumed, true);
  assert.deepEqual(run?.readPaths, ['a.ts']);
  assert.deepEqual(run?.report?.missing, []);
});

test('member stats distinguish listed sources and full, partial and reference reads', async () => {
  const cwd = checkout('skill-sources');
  const team = fixture('skill-sources', cwd);
  const { emit, api } = session(cwd, 'skill-sources-member', false);
  const p: Participant = { key: 'task-1', role: 'task', state: 'working', pid: process.pid, at: Date.now(),
    sessionId: 'skill-sources-member', sideEffects: false, tokens: 0 };
  trackRun(api, team, () => p, undefined, { role: () => ({ models: [], skills: ['assigned'], optionalSkills: ['optional'] }) });
  await emit('session_start', { reason: 'startup' });
  const skill = (name: string, path: string) => `<skill><name>${name}</name><location>${path}/SKILL.md</location></skill>`;
  const assigned = join(cwd, '.pi/skills/assigned');
  const shared = join(cwd, '.omp/skills/shared');
  await emit('before_agent_start', { messageType: 'user', prompt: 'Goal: inspect skill usage.',
    systemPrompt: `<available_skills>${skill('assigned', assigned)}${skill('shared', shared)}${skill('optional', '/home/test/optional')}</available_skills>` });
  const read = async (path: string, limit?: number) => {
    const event = { toolName: 'read', toolCallId: path };
    await emit('tool_execution_start', { ...event, args: { path, limit } });
    await emit('tool_execution_end', { ...event, result: { content: [{ type: 'text', text: 'sample' }] }, isError: false });
  };
  await read(join(assigned, 'SKILL.md'));
  await read(join(shared, 'SKILL.md'), 1);
  await read(join(shared, 'references/example.json'));
  await emit('agent_settled');
  const stats = loadStats().find(r => r.team === team.id)?.skills;
  assert.deepEqual(stats?.sources, { assigned: ['role', 'repository'], shared: ['repository'], optional: ['optional'] });
  assert.deepEqual(stats?.read.map(x => [x.name, x.kind]), [['assigned', 'full'], ['shared', 'partial']]);
  assert.deepEqual(stats?.docs?.map(x => [x.name, x.file, x.kind]), [['shared', 'references/example.json', 'reference']]);
});

test('a lead run keeps each successful team_skills call with the order it showed', async () => {
  const cwd = checkout('lead-skill-searches');
  const team = fixture('lead-skill-searches', cwd);
  const { emit, api } = session(cwd, 'lead-skill-searches-session', false);
  const p: Participant = { key: 'lead', role: 'orchestrator', state: 'working', pid: process.pid, at: Date.now(),
    sessionId: 'lead-skill-searches-session', sideEffects: false, tokens: 0 };
  trackRun(api, team, () => p);
  await emit('session_start', { reason: 'startup' });
  const skillSearch = { method: 'semantic', limit: 3, shown: ['b', 'a'], query: 'puppy', role: 'task' };
  await emit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: { skillSearch } });
  await emit('tool_result', { toolName: 'team_skills', input: {}, isError: true, content: [], details: { skillSearch } });
  await emit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: {} });
  await emit('tool_result', { toolName: 'read', input: {}, isError: false, content: [], details: { skillSearch } });
  const run = loadStats().find(r => r.team === team.id);
  assert.equal(run?.skillSearches?.length, 1);
  assert.deepEqual({ ...run?.skillSearches?.[0], at: 0 }, { at: 0, ...skillSearch });
  assert.ok(Math.abs(run!.skillSearches![0].at - Date.now()) < 60_000);
  // A member never records searches, whatever its tools return.
  const { emit: memberEmit, api: memberApi } = session(cwd, 'lead-skill-searches-member', false);
  const m: Participant = { key: 'task-1', role: 'task', state: 'working', pid: process.pid, at: Date.now(), sessionId: 'lead-skill-searches-member', sideEffects: false, tokens: 0 };
  trackRun(memberApi, team, () => m);
  await memberEmit('session_start', { reason: 'startup' });
  await memberEmit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: { skillSearch } });
  await memberEmit('agent_settled');
  const saved = loadStats().find(r => r.team === team.id && r.role === 'task');
  assert.ok(saved);
  assert.equal(saved.skillSearches, undefined);
});

test('a lead run keeps a masked query and only the newest team_skills calls', async () => {
  const { registerTeamSkills } = await import('./index.ts');
  const { maxSkillSearches } = await import('./skill-hits.ts');
  const cwd = checkout('lead-skill-search-cap');
  const team = fixture('lead-skill-search-cap', cwd);
  const { emit, api } = session(cwd, 'lead-skill-search-cap-session', false);
  const p: Participant = { key: 'lead', role: 'orchestrator', state: 'working', pid: process.pid, at: Date.now(),
    sessionId: 'lead-skill-search-cap-session', sideEffects: false, tokens: 0 };
  trackRun(api, team, () => p);
  await emit('session_start', { reason: 'startup' });
  // With no provider on the event bus, the real tool records a keyword search.
  let execute!: (id: string, params: { query?: string }) => Promise<{ details?: unknown }>;
  registerTeamSkills({ events: { emit() {} }, registerTool: (t: { execute: typeof execute }) => { execute = t.execute; } } as unknown as ExtensionAPI, {}, cwd);
  // Assembled at run time so that secret scanners do not flag this fake token in the source.
  const fakeToken = 'sk-' + 'abc123DEF456' + 'ghi789JKL012' + 'mno345';
  const secret = await execute('t', { query: `deploy token=${fakeToken} now` });
  await emit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: secret.details });
  const kept = loadStats().find(r => r.team === team.id)?.skillSearches;
  assert.equal(kept?.length, 1);
  assert.match(String(kept?.[0].query), /^deploy .* now$/);
  assert.doesNotMatch(JSON.stringify(secret.details) + JSON.stringify(kept), /sk-abc123|DEF456/);
  for (let i = 0; i < maxSkillSearches + 5; i++) {
    await emit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: { skillSearch: { method: 'no-query', limit: 1, shown: [`n${i}`] } } });
  }
  const searches = loadStats().find(r => r.team === team.id)?.skillSearches ?? [];
  assert.equal(searches.length, maxSkillSearches);
  assert.deepEqual([searches[0].shown[0], searches.at(-1)?.shown[0]], ['n5', `n${maxSkillSearches + 4}`]);
});

test('live member turns and compactions send mail and save checkpoints for either team mode', async t => {
  writeJson(mainConfigPath, { checkpoint: { cost: 2, compactions: 1 } });
  t.after(() => rmSync(mainConfigPath, { force: true }));
  for (const mode of ['worktree', 'main'] as const) {
    const cwd = checkout(`checkpoint-${mode}`);
    const leadSession = mode === 'main' ? session(cwd, 'checkpoint-owner') : undefined;
    if (leadSession) {
      await leadSession.emit('session_start', { reason: 'startup' });
      t.after(() => leadSession.emit('session_shutdown', { reason: 'quit' }));
    }
    const team = leadSession?.team() ?? fixture('checkpoint-worktree', cwd);
    const { emit, api } = session(cwd, `checkpoint-${mode}`, false);
    const p: Participant = { key: 'task-1', role: 'task', state: 'working', pid: process.pid, at: Date.now(),
      sessionId: `checkpoint-${mode}`, sideEffects: false, tokens: 0 };
    trackRun(api, team, () => p, undefined, { checkpoints: true });
    await emit('session_start', { reason: 'startup' });
    await emit('tool_result', { toolName: 'write', input: { path: 'artifacts/sample.txt' }, isError: false });
    await emit('session_compact');
    const turn = (total: number) => emit('turn_end', { message: { role: 'assistant', provider: 'test', model: 'test',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total } } } });
    await turn(2); // Already notified at this level via compaction.
    await turn(2); // Crosses the next level via cost.
    const run = loadStats().find(r => r.team === team.id);
    assert.equal(run?.teamKind, mode);
    assert.deepEqual(run.checkpoints?.map(n => [n.level, n.cost, n.turns, n.compactions]), [[1, 0, 0, 1], [2, 4, 2, 1]]);
    for (const checkpoint of run.checkpoints ?? []) {
      const mail = readJson<{ from: string; to: string; body: string; passive?: boolean }>(join(teamDir(team.id), 'inbox', 'lead', `${checkpoint.mailId}.json`));
      assert.equal(mail?.from, `task-1@${team.id}`);
      assert.equal(mail.to, `lead@${team.id}`);
      assert.equal(mail.passive, undefined);
      assert.match(mail.body, /task-1 \(task\).*Last known artifact or report: \d+s ago/);
    }
    p.state = 'done';
    await turn(8);
    assert.equal(loadStats().find(r => r.team === team.id)?.checkpoints?.length, 2);
  }
});

test('checkpoints resume from stats after reload and from the original mail after a failed stats save', async t => {
  writeJson(mainConfigPath, { checkpoint: { cost: 2 } });
  t.after(() => rmSync(mainConfigPath, { force: true }));
  const cwd = checkout('checkpoint-resume');
  const sessionId = 'checkpoint-resume-session';
  const teamA = fixture('checkpoint-resume-a', cwd), teamB = fixture('checkpoint-resume-b', cwd);
  const notices = (team: Team) => ledger(team.id).filter(entry => entry.event === 'sent' && entry.subject === 'Member checkpoint');
  const begin = async (team: Team, reason: string) => {
    const { emit, api } = session(cwd, sessionId, false);
    const p: Participant = { key: 'task-1', role: 'task', state: 'working', pid: process.pid, at: Date.now(), sessionId, sideEffects: false, tokens: 0 };
    trackRun(api, team, () => p, undefined, { checkpoints: true });
    await emit('session_start', { reason });
    return (total: number) => emit('turn_end', { message: { role: 'assistant', provider: 'test', model: 'test', usage: { cost: { total } } } });
  };
  const initial = await begin(teamA, 'startup');
  // A directory at the stats filename makes the atomic write fail, even under a privileged test user.
  const blockedPath = join(statsDir, `${teamA.id}-task-1-${sessionId.slice(0, 13)}.json`);
  mkdirSync(blockedPath, { recursive: true });
  await initial(2);
  assert.equal(notices(teamA).length, 1);
  const firstId = notices(teamA)[0].id;
  assert.equal(loadStats().some(r => r.team === teamA.id), false);
  rmSync(blockedPath, { recursive: true });

  const resumed = await begin(teamA, 'resume');
  await resumed(3);
  assert.deepEqual(loadStats().find(r => r.team === teamA.id)?.checkpoints?.map(n => [n.level, n.cost, n.mailId]), [[1, 2, firstId]]);
  assert.equal(notices(teamA).length, 1);
  const reloaded = await begin(teamA, 'reload');
  await reloaded(0.5);
  assert.equal(notices(teamA).length, 1);
  await reloaded(0.5);
  assert.deepEqual(notices(teamA).map(n => n.checkpoint?.level), [1, 2]);

  // If stats later become unreadable, rebuilding the cost counter must not regress to level one.
  rmSync(blockedPath);
  mkdirSync(blockedPath);
  const unreadable = await begin(teamA, 'reload');
  rmSync(blockedPath, { recursive: true });
  await unreadable(2);
  assert.deepEqual(loadStats().find(r => r.team === teamA.id)?.checkpoints?.map(n => [n.level, n.mailId]), [[2, notices(teamA)[1].id]]);

  const other = await begin(teamB, 'startup'); // Same member key and session ID, different team.
  await other(2);
  assert.deepEqual(notices(teamB).map(n => [n.to, n.checkpoint?.level]), [[`lead@${teamB.id}`, 1]]);
  assert.equal(notices(teamA).length, 2);
});

test('main mode persists waiting and done, delivers questions even with a busy registry, and releases blocked on off', async t => {
  const cwd = checkout('lifecycle');
  herdrEnv(t, { PATH: `${fakeBin}:${process.env.PATH}` });
  const { tools, ctx, emit, blocked, main, team, state, setIdle, active } = session(cwd, 'lifecycle-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  assert.equal(tools.has('team_ask'), false);
  assert.equal(tools.has('team_role_skills'), false);
  await emit('session_start', { reason: 'startup' });
  assert.ok(active().includes('team_role_skills'));
  assert.equal(team().pane, 'test-pane');
  await until(() => team().sessionName === 'test-alias');
  assert.equal(team().workspace, undefined);
  assert.equal(team().sessionName, 'test-alias');
  assert.ok(active().includes('team_ask'));
  assert.deepEqual(state(), { phase: 'done' });
  setIdle(false);
  await emit('agent_start');
  assert.deepEqual(state(), { phase: 'working' });
  member(team(), 'working');
  setIdle(true);
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  member(team());
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'done' });

  setIdle(false);
  await emit('agent_start');
  const lock = join(root, `.participants-${team().id}.lock`);
  const firstQuestion = { question: 'Which angle?', options: ['25/6', 'No change'] };
  const output = await locked(lock, () => {
    const result = tools.get('team_ask')!.execute('ask', firstQuestion);
    assert.deepEqual(state(), { phase: 'working' });
    assert.deepEqual(blocked, [{ active: true, label: 'Which angle?' }]);
    return result;
  });
  assert.match(output.content[0].text, /End your turn.*full question.*\(a\/b\)/);
  setIdle(true);
  await emit('agent_settled');
  const asked = { phase: 'needs-you', question: { summary: 'Which angle?', options: ['25/6', 'No change'] } };
  assert.deepEqual(state(), asked);
  await emit('input', { source: 'extension' });
  assert.deepEqual(state(), asked);
  await locked(lock, () => emit('input', { source: 'interactive' }));
  assert.deepEqual(state(), asked);
  assert.deepEqual(main.state(), { phase: 'done' });
  assert.deepEqual(blocked, [{ active: true, label: 'Which angle?' }, { active: false }]);
  setIdle(false);
  await emit('agent_start');
  assert.deepEqual(state(), { phase: 'working' });
  await tools.get('team_ask')!.execute('ask-again', { question: 'Go ahead?' });
  const taskSkill = join(cwd, '.pi', 'skills', 'test-role-skill', 'SKILL.md');
  mkdirSync(dirname(taskSkill), { recursive: true });
  writeFileSync(taskSkill, '---\nname: test-role-skill\ndescription: Test main mode skills.\n---\nRole skill text.\n');
  assert.match((await tools.get('team_role_skills')!.execute('load-task', { action: 'load', role: 'task' })).content[0].text, /Loaded task/);
  assert.deepEqual(team().loadedRoleSkills, ['task']);
  await main.command('off', ctx);
  assert.deepEqual(blocked.slice(2), [{ active: true, label: 'Go ahead?' }, { active: false }]);
  assert.equal(state(), undefined);
  assert.equal(team().mainResumeQuestion, undefined);
  assert.ok(!active().includes('team_ask'));
  assert.ok(!active().includes('team_role_skills'));
  assert.equal(team().loadedRoleSkills, undefined);
  await assert.rejects(tools.get('team_ask')!.execute('off', { question: 'Not available?' }), /only available in main mode/);
  await assert.rejects(tools.get('team_role_skills')!.execute('off', { action: 'list' }), /only available to a team lead or in main mode/);
});

test('the idle main tick restores missing registration, keeps run and session files, and notifies once', async t => {
  const s = session(checkout('main-recovery'), 'main-recovery-owner');
  Object.assign(s.ctx, { hasUI: true });
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const original = s.team(), id = original.id, dir = teamDir(id), claim = getLead(id)!;
  const teamPath = join(dir, 'team.json'), leadPath = join(dir, 'lead.json');
  const leasePath = join(dir, 'inbox', `.lead-listener-${claim.pid}-${claim.startedAt}.json`);
  const leaseToken = () => readJson<{ token: string }>(leasePath)?.token;
  const oldToken = leaseToken();
  assert.ok(oldToken);
  assert.deepEqual(original.mainState, { phase: 'done' });
  const run = join(dir, 'runs', 'result.md'), history = join(dir, 'sessions', 'member.jsonl');
  writeJson(run, { result: 'keep this run' });
  writeJson(history, { session: 'keep this session' });
  const restoredNotices = () => s.notices.filter(([message]) => message.includes('restored missing records'));

  for (const path of [teamPath, leadPath, join(dir, 'ledger.jsonl'), join(dir, 'inbox')]) rmSync(path, { recursive: true });
  // No event or phase change asks the tick to publish again.
  await waitFor(() => !!getTeam(id) && !!getLead(id) && !!leaseToken());
  assert.notEqual(leaseToken(), oldToken);
  assert.equal(s.team().createdAt, original.createdAt);
  assert.equal(s.team().icon, original.icon);
  assert.deepEqual(s.state(), original.mainState);
  assert.equal(getLead(id)?.pid, claim.pid);
  assert.equal(getLead(id)?.startedAt, claim.startedAt);
  assert.equal(getLead(id)?.sessionId, claim.sessionId);
  assert.deepEqual(readJson(run), { result: 'keep this run' });
  assert.deepEqual(readJson(history), { session: 'keep this session' });
  assert.equal(readFileSync(join(dir, 'ledger.jsonl'), 'utf8'), '');
  assert.deepEqual(restoredNotices(), [[`pi-team: restored missing records for main team ${id}.`, 'info']]);

  const recoveredToken = leaseToken();
  for (const path of [teamPath, leadPath]) {
    rmSync(path);
    await waitFor(() => existsSync(path));
    assert.equal(getLead(id)?.startedAt, claim.startedAt);
    assert.equal(leaseToken(), recoveredToken, 'a surviving inbox lease is not replaced');
  }
  assert.equal(restoredNotices().length, 1);
});

test('the old main tick does not re-register after observing a replacement lead', async t => {
  const s = session(checkout('main-superseded'), 'main-superseded-owner');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const id = s.team().id, dir = teamDir(id), claim = getLead(id)!;
  writeJson(join(dir, 'lead.json'), { ...claim, startedAt: claim.startedAt! + 1 });
  await s.emit('agent_start');
  assert.equal(getLead(id)?.startedAt, claim.startedAt! + 1);

  rmSync(dir, { recursive: true });
  await s.emit('agent_settled', {});
  assert.equal(existsSync(dir), false);
});

test('main ticks warn once about a state write error and publish when storage recovers', async t => {
  const s = session(checkout('main-write-error'), 'main-write-error-owner');
  Object.assign(s.ctx, { hasUI: true });
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const id = s.team().id, path = join(teamDir(id), 'team.json');
  rmSync(path);
  mkdirSync(path);
  s.setIdle(false);
  await s.emit('agent_start');
  await s.emit('agent_start');
  const errors = () => s.notices.filter(([message, kind]) => kind === 'warning' && message.includes(`could not maintain main team ${id}`));
  assert.equal(errors().length, 1);
  rmSync(path, { recursive: true });
  await waitFor(() => getTeam(id)?.mainState?.phase === 'working');
  assert.equal(errors().length, 1);
});

test('main mode records and updates quality without changing its lifecycle', async t => {
  const cwd = checkout('main-quality');
  const { tools, ctx, emit, main, team, state, active } = session(cwd, 'main-quality-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  assert.equal(tools.has('team_record_quality'), false);
  await emit('session_start', { reason: 'startup' });
  assert.ok(active().includes('team_record_quality'));
  assert.equal(tools.has('team_report'), false);
  const options = { sections: {} as Record<string, string> };
  await emit('before_agent_start', { systemPromptOptions: options });
  assert.match(options.sections['pi-team-main'], /^- When a delegated task is finished, use team_record_quality to record its known quality outcomes\.$/m);
  const p: Participant = { key: 'reviewer-1', role: 'reviewer', state: 'done', pid: 0, at: Date.now(), sessionId: 'main-reviewer',
    sessionFile: '/s/main-reviewer.jsonl', sideEffects: false, tokens: 0, result: '## 지적 사항\n- P1: 되돌리기에 실패합니다.' };
  writeJson(join(teamDir(team().id), 'members', `${p.key}.json`), p);
  const child = session(cwd, p.sessionId, false);
  trackRun(child.api, team(), () => p);
  await child.emit('session_start', { reason: 'startup' });
  await child.emit('agent_settled');
  const record = (quality: object[]) => tools.get('team_record_quality')!.execute('quality', { quality });
  assert.match((await record([{ member: p.key, firstResultAccepted: true, userRejectedOrReverted: false }])).content[0].text, /Recorded quality for reviewer-1/);
  await record([{ member: p.key, reworkRounds: 0, userRejectedOrReverted: null }]);
  // The role, its agent name or a native run id find the same member; a wrong name lists the finished ones.
  assert.match((await record([{ member: 'reviewer', reworkRounds: 0 }])).content[0].text, /Recorded quality for reviewer-1/);
  assert.match((await record([{ member: 'pi-team.test-reviewer', reworkRounds: 0 }])).content[0].text, /Recorded quality for reviewer-1/);
  writeJson(join(teamDir(team().id), 'runs', 'r-abcdefgh-0a0b0c', 'status.json'), { v: 1, state: 'done', sessionFile: p.sessionFile });
  assert.match((await record([{ member: 'r-abcdefgh-0a0b0c', reworkRounds: 0 }])).content[0].text, /Recorded quality for reviewer-1/);
  await assert.rejects(record([{ member: 'secret-word', reworkRounds: 0 }]), /^Error: No finished member secret-word in this team\. Finished members: reviewer-1 \(reviewer\)\.$/);
  const run = loadStats().find(r => r.team === team().id && r.key === p.key);
  const stated = run?.quality?.coordinator;
  assert.equal(stated?.firstResultAccepted?.value, true);
  assert.equal(stated?.firstResultAccepted?.source, 'team_record_quality');
  assert.equal(stated?.reworkRounds?.value, 0);
  assert.equal(stated?.userRejectedOrReverted?.value, null);
  assert.ok(stated?.userRejectedOrReverted?.at);
  assert.equal(run?.quality?.automatic?.reviewerFindings?.p1, 1);
  const resumed = session(cwd, p.sessionId, false);
  trackRun(resumed.api, team(), () => p);
  p.state = 'working';
  await resumed.emit('session_start', { reason: 'resume' });
  p.state = 'done';
  p.result = '## 새 지적\n없습니다.';
  await resumed.emit('agent_settled');
  const updated = loadStats().find(r => r.team === team().id && r.key === p.key);
  assert.equal(updated?.quality?.automatic?.resumeCount, 1);
  assert.deepEqual(updated?.quality?.automatic?.reviewerFindings, run?.quality?.automatic?.reviewerFindings);
  assert.deepEqual(state(), { phase: 'done' });
  assert.equal(existsSync(join(teamDir(team().id), 'summary.md')), false);
  await main.command('off', ctx);
  assert.ok(!active().includes('team_record_quality'));
  await assert.rejects(record([{ member: p.key, firstResultAccepted: false }]), /only available in main mode/);
});

test('reload carries live members; shutdown clears the published phase and resume defers its question', async t => {
  const cwd = checkout('reload');
  let releaseWaiting: (() => void) | undefined;
  const { metadata } = await focusServer(t, ({ params }, reply) => {
    if (!releaseWaiting && params.tokens?.team_state === 'waiting') releaseWaiting = reply;
    else reply();
  });
  const key = 'reload-owner';
  const make = () => {
    const runtime = session(cwd, key);
    t.after(() => runtime.emit('session_shutdown', { reason: 'quit' }));
    return runtime;
  };
  const first = make();
  await first.emit('session_start', { reason: 'startup' });
  await setImmediate();
  first.setIdle(false);
  await first.emit('agent_start');
  member(first.team(), 'working');
  first.setIdle(true);
  await first.emit('agent_settled');
  assert.deepEqual(first.state(), { phase: 'waiting', count: 1 });
  await until(() => !!releaseWaiting);
  const shutdown = first.emit('session_shutdown', { reason: 'reload' });
  await setTimeout(20);
  assert.equal(metadata.at(-1)?.params.tokens?.team_state, 'waiting');
  releaseWaiting!();
  await shutdown;
  assert.equal(first.state(), undefined);
  assert.deepEqual(metadata.at(-1)?.params.tokens, { team_now: null, team_state: null });

  const reloaded = make();
  await reloaded.emit('session_start', { reason: 'reload' });
  assert.deepEqual(reloaded.state(), { phase: 'waiting', count: 1 });
  await until(() => metadata.at(-1)?.params.tokens?.team_state === 'waiting');
  assert.deepEqual(metadata.slice(-3).map(call => call.params.tokens?.team_state), ['waiting', null, 'waiting']);
  await setImmediate();
  member(reloaded.team());
  await reloaded.emit('agent_settled');
  assert.deepEqual(reloaded.state(), { phase: 'done' });
  await reloaded.tools.get('team_ask')!.execute('ask', { question: 'Resume this question?' });
  await reloaded.emit('session_shutdown', { reason: 'quit' });
  assert.deepEqual(metadata.at(-1)?.params.tokens, { team_now: null, team_state: null });
  assert.deepEqual(reloaded.blocked, [{ active: true, label: 'Resume this question?' }, { active: false }]);
  assert.equal(reloaded.state(), undefined);

  const resumed = make();
  await resumed.emit('session_start', { reason: 'resume' });
  assert.deepEqual(resumed.state(), { phase: 'needs-you', question: { summary: 'Resume this question?', options: [] } });
  assert.deepEqual(resumed.blocked, []);
  await setImmediate();
  assert.deepEqual(resumed.blocked, [{ active: true, label: 'Resume this question?' }]);
  await resumed.main.command('off', resumed.ctx);
  assert.deepEqual(resumed.blocked, [{ active: true, label: 'Resume this question?' }, { active: false }]);
});

test('the widget shows the shared main state label and clears when main mode is off', t => {
  const cwd = checkout('widget');
  const events = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  let render: ((width: number) => string[]) | undefined;
  let preset: string | undefined;
  const pi = {
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) {
      events.set(name, [...(events.get(name) ?? []), fn]);
    },
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, hasUI: true, sessionManager: { getSessionId: () => 'widget-owner' },
    ui: {
      setWidget(_key: string, factory?: (tui: { requestRender(): void; terminal: { columns: number; rows: number } }) => { render(width: number): string[] }) {
        render = factory?.({ requestRender() {}, terminal: { columns: 120, rows: 50 } }).render;
      },
      notify: (message: string) => assert.fail(message),
    },
  } as unknown as ExtensionContext;
  let panel = false;
  const refresh = widget(pi, { mainPreset: () => preset, panelShown: () => panel });
  const emit = (name: string) => { for (const fn of events.get(name) ?? []) fn({}, ctx); };
  t.after(() => { setMainDisplaySession(undefined); emit('session_shutdown'); });
  const line = () => render?.(120)?.[0];
  emit('session_start');
  assert.equal(line(), undefined);

  const main = fixture('m-widget', cwd, 'widget-owner');
  preset = 'claude';
  lead(main);
  setMainDisplaySession(main.session);
  refresh();
  const prefix = 'teams: 🦁 main team · widget · claude ';
  assert.equal(line(), `${prefix}✓ done`);
  const publish = (mainState: MainState) => {
    writeJson(join(teamDir(main.id), 'team.json'), { ...getTeam(main.id), mainState });
    refresh();
  };
  member(main, 'done');
  publish({ phase: 'working' });
  assert.equal(line(), `${prefix}▶ working`);
  publish({ phase: 'waiting', count: 1 });
  assert.equal(line(), `${prefix}⏳ waiting on 1`);
  publish({ phase: 'needs-you', question: { summary: 'Continue?', options: [] } });
  assert.equal(line(), `${prefix}? needs you`);
  member(main);
  publish({ phase: 'done' });
  assert.equal(line(), `${prefix}✓ done`);

  // A live member puts the own team's state on the member board; the line keeps the counts only while the board is hidden.
  member(main, 'working');
  publish({ phase: 'working' });
  assert.equal(render?.(120).length, 2);
  assert.equal(line(), prefix.trimEnd());
  panel = true;
  assert.deepEqual(render?.(120), [`${prefix}1 working`]);
  member(main, 'waiting');
  refresh();
  assert.deepEqual(render?.(120), [`${prefix}1 waiting`]);
  panel = false;
  member(main);
  publish({ phase: 'done' });
  assert.equal(line(), `${prefix}✓ done`);

  preset = undefined;
  setMainDisplaySession(undefined);
  refresh();
  assert.equal(line(), undefined);
});

type MetadataCall = { method: string; params: {
  pane_id?: string; workspace_id?: string; source?: string; ttl_ms?: number; tokens?: Record<string, string | null>;
} };
async function focusServer(t: TestContext, replyMetadata = (_call: MetadataCall, reply: () => void, _socket: Socket) => reply()) {
  const panes = new Map<string, { shell?: number; foreground?: number }>();
  const calls: [string, string?][] = [];
  const metadata: MetadataCall[] = [];
  const kidMetadata: MetadataCall[] = [];
  const server = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id, method, params } = JSON.parse(buffer) as MetadataCall & { id: string };
      const pane = params.pane_id;
      calls.push([method, pane]);
      if (method.endsWith('.report_metadata')) {
        const call = { method, params };
        const reply = () => socket.end(`${JSON.stringify({ id, result: {} })}\n`);
        if (Object.hasOwn(params.tokens ?? {}, 'kids')) {
          kidMetadata.push(call);
          reply();
        } else {
          metadata.push(call);
          replyMetadata(call, reply, socket);
        }
        return;
      }
      let result;
      if (method === 'pane.list') result = { panes: [...panes.keys()].map(pane_id => ({ pane_id })) };
      if (method === 'pane.process_info' && pane && panes.has(pane)) {
        const { shell, foreground } = panes.get(pane)!;
        result = { process_info: { pane_id: pane, shell_pid: shell, foreground_processes: foreground ? [{ pid: foreground }] : [] } };
      }
      if (method === 'pane.focus' && pane && panes.has(pane)) result = { pane: { pane_id: pane, focused: true } };
      socket.end(`${JSON.stringify({ id, result, error: result ? undefined : { code: 'not_found' } })}\n`);
    });
  });
  // The Unix socket path length is limited; keep its name short and unique per test.
  const path = join(temp, `${Math.random().toString(36).slice(2)}.sock`);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  herdrEnv(t, { HERDR_SOCKET_PATH: path, PATH: `${fakeBin}:${process.env.PATH}` });
  return { panes, calls, metadata, kidMetadata, focused: () => calls.filter(([method]) => method === 'pane.focus').map(([, pane]) => pane) };
}

test('main mode reports Herdr phases without the refresh timer, including starting runs and results on the way', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let releaseWorking: (() => void) | undefined;
  const { metadata, kidMetadata } = await focusServer(t, ({ params }, reply) => {
    if (!releaseWorking && params.tokens?.team_state === 'working') releaseWorking = reply;
    else reply();
  });
  const cwd = checkout('herdr-main-state'), key = 'herdr-main-state-owner';
  const s = session(cwd, key);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  const reported = async (state: MainState['phase'] | null, now: string | null) => {
    await until(() => metadata.at(-1)?.params.tokens?.team_state === state && metadata.at(-1)?.params.tokens?.team_now === now);
    assert.deepEqual(metadata.at(-1), { method: 'pane.report_metadata', params: { pane_id: 'test-pane', source: 'pi-team',
      tokens: { team_now: now, team_state: state } } });
  };
  await s.emit('session_start', { reason: 'startup' });
  await reported('done', '✓ done');
  const team = s.team(), runId = 'r-aaaaaaaa-00000a', at = Date.now();
  const dir = join(teamDir(team.id), 'runs', runId);
  writeJson(join(dir, 'spec.json'), { v: 1, runId, team: team.id, role: 'task', label: 'test', cwd, ownerSession: key, createdAt: at });
  writeJson(join(dir, 'status.json'), { v: 1, state: 'starting', at });
  member(team, 'working');
  s.setIdle(false);
  await s.emit('agent_start');
  await reported('working', '✓ done');
  s.setIdle(true);
  await s.emit('agent_settled');
  assert.deepEqual(s.main.state(), { phase: 'waiting', count: 2 });
  releaseWorking!();
  await reported('waiting', '✓ done');
  t.mock.timers.tick(2000);
  await reported('waiting', '⏳ waiting on 2');
  await until(() => kidMetadata.at(-1)?.params.tokens?.kids === '2');
  const kids = kidMetadata.at(-1)!.params.tokens!;
  assert.match(kids.kid_1!, /^[\w-]{12}\|task-1\|$/);
  assert.match(kids.kid_2!, /^[\w-]{12}\|task\|$/);

  member(team);
  writeJson(join(dir, 'delivery.json'), { v: 1, state: 'queued', sessionId: key, at });
  writeJson(join(dir, 'status.json'), { v: 1, state: 'done', at, endedAt: at });
  await s.emit('agent_settled');
  assert.deepEqual(s.main.state(), { phase: 'waiting', count: 1 });
  t.mock.timers.tick(2000);
  await reported('waiting', '⏳ waiting on 1');
  await until(() => kidMetadata.at(-1)?.params.tokens?.kids === null);
  assert.equal(kidMetadata.at(-1)!.params.tokens!.kid_1, null);
  assert.equal(kidMetadata.at(-1)!.params.tokens!.kid_2, null);
  writeJson(join(dir, 'delivery.json'), { v: 1, state: 'delivered', sessionId: key, at });
  await s.emit('agent_settled');
  await reported('done', '⏳ waiting on 1');
  await s.emit('agent_settled');
  await s.tools.get('team_ask')!.execute('ask', { question: 'Proceed?' });
  await reported('needs-you', '⏳ waiting on 1');
  await s.main.command('off', s.ctx);
  await reported(null, '⏳ waiting on 1');
  t.mock.timers.tick(2000);
  await reported(null, null);
  assert.deepEqual(metadata.map(({ params }) => params.tokens?.team_state),
    ['done', 'working', 'waiting', 'waiting', 'waiting', 'done', 'needs-you', null, null]);
});

test('a worktree lead reports only its live children to the pane, renews their TTL and clears them on shutdown', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const { metadata, kidMetadata } = await focusServer(t);
  const cwd = checkout('herdr-worktree-kids');
  const team = { ...fixture('herdr-worktree-kids', cwd), workspace: 'lead-space' };
  writeJson(join(teamDir(team.id), 'team.json'), team);
  lead(team, { state: 'working' });
  surfaceMember(team, 'lead', 'orchestrator');
  surfaceMember(team, 'retired', 'task', undefined, { state: 'done' });
  surfaceMember(team, 'interrupted', 'task', undefined, { state: 'stopped' });
  const branch = `topic/${'동'.repeat(32)}`;
  const firstRun = surfaceRun(team, 1, 'task', 'running', `|${branch}`);
  const firstName = `1|\t${'팀'.repeat(32)}`;
  surfaceMember(team, firstName, 'task', firstRun, { task: 'Not a display label' });
  const sameRun = surfaceRun(team, 2, 'task', 'running');
  const sameSpec = join(teamDir(team.id), 'runs', sameRun, 'spec.json');
  writeJson(sameSpec, { role: 'task', cwd, worktree: { branch: 'same-checkout', path: cwd } });
  surfaceMember(team, '2', 'task', sameRun);
  for (let n = 3; n <= 7; n++) surfaceMember(team, String(n), 'task');
  const lastRun = surfaceRun(team, 8, 'scout', 'starting', 'other-worktree');

  const s = session(cwd, 'herdr-worktree-lead', false);
  herdrStatus(s.api, team);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start');
  await until(() => kidMetadata.length === 1 && metadata.length === 2);
  const call = kidMetadata[0];
  assert.equal(call.method, 'pane.report_metadata');
  assert.equal(call.params.pane_id, 'test-pane');
  assert.equal(call.params.source, 'pi-team');
  assert.equal(call.params.ttl_ms, 900_000);
  assert.equal(call.params.workspace_id, undefined);
  const original = call.params.tokens!;
  assert.equal(original.kids, '8');
  assert.equal(Object.keys(original).length, 7);
  assert.match(original.kid_1!, new RegExp(`^[\\w-]{12}\\|1${'팀'.repeat(31)}\\|${branch.slice(0, 32)}$`));
  assert.match(original.kid_2!, /^[\w-]{12}\|2\|$/);
  assert.match(original.kid_6!, /^[\w-]{12}\|6\|$/);
  assert.ok(metadata.every(({ params }) => !Object.hasOwn(params, 'ttl_ms')));

  t.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(kidMetadata.length, 1);
  // Keep the starting run live throughout the renewal interval.
  const lastStatus = join(teamDir(team.id), 'runs', lastRun, 'status.json');
  writeJson(lastStatus, { state: 'running', pid: process.pid, at: Date.now() });
  t.mock.timers.tick(300_000);
  await until(() => kidMetadata.length === 2);
  assert.deepEqual(kidMetadata[1], call);

  surfaceMember(team, firstName, 'task', firstRun, { state: 'failed' });
  surfaceMember(team, '2', 'task', sameRun, { state: 'stopped' });
  surfaceMember(team, '3', 'task', undefined, { state: 'done' });
  t.mock.timers.tick(2000);
  await until(() => kidMetadata.at(-1)?.params.tokens?.kids === '5');
  const trimmed = kidMetadata.at(-1)!.params.tokens!;
  assert.match(trimmed.kid_5!, /^[\w-]{12}\|scout\|other-worktree$/);
  assert.equal(trimmed.kid_6, null);
  surfaceMember(team, '8', 'scout', lastRun);
  t.mock.timers.tick(2000);
  await until(() => kidMetadata.at(-1)?.params.tokens?.kid_5?.includes('|8|') === true);
  assert.equal(kidMetadata.at(-1)!.params.tokens!.kid_5!.split('|')[0], trimmed.kid_5!.split('|')[0]);

  await s.emit('session_shutdown', { reason: 'quit' });
  assert.deepEqual(kidMetadata.at(-1)?.params.tokens,
    { kids: null, kid_1: null, kid_2: null, kid_3: null, kid_4: null, kid_5: null, kid_6: null });
  assert.deepEqual(metadata.at(-1)?.params.tokens, { team: null, team_now: null });
});

test('a timed-out Herdr state report is retried on the next refresh only', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let timedOut = false;
  const { metadata } = await focusServer(t, (_call, reply, socket) => {
    if (metadata.length === 1) socket.once('close', () => { timedOut = true; });
    else reply();
  });
  const s = session(checkout('herdr-report-timeout'), 'herdr-report-timeout-owner');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await until(() => metadata.length === 1);
  // Queue a rerun while the write is in flight, but leave the desired payload unchanged.
  await s.emit('agent_start');
  await s.emit('agent_settled');
  await waitFor(() => timedOut);
  await setTimeout(20);
  assert.equal(metadata.length, 1);
  t.mock.timers.tick(2000);
  await until(() => metadata.length === 2);
  assert.deepEqual(metadata.map(call => call.params.tokens?.team_state), ['done', 'done']);
});

test('main mode stops waiting for an undelivered result when the member runtime fails to load', async t => {
  const cwd = checkout('main-runtime-failure'), key = 'main-runtime-failure-owner';
  const teamId = mainTeamId(key), runId = 'r-aaaaaaaa-00000b', at = Date.now();
  const dir = join(teamDir(teamId), 'runs', runId);
  writeJson(join(dir, 'spec.json'), { v: 1, runId, team: teamId, role: 'task', label: 'test', cwd, ownerSession: key, createdAt: at });
  writeJson(join(dir, 'status.json'), { v: 1, state: 'done', at, endedAt: at });
  const s = session(cwd, key);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  Object.assign(s.ctx, { hasUI: true });
  const registerTool = s.api.registerTool.bind(s.api);
  s.api.registerTool = tool => {
    if (tool.name === 'member_run') throw new Error('test runtime load failure');
    registerTool(tool);
  };
  await s.emit('session_start', { reason: 'startup' });
  await until(() => s.notices.some(([message]) => message.includes('cannot load the member runtime: test runtime load failure')));
  assert.deepEqual(s.main.state(), { phase: 'done' });
  assert.equal(existsSync(join(dir, 'delivery.json')), false);
});

test('a Herdr pane without a main team clears team_state', async t => {
  const { metadata } = await focusServer(t);
  const s = session(checkout('herdr-no-main'), 'herdr-no-main-owner', true, undefined, null);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await until(() => metadata.length === 1);
  assert.deepEqual(metadata[0].params.tokens, { team_state: null });
});

function overlay(cwd: string, session = 'viewer', rows = 32) {
  type Component = { render(width: number): string[]; handleInput?(key: string): void; handleMouse?(event: TuiMouseEvent): unknown; dispose?(): void };
  let component: Component;
  let close: (result?: unknown) => void;
  let closed = false;
  let opened = 0;
  let finishing = false;
  const results: unknown[] = [];
  const notices: string[] = [];
  const ctx = {
    cwd, hasUI: true, sessionManager: { getSessionId: () => session },
    ui: {
      setWidget() {}, setWorkingVisible() {}, notify(message: string) { notices.push(message); },
      custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: (result?: unknown) => void) => Component,
        options?: { onHandle?: (handle: unknown) => void }) {
        return new Promise<unknown>(resolve => {
          assert.ok(!opened || closed, 'custom overlays must open in sequence');
          opened++;
          closed = false;
          close = result => {
            if (closed) return;
            component.dispose?.();
            closed = true;
            results.push(result);
            resolve(result);
          };
          component = factory({ terminal: { columns: 120, rows }, requestRender() {} }, undefined, { matches: () => false }, close);
          options?.onHandle?.({ setHidden() {} });
          if (finishing) queueMicrotask(() => close());
        });
      },
    },
  } as unknown as ExtensionContext;
  return { ctx, notices, results, closed: () => closed, opened: () => opened, close: () => close(),
    finish: () => { finishing = true; close(); },
    render: (width = 110) => component.render(width).map(stripVTControlCharacters),
    key: (key: string) => component.handleInput?.(key),
    mouse: (type: TuiMouseEvent['type'], y: number, x = 8, button: TuiMouseEvent['button'] = 'left') =>
      component.handleMouse?.({ type, button, x, y, screenX: x, screenY: y, width: 60, height: 26, shift: false, alt: false, ctrl: false }),
  };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await setTimeout(10);
  assert.ok(check(), 'expected state was not reached');
}

function surfaceRun(team: Team, id: number, role: string, state: string, branch?: string, delivered = false) {
  const runId = `r-surface-${String(id).padStart(6, '0')}`;
  const dir = join(teamDir(team.id), 'runs', runId);
  writeJson(join(dir, 'spec.json'), { role, label: `Check ${role}`, cwd: team.worktree, createdAt: Date.now(),
    ...(branch ? { worktree: { branch, path: join(team.worktree, 'member-checkout') } } : {}) });
  writeJson(join(dir, 'status.json'), { state, at: Date.now(), ...(state === 'running' ? { pid: process.pid } : {}) });
  if (delivered) writeJson(join(dir, 'delivery.json'), { state: 'delivered' });
  return runId;
}
function surfaceMember(team: Team, key: string, role: string, runId?: string, overrides: Partial<Participant> = {}) {
  writeJson(join(teamDir(team.id), 'members', `${key}.json`), { key, role, runId, pid: process.pid, sessionId: key,
    at: Date.now(), state: 'working', tokens: 0, sideEffects: false, ...overrides });
}

test('the board only shows BRANCH for teams with worktrees and the panel counts active members', async t => {
  const cwd = checkout('branch-surfaces');
  const owner = 'branch-surfaces-owner';
  const team = fixture(mainTeamId(owner), cwd, owner);
  const plain = fixture('no-branches', checkout('no-branches'));
  setMainDisplaySession(owner);
  t.after(() => setMainDisplaySession(undefined));
  lead(team);
  lead(plain);
  const active = surfaceRun(team, 1, 'reviewer', 'running', 'topic/panel-branch-display');
  const finished = surfaceRun(team, 2, 'task', 'done', 'topic/board-delivered', true);
  const pending = surfaceRun(team, 3, 'scout', 'starting', 'topic/queued');
  const undelivered = surfaceRun(team, 4, 'test', 'done', 'topic/result');
  surfaceMember(team, 'reviewer-1', 'reviewer', active, { task: 'Review the board', tool: 'read', path: 'src/board.ts', step: 'read src/board.ts', model: 'provider/sonnet-4' });
  surfaceMember(team, 'task-1', 'task', finished, { state: 'done' });
  for (const [index, role] of ['editor', 'scout', 'tester'].entries()) {
    surfaceMember(team, `${role}-1`, role, surfaceRun(team, index + 5, role, 'done', undefined, true), { state: 'done' });
  }
  surfaceMember(plain, 'task', 'task', surfaceRun(plain, 1, 'task', 'running'));
  const d = status(team);
  assert.equal(d.rows.length, 5);
  assert.deepEqual(d.branches, new Map([[active, 'topic/panel-branch-display'], [finished, 'topic/board-delivered'], [pending, 'topic/queued'], [undelivered, 'topic/result']]));

  const boardUI = overlay(cwd, owner);
  const showingBoard = board(boardUI.ctx, team.id);
  const panelUI = overlay(cwd, owner);
  const pi = { on() {}, registerShortcut() {} } as unknown as ExtensionAPI;
  const panel = teamPanel(pi);
  panel.command('on', panelUI.ctx);
  try {
    boardUI.key('\x1b[B');
    for (const width of [72, 100, 160]) {
      const boardFrame = boardUI.render(width);
      const panelFrame = panelUI.render(width);
      for (const line of [...boardFrame, ...panelFrame]) assert.equal(visibleWidth(line), width, line);
      assert.match(boardFrame.join('\n'), /BRANCH/);
      assert.match(boardFrame.join('\n'), width === 72 ? /topic\/panel…/ : /topic\/panel-branch-…/);
      assert.match(boardFrame.join('\n'), width === 72 ? /topic\/board…/ : /topic\/board-deliver…/);
      assert.match(boardFrame.join('\n'), /topic\/queued/);
      assert.match(boardFrame.join('\n'), /topic\/result/);
      assert.match(panelFrame.join('\n'), /reviewer · read board\.ts/);
      assert.match(panelFrame.join('\n'), /⎇ topic\/panel-bra… · Review the board/);
      assert.match(panelFrame.join('\n'), /⎇ topic\/queued · Check scout/);
    }
  } finally {
    boardUI.close();
    await showingBoard;
    panel.command('off', panelUI.ctx);
    panelUI.close();
  }

  const plainUI = overlay(plain.worktree);
  const showingPlain = board(plainUI.ctx, plain.id);
  try { assert.doesNotMatch(plainUI.render().join('\n'), /BRANCH/); }
  finally { plainUI.close(); await showingPlain; }

  // The first card will not fit at this height; the live count stays on screen.
  log(team.id, { event: 'sent', at: Date.now(), id: 'follow-up', from: 'main', to: `lead@${team.id}`, body: 'Check the board.' });
  const otherUI = overlay(cwd, 'spectator', 20);
  const otherPanel = teamPanel(pi);
  otherPanel.command('on', otherUI.ctx);
  try {
    const short = otherUI.render(60).join('\n');
    assert.match(short, /2 live members · \/team board/);
    assert.match(short, /… more in \/team board/);
    assert.doesNotMatch(short, /Check the board\./);
  } finally { otherPanel.command('off', otherUI.ctx); otherUI.close(); }
  const summary = (rows: typeof d.rows, pending: typeof d.pending) => teamLines({ ...d, rows, pending }, 56, Date.now(), 'summary')
    .map(l => l.left.map(([s]) => s).join('')).join('\n');
  assert.match(summary(d.rows, []), /1 live member · \/team board/);
  assert.doesNotMatch(summary([], []), /live members? · \/team board/);
});

test('the Teams board scrolls only when the selected card leaves the visible range', async () => {
  const cwd = checkout('scroll-cards');
  for (let i = 0; i < 14; i++) lead(fixture(`scroll-card-${String(i).padStart(2, '0')}`, cwd));
  const ui = overlay(cwd);
  const running = board(ui.ctx);
  const screen = () => {
    const lines = ui.render();
    const selected = lines.find(line => line.startsWith('│ ▌ '));
    const start = lines.at(-1)?.match(/(\d+)–\d+ of \d+/)?.[1];
    assert.ok(selected);
    assert.ok(start);
    return { selected, start: Number(start) };
  };
  try {
    const first = screen();
    assert.equal(first.start, 1);
    for (let i = 0; i < 13; i++) { ui.key('\x1b[B'); screen(); }
    const last = screen();
    assert.ok(last.start > first.start);
    ui.key('\x1b[A');
    const previous = screen();
    assert.notEqual(previous.selected, last.selected);
    assert.equal(previous.start, last.start);
    for (let i = 0; i < 12; i++) { ui.key('\x1b[A'); screen(); }
    assert.deepEqual(screen(), first);
  } finally { ui.close(); await running; }
});

for (const inHerdr of [false, true]) {
  test(`the Team board restores the selected run and repository scope ${inHerdr ? 'in Herdr' : 'outside Herdr'}`, async t => {
    herdrEnv(t, inHerdr ? {} : { HERDR_ENV: undefined });
    const cwd = checkout(inHerdr ? 'herdr-run-rows' : 'plain-run-rows');
    lead(fixture(inHerdr ? 'herdr-other-repo' : 'plain-other-repo', checkout(inHerdr ? 'herdr-other-repo' : 'plain-other-repo')));
    const owner = 'run-rows-owner';
    const team = fixture(mainTeamId(owner), cwd, owner);
    setMainDisplaySession(owner);
    t.after(() => setMainDisplaySession(undefined));
    lead(team);
    for (let i = 0; i < 14; i++) surfaceMember(team, `task-${String(i).padStart(2, '0')}`, 'task', i === 1 ? undefined : surfaceRun(team, i, 'task', 'running'));
    for (const own of [true, false]) {
      const ui = overlay(cwd, own ? owner : 'spectator', 14);
      const running = board(ui.ctx, team.id);
      const marked = () => ui.render(72).find(line => /^│ ▌ /.test(line)) ?? '';
      const all = own;
      const scope = all ? /all repositories/ : /this repository/;
      try {
        assert.match(ui.render(100)[0], /this repository/);
        if (all) ui.key('a');
        assert.match(ui.render(100)[0], scope);
        assert.match(marked(), /task-00/);
        assert.match(ui.render(72).join('\n'), /↑↓ select · enter open · pgup\/pgdn scroll/);
        ui.key('\x1b[A');
        assert.match(marked(), /task-00/);
        ui.key('\x1b[B');
        assert.match(marked(), /task-02/);
        for (let i = 0; i < 12; i++) ui.key('\x1b[B');
        assert.match(marked(), /task-13/);
        ui.key('\x1b[5~');
        assert.equal(marked(), '');
        ui.key('\x1b[A');
        assert.match(marked(), /task-12/);
        ui.key('\r');
        await until(() => ui.opened() === 2);
        ui.close();
        await until(() => ui.opened() === 3);
        assert.match(marked(), /task-12/);
        assert.match(ui.render(100)[0], scope);
        assert.deepEqual((ui.results[0] as { open: unknown }).open, { team: team.id, runId: 'r-surface-000012', own });
      } finally { ui.finish(); await running; }
    }
  });
}

test('Herdr focus verifies the stored pane, falls back by live PID and does not focus an unverified pane', async t => {
  const { panes, calls, focused } = await focusServer(t);
  const cwd = checkout('resolve-pane');
  const team = { ...fixture('resolve-pane', cwd), pane: 'w1:p1', workspace: 'w1' };
  lead(team);
  const herdr = herdrEnvironment()!;
  const signal = new AbortController().signal;
  panes.set('w1:p1', { shell: process.pid });
  assert.equal(await focusTeamPane(herdr, team, false, signal), true);
  assert.deepEqual(calls.splice(0), [['pane.process_info', 'w1:p1'], ['pane.focus', 'w1:p1']]);

  panes.set('w1:p1', { shell: process.pid + 1 });
  panes.set('w2:p3', { foreground: process.pid });
  assert.equal(await focusTeamPane(herdr, team, false, signal), true);
  assert.deepEqual(focused(), ['w2:p3']);
  assert.ok(calls.some(([method]) => method === 'pane.list'));
  assert.equal(await focusTeamPane(herdr, { ...team, pane: undefined }, false, signal), true);
  assert.deepEqual(focused(), ['w2:p3', 'w2:p3']);

  calls.length = 0;
  panes.delete('w2:p3');
  assert.equal(await focusTeamPane(herdr, team, false, signal), false);
  assert.deepEqual(focused(), []);
  calls.length = 0;
  assert.equal(await focusTeamPane(herdr, team, true, signal), true);
  lead(team, { state: 'stopped' });
  assert.equal(await focusTeamPane(herdr, team, false, signal), false);
  assert.deepEqual(calls, []);
  assert.equal(herdrEnvironment(process.env, 'win32'), undefined);
});

test('the Team board shows ACP token and quota stats and leaves pi run details alone', async () => {
  const cwd = checkout('agy-team-board');
  const team = fixture('agy-team-board', cwd);
  lead(team);
  const now = Date.now();
  const runs = [ ['task', 'r-task-012345'], ['agy', 'r-agy-012345'] ] as const;
  for (const [role, runId] of runs) {
    const dir = join(teamDir(team.id), 'runs', runId);
    writeJson(join(dir, 'spec.json'), { role, createdAt: now, ...(role === 'agy' ? { runtime: 'acp:agy' } : {}) });
    writeJson(join(dir, 'status.json'), { state: 'running', pid: process.pid, at: now,
      usage: { turns: 2, input: 1200, output: 34, cacheRead: 500, cacheWrite: 0, cost: 0 }, quota: { remainingFraction: 0.42, at: now } });
    writeJson(join(teamDir(team.id), 'members', `${role}.json`), { key: role, role, runId, pid: process.pid,
      sessionId: role, at: now, startedAt: now, state: 'working', tokens: 77, sideEffects: false });
  }
  const ui = overlay(cwd);
  const running = board(ui.ctx, team.id);
  try {
    const text = ui.render().join('\n');
    assert.match(text, /agy[^\n]*quota 42%[^\n]*1,234/);
    assert.match(text, /task[^\n]*77/);
    assert.doesNotMatch(text, /task[^\n]*(42%|1,234)/);
  } finally { ui.close(); await running; }
});

test('the main panel and board hide routes removed from the live preset without changing overrides', async t => {
  const cwd = checkout('retired-routes');
  const session = 'retired-routes-owner';
  const team = fixture(mainTeamId(session), cwd, session);
  setMainDisplaySession(session);
  t.after(() => setMainDisplaySession(undefined));
  lead(team);
  const scopes = { main: session };
  const retired = { level: 'high' } as const;
  setOverride(scopes, 'scout', retired);
  setOverride(scopes, 'task', { level: 'low' });
  writeJson(join(cwd, '.pi', 'teams', 'presets.json'), { version: 2, presets: { claude: { roles: { scout: null } } } });
  const panel = teamLines(status(team), 56, Date.now(), 'detail', [team], teamRoutes(team), true);
  assert.equal(panel.find(l => l.left.at(-1)?.[0].startsWith('routes:'))?.left.at(-1)?.[0], 'routes: task low');
  const u = overlay(cwd, session);
  const running = board(u.ctx, team.id);
  try {
    const route = u.render().find(line => line.includes('routes:'));
    assert.match(route ?? '', /routes: task low/);
    assert.doesNotMatch(route ?? '', /scout/);
  } finally { u.close(); await running; }
  assert.deepEqual(readOverrides(scopes).scout, retired);

  const work = fixture('captured-routes', cwd);
  const model = { models: ['mock/member:off'] };
  writeJson(join(teamDir(work.id), 'preset.json'), { claude: { orchestrator: model, scout: model } });
  setOverride({ team: work.id }, 'scout', retired);
  assert.ok(teamRoutes(work).roles.has('scout'), 'worktree teams still use their captured preset');
});

test('the own panel card and board Team screen read and clear the same role skills line', async t => {
  const cwd = checkout('role-skills');
  const session = 'role-skills-owner';
  setMainDisplaySession(session);
  t.after(() => setMainDisplaySession(undefined));
  const team = fixture(mainTeamId(session), cwd, session);
  lead(team);
  const line = ['skills: modeler · animator', 'dim'];
  const read = () => getTeam(team.id)!;
  const claim = { pid: process.pid, sessionId: session };
  const panel = (own: boolean) => teamLines(status(read()), 56, Date.now(), 'detail', [read()], undefined, own).map(l => l.left.at(-1));
  assert.equal(writeLoadedRoleSkills(team.id, { ...claim, sessionId: 'different' }, ['unowned']), false);
  assert.equal(read().loadedRoleSkills, undefined);
  assert.equal(writeLoadedRoleSkills(team.id, claim, ['modeler', 'animator']), true);
  assert.deepEqual(panel(true).find(item => item?.[0].startsWith('skills:')), line);
  assert.ok(!panel(false).some(item => item?.[0].startsWith('skills:')));
  const shownOnBoard = async (id: string) => {
    const u = overlay(cwd, session);
    const running = board(u.ctx, id);
    try { return u.render().some(row => row.includes(line[0])); }
    finally { u.close(); await running; }
  };
  assert.equal(await shownOnBoard(team.id), true);
  lead(team, { at: Date.now() - 11_000 });
  assert.equal(await shownOnBoard(team.id), false);
  assert.deepEqual(read().loadedRoleSkills, ['modeler', 'animator']);
  lead(team);
  assert.equal(writeLoadedRoleSkills(team.id, claim, []), true);
  assert.equal(await shownOnBoard(team.id), false);

  const worktree = fixture('role-skills-worktree', cwd);
  lead(worktree, { sessionId: 'worktree-lead' });
  assert.equal(writeLoadedRoleSkills(worktree.id, { pid: process.pid, sessionId: 'worktree-lead' }, ['modeler', 'animator']), true);
  assert.equal(await shownOnBoard(worktree.id), true);
  lead(worktree, { state: 'stopped' });
  assert.equal(await shownOnBoard(worktree.id), false);
  assert.deepEqual(getTeam(worktree.id)?.loadedRoleSkills, ['modeler', 'animator']);
  assert.equal(read().loadedRoleSkills, undefined);
  assert.ok(!panel(true).some(item => item?.[0].startsWith('skills:')));
});

test('the Herdr board routes Enter and motionless card clicks; Tab still opens details', async t => {
  const { panes, focused } = await focusServer(t);
  const cwd = checkout('board-jump');
  const first = { ...fixture('board-jump-a', cwd), pane: 'w1:p2' };
  const second = { ...fixture('board-jump-b', cwd, 'other-main'), pane: 'old-pane' };
  for (const team of [first, second]) {
    writeJson(join(teamDir(team.id), 'team.json'), team);
    lead(team);
  }
  member(second, 'working');
  panes.set('w1:p2', { shell: process.pid });
  let u = overlay(cwd);
  let running = board(u.ctx);
  assert.match(u.render().at(-1)!, /enter focus pane/);
  u.key('\t');
  assert.doesNotMatch(u.render().at(-1)!, /enter focus pane/);
  u.key('\r');
  assert.deepEqual(focused(), []);
  u.key('\x1b[Z');
  u.render();
  u.key('\r');
  await running;
  assert.deepEqual(focused(), ['w1:p2']);

  panes.set('w1:p2', { shell: process.pid + 1 });
  panes.set('w2:p1', { foreground: process.pid });
  u = overlay(cwd);
  running = board(u.ctx);
  const row = u.render().findIndex(line => line.includes('board-jump-b'));
  assert.ok(row > 2);
  u.mouse('press', row - 1);
  u.mouse('release', row - 1);
  u.mouse('click', row - 1);
  assert.deepEqual(focused(), ['w1:p2']);
  u.mouse('press', row);
  u.mouse('release', row);
  u.mouse('click', row);
  await running;
  assert.deepEqual(focused(), ['w1:p2', 'w2:p1']);
});

test('outside Herdr the board keeps Enter for details and ignores card clicks', async t => {
  herdrEnv(t, { HERDR_SOCKET_PATH: undefined });
  const cwd = checkout('board-outside');
  fixture('board-outside', cwd);
  const u = overlay(cwd);
  const running = board(u.ctx);
  assert.match(u.render().at(-1)!, /enter open/);
  for (const event of ['press', 'release', 'click'] as const) assert.equal(u.mouse(event, 2), undefined);
  assert.match(u.render().at(-1)!, /enter open/);
  u.key('\r');
  assert.doesNotMatch(u.render().at(-1)!, /enter open/);
  assert.equal(u.closed(), false);
  u.key('\x1b');
  await running;
});

test('a failed Herdr jump keeps the board open with a notice; own-team Enter just closes it', async t => {
  const { focused } = await focusServer(t);
  const cwd = checkout('board-missing');
  const team = fixture('board-missing', cwd);
  const u = overlay(cwd);
  const running = board(u.ctx);
  u.key('\r');
  await until(() => u.render().some(line => line.includes('pi-team: no Herdr pane found for board-missing')));
  assert.equal(u.closed(), false);
  u.close();
  await running;
  const own = overlay(cwd);
  const self = board(own.ctx, undefined, { team: team.id, key: 'lead' });
  own.key('\r');
  await self;
  assert.deepEqual(focused(), []);
});

test('Herdr panel title drags and card drags do not focus; a card click does', async t => {
  const { panes, focused } = await focusServer(t);
  const cwd = checkout('panel-jump');
  const team = { ...fixture('panel-jump', cwd), pane: 'w2:p1' };
  writeJson(join(teamDir(team.id), 'team.json'), team);
  lead(team);
  panes.set('w2:p1', { foreground: process.pid });
  const u = overlay(cwd);
  const pi = { on() {}, registerShortcut() {}, events: { on: () => () => {}, emit: () => {} } } as unknown as ExtensionAPI;
  const panel = teamPanel(pi);
  panel.command('on', u.ctx);
  t.after(() => { panel.command('off', u.ctx); u.close(); });
  const row = u.render(60).findIndex(line => line.includes('panel-jump'));
  assert.ok(row >= 2);
  assert.deepEqual(u.mouse('press', 0), { capture: true });
  assert.deepEqual(u.mouse('drag', row, 6), { handled: true, capture: true, render: true });
  u.mouse('release', row, 6);
  u.mouse('press', row);
  u.mouse('drag', row + 1);
  u.mouse('drag', row);
  u.mouse('release', row);
  u.mouse('click', row);
  assert.deepEqual(focused(), []);
  for (const event of ['press', 'release', 'click'] as const) u.mouse(event, row);
  await until(() => focused().length === 1);
  assert.deepEqual(focused(), ['w2:p1']);
});

test('main mode delegates with member_run and delivers the result to the main session', async t => {
  const cwd = checkout('native-main');
  const key = 'native-main-owner';
  const s = session(cwd, key);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const prompt = await mainPrompt(s.emit);
  assert.match(prompt, /lead these roles through member_run/);
  assert.match(prompt, /^- scout\b/m);
  assert.doesNotMatch(prompt, /pi-team\.scout/);
  assert.ok(s.agents.has('scout'));
  for (const name of ['member_run', 'member_resume', 'member_steer', 'member_stop', 'member_status', 'member_wait']) assert.ok(s.active().includes(name), name);
  const ctx = s.ctx;
  await assert.rejects(s.tools.get('member_run')!.execute('c', { role: 'nobody', task: 'x' }, undefined, undefined, ctx), /Role nobody is not available in preset test/);
  const started = await s.tools.get('member_run')!.execute('c', { role: 'scout', task: 'SLEEP 50 look' }, undefined, undefined, ctx);
  const runId = /run (r-[0-9a-z]+-[0-9a-f]+)/.exec(started.content[0].text)![1];
  const dir = join(teamDir(mainTeamId(key)), 'runs', runId);
  await waitFor(() => existsSync(join(dir, 'args.json')));
  const { argv, env } = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'));
  assert.equal(env.PI_TEAM_MAIN_KEY, key);
  assert.equal(argv.filter((a: string) => a.endsWith('/models.ts')).length, 1);
  await waitFor(() => s.sent.some(m => m.customType === 'pi-team-run-result'));
  assert.match(s.sent.find(m => m.customType === 'pi-team-run-result')!.content, /echo: SLEEP 50 look/);
  assert.equal(s.main.handoffNoRun(), false); // the result is queued but not in the session yet
});
async function waitFor(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await setTimeout(20); }
}

