import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { registerWarmer } from './handoff/warm.ts';

const minute = 60_000;
const model = { provider: 'anthropic', api: 'anthropic-messages', id: 'fixture', baseUrl: 'https://api.anthropic.com', promptCache: { short: 300, long: 3600 } };
const payload = { model: model.id, stream: true, max_tokens: 512,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic data', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] };

for (const stop of ['handoff', 'miss', 'rewrite', 'error', 'late', 'off', 'active-run', 'held-switch', 'changed-leaf', 'draft'] as const) {
  test(`one-hour warmer handles ${stop} on a virtual clock`, async () => {
    const originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout, originalNow = Date.now;
    let now = 0, timer: { due: number; wake: () => unknown; unref: () => void } | undefined;
    Date.now = () => now;
    globalThis.setTimeout = ((wake: () => unknown, delay: number) => timer = { due: now + delay, wake, unref() {} }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => { if (handle === timer) timer = undefined; }) as typeof clearTimeout;
    const hooks = new Map<string, (...args: any[]) => unknown>();
    const reads: number[] = [], charged: string[] = [], handoffs: number[] = [];
    let leaf = 0, allowed = true, noRun = true, editorClear = true;
    const pi = { on: hooks.set.bind(hooks), appendUsage: (event: {kind: string}) => { charged.push(event.kind); leaf++; } } as unknown as ExtensionAPI;
    const ctx = { model, isIdle: () => true, hasPendingMessages: () => false, ui: { notify() {} },
      sessionManager: { getSessionId: () => 'session', getLeafId: () => String(leaf), getBranch: () => [{type: 'message', message: {
        role: 'assistant', model: model.id, provider: 'anthropic', stopReason: 'stop', usage: { cacheRead: 0, cacheWrite: 10 },
      }}] }, modelRegistry: { streamSimple(_model: unknown, _context: unknown, options: {onPayload: () => unknown}) {
        reads.push(now / minute);
        assert.deepEqual(options.onPayload(), { ...payload, max_tokens: 1 });
        return { result: async () => {
          if (stop === 'changed-leaf') leaf++;
          if (stop === 'error') throw new Error('fixture');
          return { provider: 'anthropic', model: model.id, stopReason: 'stop', usage: {
            totalTokens: 11, cacheRead: stop === 'miss' ? 0 : 10, cacheWrite: stop === 'rewrite' ? 10 : 0,
          } };
        } };
      } },
    } as unknown as ExtensionContext;
    try {
      let attempts = 0;
      registerWarmer(pi, { enabled: () => allowed, noRun: () => noRun, editorClear: () => editorClear, activity: () => 0, handoff: () => {
        attempts++;
        if (stop !== 'held-switch') handoffs.push(now / minute);
      } });
      const live = { ...ctx, isIdle: () => false };
      hooks.get('before_provider_request')!({payload}, live);
      hooks.get('agent_settled')!({aborted: false}, ctx);
      assert.equal(timer?.due, 54 * minute);
      if (stop === 'off') allowed = false;
      if (stop === 'active-run') noRun = false;
      if (stop === 'draft') editorClear = false;
      const tick = async (at: number) => { const previous = timer!; timer = undefined; now = at * minute; await previous.wake(); };
      await tick(stop === 'late' ? 58 : 54);
      if (stop === 'draft') {
        assert.deepEqual(reads, []);
        assert.equal(timer?.due, 54 * minute + 5_000);
        editorClear = true;
        await tick(54 + 5 / 60);
        assert.deepEqual(reads, [54 + 5 / 60]);
        hooks.get('session_shutdown')!();
      } else if (stop === 'handoff' || stop === 'held-switch') {
        for (const at of [108, 162, 216, 240]) await tick(at);
        assert.deepEqual(reads, [54, 108, 162, 216]);
        assert.equal(attempts, 1);
        assert.deepEqual(handoffs, stop === 'handoff' ? [240] : []);
        assert.deepEqual(charged, Array(4).fill('cache_warm_ext'));
      } else {
        assert.deepEqual(reads, stop === 'late' || stop === 'off' || stop === 'active-run' ? [] : [54]);
        assert.deepEqual(handoffs, []);
        assert.equal(charged.length, stop === 'miss' || stop === 'rewrite' || stop === 'changed-leaf' ? 1 : 0);
      }
      assert.equal(timer, undefined);
    } finally { globalThis.setTimeout = originalTimeout; globalThis.clearTimeout = originalClear; Date.now = originalNow; }
  });
}
