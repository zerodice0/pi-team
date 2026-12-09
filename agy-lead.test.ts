import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Presets, Role } from './presets.ts';
import type { Participant, Team } from './registry.ts';
import type { AcpHello, AcpHelloReply } from './runtime/acp/contract.ts';
import { assertTempRegistry } from './test-agent-dir.ts';

const agentDir = mkdtempSync(join(tmpdir(), 'pi-team-agy-lead-agent-'));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});
const { root, writeJson, writeTeam } = await import('./registry.ts');
assertTempRegistry(root, agentDir);
const { leadPrompt } = await import('./lifecycle.ts');
const { attachNativeLead } = await import('./native-lead.ts');
const { parseModel, routeTable } = await import('./overrides.ts');
const { presetCatalog, registerModels } = await import('./presets.ts');
const { piRouteRoles } = await import('./routing.ts');
const { ACP_HELLO } = await import('./runtime/acp/contract.ts');
const { agySupport } = await import('./runtime/acp/hello.ts');
const { agySystemPrompt } = await import('./runtime/acp/launch.ts');
const { readSpec, readStatus, runDir, runFile, runIds, sessionsDir, writeStatus } = await import('./runtime/native/store.ts');
const { SessionTail, summarize } = await import('./runtime/viewer-data.ts');
const { summarizeSession } = await import('./retro-sessions.ts');
const { hubLine } = await import('./viewer-hub.ts');
const { loadStats, statsDir, trackRun } = await import('./stats.ts');

const fakePi = fileURLToPath(new URL('./runtime/native/fixtures/fake-pi.mjs', import.meta.url));
const host = { version: 1, bridgeVersion: 'mock', agents: [{ id: 'agy', available: true }],
  hostCommand: [process.execPath, fakePi] } satisfies AcpHelloReply;
const role: Role = { runtime: 'acp:agy', models: [], description: 'Edits code.' };
const presets = { test: { orchestrator: { models: ['mock/lead:off'] }, task: { models: ['mock/member:off'] }, agy: role } } satisfies Presets;
const registry = { find: () => undefined } as unknown as ExtensionContext['modelRegistry'];

function session(cwd = process.cwd()) {
  type Handler = (event: any, ctx: ExtensionContext) => unknown;
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<{ content: { text: string }[] }> }>();
  const ctx = { cwd, hasUI: false, isIdle: () => true, isProjectTrusted: () => false,
    sessionManager: { getSessionId: () => 'agy-lead-session', getEntries: () => [], getBranch: () => [] } } as unknown as ExtensionContext;
  let hellos = 0;
  let reply: AcpHelloReply | undefined;
  const pi = {
    on(name: string, handler: Handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); }, sendMessage() {},
    events: { emit(name: string, event: AcpHello) { assert.equal(name, ACP_HELLO); assert.equal(event.version, 1); hellos++; event.reply = reply; } },
  } as unknown as ExtensionAPI;
  const emit = async (name: string, value = {}) => { for (const handler of handlers.get(name) ?? []) await handler(value, ctx); };
  const prompt = async () => {
    const sections = { other: 'original\n\nbytes' };
    await emit('before_agent_start', { systemPromptOptions: { sections } });
    return sections as Record<string, string>;
  };
  return { pi, emit, prompt, answer: (value: typeof reply) => { reply = value; }, hellos: () => hellos,
    call: (name: string, params: object) => tools.get(name)!.execute('call', params, undefined, undefined, ctx) };
}

function fixture(t: { after: (cleanup: () => void) => void }, id: string): Team {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-agy-lead-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { id, preset: 'test', repo: cwd, worktree: cwd, branch: '', base: '', baseCommit: '', goal: '', createdAt: 0 };
}

async function waitUntil(check: () => boolean) {
  const limit = Date.now() + 20_000;
  while (!check()) { assert.ok(Date.now() < limit, 'mock host did not finish'); await setTimeout(20); }
}

test('all default presets inherit a writable agy role, but register no agy virtual model', t => {
  const team = fixture(t, 'agy-defaults');
  const catalog = presetCatalog(team.repo);
  assert.deepEqual(Object.keys(catalog.problems), []);
  assert.ok(Object.keys(catalog.presets).length > 0);
  const virtual: string[] = [];
  registerModels({ registerVirtualModel: ({ id }: { id: string }) => virtual.push(id) } as unknown as ExtensionAPI, catalog.presets);
  for (const [preset, roles] of Object.entries(catalog.presets)) {
    assert.equal(roles.agy.runtime, 'acp:agy');
    assert.notEqual(roles.agy.readOnly, true);
    assert.deepEqual(roles.agy.models, []);
    for (const field of ['max', 'agyModel', 'effort']) assert.ok(!Object.hasOwn(roles.agy, field));
    assert.ok(virtual.includes(`${preset}.task`));
    assert.ok(!virtual.includes(`${preset}.agy`));
    assert.ok(!piRouteRoles(roles).includes('agy'));
  }
  assert.match(routeTable({ agy: { ...role, agyModel: 'mock-model', effort: 'high' } }, registry, {}), /acp:agy\/mock-model:high/);
  assert.equal(parseModel('acp-agy/mock-model:high', team.repo, 'off'), 'acp-agy/mock-model:high');
});

test('only a writable agy member without pi candidates or role MCP validates', t => {
  const team = fixture(t, 'agy-schema');
  const file = join(root, 'presets.json');
  t.after(() => rmSync(file, { force: true }));
  const orchestrator = presets.test.orchestrator;
  const agy = { runtime: 'acp:agy', agyModel: 'mock-model', effort: 'high' };
  writeJson(file, { version: 2, presets: { ok: { roles: { orchestrator, agy } },
    readonly: { roles: { orchestrator, agy: { ...agy, readOnly: true } } },
    bridge: { roles: { orchestrator, agy: { ...agy, mcp: [] } } },
    lead: { roles: { orchestrator: agy } },
    candidates: { roles: { orchestrator, agy: { ...agy, models: ['mock/m:off'] } } },
    effort: { roles: { orchestrator, agy: { ...agy, effort: 'max' } } },
    model: { roles: { orchestrator, agy: { ...agy, agyModel: '' } } },
    suffix: { roles: { orchestrator, agy: { runtime: 'acp:agy', agyModel: 'mock-model-low' } } },
    match: { roles: { orchestrator, agy: { ...agy, agyModel: 'mock-model-high' } } },
    conflict: { roles: { orchestrator, agy: { ...agy, agyModel: 'mock-model-low' } } },
    pi: { roles: { orchestrator, agy: { agyModel: 'mock-model', models: ['mock/m:off'] } } },
  } });
  const c = presetCatalog(team.repo);
  assert.deepEqual({ ...c.presets.ok.agy, extensions: undefined }, { ...agy, models: [], extensions: undefined });
  assert.equal(c.presets.suffix.agy.agyModel, 'mock-model-low');
  assert.equal(c.presets.match.agy.agyModel, 'mock-model-high');
  assert.match(c.problems.conflict, /effort suffix low conflicts with effort high/);
  assert.deepEqual(Object.keys(c.problems).sort(), ['bridge', 'candidates', 'conflict', 'effort', 'lead', 'model', 'pi', 'readonly']);
});

test('hello is lazy, caches both refusals and section text, and renegotiates on reload', async () => {
  const s = session();
  const agy = agySupport(s.pi);
  await s.emit('session_start', { reason: 'startup' });
  assert.equal(agy.prompt({ task: {} }), undefined);
  assert.equal(s.hellos(), 0);
  const missing = agy.prompt({ agy: role });
  assert.match(missing ?? '', /did not answer hello/);
  s.answer(host);
  assert.equal(agy.prompt({ agy: role }), missing);
  assert.throws(() => agy.host(), /did not answer hello/);
  assert.equal(s.hellos(), 1);
  await s.emit('session_start', { reason: 'reload' });
  assert.deepEqual(agy.host(), { command: host.hostCommand });
  const again = agy.prompt({ agy: role });
  assert.match(again ?? '', /- agy: Edits code\./);
  assert.equal(agy.prompt({ agy: { ...role, description: 'NEW' } }), again);
  assert.equal(agy.prompt({ task: {} }), undefined);
  assert.equal(s.hellos(), 2);
});

test('hello preserves platform refusals and requires a valid host command', async () => {
  const s = session();
  const agy = agySupport(s.pi);
  const tryReply = async (reply: Parameters<typeof s.answer>[0], reason: RegExp) => {
    s.answer(reply);
    await s.emit('session_start', { reason: 'reload' });
    assert.match(agy.prompt({ agy: role }) ?? '', reason);
    assert.throws(() => agy.host(), reason);
  };
  await tryReply({ ...host, agents: [{ id: 'agy', available: false, reason: 'This version requires Linux.' }] }, /This version requires Linux\./);
  await tryReply({ ...host, hostCommand: [] }, /did not provide a valid agy host command/);
});

test('a team lead keeps the existing prompt unchanged without agy and its added section fixed with agy', async t => {
  const team = fixture(t, 'agy-lead-prompt');
  const without: Presets = { test: { orchestrator: presets.test.orchestrator, task: presets.test.task } };
  assert.equal(leadPrompt(team, without), leadPrompt(team, presets));
  const off = session(team.worktree);
  await attachNativeLead(off.pi, team, without, { row: () => undefined });
  await off.emit('session_start', { reason: 'startup' });
  assert.deepEqual(await off.prompt(), { other: 'original\n\nbytes' });
  assert.equal(off.hellos(), 0);
  await off.emit('session_shutdown');
  const on = session(team.worktree);
  t.after(() => on.emit('session_shutdown'));
  on.answer(host);
  await attachNativeLead(on.pi, team, presets, { row: () => undefined });
  await on.emit('session_start', { reason: 'startup' });
  assert.equal(on.hellos(), 0);
  const prompt = await on.prompt();
  assert.match(prompt['pi-team-agy'], /- agy: Edits code\./);
  assert.deepEqual(await on.prompt(), prompt);
  assert.equal(on.hellos(), 1);
});

test('a mock agy host gets the arguments, detached pid, team identity and same session on resume', async t => {
  const team = fixture(t, 'agy-lead-host');
  writeTeam(team);
  const s = session(team.worktree);
  t.after(() => s.emit('session_shutdown'));
  s.answer(host);
  const extension = join(team.worktree, 'role-extension.ts');
  writeFileSync(extension, 'export default function () {}\n');
  const configured = { test: { ...presets.test, agy: { ...role, agyModel: 'mock-model', effort: 'high', extensions: [extension] } } } satisfies Presets;
  await attachNativeLead(s.pi, team, configured, { row: () => undefined });
  await s.emit('session_start', { reason: 'startup' });
  await s.call('member_run', { role: 'agy', task: 'first task' });
  const [first] = runIds(team.id);
  await waitUntil(() => readStatus(team.id, first)?.state === 'done');
  const spec = readSpec(team.id, first)!;
  assert.equal(spec.runtime, 'acp:agy');
  assert.equal(spec.acp?.model, 'mock-model');
  assert.equal(spec.acp?.effort, 'high');
  assert.deepEqual(spec.acp?.exposeTools?.toSorted(), ['team_inbox', 'team_peers', 'team_send', 'team_wait']);
  assert.equal(spec.acp?.writeRoots?.[0], team.worktree);
  assert.equal(spec.sessionFile, join(sessionsDir(team.id), `${first}.jsonl`));
  const expectArgs = ['-e', fileURLToPath(new URL('./child.ts', import.meta.url)), '-e', extension,
    '--session', spec.sessionFile, '--cwd', team.worktree];
  const readArgs = (run: string) => JSON.parse(readFileSync(join(runDir(team.id, run), 'args.json'), 'utf8'));
  assert.deepEqual(readArgs(first), { argv: expectArgs, env: { PI_TEAM_ID: team.id, PI_SUBAGENT_CHILD: '1' } });
  assert.equal(spec.pid, readStatus(team.id, first)!.pid);
  assert.equal(readFileSync(runFile(team.id, first, 'brief.md'), 'utf8'), 'first task');
  assert.match(readFileSync(runFile(team.id, first, 'system.md'), 'utf8'), /Reach team mail through the MCP tools/);
  assert.equal(s.hellos(), 1, 'the first run can negotiate before the first prompt');
  const firstStatus = readStatus(team.id, first)!;
  writeStatus(team.id, first, { ...firstStatus, usage: { turns: 2, input: 1234, output: 6, cacheRead: 100, cacheWrite: 0, cost: 0 }, quota: { remainingFraction: 0.19, at: firstStatus.at } });
  const detail = (await s.call('member_status', { run: first })).content[0].text;
  assert.match(detail, /Usage: 2 turns, 1,240 tokens\nQuota: 19% remaining/);
  assert.doesNotMatch(detail, /\$0\.00/);
  await s.call('member_resume', { run: first, message: 'next task' });
  const second = runIds(team.id).find(id => id !== first)!;
  await waitUntil(() => readStatus(team.id, second)?.state === 'done');
  assert.equal(readSpec(team.id, second)?.resumedFrom, first);
  assert.deepEqual(readArgs(second).argv, expectArgs);
  assert.equal(s.hellos(), 1);
});

test('the agy system prompt lists pi user rules and role skills, not the worktree rules', t => {
  const team = fixture(t, 'agy-rules');
  const user = fixture(t, 'agy-user');
  writeFileSync(join(team.worktree, 'AGENTS.md'), 'repository-only instruction\n');
  writeFileSync(join(user.worktree, 'AGENTS.md'), 'pi-only instruction\n');
  const skill = join(team.worktree, 'mock', 'SKILL.md');
  const prompt = agySystemPrompt('role instruction', [{ name: 'mock', path: skill }], user.worktree);
  assert.ok(prompt.includes('role instruction') && prompt.includes('pi-only instruction') && prompt.includes(skill));
  assert.doesNotMatch(prompt, /repository-only instruction/);
});

test('acp-agy model records are readable in stats, retro and the member viewer', async t => {
  const team = fixture(t, 'agy-session-data');
  const path = join(team.worktree, 'session.jsonl');
  const now = Date.now(), timestamp = new Date(now).toISOString();
  const message = { role: 'assistant', provider: 'acp-agy', model: 'mock-model', stopReason: 'stop', content: [{ type: 'text', text: 'finished' }],
    usage: { input: 100, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 112, cost: { total: 0 } } };
  writeFileSync(path, [{ type: 'model_change', timestamp, provider: 'acp-agy', modelId: 'mock-model' },
    { type: 'message', timestamp, message }].map(row => JSON.stringify(row)).join('\n') + '\n');
  const member: Participant = { key: 'agy', role: 'agy', pid: process.pid, sessionId: 'fixture', sessionFile: path,
    at: now, state: 'done', tokens: 112, sideEffects: false };
  const s = session(team.worktree);
  trackRun(s.pi, team, () => member);
  await s.emit('session_start', { reason: 'startup' });
  await s.emit('turn_end', { message });
  await s.emit('session_shutdown');
  const [stat] = loadStats(statsDir, team.id);
  assert.deepEqual(stat?.models, ['acp-agy/mock-model']);
  assert.deepEqual(stat?.tokens, { input: 100, output: 12, cacheRead: 0, cacheWrite: 0 });
  const retro = await summarizeSession({ team: team.id, member }, now - 5, now + 5, false, undefined, () => {}, { team, until: now + 5 });
  assert.deepEqual(retro?.totals, { turns: 1, cost: 0, compactions: 0 });
  assert.deepEqual(retro?.measured?.models, ['acp-agy/mock-model']);
  const summary = summarize(new SessionTail(path).read().records);
  const line = hubLine({ runId: 'r-agy-012345', role: 'agy', label: 'test', state: 'done', live: false }, summary, false);
  const text = line.right?.map(([part]) => part).join('');
  assert.match(text ?? '', /mock-model.*112/);
  assert.doesNotMatch(text ?? '', /\$0/);
});
