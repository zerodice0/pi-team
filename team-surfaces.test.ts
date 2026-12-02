import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import type { MainState } from './main-state.ts';
import { after, test } from 'node:test';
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
const { displayTeams, getTeam, setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { row } = await import('./frame.ts');
const { nowToken } = await import('./herdr-status.ts');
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
function lead(team: Team) {
  writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', role: 'orchestrator', pid: process.pid,
    sessionId: team.session, at: Date.now(), state: 'idle', tokens: 0, sideEffects: false });
}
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
  main.mainState = { phase: 'waiting', count: 10 };
  const heading = teamLines(status(main), 56, Date.now(), 'detail', [main], {}, true)[0];
  assert.match(stripVTControlCharacters(row(heading, 60)), /this session · ⏳ waiting on 10/);
  assert.deepEqual(heading.right?.at(-1), ['⏳ waiting on 10', 'ok']);
  assert.equal(nowToken(status(main), true), '⏳ waiting on 10');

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

test('main mode persists waiting and done, and keeps an open question until user input', async t => {
  const cwd = checkout('lifecycle');
  const run = join(temp, 'async-run');
  const handlers = new Map<string, ((event: any, context: ExtensionContext) => unknown)[]>();
  const listeners = new Map<string, (event: unknown) => void>();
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
    sessionManager: { getSessionId: () => 'lifecycle-owner', getSessionFile: () => undefined,
      getBranch: () => [{ type: 'custom', customType: 'pi-team-main', data: { preset: 'test' } }] },
  } as unknown as ExtensionContext;
  const main = mainMode(pi as unknown as ExtensionAPI,
    () => ({ test: { orchestrator: { models: ['mock/main:off'] }, task: { models: ['mock/member:off'] } } }),
    cwd, () => {}, () => {});
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  t.after(() => emit('session_shutdown'));
  assert.equal(tools.has('team_ask'), false);
  await emit('session_start');
  assert.ok(active.includes('team_ask'));
  const team = () => getTeam(main.owner()!.team)!;
  const state = () => team().mainState;
  assert.deepEqual(state(), { phase: 'done' });
  idle = false;
  await emit('agent_start');
  assert.deepEqual(state(), { phase: 'working' });
  const launch = { toolName: 'subagent', toolCallId: 'call', input: { agent: 'pi-team.task' } };
  await emit('tool_call', launch);
  await emit('tool_result', { ...launch, details: { asyncId: 'async-run', asyncDir: run } });
  idle = true;
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  member(team(), 'working');
  const file = join(run, 'status.json');
  writeJson(file, { state: 'complete' });
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  member(team());
  const second = { ...launch, toolCallId: 'second' };
  idle = false;
  await emit('agent_start');
  await emit('tool_call', second);
  await emit('tool_result', { ...second, details: { asyncId: 'second-run' } });
  idle = true;
  await emit('agent_settled');
  assert.deepEqual(state(), { phase: 'waiting', count: 1 });
  listeners.get('subagent:async-complete')?.({ runId: 'second-run' });
  assert.deepEqual(state(), { phase: 'done' });

  idle = false;
  await emit('agent_start');
  const output = await tools.get('team_ask')!.execute('ask', { question: 'Which angle?', options: ['25/6', 'No change'] });
  assert.match(output.content[0].text, /End your turn.*full question.*\(a\/b\)/);
  idle = true;
  await emit('agent_settled');
  const asked = { phase: 'needs-you', question: { summary: 'Which angle?', options: ['25/6', 'No change'] } };
  assert.deepEqual(state(), asked);
  await emit('input', { source: 'extension' });
  assert.deepEqual(state(), asked);
  await emit('input', { source: 'interactive' });
  idle = false;
  await emit('agent_start');
  assert.deepEqual(state(), { phase: 'working' });
  await main.command('off', ctx);
  assert.ok(!active.includes('team_ask'));
  await assert.rejects(tools.get('team_ask')!.execute('off', { question: 'Not available?' }), /only available in main mode/);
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
