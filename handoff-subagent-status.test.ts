import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { querySwitchBlockers } from './handoff/subagent-status.ts';

const snapshot = { version: 1, sessionId: '/fixture.jsonl', activeRunCount: 0, hasNestedWork: false,
  hasPendingResults: false, hasPendingSupervisorRequest: false };

function query(blockers?: unknown, success = true, reply = true) {
  let listener: ((value: unknown) => void) | undefined;
  let channel: string | undefined;
  const pi = { events: {
    on(name: string, fn: (value: unknown) => void) { channel = name; listener = fn; return () => { listener = undefined; }; },
    emit(name: string, request: { requestId: string; version: number; method: string; params: unknown }) {
      assert.equal(name, 'subagents:rpc:v1:request');
      assert.equal(channel, `subagents:rpc:v1:reply:${request.requestId}`);
      assert.equal(request.version, 1);
      assert.equal(request.method, 'status');
      assert.deepEqual(request.params, { includeSessionSwitchBlockers: true });
      if (reply) listener?.({ version: 1, requestId: request.requestId, success, data: { sessionSwitchBlockers: blockers } });
    },
  } } as unknown as ExtensionAPI;
  const ctx = { sessionManager: { getSessionFile: () => '/fixture.jsonl', getSessionId: () => 'fixture' } } as unknown as ExtensionContext;
  return querySwitchBlockers(pi, ctx, 5).then(result => { assert.equal(listener, undefined); return result; });
}

test('status distinguishes active work from other switch blockers', async () => {
  assert.deepEqual(await query(snapshot), { noRun: true, clear: true });
  for (const blockers of [{ ...snapshot, activeRunCount: 2 }, { ...snapshot, hasNestedWork: true }]) {
    assert.deepEqual(await query(blockers), { noRun: false, clear: false });
  }
  for (const blockers of [{ ...snapshot, hasPendingSupervisorRequest: true }, { ...snapshot, hasPendingResults: true }]) {
    assert.deepEqual(await query(blockers), { noRun: true, clear: false });
  }
});

test('missing, invalid, mismatched, timed-out, and error snapshots are unknown', async () => {
  for (const blockers of [undefined, { ...snapshot, version: 2 }, { ...snapshot, sessionId: 'fixture' },
    { ...snapshot, hasNestedWork: undefined }, { ...snapshot, activeRunCount: -1 }]) assert.equal(await query(blockers), undefined);
  assert.equal(await query(snapshot, false), undefined);
  assert.equal(await query(snapshot, true, false), undefined);
});
