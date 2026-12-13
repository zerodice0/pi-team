import './test-isolation.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { assertTempRegistry } from './test-agent-dir.ts';
import { ACP_RUN_CONTROL, ACP_RUN_START, ACP_RUN_UPDATE, type AcpRunControl, type AcpRunStart, type AcpRunUpdate } from './runtime/acp/contract.ts';
import type { RunSpec, RunStatus } from './runtime/native/store.ts';

// The native regression test writes a real stats record. Keep it out of other test files' registry.
const temp = mkdtempSync(join(tmpdir(), 'pi-team-acp-member-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = join(temp, 'agent');
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
const { root, ledger, members, readJson, teamDir, writeAtomic, writeJson, writeTeam } = await import('./registry.ts');
assertTempRegistry(root, agentDir);
const { criteriaHeading, briefWithCriteria } = await import('./brief-report.ts');
const { default: child } = await import('./child.ts');
const { send } = await import('./mailbox.ts');
const { loadAcpMemberRuntime, readLive, RUN_DIR_ENV } = await import('./runtime/index.ts');

type Update<T = AcpRunUpdate> = T extends AcpRunUpdate ? Omit<T, 'version' | 'at' | 'runId'> : never;
type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown;
type FakeTool = { name: string; annotations?: object; execute(id: string, params: { close?: string }): Promise<{ content: { text: string }[] }> };
const runId = 'r-00000123-abc123';
const previousId = 'r-00000122-abc123';
const usage = { input: 9, output: 3, cacheRead: 2, cacheWrite: 1, reasoning: 1, total: 16 };
const gatewayWait = { type: 'tool', source: 'gateway', piTool: 'team_wait', callId: 'wait', title: 'wait' } as const;
const cwd = process.cwd();

function fixture(team: string, { main = false, native = false, resumedFrom, timeoutMs = 60_000, location }:
  { main?: boolean; native?: boolean; resumedFrom?: string; timeoutMs?: number; location?: { repo: string; cwd: string; worktree: RunSpec['worktree'] } } = {}) {
  const role = native ? 'coder' : 'agy';
  const dir = join(teamDir(team), 'runs', runId);
  writeTeam({ id: team, preset: 'test', repo: location?.repo ?? cwd, worktree: location?.repo ?? cwd, branch: '', base: '', baseCommit: '', goal: '', createdAt: 0,
    ...(main ? { kind: 'main', session: 'main-owner', icon: 'M' } : {}) });
  writeJson(join(teamDir(team), 'preset.json'), { test: { orchestrator: { models: ['fake/lead:low'] }, coder: { models: ['fake/coder:low'] },
    agy: { models: [], runtime: 'acp:agy' } } });
  mkdirSync(join(dir, 'control'), { recursive: true });
  const spec: RunSpec = { v: 1, runId, team, preset: 'test', role, cwd: location?.cwd ?? cwd, worktree: location?.worktree, label: 'example', ownerSession: 'lead', background: false, sessionFile: join(dir, 'test.jsonl'), createdAt: 10_000, timeoutMs,
    ...(native ? {} : { runtime: 'acp:agy', acp: { model: 'fake-agy', effort: 'low', exposeTools: ['team_wait'] } }),
    ...(resumedFrom ? { resumedFrom } : {}) };
  writeJson(join(dir, 'spec.json'), spec);
  writeAtomic(join(dir, 'brief.md'), 'run the example');
  writeAtomic(join(dir, 'system.md'), 'role rules');
  const status = () => readJson<RunStatus>(join(dir, 'status.json'))!;
  const result = () => readFileSync(join(dir, 'result.md'), 'utf8');
  let seq = 0;
  const control = (value: object) => writeJson(join(dir, 'control', `${++seq}.json`), value);
  return { team, dir, spec, status, result, control };
}

function fakeBridge(f: ReturnType<typeof fixture>, reply: 'accept' | 'none' | 'reject' = 'accept', native = false, actualCwd = cwd) {
  const eventBus = new EventEmitter();
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, FakeTool>();
  const controls: AcpRunControl[] = [];
  const dropOnCancel = new Set<string>();
  const starts: AcpRunStart[] = [];
  const models: string[] = [];
  const prompts: unknown[][] = [];
  let time = 10_000, shutdowns = 0;
  const now = () => time;
  const advance = (ms: number) => { time += ms; };
  const sendUpdate = (update: Update, id = runId) => eventBus.emit(ACP_RUN_UPDATE, { ...update, version: 1, at: time, runId: id });
  const end = (stopReason: Extract<Update, { type: 'end' }>['stopReason'] = 'end_turn', extra: Partial<Extract<Update, { type: 'end' }>> = {}) =>
    sendUpdate({ type: 'end', stopReason, result: 'the result', ...extra });
  const unexpected = () => assert.fail('ACP host must never enter a Pi turn');
  const pi = {
    on(name: string, h: Handler) { handlers.set(name, [...handlers.get(name) ?? [], h]); },
    events: {
      on(name: string, h: (data: unknown) => void) { eventBus.on(name, h); return () => eventBus.off(name, h); },
      emit(name: string, data: unknown) { eventBus.emit(name, data); },
    },
    registerTool(tool: FakeTool) { tools.set(tool.name, tool); },
    registerCommand() {},
    getThinkingLevel: () => 'off',
    registerVirtualModel(model: { id: string }) { models.push(model.id); },
    sendUserMessage: native ? (...args: unknown[]) => prompts.push(args) : unexpected,
    sendMessage: native ? (...args: unknown[]) => prompts.push(args) : unexpected,
    triggerTurn: unexpected,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: actualCwd, model: native ? { provider: 'team', id: 'test.coder' } : undefined, hasUI: false, isIdle: () => !native,
    isProjectTrusted: () => true, shutdown() { shutdowns++; }, abort: unexpected,
    sessionManager: { getSessionFile: () => f.spec.sessionFile, getSessionId: () => `${f.team}-session`, getEntries: () => [], getBranch: () => [] },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    const out = [];
    for (const h of handlers.get(name) ?? []) out.push(await h(event, ctx));
    return out;
  };
  if (!native) {
    eventBus.on(ACP_RUN_START, (request: AcpRunStart) => {
      starts.push(request);
      if (reply === 'none') return;
      if (reply === 'reject') { request.reply = { error: 'bridge rejected example' }; return; }
      request.reply = { accepted: true, mcpServer: 'pi_bridge_fake' };
      sendUpdate({ type: 'session', agentSessionId: 'fake-session', agentVersion: '1', mcpServer: 'pi_bridge_fake', opened: request.resume ? 'resume' : 'new' });
    });
    eventBus.on(ACP_RUN_CONTROL, (request: AcpRunControl) => {
      controls.push(request);
      request.reply = { queued: true };
      if (request.action === 'stop' || request.action === 'interrupt') {
        for (const controlId of dropOnCancel) sendUpdate({ type: 'control', action: 'steer', controlId, outcome: 'dropped', reason: 'Run ended before sending' });
        end('cancelled', { cancelledBy: request.action });
      }
    });
  }
  return { pi, emit, sendUpdate, end, now, advance, tools, models, prompts, starts, controls, dropOnCancel, shutdowns: () => shutdowns };
}

async function setup(t: TestContext, f: ReturnType<typeof fixture>, reply?: Parameters<typeof fakeBridge>[1]) {
  const b = fakeBridge(f, reply);
  const runtime = (await loadAcpMemberRuntime()).memberRun(b.pi, f.dir, { now: b.now });
  t.after(() => b.emit('session_shutdown'));
  await b.emit('session_start');
  return { ...f, ...b, ...runtime };
}
async function startChild(t: TestContext, f: ReturnType<typeof fixture>, b: ReturnType<typeof fakeBridge>) {
  const old = [process.env.PI_TEAM_ID, process.env[RUN_DIR_ENV]];
  process.env.PI_TEAM_ID = f.team;
  process.env[RUN_DIR_ENV] = f.dir;
  t.after(async () => {
    try { await b.emit('session_shutdown'); }
    finally {
      for (const [i, name] of ['PI_TEAM_ID', RUN_DIR_ENV].entries()) if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i];
    }
  });
  await child(b.pi);
  await b.emit('session_start', { reason: 'startup' });
}

test('ACP normal end preserves session, usage, quota and live updates, then shuts down once', async t => {
  const r = await setup(t, fixture('acp-normal'));
  assert.equal(r.starts.length, 1);
  assert.equal(r.starts[0].prompt, 'run the example');
  assert.equal(r.starts[0].systemPromptAppend, 'role rules');
  assert.equal(r.starts[0].model, 'fake-agy');
  assert.equal(r.starts[0].effort, 'low');
  assert.deepEqual(r.starts[0].policy, { readOnly: false, exposeTools: ['team_wait'] });
  assert.equal('sessionFile' in r.starts[0], false);
  assert.equal(r.status().agentSessionId, 'fake-session');
  assert.equal(r.status().mcpServer, 'pi_bridge_fake');
  assert.equal(r.status().opened, 'new');
  r.sendUpdate({ type: 'usage', response: usage, total: { ...usage, input: 18 }, responses: 2 });
  r.sendUpdate({ type: 'quota', remainingFraction: 0.75, resetAt: 'later', when: 'before' });
  assert.deepEqual(r.status().quota, { remainingFraction: 0.75, resetAt: 'later', at: r.now() });
  r.sendUpdate({ type: 'thought', text: 'reading' });
  r.advance(200);
  r.sendUpdate({ type: 'message', text: 'partial answer', final: false });
  assert.match(JSON.stringify(readLive(r.dir)), /partial answer/);
  r.sendUpdate({ type: 'message', text: 'complete answer', final: true });
  assert.equal(readLive(r.dir)?.message, undefined);
  assert.deepEqual(r.status().usage, { input: 18, output: 3, cacheRead: 2, cacheWrite: 1, cost: 0, turns: 2 });
  r.sendUpdate({ type: 'end', stopReason: 'error', result: '' }, 'other-run');
  assert.equal(r.status().state, 'running');
  r.end();
  r.end('error');
  await Promise.resolve();
  assert.equal(r.shutdowns(), 1);
  assert.equal(r.status().state, 'done');
  assert.equal(r.result(), 'the result\n');
});

test('ACP interrupt pauses and records dropped control with its ID', async t => {
  const r = await setup(t, fixture('acp-pause'));
  r.control({ type: 'follow_up', message: 'next task' });
  r.applyControls();
  const [followUp] = r.controls;
  assert.equal(followUp.action, 'followUp');
  assert.equal(followUp.text, '[Team lead instruction]\nnext task');
  r.sendUpdate({ type: 'control', action: followUp.action, controlId: followUp.controlId, outcome: 'dropped', reason: 'test' });
  assert.match(readFileSync(join(r.dir, 'control-events.jsonl'), 'utf8'), new RegExp(followUp.controlId));
  assert.equal(r.status().droppedMailIds, undefined);
  r.control({ type: 'interrupt' });
  r.applyControls();
  assert.equal(r.status().state, 'paused');
});

test('ACP stop is distinct from interrupt', async t => {
  const r = await setup(t, fixture('acp-stop'));
  r.control({ type: 'stop' });
  r.applyControls();
  assert.equal(r.controls[0].action, 'stop');
  assert.equal(r.status().state, 'stopped');
});

test('ACP timeout sends one checkpoint then records timed_out after interrupt', async t => {
  const r = await setup(t, fixture('acp-timeout'));
  r.advance(30_000); r.tick(); r.tick();
  assert.equal(r.controls.length, 1);
  assert.equal(r.controls[0].action, 'steer');
  assert.match(r.controls[0].text!, /time limit is close/i);
  r.advance(30_000); r.tick(); r.tick();
  assert.deepEqual(r.controls.map(c => c.action), ['steer', 'interrupt']);
  assert.equal(r.status().state, 'timed_out');
});

test('ACP missing start reply fails and shuts down, omitting unset model and effort', async t => {
  const f = fixture('acp-no-reply');
  writeJson(join(f.dir, 'spec.json'), { ...f.spec, acp: { exposeTools: [] } });
  const r = await setup(t, f, 'none');
  assert.equal(Object.hasOwn(r.starts[0], 'model'), false);
  assert.equal(Object.hasOwn(r.starts[0], 'effort'), false);
  assert.equal(r.status().state, 'failed');
  assert.match(r.status().error!, /No reply/);
  assert.equal(r.shutdowns(), 1);
});

test('ACP splits each supported model suffix from the model ID before run.start', async t => {
  for (const implied of ['low', 'medium', 'high', 'xhigh'] as const) await t.test(implied, async sub => {
    const f = fixture(`acp-model-${implied}`);
    // An explicit matching effort is allowed; otherwise the suffix supplies it.
    const effort = implied === 'xhigh' ? implied : undefined;
    writeJson(join(f.dir, 'spec.json'), { ...f.spec, acp: { ...f.spec.acp, model: `fake-agy-${implied}`, effort } });
    const r = await setup(sub, f);
    assert.equal(r.starts.length, 1);
    assert.equal(r.starts[0].model, 'fake-agy');
    assert.equal(r.starts[0].effort, implied);
  });
});

test('ACP conflicting model suffix and explicit effort fail without run.start', async t => {
  const f = fixture('acp-model-conflict');
  writeJson(join(f.dir, 'spec.json'), { ...f.spec, acp: { ...f.spec.acp, model: 'fake-agy-high', effort: 'low' } });
  const r = await setup(t, f);
  assert.equal(r.starts.length, 0);
  assert.equal(r.status().state, 'failed');
  assert.match(r.status().error!, /effort suffix \(high\) conflicts with configured effort \(low\)/);
  assert.match(r.result(), /effort suffix \(high\) conflicts with configured effort \(low\)/);
  assert.equal(r.shutdowns(), 1);
});

test('ACP end(error) fails and preserves partial result', async t => {
  const r = await setup(t, fixture('acp-error'));
  const error = 'Unsupported model fake-agy. Available models: example-a, example-b.';
  r.end('error', { error });
  assert.equal(r.status().state, 'failed');
  assert.equal(r.status().error, error);
  assert.equal(r.result(), `the result\n\n${error}\n`);
});

test('ACP gateway team_wait pauses the clock but other stalled tools report attention', async t => {
  const r = await setup(t, fixture('acp-wait', { timeoutMs: 20 * 60_000 }));
  r.sendUpdate({ ...gatewayWait, status: 'pending' });
  assert.deepEqual(r.status().waitingSince, [r.now()]);
  r.advance(21 * 60_000); r.tick();
  assert.equal(r.status().attention, undefined);
  assert.equal(r.controls.length, 0);
  r.sendUpdate({ ...gatewayWait, status: 'completed' });
  assert.equal(r.status().waitedMs, 21 * 60_000);
  assert.equal(r.status().waitingSince, undefined);
  r.sendUpdate({ type: 'tool', source: 'agent', callId: 'slow', title: 'slow tool', status: 'in_progress' });
  r.advance(10 * 60_000); r.tick();
  assert.equal(r.status().attention?.callId, 'slow');
  r.sendUpdate({ type: 'tool', source: 'agent', callId: 'slow', title: 'slow tool', status: 'in_progress', output: 'working' });
  assert.equal(r.status().attention, undefined);
  r.advance(10 * 60_000); r.tick();
  assert.equal(r.status().state, 'timed_out');
});

test('ACP main member routes mail to steer without Pi turn APIs or a virtual model', async t => {
  const f = fixture('acp-main-mail', { main: true });
  const b = fakeBridge(f);
  await startChild(t, f, b);
  assert.equal(b.starts.length, 1);
  assert.deepEqual(b.models, []);
  assert.equal(b.tools.has('skill_skip'), false);
  assert.deepEqual(await b.emit('tool_call', { toolName: 'edit', input: { path: 'example' } }), [undefined, undefined, undefined]);
  for (const name of ['team_send', 'team_inbox']) assert.deepEqual(b.tools.get(name)?.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  for (const name of ['team_peers', 'team_wait']) assert.deepEqual(b.tools.get(name)?.annotations, { readOnlyHint: true, openWorldHint: false });
  const key = members(f.team)[0].key;
  const [active] = send({ team: f.team, key: 'lead' }, { to: key, body: 'change the brief' });
  const [passive] = send({ team: f.team, key: 'lead' }, { to: key, body: 'just progress' }, true);
  const until = Date.now() + 5000;
  while (!b.controls.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(b.controls.length, 1);
  assert.equal(b.controls[0].action, 'steer');
  assert.equal(b.controls[0].controlId, `mail-${active.id}`);
  assert.equal(b.controls[0].text, `Team message ${active.id} from lead@${f.team}\nchange the brief`);
  assert.equal(ledger(f.team).filter(e => e.id === active.id).at(-1)?.event, 'delivered');
  assert.equal(ledger(f.team).filter(e => e.id === passive.id).at(-1)?.event, 'sent');
  b.sendUpdate({ type: 'control', action: 'steer', controlId: `mail-${active.id}`, outcome: 'dropped' });
  assert.deepEqual(f.status().droppedMailIds, [active.id]);
  const inbox = b.tools.get('team_inbox')!;
  const read = await inbox.execute('read', {});
  assert.match(read.content[0].text, /change the brief/);
  const closed = await inbox.execute('close', { close: active.id });
  assert.doesNotMatch(closed.content[0].text, /change the brief/);
  assert.equal(ledger(f.team).filter(e => e.id === active.id).at(-1)?.event, 'closed');
  assert.deepEqual(await b.emit('agent_before_settle', { entries: [] }), []);
  await b.emit('turn_end', { message: { role: 'user' } });
  await b.emit('agent_settled', { aborted: false });
  b.end();
  assert.equal(f.status().state, 'done');
});

test('ACP identifies only tracked, dropped mail IDs after interrupt or stop', async t => {
  for (const action of ['interrupt', 'stop'] as const) await t.test(action, async sub => {
    const r = await setup(sub, fixture(`acp-drop-${action}`));
    assert.equal(r.deliverMail('queued mail', 'queued-mail'), true);
    assert.equal(r.deliverMail('sent mail', 'sent-mail'), true);
    r.sendUpdate({ type: 'control', action: 'steer', controlId: 'mail-queued-mail', outcome: 'deferred' });
    r.sendUpdate({ type: 'control', action: 'steer', controlId: 'mail-sent-mail', outcome: 'sent' });
    for (const id of ['mail-queued-mail', 'mail-not-tracked']) r.dropOnCancel.add(id);
    r.control({ type: 'steer', from: 'user', message: 'direct user input' });
    r.applyControls();
    assert.equal(r.controls.at(-1)?.text, '[User instruction]\ndirect user input');
    r.control({ type: action });
    r.applyControls();
    assert.equal(r.status().state, action === 'interrupt' ? 'paused' : 'stopped');
    assert.deepEqual(r.status().droppedMailIds, ['queued-mail']);
  });
});

test('ACP resume passes both the session ID and the previous log folder', async t => {
  const f = fixture('acp-resume', { resumedFrom: previousId });
  const previousLogDir = join(f.dir, '..', previousId);
  writeJson(join(previousLogDir, 'status.json'), { v: 1, state: 'paused', at: 1, agentSessionId: 'old-session' });
  const r = await setup(t, f);
  assert.deepEqual(r.starts[0].resume, { agentSessionId: 'old-session', previousLogDir });
  assert.equal(r.status().opened, 'resume');
  assert.equal(r.status().resumeFallback, undefined);
});

test('ACP missing resume session ID opens a new session with the previous result as context', async t => {
  const f = fixture('acp-resume-result', { resumedFrom: previousId });
  const previousLogDir = join(f.dir, '..', previousId);
  writeJson(join(previousLogDir, 'status.json'), { v: 1, state: 'failed', at: 1 });
  writeAtomic(join(previousLogDir, 'result.md'), 'partial answer\n');
  const r = await setup(t, f);
  assert.equal(Object.hasOwn(r.starts[0], 'resume'), false);
  assert.match(r.starts[0].prompt, /^Previous run result \(for context only\):\n[\s\S]*\npartial answer\n[\s\S]*\nCurrent task:\nrun the example$/);
  assert.equal(r.status().opened, 'new');
  r.end();
  assert.equal(r.status().state, 'done');
  assert.deepEqual(r.status().resumeFallback, { reason: 'missing_agent_session_id', previousResultIncluded: true });
});

test('ACP resume keeps the run\'s saved criteria: added only when a new session replaces the lost one', async t => {
  const withCriteria = (team: string) => {
    const f = fixture(team, { resumedFrom: previousId });
    writeJson(join(f.dir, 'spec.json'), { ...f.spec, criteriaRoot: previousId });
    writeAtomic(join(f.dir, 'criteria.md'), 'Goal: ship\nDone when: tests pass\n');
    // The previous run's own copy is never read: only the criteria saved for the run being started count.
    writeAtomic(join(f.dir, '..', previousId, 'criteria.md'), 'Goal: someone else\n');
    return f;
  };
  const lost = withCriteria('acp-resume-criteria-lost');
  writeJson(join(lost.dir, '..', previousId, 'status.json'), { v: 1, state: 'failed', at: 1 });
  writeAtomic(join(lost.dir, '..', previousId, 'result.md'), 'partial answer\n');
  const r = await setup(t, lost);
  assert.match(r.starts[0].prompt, /^Previous run result[\s\S]*\nCurrent task:\nrun the example\n\n/);
  assert.ok(r.starts[0].prompt.endsWith(briefWithCriteria('run the example', 'Goal: ship\nDone when: tests pass\n')));
  assert.equal(r.starts[0].prompt.split(criteriaHeading).length, 2);
  assert.doesNotMatch(r.starts[0].prompt, /someone else/);

  const kept = withCriteria('acp-resume-criteria-kept');
  writeJson(join(kept.dir, '..', previousId, 'status.json'), { v: 1, state: 'paused', at: 1, agentSessionId: 'old-session' });
  const resumed = await setup(t, kept);
  assert.equal(resumed.starts[0].prompt, 'run the example');
});

test('ACP resume without saved criteria leaves a lost session\'s prompt as it was', async t => {
  const f = fixture('acp-resume-no-criteria', { resumedFrom: previousId });
  writeJson(join(f.dir, '..', previousId, 'status.json'), { v: 1, state: 'failed', at: 1 });
  writeAtomic(join(f.dir, '..', previousId, 'criteria.md'), 'Goal: another session\n');
  const r = await setup(t, f);
  assert.equal(r.starts[0].prompt, 'run the example');
});

test('ACP missing both resume session ID and previous result sends only the brief', async t => {
  const f = fixture('acp-resume-no-result', { resumedFrom: previousId });
  writeJson(join(f.dir, '..', previousId, 'status.json'), { v: 1, state: 'failed', at: 1 });
  const r = await setup(t, f);
  assert.equal(Object.hasOwn(r.starts[0], 'resume'), false);
  assert.equal(r.starts[0].prompt, 'run the example');
  assert.equal(r.status().opened, 'new');
  assert.deepEqual(r.status().resumeFallback, { reason: 'missing_agent_session_id', previousResultIncluded: false });
});

test('native child still registers virtual models and receives control through Pi', async t => {
  const f = fixture('acp-native', { native: true });
  const b = fakeBridge(f, 'none', true);
  await startChild(t, f, b);
  assert.equal(b.starts.length, 0);
  assert.ok(b.models.includes('test.coder'));
  assert.ok(b.tools.has('skill_skip'));
  f.control({ type: 'steer', message: 'keep this change', from: 'user' });
  const until = Date.now() + 5000;
  while (!b.prompts.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(b.prompts, [['[User instruction]\nkeep this change', { deliverAs: 'steer' }]]);
  assert.equal(existsSync(join(f.dir, 'control-events.jsonl')), false);
});

test('main agy checks the recorded member worktree and passes its subfolder cwd to ACP', async t => {
  const { gitFixture } = await import('./tests/git-fixture.ts');
  const { createRunWorktree } = await import('./runtime/native/worktree.ts');
  const { repo, git } = gitFixture(t);
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, 'sub', 'tracked'), 'tracked');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'add folder');
  const lead = join(repo, '..', 'linked');
  git(repo, 'worktree', 'add', '-qb', 'agy-lead', lead);
  const worktree = { ...await createRunWorktree(lead, 'agy-work'), createdBy: runId };
  const memberCwd = join(worktree.path, 'sub');
  const f = fixture('acp-worktree', { main: true, location: { repo: lead, cwd: memberCwd, worktree } });
  const b = fakeBridge(f, 'accept', false, memberCwd);
  await startChild(t, f, b);
  assert.equal(b.starts.length, 1);
  assert.equal(b.starts[0].cwd, memberCwd);
  b.end();
});

test('main agy refuses an out-of-worktree cwd and a worktree in another repository', async t => {
  const { gitFixture } = await import('./tests/git-fixture.ts');
  const { createRunWorktree } = await import('./runtime/native/worktree.ts');
  const { repo } = gitFixture(t);
  const other = gitFixture(t);
  const worktree = { ...await createRunWorktree(repo, 'agy-work'), createdBy: runId };
  for (const [name, teamRepo, actualCwd, message] of [
    ['outside', repo, repo, /recorded cwd inside its worktree/],
    ['foreign', other.repo, worktree.path, /different checkout or repository/],
  ] as const) {
    await t.test(name, async sub => {
      const f = fixture(`acp-worktree-${name}`, { main: true, location: { repo: teamRepo, cwd: actualCwd, worktree } });
      const b = fakeBridge(f, 'accept', false, actualCwd);
      await assert.rejects(startChild(sub, f, b), message);
      assert.equal(b.starts.length, 0);
    });
  }
});
