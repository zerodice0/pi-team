import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { MainState } from './main-state.ts';
import { after, test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Participant, Team } from './registry.ts';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-surfaces-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
const { displayTeams, getTeam, locked, root, setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { headline, row } = await import('./frame.ts');
const { mainHerdrState, nowToken } = await import('./herdr-status.ts');
const { mainTeamId, processIdentity } = await import('./main-team.ts');
const { mainMode } = await import('./main.ts');
const { status, widget } = await import('./board.ts');
const { teamLines } = await import('./panel.ts');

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
  const next = { HERDR_ENV: '1', HERDR_PANE_ID: 'test-pane', HERDR_SOCKET_PATH: join(temp, 'herdr.sock'), ...env };
  for (const [key, value] of Object.entries(next)) {
    const set = (value?: string) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    const previous = process.env[key];
    set(value);
    t.after(() => set(previous));
  }
}
const fakeBin = join(temp, 'bin');
mkdirSync(fakeBin);
writeFileSync(join(fakeBin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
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
  const lines = teamLines(status(main), 56, Date.now(), 'detail', [main], { task: { level: 'low' } }, true);
  assert.deepEqual(lines.map(l => l.left.map(([s]) => s).join('').trim()), [
    '✓ 🦁 main team · panel', 'panel · main · claude', 'routes: task low', 'no members yet · delegated work shows here',
  ]);
  assert.equal(lines[0].right?.[0][0], 'this session');
  assert.equal(lines.at(-1)?.left.at(-1)?.[1], 'dim');
});

test('the main headings keep the full state label and only the owner sees the clipped question', () => {
  const main = fixture('m-heading', checkout('heading'), 'viewer');
  lead(main);
  main.mainState = { phase: 'waiting', count: 10 };
  const heading = teamLines(status(main), 56, Date.now(), 'detail', [main], {}, true)[0];
  assert.match(stripVTControlCharacters(row(heading, 60)), /this session · ⏳ waiting on 10/);
  assert.deepEqual(heading.right?.at(-1), ['⏳ waiting on 10', 'ok']);
  assert.equal(nowToken(status(main), true, main.mainState), '⏳ waiting on 10');
  assert.equal(nowToken(undefined, true, main.mainState), '⏳ waiting on 10');

  main.mainState = { phase: 'needs-you', question: { summary: '날개 각도를 25/6으로 할까요', options: ['Yes', 'No', 'Later'] } };
  const key = (line: ReturnType<typeof teamLines>[number]) => line.left.map(([text]) => text).join('');
  const own = teamLines(status(main), 56, Date.now(), 'detail', [main], {}, true);
  assert.deepEqual(own[0].right?.at(-1), ['? needs you', 'warn']);
  assert.equal(key(own[1]), '  ? 날개 각도를 25/6으로 할까요 (a/b/c)');
  const narrow = key(teamLines(status(main), 21, Date.now(), 'detail', [main], {}, true)[1]);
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
    assert.ok(!JSON.stringify(teamLines(offline, 56, Date.now(), 'detail', [record], {}, true)).includes('Stale question?'));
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

function session(cwd: string, key: string) {
  const handlers = new Map<string, ((event: any, context: ExtensionContext) => unknown)[]>();
  const listeners = new Map<string, (event: unknown) => void>();
  const blocked: unknown[] = [];
  const tools = new Map<string, { name: string; execute(id: string, args: object): Promise<{ content: { text: string }[] }> }>();
  let active: string[] = [];
  let idle = true;
  const pi = {
    on(name: string, handler: (event: any, context: ExtensionContext) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    events: {
      emit(name: string, value: { result?: unknown }) {
        if (name === 'pi-subagents:runtime-agent-register:v1') value.result = { ok: true, registration: { dispose() {} } };
        if (name === 'herdr:blocked') blocked.push(value);
        listeners.get(name)?.(value);
      },
      on(name: string, f: (event: unknown) => void) { listeners.set(name, f); return () => listeners.delete(name); },
    },
    registerTool(tool: { name: string }) { tools.set(tool.name, tool as ReturnType<typeof tools.get> & object); },
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => { active = names; },
    getThinkingLevel: () => 'off',
    appendEntry() {},
  };
  const ctx = {
    cwd, hasUI: false, isIdle: () => idle,
    sessionManager: { getSessionId: () => key, getSessionFile: () => undefined,
      getBranch: () => [{ type: 'custom', customType: 'pi-team-main', data: { preset: 'test' } }] },
  } as unknown as ExtensionContext;
  const main = mainMode(pi as unknown as ExtensionAPI,
    () => ({ test: { orchestrator: { models: ['mock/main:off'] }, task: { models: ['mock/member:off'] } } }),
    cwd, () => {}, () => {});
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  const team = () => getTeam(mainTeamId(key))!;
  return { tools, ctx, emit, blocked, main, listeners, team, state: () => team().mainState,
    setIdle: (value: boolean) => { idle = value; }, active: () => active };
}

test('main mode persists waiting and done, delivers questions even with a busy registry, and releases blocked on off', async t => {
  const cwd = checkout('lifecycle');
  const run = join(temp, 'async-run');
  herdrEnv(t, { PATH: `${fakeBin}:${process.env.PATH}` });
  const { tools, ctx, emit, blocked, main, listeners, team, state, setIdle, active } = session(cwd, 'lifecycle-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  assert.equal(tools.has('team_ask'), false);
  await emit('session_start', { reason: 'startup' });
  await setImmediate();
  assert.ok(active().includes('team_ask'));
  assert.deepEqual(state(), { phase: 'done' });
  setIdle(false);
  await emit('agent_start');
  assert.deepEqual(state(), { phase: 'working' });
  const launch = { toolName: 'subagent', toolCallId: 'call', input: { agent: 'pi-team.task' } };
  await emit('tool_call', launch);
  await emit('tool_result', { ...launch, details: { asyncId: 'async-run', asyncDir: run } });
  setIdle(true);
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  member(team(), 'working');
  const file = join(run, 'status.json');
  writeJson(file, { state: 'complete' });
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  member(team());
  const second = { ...launch, toolCallId: 'second' };
  setIdle(false);
  await emit('agent_start');
  await emit('tool_call', second);
  await emit('tool_result', { ...second, details: { asyncId: 'second-run' } });
  setIdle(true);
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  listeners.get('subagent:async-complete')?.({ runId: 'second-run' });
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
  await main.command('off', ctx);
  assert.deepEqual(blocked.slice(2), [{ active: true, label: 'Go ahead?' }, { active: false }]);
  assert.equal(state(), undefined);
  assert.equal(team().mainResumeQuestion, undefined);
  assert.ok(!active().includes('team_ask'));
  await assert.rejects(tools.get('team_ask')!.execute('off', { question: 'Not available?' }), /only available in main mode/);
});

test('reload carries pending starts; shutdown clears the published phase and resume defers its question', async t => {
  const cwd = checkout('reload');
  herdrEnv(t, { PATH: `${fakeBin}:${process.env.PATH}` });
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
  const launch = { toolName: 'subagent', toolCallId: 'call', input: { agent: 'pi-team.task' } };
  await first.emit('tool_call', launch);
  await first.emit('tool_result', { ...launch, details: { asyncId: 'pending-run' } });
  first.setIdle(true);
  await first.emit('agent_settled');
  assert.deepEqual(first.state(), { phase: 'waiting', count: 1 });
  await first.emit('session_shutdown', { reason: 'reload' });
  assert.equal(first.state(), undefined);

  const reloaded = make();
  await reloaded.emit('session_start', { reason: 'reload' });
  assert.deepEqual(reloaded.state(), { phase: 'waiting', count: 1 });
  await setImmediate();
  reloaded.listeners.get('subagent:async-complete')?.({ runId: 'pending-run' });
  assert.deepEqual(reloaded.state(), { phase: 'done' });
  await reloaded.tools.get('team_ask')!.execute('ask', { question: 'Resume this question?' });
  await reloaded.emit('session_shutdown', { reason: 'quit' });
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
      setWidget(_key: string, factory?: (tui: { requestRender(): void }) => { render(width: number): string[] }) {
        render = factory?.({ requestRender() {} }).render;
      },
      notify: (message: string) => assert.fail(message),
    },
  } as unknown as ExtensionContext;
  const refresh = widget(pi, { mainPreset: () => preset });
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
  member(main, 'working');
  publish({ phase: 'working' });
  assert.equal(line(), `${prefix}▶ working`);
  publish({ phase: 'waiting', count: 1 });
  assert.equal(line(), `${prefix}⏳ waiting on 1`);
  publish({ phase: 'needs-you', question: { summary: 'Continue?', options: [] } });
  assert.equal(line(), `${prefix}? needs you`);
  member(main);
  publish({ phase: 'done' });
  assert.equal(line(), `${prefix}✓ done`);

  preset = undefined;
  setMainDisplaySession(undefined);
  refresh();
  assert.equal(line(), undefined);
});
