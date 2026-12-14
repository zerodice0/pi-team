import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Isolated home and agent directory: the real teams are never touched.
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-direct-')));
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_TEAM_ROLE: process.env.PI_TEAM_ROLE, PI_TEAM_ID: process.env.PI_TEAM_ID, PI_TEAM_LEAD_DIRECT_WARN: process.env.PI_TEAM_LEAD_DIRECT_WARN };
const cwd = process.cwd();
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
process.env.PI_TEAM_LEAD_DIRECT_WARN = '10';
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_TEAM_ROLE;
delete process.env.PI_TEAM_ID;
after(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { default: piTeam } = await import('./index.ts');
const { hostPresetsPath } = await import('./presets.ts');
mkdirSync(join(hostPresetsPath, '..'), { recursive: true });
writeFileSync(hostPresetsPath, JSON.stringify({ test: { orchestrator: { models: ['mock/main:off'] }, task: { models: ['mock/member:off'] } } }));

type Handler = (event: any, ctx: unknown) => unknown;
// One launch of the extension in a plain session; `mainPreset` is the preset its session entries restore.
async function launch(name: string, mainPreset: string | null) {
  const dir = join(temp, name);
  mkdirSync(dir, { recursive: true });
  process.chdir(dir);
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler(args: string, ctx: unknown): unknown }>();
  const sent: { customType: string; content: string }[] = [];
  let session = `${name}-session`;
  let saved: string | null = mainPreset;
  const base: Record<string, unknown> = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: (command: string, definition: { handler(args: string, ctx: unknown): unknown }) => commands.set(command, definition),
    appendEntry: (_type: string, data: { preset?: string | null }) => { saved = data.preset ?? null; },
    sendMessage: (message: { customType: string; content: string }) => sent.push(message),
    events: { on: () => () => {}, emit() {} },
    getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => 'off',
  };
  const pi = new Proxy(base, { get: (target, key) => key in target ? target[key as string] : () => [] }) as unknown as ExtensionAPI;
  const ctx = { cwd: dir, hasUI: false, isIdle: () => true, isProjectTrusted: () => false, ui: { notify() {}, setStatus() {}, setWidget() {} },
    getContextUsage: () => ({ tokens: 120_000 }),
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true, getAvailable: () => [] },
    sessionManager: { getSessionId: () => session, getSessionFile: () => undefined, getEntries: () => [],
      getBranch: () => saved === null ? [] : [{ type: 'custom', customType: 'pi-team-main', data: { preset: saved } }] } } as unknown as ExtensionContext;
  await piTeam(pi);
  const emit = async (event: string, payload: object = {}) => { for (const handler of handlers.get(event) ?? []) await handler(payload, ctx); };
  const edits = async (count: number) => {
    for (let n = 0; n < count; n++) {
      const call = { toolName: 'edit', toolCallId: `c${n}-${Math.random()}`, args: {} };
      await emit('tool_execution_start', call);
      await emit('tool_execution_end', { ...call, durationMs: 5 });
    }
  };
  const lean = () => sent.filter(m => m.customType === 'pi-team-lean');
  return { emit, edits, lean, commands, ctx, session: (id: string) => { session = id; } };
}

test('a plain session that is not in main mode never warns about direct work', async t => {
  const s = await launch('plain', null);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await s.edits(25);
  assert.deepEqual(s.lean(), []);
});

test('main mode warns once direct work piles up and tells the main session to delegate with member_run', async t => {
  const s = await launch('main-on', 'test');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await s.edits(9);
  assert.equal(s.lean().length, 0);
  await s.edits(1);
  assert.equal(s.lean().length, 1);
  assert.match(s.lean()[0].content, /you ran 10 tool calls yourself[^]*edit 10[^]*120k-token[^]*delegate it with member_run/);
  // The warning is rate limited like the lead's.
  await s.edits(15);
  assert.equal(s.lean().length, 1);
});

test('main mode does not count calls made before it was switched on or coordination tools', async t => {
  const s = await launch('main-switch', null);
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await s.edits(9); // ordinary mode: not counted
  assert.deepEqual(s.lean(), []);
  await s.commands.get('team')!.handler('main test', s.ctx);
  await s.edits(1);
  assert.deepEqual(s.lean(), [], 'the nine calls from before main mode are not carried over');
  await s.edits(8);
  for (const toolName of ['member_run', 'team_wait', 'team_inbox']) {
    for (let n = 0; n < 5; n++) await s.emit('tool_execution_start', { toolName, toolCallId: `${toolName}${n}`, args: {} });
  }
  assert.deepEqual(s.lean(), []);
  await s.edits(1);
  assert.equal(s.lean().length, 1);
});

test('turning main mode off drops the count, so calls before and after it do not add up', async t => {
  const s = await launch('main-off', 'test');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await s.edits(9);
  await s.commands.get('team')!.handler('main off', s.ctx);
  await s.edits(5); // ordinary mode
  await s.commands.get('team')!.handler('main test', s.ctx);
  await s.edits(5);
  assert.deepEqual(s.lean(), []);
  await s.edits(5);
  assert.equal(s.lean().length, 1, 'the count restarted when main mode came back on');
});

test('a different session starts a fresh count', async t => {
  const s = await launch('main-session', 'test');
  t.after(() => s.emit('session_shutdown', { reason: 'quit' }));
  await s.emit('session_start', { reason: 'startup' });
  await s.edits(9);
  s.session('main-session-other');
  await s.edits(5);
  assert.deepEqual(s.lean(), []);
  await s.edits(5);
  assert.equal(s.lean().length, 1);
});
