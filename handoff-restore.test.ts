import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { planSelection, registerSelectionRestore, takeSelectionProblem } from './handoff/restore.ts';

type Start = { reason: string };
const session = (id: string, start: { provider: string; id: string }, level: string, opts: { known?: boolean; credentials?: boolean } = {}) => {
  const calls: string[] = [];
  let model = start, thinking = level;
  let handler: ((event: Start, ctx: unknown) => Promise<void>) | undefined;
  const pi = {
    on: (_name: string, h: typeof handler) => { handler = h; },
    setModel: async (m: typeof start) => { calls.push(`model ${m.provider}/${m.id}`); if (opts.credentials === false) return false; model = m; return true; },
    getThinkingLevel: () => thinking,
    setThinkingLevel: (l: string) => { calls.push(`thinking ${l}`); thinking = l; },
  } as unknown as ExtensionAPI;
  registerSelectionRestore(pi);
  const ctx = {
    sessionManager: { getSessionId: () => id },
    get model() { return model; },
    modelRegistry: { find: (provider: string, modelId: string) => opts.known === false ? undefined : { provider, id: modelId } },
  };
  return { calls, start: (reason = 'new') => handler!({ reason }, ctx), state: () => `${model.provider}/${model.id}:${thinking}` };
};

test('a planned selection is applied when the new session starts, model first', async () => {
  const s = session('s1', { provider: 'anthropic', id: 'opus' }, 'medium');
  planSelection('s1', 'openai', 'astra', 'high');
  await s.start();
  assert.equal(s.state(), 'openai/astra:high');
  assert.deepEqual(s.calls, ['model openai/astra', 'thinking high']);
  assert.equal(takeSelectionProblem('s1'), undefined);
});

test('nothing is set when the new session already has the selection', async () => {
  const s = session('s2', { provider: 'openai', id: 'astra' }, 'high');
  planSelection('s2', 'openai', 'astra', 'high');
  await s.start();
  assert.deepEqual(s.calls, []);
  assert.equal(takeSelectionProblem('s2'), undefined);
});

test('an unknown model or one without credentials is reported and nothing else changes', async () => {
  const unknown = session('s3', { provider: 'anthropic', id: 'opus' }, 'medium', { known: false });
  planSelection('s3', 'openai', 'astra', 'high');
  await unknown.start();
  assert.match(takeSelectionProblem('s3') ?? '', /not available/);
  assert.equal(unknown.state(), 'anthropic/opus:medium');
  const locked = session('s4', { provider: 'anthropic', id: 'opus' }, 'medium', { credentials: false });
  planSelection('s4', 'openai', 'astra', 'high');
  await locked.start();
  assert.match(takeSelectionProblem('s4') ?? '', /no credentials/);
  assert.equal(locked.state(), 'anthropic/opus:medium');
});

test('sessions that were not planned, and other start reasons, are left alone', async () => {
  const manual = session('s5', { provider: 'anthropic', id: 'opus' }, 'medium');
  await manual.start();
  assert.deepEqual(manual.calls, []);
  const resumed = session('s6', { provider: 'anthropic', id: 'opus' }, 'medium');
  planSelection('s6', 'openai', 'astra', 'high');
  await resumed.start('resume');
  assert.deepEqual(resumed.calls, []);
  assert.equal(takeSelectionProblem('s6'), 'the new session did not apply it');
});
