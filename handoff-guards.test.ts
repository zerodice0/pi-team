import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { registerGuards } from './handoff/guards.ts';
import { expectAutomaticHandoff, trackHandoffWork } from './handoff/work.ts';
import { registerHandoffStatus } from './handoff.ts';

function fixture(toolNames: string[] = []) {
  type Handlers = Map<string, ((...args: any[]) => unknown)[]>;
  const hooks: Handlers = new Map(), events: Handlers = new Map();
  const add = (map: Handlers, name: string, handler: (...args: any[]) => unknown) => {
    map.set(name, [...(map.get(name) ?? []), handler]);
    return () => map.set(name, (map.get(name) ?? []).filter(h => h !== handler));
  };
  const emit = (map: Handlers, name: string, ...args: unknown[]) => { for (const run of map.get(name) ?? []) run(...args); };
  const pi = { on: add.bind(null, hooks), events: { on: add.bind(null, events), emit: emit.bind(null, events) }, getAllTools: () => toolNames.map(name => ({ name })) } as unknown as ExtensionAPI;
  const entries: SessionEntry[] = [];
  let draft = '', pending = false, idle = true;
  const ctx = { mode: 'tui', isIdle: () => idle, hasPendingMessages: () => pending, ui: { getEditorText: () => draft },
    sessionManager: { getSessionId: () => 'fixture', getSessionFile: () => '/fixture/new.jsonl', getBranch: () => entries, getEntries: () => entries } } as unknown as ExtensionContext;
  const hook = (key: string, data: unknown = {}) => emit(hooks, key, data, ctx);
  const event = (key: string, value: unknown) => emit(events, key, value);
  const work = trackHandoffWork(pi);
  registerHandoffStatus(pi, () => ({ kind: 'ordinary', clear: work.clear(ctx), noRun: work.noRun() }));
  const guards = registerGuards(pi);
  hook('session_start');
  return { guards, ctx, hook, event, entries, setDraft: (text: string) => { draft = text; },
    setPending: (value: boolean) => { pending = value; }, setIdle: (value: boolean) => { idle = value; } };
}

test('a TUI draft, prompt, pending input, or active turn vetoes automatic switching', () => {
  const f = fixture();
  assert.equal(f.guards.clear(f.ctx)?.clear, true);
  f.setDraft('unsent input');
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.setDraft('');
  f.hook('ui_prompt_start');
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.hook('ui_prompt_end');
  f.setPending(true);
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.setPending(false);
  f.setIdle(false);
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.setIdle(true);
  assert.equal(f.guards.clear(f.ctx)?.clear, true);
});

test('warming is gated on active runs but not on a notice waiting for delivery', () => {
  const f = fixture();
  f.event('subagent:async-started', { id: 'run', sessionId: 'fixture' });
  assert.equal(f.guards.noRun(f.ctx), false);
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.event('subagent:async-complete', { runId: 'run', sessionId: 'fixture' });
  assert.equal(f.guards.noRun(f.ctx), true);
  assert.equal(f.guards.clear(f.ctx), undefined);
  f.entries.push({ type: 'custom_message', customType: 'subagent-notify', content: 'result', details: { runs: [{ runId: 'run' }] } } as SessionEntry);
  assert.equal(f.guards.clear(f.ctx)?.clear, true);
});

test('foreground work and observed unresolved nested work hold switching', () => {
  const f = fixture();
  f.event('task:subagent:lifecycle', { id: 'front', status: 'started' });
  assert.equal(f.guards.noRun(f.ctx), false);
  f.event('task:subagent:lifecycle', { id: 'front', status: 'completed' });
  assert.equal(f.guards.clear(f.ctx)?.clear, true);
  f.event('subagent:async-complete', { runId: 'parent', sessionId: 'fixture', nestedChildren: [{ state: 'running' }] });
  assert.equal(f.guards.noRun(f.ctx), false);
  assert.equal(f.guards.clear(f.ctx), undefined);
});

test('intercom-delivered completions do not require a duplicate session notice', () => {
  const f = fixture();
  f.event('subagent:async-started', { id: 'run' });
  f.event('subagent:async-complete', { id: 'run', intercomDelivered: true });
  assert.equal(f.guards.clear(f.ctx)?.clear, true);
});


test('only the matching automatic replacement can use fresh local work tracking', () => {
  const f = fixture(['subagents_enable']);
  const forget = expectAutomaticHandoff('/fixture/old.jsonl', '/fixture/new.jsonl');
  try {
    f.hook('session_start', { reason: 'new', previousSessionFile: '/fixture/unrelated.jsonl' });
    assert.equal(f.guards.noRun(f.ctx), false);
    f.hook('session_start', { reason: 'new', previousSessionFile: '/fixture/old.jsonl' });
    assert.equal(f.guards.noRun(f.ctx), true);
    assert.equal(f.guards.clear(f.ctx)?.clear, true);
    f.hook('session_start', { reason: 'new', previousSessionFile: '/fixture/old.jsonl' });
    assert.equal(f.guards.noRun(f.ctx), false);
  } finally { forget(); }
});

test('a manually replaced session with no status responder can have inherited unseen work', () => {
  const f = fixture(['subagents_enable']);
  assert.equal(f.guards.noRun(f.ctx), true);
  f.hook('session_start', { reason: 'new' });
  assert.equal(f.guards.noRun(f.ctx), false);
  assert.equal(f.guards.clear(f.ctx), undefined);
});
