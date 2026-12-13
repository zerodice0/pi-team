import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { registerGuards } from './handoff/guards.ts';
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
  registerHandoffStatus(pi, () => ({ kind: 'ordinary', clear: true, noRun: true }));
  const guards = registerGuards(pi);
  hook('session_start');
  return { guards, ctx, hook, entries, setDraft: (text: string) => { draft = text; },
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
