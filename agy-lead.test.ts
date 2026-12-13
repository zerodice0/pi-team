import './test-isolation.ts';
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
const { memberActions } = await import('./runtime/actions.ts');
const { launch } = await import('./runtime/native/launch.ts');
const { createRunDir, currentStatus, readSpec, readStatus, runDir, runFile, runIds, sessionsDir, writeStatus } = await import('./runtime/native/store.ts');
const { endRun, killTiming } = await import('./runtime/native/terminate.ts');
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
  const notices: [string, string][] = [];
  Object.assign(ctx, { ui: { notify: (text: string, kind: string) => notices.push([text, kind]) } });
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
  return { pi, ctx, notices, emit, prompt, answer: (value: typeof reply) => { reply = value; }, hellos: () => hellos,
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

test('only mix-gemini adds the optional agy role, and ACP roles register no virtual model', t => {
  const team = fixture(t, 'agy-defaults');
  const catalog = presetCatalog(team.repo);
  assert.deepEqual(Object.keys(catalog.problems), []);
  const { agy } = catalog.presets['mix-gemini'];
  assert.deepEqual(agy, {
    description: "Generate and edit images with Antigravity's built-in image tool (agy); delegate implementation to task and do not delegate read-only work to agy",
    prompt: agy.prompt,
    runtime: 'acp:agy', models: [], extensions: undefined,
  });
  assert.match(agy.prompt ?? '', /copy each image you keep into artifacts\//);
  assert.match(agy.prompt ?? '', /image model only if the tool reports it/);
  const virtual: string[] = [];
  registerModels({ registerVirtualModel: ({ id }: { id: string }) => virtual.push(id) } as unknown as ExtensionAPI, catalog.presets);
  for (const [preset, roles] of Object.entries(catalog.presets)) {
    assert.equal(Object.hasOwn(roles, 'agy'), preset === 'mix-gemini', preset);
    if (!['mix-gemini', 'gemini'].includes(preset)) {
      assert.ok(Object.values(roles).every(role => role.runtime !== 'acp:agy'), preset);
    }
    const piRoles = piRouteRoles(roles);
    assert.equal(virtual.includes(`${preset}.task`), roles.task.runtime !== 'acp:agy', preset);
    for (const [key, item] of Object.entries(roles)) {
      if (item.runtime !== 'acp:agy') continue;
      assert.ok(!virtual.includes(`${preset}.${key}`), `${preset}.${key}`);
      assert.ok(!piRoles.includes(key), `${preset}.${key}`);
    }
  }
  assert.match(routeTable({ agy: { ...role, agyModel: 'mock-model', effort: 'high' } }, registry, {}), /acp:agy\/mock-model:high/);
  assert.equal(parseModel('acp-agy/mock-model:high', team.repo, 'off'), 'acp-agy/mock-model:high');
});

test('old descriptionless base.agy patches are dropped with an explanation', t => {
  const team = fixture(t, 'agy-base-patch');
  const patch = { version: 2, presets: { base: { roles: { agy: { max: 1 } } } } };
  const assertDropped = (catalog: ReturnType<typeof presetCatalog>) => {
    assert.deepEqual(catalog.problems, {});
    assert.equal(catalog.presets.mix.agy, undefined);
    assert.match(catalog.dropped.mix?.agy ?? '', /preset mix dropped role agy \(from base\); it needs a description/);
    assert.equal(catalog.presets['mix-gemini'].agy.runtime, 'acp:agy');
  };
  assertDropped(presetCatalog(team.repo, patch));
  writeJson(join(team.repo, '.pi', 'teams', 'presets.json'), patch);
  assertDropped(presetCatalog(team.repo));
});

test('Gemini presets change only the intended mix roles and keep their inherited metadata', t => {
  const team = fixture(t, 'gemini-defaults');
  const { presets, models, problems } = presetCatalog(team.repo);
  assert.deepEqual(problems, {});
  const mix = presets.mix;
  const neon = { models: [], runtime: 'acp:agy', agyModel: 'gemini-4-neon', effort: 'high' } as const;
  const carbon = { ...neon, agyModel: 'gemini-4-carbon' };
  const task = { ...mix.task, ...neon };

  assert.equal(task.max, 3);
  assert.deepEqual(presets['mix-gemini'], {
    ...mix,
    orchestrator: { ...mix.orchestrator, models: [`${models.opus}:high`, `${models.sol}:xhigh`] },
    task,
    agy: presets['mix-gemini'].agy,
  });
  assert.deepEqual(presets.gemini, {
    ...mix,
    orchestrator: { ...mix.orchestrator, models: [`${models.sol}:xhigh`, `${models.opus}:high`] },
    task,
    'frontend-dev': { ...mix['frontend-dev'], ...carbon },
    'mobile-dev': { ...mix['mobile-dev'], ...carbon },
    'game-dev': { ...mix['game-dev'], ...carbon },
    'cloud-dev': { ...mix['cloud-dev'], ...carbon },
  });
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
  assert.equal(missing, undefined);
  assert.equal(agy.notice({ agy: role }), undefined);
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
    assert.equal(agy.prompt({ agy: role }), undefined);
    assert.equal(agy.prompt({ agy: role, task: role }), undefined);
    assert.match(agy.notice({ task: role, agy: role }) ?? '', reason);
    assert.throws(() => agy.host(), reason);
  };
  await tryReply({ ...host, agents: [{ id: 'agy', available: false, reason: 'This version requires Linux.' }] }, /This version requires Linux\./);
  await tryReply({ ...host, hostCommand: [] }, /did not provide a valid agy host command/);
});

test('prompt sections are cached per set of ACP role names, with one shared hello', () => {
  const s = session();
  s.answer(host);
  const agy = agySupport(s.pi);
  assert.equal(agySupport(s.pi), agy);
  const optional = agy.prompt({ agy: role });
  assert.match(optional ?? '', /- agy: Edits code/);
  const task = agy.prompt({ task: role, agy: {} });
  assert.match(task ?? '', /- task: Edits code/);
  assert.doesNotMatch(task ?? '', /- agy:/);
  const specialists = agy.prompt({ task: role, 'game-dev': role });
  assert.match(specialists ?? '', /- game-dev: Edits code/);
  assert.equal(agy.prompt({ 'game-dev': role, task: role }), specialists);
  assert.equal(agy.prompt({ agy: role }), optional);
  assert.equal(s.hellos(), 1);
});

test('a lead hides the optional role and warns only once for required ACP roles', async t => {
  const team = fixture(t, 'agy-lead-hidden');
  const a = session(team.worktree);
  Object.assign(a.ctx, { hasUI: true });
  await attachNativeLead(a.pi, team, presets, { row: () => undefined });
  t.after(() => a.emit('session_shutdown'));
  assert.equal((await a.prompt())['pi-team-agy'], undefined);
  assert.equal(a.hellos(), 1);
  await assert.rejects(a.call('member_run', { role: 'agy', task: 'blocked' }), /did not answer hello/);
  await assert.rejects(a.call('member_run', { role: 'missing', task: 'blocked' }), /Use one of: task\./);
  assert.deepEqual(a.notices, []);

  const b = session(team.worktree);
  Object.assign(b.ctx, { hasUI: true });
  await attachNativeLead(b.pi, team, { test: { ...presets.test, task: role } }, { row: () => undefined });
  t.after(() => b.emit('session_shutdown'));
  await b.emit('session_start', { reason: 'startup' });
  assert.equal(b.hellos(), 0);
  const first = await b.prompt();
  assert.equal(first['pi-team-agy'], undefined);
  assert.doesNotMatch(leadPrompt(team, { test: { ...presets.test, task: role } }), /^- task:/m);
  assert.deepEqual(await b.prompt(), first);
  assert.equal(b.notices.length, 1);
  assert.match(b.notices[0][0], /Roles task.*did not answer hello/);
  assert.equal(b.notices[0][1], 'warning');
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
  const noBridge = session(team.worktree);
  await attachNativeLead(noBridge.pi, team, configured, { row: () => undefined });
  try {
    await assert.rejects(noBridge.call('member_resume', { run: first, message: 'blocked' }), /did not answer hello/);
    assert.deepEqual(runIds(team.id), [first]);
    assert.match((await noBridge.call('member_status', { run: first })).content[0].text, /Quota: 19% remaining/);
  } finally { await noBridge.emit('session_shutdown'); }
  await s.call('member_resume', { run: first, message: 'next task' });
  const second = runIds(team.id).find(id => id !== first)!;
  await waitUntil(() => readStatus(team.id, second)?.state === 'done');
  assert.equal(readSpec(team.id, second)?.resumedFrom, first);
  assert.deepEqual(readArgs(second).argv, expectArgs);
  assert.equal(s.hellos(), 1);
});

test('the launcher records an agy host exit before run.start with a bounded stderr tail', async t => {
  const team = fixture(t, 'agy-host-exit');
  const stderr = 'FIRST LINE MUST NOT APPEAR\n' + 'earlier line\n'.repeat(800) + 'install path missing 😀 token=example-secret\n';
  const command = [process.execPath, '-e', `require('node:fs').writeFileSync(2, ${JSON.stringify(stderr)}); process.exit(1)`, '--'];
  const { runId } = launch({ team: team.id, preset: team.preset, role: 'agy', task: 'cannot start', cwd: team.repo,
    ownerSession: 'agy-lead-session', background: true, projectTrusted: false, env: {}, agyHost: { command },
    definition: { model: '', systemPrompt: '', tools: [], excludeTools: [], extensions: [], skillDirs: [], skipped: [], acp: { exposeTools: [], skills: [] } } });
  // Only read the file: currentStatus would recover the failure even without the launcher's exit handler.
  await waitUntil(() => readStatus(team.id, runId)?.state === 'failed');
  const status = readStatus(team.id, runId)!;
  assert.ok(status.endedAt);
  assert.equal(status.recovered, 'exit');
  assert.ok(status.error?.startsWith('…'));
  assert.ok([...status.error!].length <= 2000);
  assert.doesNotMatch(status.error!, /FIRST LINE MUST NOT APPEAR|example-secret/);
  assert.match(status.error!, /install path missing 😀 token=\*\*\*$/);
});

test('a new reader recovers a dead agy host using stderr without replacing a final status', t => {
  const team = fixture(t, 'agy-host-recovery');
  const runId = 'r-abcdefgh-000001';
  createRunDir(team.id, runId);
  writeJson(runFile(team.id, runId, 'spec.json'), { runtime: 'acp:agy' });
  const stderr = runFile(team.id, runId, 'stderr.log');
  writeFileSync(stderr, 'ACP bridge host startup failed: restart pi\n');
  const pid = 2 ** 22 + 12345;
  writeStatus(team.id, runId, { state: 'starting', at: 1, pid });
  assert.deepEqual(currentStatus(team.id, runId, 2), { v: 1, state: 'failed', recovered: 'exit', at: 2, endedAt: 2, pid,
    error: 'ACP bridge host startup failed: restart pi' });
  assert.deepEqual(readStatus(team.id, runId), currentStatus(team.id, runId, 3));
  writeStatus(team.id, runId, { state: 'done', at: 4, endedAt: 4, pid });
  assert.equal(currentStatus(team.id, runId, 5)?.state, 'done');
  writeStatus(team.id, runId, { state: 'running', at: 5, pid: process.pid });
  assert.equal(currentStatus(team.id, runId, 6)?.state, 'running');
  rmSync(stderr);
  writeStatus(team.id, runId, { state: 'running', at: 6, pid });
  assert.equal(currentStatus(team.id, runId, 7)?.error, 'The agy host exited without a final record.');
});

test('an owner timeout replaces an agy exit recovery or native lost, but not a member failure', async t => {
  const team = fixture(t, 'agy-recovery-timeout');
  const pid = 2 ** 22 + 12345;
  const cases = [
    { spec: { runtime: 'acp:agy' }, written: 'running', before: 'failed', final: 'timed_out' },
    { spec: {}, written: 'running', before: 'lost', final: 'timed_out' },
    { spec: { runtime: 'acp:agy' }, written: 'failed', before: 'failed', final: 'failed' },
  ] as const;
  for (const [index, c] of cases.entries()) {
    const runId = `r-abcdefgh-00000${index + 1}`;
    createRunDir(team.id, runId);
    writeJson(runFile(team.id, runId, 'spec.json'), c.spec);
    writeFileSync(runFile(team.id, runId, 'stderr.log'), 'some bridge warning\n');
    writeStatus(team.id, runId, { state: c.written, at: 1, pid, ...(c.written === 'failed' ? { error: 'member failure' } : {}) });
    assert.equal(currentStatus(team.id, runId, 2)?.state, c.before);
    await endRun(team.id, runId, { state: 'timed_out', error: 'limit' });
    const final = readStatus(team.id, runId)!;
    assert.equal(final.state, c.final);
    assert.equal(final.error, c.final === 'failed' ? 'member failure' : 'limit');
    assert.ok(!Object.hasOwn(final, 'recovered'));
  }
});

test('a user stop wins over agy host exit recovery after SIGTERM', async t => {
  const team = fixture(t, 'agy-stop-on-exit');
  writeTeam(team);
  const s = session(team.worktree);
  const script = `const { writeSync } = require('node:fs');
    process.on('SIGTERM', () => { writeSync(2, 'SIGTERM received\\n'); process.exit(1); });
    writeSync(2, 'ready\\n');
    setTimeout(() => process.exit(2), 25_000);`;
  s.answer({ ...host, hostCommand: [process.execPath, '-e', script, '--'] });
  await attachNativeLead(s.pi, team, presets, { row: () => undefined });
  const termGraceMs = killTiming.termGraceMs;
  killTiming.termGraceMs = 50;
  try {
    await s.call('member_run', { role: 'agy', task: 'ignore the stop control file' });
    const [runId] = runIds(team.id);
    const stderr = () => readFileSync(runFile(team.id, runId, 'stderr.log'), 'utf8');
    try {
      await waitUntil(() => stderr().includes('ready'));
      assert.equal(memberActions()!.stop(runId, 'stop'), `Stopping ${runId}.`);
      await waitUntil(() => readStatus(team.id, runId)?.state === 'failed');
      assert.match(stderr(), /SIGTERM received/);
      assert.equal(readStatus(team.id, runId)?.recovered, 'exit');
      await waitUntil(() => readStatus(team.id, runId)?.state === 'stopped');
      const final = readStatus(team.id, runId)!;
      assert.ok(!Object.hasOwn(final, 'recovered'));
      assert.equal(final.error, undefined);
    } finally {
      // Keep the test alive while endRun is using its unref'ed grace timer.
      const keepAlive = setInterval(() => {}, 100);
      try { await endRun(team.id, runId, { state: 'stopped' }); }
      finally { clearInterval(keepAlive); }
    }
  } finally {
    killTiming.termGraceMs = termGraceMs;
    await s.emit('session_shutdown');
  }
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
  if (typeof retro === 'string') assert.fail(retro);
  assert.deepEqual(retro.totals, { turns: 1, cost: 0, compactions: 0 });
  assert.deepEqual(retro.measured?.models, ['acp-agy/mock-model']);
  const summary = summarize(new SessionTail(path).read().records);
  const line = hubLine({ runId: 'r-agy-012345', role: 'agy', label: 'test', state: 'done', live: false }, summary, false);
  const text = line.right?.map(([part]) => part).join('');
  assert.match(text ?? '', /mock-model.*112/);
  assert.doesNotMatch(text ?? '', /\$0/);
});
