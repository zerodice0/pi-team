import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import type { MainState } from './main-state.ts';
import { after, test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext, Skill } from '@earendil-works/pi-coding-agent';
import type { Participant, Team } from './registry.ts';
import type { Catalog, Presets } from './presets.ts';
import type { RunStat } from './stats.ts';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-surfaces-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { displayTeams, getTeam, ledger, locked, mainConfigPath, readJson, root, setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { headline, row } = await import('./frame.ts');
const { mainHerdrState, nowToken } = await import('./herdr-status.ts');
const { mainTeamId, processIdentity } = await import('./main-team.ts');
const { mainMode } = await import('./main.ts');
const { presetCatalog } = await import('./presets.ts');
const { formatSkillsForPrompt, loadSkills } = await import('@earendil-works/pi-coding-agent');
const { guardDelegation, registerTeamReport } = await import('./index.ts');
const { teamRunHint } = await import('./runtime/index.ts');
const { closeGuide, closeTeam, leadPrompt } = await import('./lifecycle.ts');
const { loadStats, retroAsk, retroDraft, retroReport, statsDir, trackRun } = await import('./stats.ts');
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
  const agents = new Map<string, { tools: string[]; excludeTools: string[]; systemPrompt: string; skills: string[] }>();
  const notices: [string, string][] = [];
  const sent: { customType: string; content: string }[] = [];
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
      emit(name: string, value: { name: string; definition: NonNullable<ReturnType<typeof agents.get>>; result?: unknown }) {
        if (name === 'pi-subagents:runtime-agent-register:v1') {
          assert.ok(!agents.has(value.name));
          agents.set(value.name, value.definition);
          value.result = { ok: true, registration: { dispose() { assert.ok(agents.delete(value.name)); } } };
        }
        if (name === 'herdr:blocked') blocked.push(value);
        listeners.get(name)?.(value);
      },
      on(name: string, f: (event: unknown) => void) { listeners.set(name, f); return () => listeners.delete(name); },
    },
    registerTool(tool: { name: string }) { tools.set(tool.name, tool as ReturnType<typeof tools.get> & object); },
    registerCommand() {},
    getActiveTools: () => active,
    getAllTools: () => [...tools.values()],
    setActiveTools: (names: string[]) => { active = names; },
    getThinkingLevel: () => 'off',
    appendEntry() {},
    sendMessage(message: { customType: string; content: string }) { sent.push(message); },
  };
  const ctx = {
    cwd, hasUI: false, isIdle: () => idle,
    ui: { notify: (message: string, level: string) => notices.push([message, level]) },
    sessionManager: { getSessionId: () => key, getSessionFile: () => undefined, getEntries: () => [],
      getBranch: () => [{ type: 'custom', customType: 'pi-team-main', data: { preset } }], buildSessionProjection: () => ({ messages: [] }) },
  } as unknown as ExtensionContext;
  const main = mainMode(pi as unknown as ExtensionAPI, load, cwd, () => {}, () => {});
  registerHandlers = true;
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (name === 'tool_call' && (result as { block?: boolean } | undefined)?.block) return result as { block: true; reason: string };
    }
  };
  const team = () => getTeam(mainTeamId(key))!;
  return { tools, ctx, api: pi as unknown as ExtensionAPI, emit, blocked, main, listeners, team, agents, notices, state: () => team().mainState,
    setIdle: (value: boolean) => { idle = value; }, active: () => active, sent };
}

async function mainPrompt(emit: ReturnType<typeof session>['emit']) {
  const sections: Record<string, string> = {};
  await emit('before_agent_start', { systemPromptOptions: { sections } });
  return sections['pi-team-main'];
}

test('main mode reconciles added and removed roles without restarting', async t => {
  const cwd = checkout('live-roles');
  let presets = structuredClone(sessionPresets);
  const { agents, emit, main } = session(cwd, 'live-roles-owner', true, () => ({ presets, problems: {}, warnings: {}, dropped: {} }));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const prompt = () => mainPrompt(emit);
  const launch = (input: object, toolName = 'subagent') => emit('tool_call', { toolName, toolCallId: 'call', input });
  assert.match(await prompt(), /- pi-team\.scout\b/);
  assert.ok(agents.has('pi-team.scout'));
  assert.equal(await launch({ agent: 'pi-team.scout' }), undefined);

  const { scout, ...remaining } = presets.test;
  presets = { test: { ...remaining, artist: { models: scout.models, description: 'Illustrates.' } } };
  const refreshed = await prompt();
  assert.doesNotMatch(refreshed, /pi-team\.scout\b/);
  assert.match(refreshed, /- pi-team\.artist: Illustrates\./);
  assert.ok(!agents.has('pi-team.scout'));
  assert.ok(agents.has('pi-team.artist'));
  assert.equal(main.preset(), 'test');
  for (const input of [{ agent: 'pi-team.scout' }, { tasks: [{ agent: 'pi-team.scout' }] },
    { options: { chain: [{ parallel: [{ agent: 'pi-team.scout' }] }] } }]) {
    assert.match((await launch(input))?.reason ?? '', /pi-team\.scout is no longer in preset test.*\/reload.*\/team main test/);
  }
  assert.equal(await launch({ agent: 'pi-team.artist' }), undefined);

  // A preset edit between the prompt and a tool call must take effect too.
  delete presets.test.artist;
  assert.match((await launch({ agent: 'pi-team.artist' }, 'subagent_launch'))?.reason ?? '', /no longer in preset test/);
  assert.ok(!agents.has('pi-team.artist'));
  assert.ok(agents.has('pi-team.task'));
  assert.equal(await launch({ agent: 'outside-team' }), undefined);
});

test('main mode gives the reason when its active preset becomes invalid or missing', async t => {
  const cwd = checkout('live-preset-errors');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const writePreset = (roles: object) => writeJson(file, { version: 2, presets: { test: { roles } } });
  const orchestrator = { models: ['mock/main:off'] };
  const scout = { models: ['mock/member:off'], description: 'Inspect.' };
  writePreset({ orchestrator, scout });
  const { agents, emit } = session(cwd, 'live-preset-errors-owner', true, () => presetCatalog(cwd));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const launch = (agent = 'pi-team.scout') => emit('tool_call', { toolName: 'subagent', toolCallId: 'call', input: { agent } });
  assert.equal(await launch(), undefined);

  writePreset({ orchestrator: { models: ['@missing'] }, scout });
  const invalid = 'Preset test is invalid: role orchestrator uses slot @missing, which this preset does not define';
  assert.ok((await mainPrompt(emit)).includes(invalid));
  assert.equal(agents.size, 0);
  assert.equal((await launch())?.reason, `${invalid}. Check the preset, then run /reload or /team main test.`);
  assert.equal(await launch('outside-team'), undefined);

  writeJson(file, { version: 3 });
  const unreadable = `Cannot read preset test: Unsupported presets version in ${file}: 3`;
  assert.ok((await launch())?.reason.includes(unreadable));
  assert.ok((await mainPrompt(emit)).includes(unreadable));

  rmSync(file);
  assert.match((await launch())?.reason ?? '', /^Unknown preset: test\./);
  assert.match(await mainPrompt(emit), /Unknown preset: test\. Delegation is unavailable/);
  writePreset({ orchestrator, scout });
  assert.equal(await launch(), undefined);
  assert.ok(agents.has('pi-team.scout'));
});

test('main mode refuses a formerly registered role when a live preset edit drops it', async t => {
  const cwd = checkout('live-preset-warnings');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const retired = { models: ['mock/member:off'], readOnly: true };
  const writePatch = (description?: string) => writeJson(file, { version: 2, presets: {
    mix: { roles: { retired: { ...retired, description } } },
  } });
  writePatch('A temporary role.');
  const { agents, ctx, emit, notices } = session(cwd, 'live-preset-warnings-owner', true, () => presetCatalog(cwd), 'mix');
  ctx.hasUI = true;
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  assert.ok(agents.has('pi-team.retired'));
  assert.equal(notices.length, 0);

  writePatch();
  const refusal = await emit('tool_call', { toolName: 'subagent_launch', toolCallId: 'call', input: { agent: 'pi-team.retired' } });
  const reason = presetCatalog(cwd).dropped.mix?.retired;
  assert.deepEqual(refusal, { block: true, reason });
  assert.doesNotMatch(refusal!.reason, /\/reload/);
  assert.ok(!agents.has('pi-team.retired'));
  assert.ok(agents.has('pi-team.scout'));
  assert.deepEqual(notices, [[`Warning: ${reason}`, 'warning']]);
});

test('main mode hides host skills from the active preset only in the prompt', async t => {
  const cwd = checkout('host-skill-filter');
  const hostFile = join(root, 'presets.json');
  const projectFile = join(cwd, '.pi/teams/presets.json');
  const names = ['cloudflare', 'reference-to-3d', 'host-optional-fixture', 'host-core-fixture', 'other-preset-fixture',
    'lead-only-fixture', 'herdr-agent-messenger', 'fluent-korean', 'pi-subagents', 'bitwarden-agent', 'remote-adb', 'report-page', 'herdr-gpui-browser'];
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
    mix: { roles: { orchestrator: { skills: ['lead-only-fixture'] }, 'cloud-dev': { optionalSkills: ['host-optional-fixture', 'pi-subagents'] } } },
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

  const cloud = runtime.agents.get('pi-team.cloud-dev')!;
  for (const name of ['cloudflare', 'host-optional-fixture', 'pi-subagents']) assert.ok(cloud.skills.includes(name));
  assert.match(cloud.systemPrompt, /Core skill host-core-fixture:.*\n\nWorkflow for host-core-fixture\./);
  assert.ok(runtime.agents.get('pi-team.modeler')!.skills.includes('reference-to-3d'));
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
    assert.ok(agents.get('pi-team.reviewer')?.skills.includes(name));
    assert.ok(agents.get('pi-team.reviewer')?.skills.includes(hostName));
    const localPresetFile = join(cwd, '.pi/teams/presets.json');
    if (!isHome) {
      mkdirSync(dirname(localPresetFile), { recursive: true });
      symlinkSync(hostPresetFile, localPresetFile);
      assert.deepEqual(await promptSkills(), [name, hostName]);
      assert.ok(agents.get('pi-team.reviewer')?.skills.includes(hostName));
      rmSync(localPresetFile);
    }
    writeJson(localPresetFile, { version: 2, presets: { mix: { roles: { task: { skills: [name] } } } } });
    assert.deepEqual(await promptSkills(), isHome ? [] : [hostName]);
    assert.equal(agents.get('pi-team.reviewer')?.skills.includes(name), isHome);
    assert.ok(agents.get('pi-team.reviewer')?.skills.includes(hostName));
    assert.ok(agents.get('pi-team.task')?.skills.includes(name));
  }
});

test('restored main mode keeps mix members and does not repeat a dropped-role warning after reload', async t => {
  const cwd = checkout('restored-mix');
  const file = join(cwd, '.pi', 'teams', 'presets.json');
  const load = () => presetCatalog(cwd);
  const expected = Object.keys(load().presets.mix).filter(role => role !== 'orchestrator' && role !== 'image')
    .map(role => `pi-team.${role}`).sort();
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
  assert.doesNotMatch(await mainPrompt(first.emit), /pi-team\.mech-modeler/);
  await mainPrompt(first.emit);
  assert.equal(first.notices.length, 1);
  await first.emit('session_shutdown', { reason: 'reload' });
  assert.equal(first.agents.size, 0);

  const reloaded = make();
  await reloaded.emit('session_start', { reason: 'reload' });
  assert.equal(reloaded.main.preset(), 'mix');
  assert.deepEqual([...reloaded.agents.keys()].sort(), expected);
  const refusal = await reloaded.emit('tool_call', { toolName: 'subagent', toolCallId: 'call', input: { agent: 'pi-team.mech-modeler' } });
  assert.deepEqual(refusal, { block: true, reason });
  assert.match(refusal!.reason, /Add a one-line description or remove the role from that file\./);
  assert.doesNotMatch(refusal!.reason, /\/reload/);
  await mainPrompt(reloaded.emit);
  await mainPrompt(reloaded.emit);
  assert.deepEqual(reloaded.notices, []);
});

test('main mode re-registers a kept role only when its agent definition changes', async t => {
  const cwd = checkout('live-role-definition');
  const presets = structuredClone(sessionPresets);
  const { agents, emit } = session(cwd, 'live-role-definition-owner', true, () => ({ presets, problems: {}, warnings: {}, dropped: {} }));
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const editor = agents.get('pi-team.editor')!;
  const scout = agents.get('pi-team.scout')!;
  await mainPrompt(emit);
  assert.equal(agents.get('pi-team.editor'), editor);

  presets.test.editor = { ...presets.test.editor, readOnly: true, prompt: 'Inspect the change without editing.' };
  const launch = () => emit('tool_call', { toolName: 'subagent', toolCallId: 'call', input: { agent: 'pi-team.editor' } });
  assert.equal(await launch(), undefined);
  const updated = agents.get('pi-team.editor')!;
  assert.notEqual(updated, editor);
  assert.ok(!updated.tools.includes('edit'));
  assert.ok(updated.excludeTools.includes('edit'));
  assert.match(updated.systemPrompt, /Inspect the change without editing\./);
  assert.equal(agents.get('pi-team.scout'), scout);
  await mainPrompt(emit);
  assert.equal(agents.get('pi-team.editor'), updated);
});

test('main mode resolves direct and structured team outputs against the caller cwd', async t => {
  const cwd = checkout('main-output');
  const { emit } = session(cwd, 'main-output-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const call = (input: object) => emit('tool_call', { toolName: 'subagent', toolCallId: 'out', input });
  const scout = { agent: 'pi-team.scout', task: 'Inspect the routes.', cwd: 'child' };
  const editor = { agent: 'pi-team.editor', task: 'Revise the notes.' };
  const out = 'artifacts/notes/x.md';
  for (const input of [
    { ...scout, output: out }, { ...scout, options: { output: out } },
    { ...scout, action: 'null', options: { output: out } },
    { tasks: [editor, scout], output: out }, { chain: [scout, { parallel: [editor] }], options: { output: out } },
  ]) {
    assert.equal(await call(input), undefined);
    assert.equal(input.output ?? input.options?.output, join(cwd, out));
  }
  for (const output of [false, true, 'null', 'false', 'true', '', join(cwd, 'absolute.md')]) {
    const input = { ...scout, options: { output } };
    assert.equal(await call(input), undefined);
    assert.equal(input.options.output, output);
  }
  for (const input of [{ agent: 'outside-team', output: out }, { action: 'resume', id: 'original', output: out }]) {
    assert.equal(await call(input), undefined);
    assert.equal(input.output, out);
  }
});

test('the lead resolves read-only team outputs in its worktree and still disallows workflows', async t => {
  const cwd = checkout('lead-output');
  const team = { ...fixture('lead-output', cwd), preset: 'test' };
  const { emit, api } = session(cwd, 'lead-output-owner', false);
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  const roles = new Map([['scout', { dispose() {} }]]);
  guardDelegation(api, team, sessionPresets, roles, () => {});
  const call = (input: object) => emit('tool_call', { toolName: 'subagent', toolCallId: 'out', input });
  const scout = { agent: 'pi-team.test-scout', task: 'Inspect the routes.' };
  const out = 'artifacts/notes/x.md';
  const input = { ...scout, options: { output: out } };
  assert.equal(await call(input), undefined);
  assert.equal(input.options.output, join(cwd, out));
  const workflow = { tasks: [scout], output: out };
  assert.ok((await call(workflow))?.block);
  assert.equal(workflow.output, out);
  for (const input of [{ workflow: 'return 1;' }, { agent: 'unknown', options: { workflow: '' } }]) {
    const denied = await call(input);
    assert.ok(denied?.block);
    assert.match(denied.reason, /workflow.*subagent\(\{"agent":"pi-team.test-scout","task":/);
    assert.doesNotMatch(denied.reason, /Unknown team agent/);
  }
});

test('run results retain native errors and add team-specific next steps', async () => {
  const id = 'fixture-run';
  const { api } = session(checkout('run-hints'), 'run-hints-owner', false);
  let reads = 0;
  let statusText = `Run: ${id}\nState: running`;
  api.events.on('subagents:rpc:v1:request', raw => {
    const request = raw as { requestId: string; method: string; params: { id: string } };
    assert.deepEqual([request.method, request.params.id], ['status', id]);
    reads++;
    api.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { success: true, data: { text: statusText } });
  });
  const result = (action: string, text: string, isError = true) => teamRunHint(api, {
    type: 'tool_result', toolCallId: 'call', toolName: 'subagent', input: { action, ...(action === 'steer' ? { runId: id } : { id }) },
    isError, content: [{ type: 'text', text }], details: undefined,
  });
  for (const [action, text, error, hint] of [
    ['resume', `Async child '${id}' index 0 is still running.`, true, /"fixture-run".*team_send/],
    ['steer', `Async run '${id}' is complete and cannot be steered.`, true, /"fixture-run".*"action":"resume","id":"fixture-run"/],
    ['status', 'Async run not found. Provide id or dir.', true, /"fixture-run".*subagent\(\{"action":"status"\}\)/],
    ['status', `Run: ${id}\nState: live foreground\nAgent: task`, false, /"fixture-run".*team_send/],
    ['status', `Run: ${id}\nState: completed\nAgent: task`, false, /"fixture-run".*"action":"resume"/],
  ] as const) {
    const patched = await result(action, text, error);
    assert.equal(patched?.content[0].type === 'text' && patched.content[0].text, text);
    const extra = patched?.content.at(-1);
    assert.match(extra?.type === 'text' ? extra.text : '', hint);
  }
  assert.equal(await result('resume', 'Successfully resumed', false), undefined);
  assert.equal(await result('steer', 'Missing message'), undefined);
  assert.equal(reads, 0);
  const fallback = async () => {
    const extra = (await result('steer', `No active foreground run found for '${id}'.`))?.content.at(-1);
    return extra?.type === 'text' ? extra.text : '';
  };
  assert.match(await fallback(), /"fixture-run".*team_send/);
  statusText = `Run: ${id}\nState: complete\nRevive child: subagent({ action: "resume", id: "${id}", message: "...", options: { index: 2 } })`;
  assert.match(await fallback(), /"fixture-run".*index: 2/);
  statusText = `Run: ${id}\nState: failed\nResume: unavailable; no child session file was persisted.`;
  assert.match(await fallback(), /"fixture-run" cannot be resumed/);
  assert.equal(reads, 3);
});

test('main and lead prompts treat a long-running tool notice as a status signal only', async t => {
  const cwd = checkout('attention');
  const { emit } = session(cwd, 'attention-owner');
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  await emit('session_start', { reason: 'startup' });
  const sections: Record<string, string> = {};
  await emit('before_agent_start', { systemPromptOptions: { sections } });
  const pattern = /^- If a needs-attention notice only reports a long-running tool or no recent output, check status once if unsure; do not steer or tell the user unless the run is stuck or failed\.$/m;
  assert.match(sections['pi-team-main'], pattern);
  assert.match(leadPrompt({ ...fixture('lead-attention', cwd), preset: 'test' }, sessionPresets), pattern);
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
  assert.match(leadPrompt(team, sessionPresets), /^- In your final team_report, include quality outcomes you know for delegated tasks\.$/m);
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
  await read('subagent-artifacts/123_task_output.md');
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
  const { embeddingConfigPath, resetEmbeddingState } = await import('./embedding.ts');
  const { maxSkillSearches } = await import('./skill-hits.ts');
  const cwd = checkout('lead-skill-search-cap');
  const team = fixture('lead-skill-search-cap', cwd);
  const { emit, api } = session(cwd, 'lead-skill-search-cap-session', false);
  const p: Participant = { key: 'lead', role: 'orchestrator', state: 'working', pid: process.pid, at: Date.now(),
    sessionId: 'lead-skill-search-cap-session', sideEffects: false, tokens: 0 };
  trackRun(api, team, () => p);
  await emit('session_start', { reason: 'startup' });
  // The real tool produces the details, with the keyword filter so that no embedding server is asked.
  mkdirSync(dirname(embeddingConfigPath()), { recursive: true });
  writeFileSync(embeddingConfigPath(), JSON.stringify({ mode: 'off', url: 'http://127.0.0.1:1' }));
  resetEmbeddingState();
  try {
    let execute!: (id: string, params: { query?: string }) => Promise<{ details?: unknown }>;
    registerTeamSkills({ registerTool: (t: { execute: typeof execute }) => { execute = t.execute; } } as unknown as ExtensionAPI, {}, cwd);
    // Assembled at run time so that secret scanners do not flag this fake token in the source.
    const fakeToken = 'sk-' + 'abc123DEF456' + 'ghi789JKL012' + 'mno345';
    const secret = await execute('t', { query: `deploy token=${fakeToken} now` });
    await emit('tool_result', { toolName: 'team_skills', input: {}, isError: false, content: [], details: secret.details });
    const kept = loadStats().find(r => r.team === team.id)?.skillSearches;
    assert.equal(kept?.length, 1);
    assert.match(String(kept?.[0].query), /^deploy .* now$/);
    assert.doesNotMatch(JSON.stringify(secret.details) + JSON.stringify(kept), /sk-abc123|DEF456/);
  } finally {
    rmSync(embeddingConfigPath(), { force: true });
    resetEmbeddingState();
  }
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
  const run = join(temp, 'async-run');
  herdrEnv(t, { PATH: `${fakeBin}:${process.env.PATH}` });
  const { tools, ctx, emit, blocked, main, listeners, team, state, setIdle, active } = session(cwd, 'lifecycle-owner');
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

test('main mode records and updates quality without changing its lifecycle', async t => {
  const cwd = checkout('main-quality');
  const { tools, ctx, emit, api, main, team, state, active } = session(cwd, 'main-quality-owner');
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

async function focusServer(t: TestContext) {
  const panes = new Map<string, { shell?: number; foreground?: number }>();
  const calls: [string, string?][] = [];
  const server = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id, method, params } = JSON.parse(buffer) as { id: string; method: string; params: { pane_id?: string } };
      const pane = params.pane_id;
      calls.push([method, pane]);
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
  herdrEnv(t, { HERDR_SOCKET_PATH: path });
  return { panes, calls, focused: () => calls.filter(([method]) => method === 'pane.focus').map(([, pane]) => pane) };
}

function overlay(cwd: string, session = 'viewer') {
  type Component = { render(width: number): string[]; handleInput?(key: string): void; handleMouse?(event: TuiMouseEvent): unknown };
  let component: Component;
  let close: () => void;
  let closed = false;
  const notices: string[] = [];
  const ctx = {
    cwd, hasUI: true, sessionManager: { getSessionId: () => session },
    ui: {
      setWidget() {}, notify(message: string) { notices.push(message); },
      custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Component,
        options?: { onHandle?: (handle: unknown) => void }) {
        return new Promise<void>(resolve => {
          close = () => { closed = true; resolve(); };
          component = factory({ terminal: { columns: 120, rows: 32 }, requestRender() {} }, undefined, undefined, close);
          options?.onHandle?.({ setHidden() {} });
        });
      },
    },
  } as unknown as ExtensionContext;
  return { ctx, notices, closed: () => closed, close: () => close(),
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

test('main mode on the native runtime delegates with member_run and registers nothing with pi-subagents', async t => {
  const cwd = checkout('native-main');
  process.env.PI_TEAM_RUNTIME = 'native';
  process.env.PI_TEAM_PI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./runtime/native/fixtures/fake-pi.mjs', import.meta.url))]);
  t.after(() => { delete process.env.PI_TEAM_RUNTIME; delete process.env.PI_TEAM_PI_COMMAND; });
  const key = 'native-main-owner';
  const s = session(cwd, key);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  const prompt = await mainPrompt(s.emit);
  assert.match(prompt, /lead these roles through member_run/);
  assert.match(prompt, /^- scout\b/m);
  assert.doesNotMatch(prompt, /pi-team\.scout/);
  assert.equal(s.agents.size, 0);
  for (const name of ['member_run', 'member_resume', 'member_steer', 'member_stop', 'member_status', 'member_wait']) assert.ok(s.active().includes(name), name);
  const ctx = { ...s.ctx, isProjectTrusted: () => false } as ExtensionContext;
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

