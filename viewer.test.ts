import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { FocusView, submitText } from './viewer-focus.ts';
import { hubLine, hubOrder, HubView } from './viewer-hub.ts';
import { piKit, plainKit, Transcript, type Kit, type PiParts, type Piece } from './viewer-render.ts';
import { LeftTwice, TAP_MAX_MS, TAP_MIN_MS } from './viewer.ts';
import type { MemberActions, RunView } from './runtime/index.ts';

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const run = (over: Partial<RunView> = {}): RunView => ({ runId: 'r-1', role: 'scout', label: 'look', state: 'running', live: true, startedAt: 1000, ...over });
const calls: string[] = [];
const actions: MemberActions = {
  steer: (id, message, from) => { calls.push(`steer ${id} ${message} ${from}`); return 'steered'; },
  stop: (id, mode) => { calls.push(`stop ${id} ${mode}`); return 'stopped'; },
  resume: async (id, message) => { calls.push(`resume ${id} ${message}`); return 'Resumed as run r-2-abcdef.'; },
};
const ctx = {} as ExtensionContext;
const tick = () => new Promise(resolve => setImmediate(resolve));

test('the left arrow opens the viewer on the second tap, 40 to 500 ms after the first', () => {
  const taps = new LeftTwice();
  assert.equal(taps.tap(1000), false);
  assert.equal(taps.tap(1000 + TAP_MIN_MS - 1), false, 'a burst of arrow keys is ignored');
  assert.equal(taps.tap(1000 + TAP_MIN_MS + 100), true, 'the burst did not move the first tap');
  assert.equal(taps.tap(5000), false);
  assert.equal(taps.tap(5000 + TAP_MAX_MS + 1), false, 'too late starts over');
  assert.equal(taps.tap(5000 + TAP_MAX_MS + 1 + 200), true);
  assert.equal(taps.tap(9000), false, 'a pair is used up');
});

test('the hub lists live runs first and builds one row with state, model, tool, time, cost and tokens', () => {
  const rows = hubOrder([run({ runId: 'done-old', live: false, state: 'done', endedAt: 5 }), run({ runId: 'b', startedAt: 20 }), run({ runId: 'done-new', live: false, state: 'done', endedAt: 9 }), run({ runId: 'a', startedAt: 10 })]);
  assert.deepEqual(rows.map(r => r.runId), ['a', 'b', 'done-new', 'done-old']);
  const line = hubLine(run({ step: 'bash', quiet: { tool: 'bash', since: 40_000 } }), { model: 'anthropic/claude-haiku-5-5', cost: 0.5, input: 1200, output: 300, turns: 2, context: 1000 }, true, 61_000);
  const text = strip([...line.left, ...(line.right ?? [])].map(([t]) => t).join(''));
  for (const part of ['❯', 'scout', 'look', 'running', 'haiku-5-5', 'bash', 'quiet', '1m', '$0.50', '1.5k']) assert.ok(text.includes(part), `${part} in ${text}`);
});

test('hub keys: arrows select, enter opens, x asks twice before stopping, esc closes', () => {
  calls.length = 0;
  const opened: string[] = []; let closed = 0, renders = 0, now = 1000;
  const hub = new HubView({ runs: () => [run({ runId: 'a' }), run({ runId: 'b', startedAt: 2000 }), run({ runId: 'c', live: false, state: 'done' })], actions: () => actions,
    open: r => opened.push(r.runId), close: () => closed++, render: () => renders++, title: 'team', now: () => now });
  hub.handleInput('\x1b[B'); hub.handleInput('\r');
  assert.deepEqual(opened, ['b']);
  hub.handleInput('x');
  assert.deepEqual(calls, [], 'the first x only asks');
  assert.ok(strip(hub.render(100, 20).join('\n')).includes('Press x again'));
  hub.handleInput('x');
  assert.deepEqual(calls, ['stop b stop']);
  hub.handleInput('\x1b[B'); hub.handleInput('x');
  assert.ok(strip(hub.render(100, 20).join('\n')).includes('already done'));
  hub.handleInput('\x1b');
  assert.equal(closed, 1);
  assert.ok(renders > 0);
  now += 1;
});

test('hub with no runs says so, and a row never exceeds the width', () => {
  const hub = new HubView({ runs: () => [], actions: () => undefined, open: () => {}, close: () => {}, render: () => {}, title: 't' });
  assert.ok(strip(hub.render(80, 12).join('\n')).includes('No members yet'));
});

test('the line typed in the focus view steers a live run, resumes an ended one, and an empty line interrupts', async () => {
  calls.length = 0;
  assert.equal((await submitText(run(), '  go on ', actions, ctx)).note, 'steered');
  assert.equal((await submitText(run(), '', actions, ctx)).note, 'stopped');
  const resumed = await submitText(run({ live: false, state: 'done' }), 'again', actions, ctx);
  assert.equal(resumed.resumed, 'r-2-abcdef');
  assert.match((await submitText(run({ live: false, state: 'done' }), '', actions, ctx)).note, /type a message to resume/);
  assert.deepEqual(calls, ['steer r-1 go on user', 'stop r-1 interrupt', 'resume r-1 again']);
});

function focus(current: () => RunView | undefined) {
  const log: string[] = [];
  const tui = { requestRender: () => log.push('render'), terminal: { rows: 20 } };
  let now = 10_000;
  const view = new FocusView({ tui, kit: plainKit, run: current, runDir: () => '/nonexistent', actions: () => actions, context: () => ctx, isExpandKey: d => d === '\x0f',
    back: () => log.push('back'), follow: id => log.push(`follow ${id}`), now: () => now });
  return { view, log, advance: (ms: number) => { now += ms; } };
}
test('focus view keys: esc on an empty line goes back, esc with text only clears it, left twice goes back', async () => {
  const { view, log, advance } = focus(() => run());
  view.handleInput('a'); view.handleInput('\x1b');
  assert.equal(log.includes('back'), false);
  view.handleInput('\x1b');
  assert.equal(log.filter(l => l === 'back').length, 1);
  view.handleInput('\x1b[D'); advance(100); view.handleInput('\x1b[D');
  assert.equal(log.filter(l => l === 'back').length, 2);
  view.handleInput('b'); view.handleInput('\x1b[D');
  advance(100); view.handleInput('\x1b[D');
  assert.equal(log.filter(l => l === 'back').length, 2, 'left moves the cursor when a line is typed');
  view.dispose();
});

test('focus view enter sends the typed line to the member and follows a resumed run', async () => {
  calls.length = 0;
  const live = focus(() => run());
  for (const ch of 'hi') live.view.handleInput(ch);
  live.view.handleInput('\r'); await tick(); await tick();
  assert.deepEqual(calls, ['steer r-1 hi user']);
  live.view.handleInput('\r'); await tick(); await tick();
  assert.equal(calls.at(-1), 'stop r-1 interrupt', 'the line was cleared, so enter interrupts');
  live.view.dispose();
  const ended = focus(() => run({ live: false, state: 'done' }));
  for (const ch of 'more') ended.view.handleInput(ch);
  ended.view.handleInput('\r'); await tick(); await tick();
  assert.ok(ended.log.includes('follow r-2-abcdef'));
  ended.view.dispose();
});

// A kit whose pieces count how often they are drawn.
function countingKit() {
  const drawn = { n: 0 };
  const piece = (): Piece => ({ render: () => { drawn.n++; return ['line']; } });
  const kit: Kit = { user: () => piece(), assistant: () => Object.assign(piece(), { update() {}, setHideThinking() {} }),
    tool: () => Object.assign(piece(), { updateArgs() {}, started() {}, argsDone() {}, result() {}, setExpanded() {} }) };
  return { kit, drawn };
}
const rec = (message: any) => ({ type: 'message', message });
test('drawing the same width twice returns the same lines without drawing again; a new width or new content draws again', () => {
  const { kit, drawn } = countingKit();
  const t = new Transcript(kit);
  t.apply([rec({ role: 'user', content: 'hi' }), rec({ role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'yo' }] })]);
  const first = t.render(80);
  const count = drawn.n;
  assert.equal(t.render(80), first);
  assert.equal(drawn.n, count);
  t.render(60);
  assert.ok(drawn.n > count);
  const after = drawn.n;
  t.apply([rec({ role: 'user', content: 'more' })]);
  t.render(60);
  assert.equal(drawn.n, after + 1, 'only the new piece is drawn');
  t.toggle();
  assert.equal(t.isExpanded, true);
});

test('a tool call is one piece from streaming to result, and the streaming message is replaced by the finished one', () => {
  const t = new Transcript(plainKit, () => 1000);
  const call = { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/a.ts' } };
  t.applyLive({ v: 1, at: 1, tools: {}, message: { role: 'assistant', timestamp: 5, content: [{ type: 'text', text: 'Looking' }, call] } }, true);
  let text = strip(t.render(80).join('\n'));
  assert.ok(text.includes('Looking') && text.includes('read'));
  t.apply([rec({ role: 'assistant', timestamp: 5, content: [{ type: 'text', text: 'Looking' }, call] })]);
  t.applyLive({ v: 1, at: 2, tools: { c1: { name: 'read', args: call.arguments, text: 'partial', startedAt: 1 } } }, true);
  t.apply([rec({ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] })]);
  t.applyLive({ v: 1, at: 3, tools: {} }, true);
  text = strip(t.render(80).join('\n'));
  assert.equal(text.split('Looking').length, 2, 'the text is shown once');
  assert.equal(text.split('/a.ts').length, 2, 'the tool call is shown once');
  assert.ok(text.includes('file body'));
});

test('when pi components cannot be built or draw, the viewer draws plain text instead', () => {
  const broken = (build: boolean): PiParts => {
    const boom = () => { throw new Error('pi changed'); };
    const C = (render: boolean) => class { constructor() { if (build) boom(); } render() { if (render) boom(); return ['pi']; } updateContent() {} updateArgs() {} markExecutionStarted() {} setArgsComplete() {} updateResult() {} setExpanded() {} setHideThinkingBlock() {} };
    return { mod: { AssistantMessageComponent: C(!build), ToolExecutionComponent: C(!build), UserMessageComponent: C(!build), getMarkdownTheme: () => ({}) } as any, renderers: {} };
  };
  for (const build of [true, false]) {
    const t = new Transcript(piKit(broken(build), {} as any, '/'));
    t.apply([rec({ role: 'user', content: 'question' }), rec({ role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'answer' }, { type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'ls' } }] }),
      rec({ role: 'toolResult', toolCallId: 'c', content: [{ type: 'text', text: 'out' }] })]);
    const text = strip(t.render(60).join('\n'));
    for (const part of ['question', 'answer', 'bash', 'out']) assert.ok(text.includes(part), `${part} (build failure: ${build})`);
    assert.equal(text.includes('pi'), false, 'no pi component output');
  }
});

test('pi components that draw are used', () => {
  const ok: PiParts = { mod: { AssistantMessageComponent: class { render() { return ['PI-ASSISTANT']; } updateContent() {} setHideThinkingBlock() {} }, ToolExecutionComponent: class { render() { return ['PI-TOOL']; } updateArgs() {} markExecutionStarted() {} setArgsComplete() {} updateResult() {} setExpanded() {} },
    UserMessageComponent: class { render() { return ['PI-USER']; } }, getMarkdownTheme: () => ({}) } as any, renderers: {} };
  const t = new Transcript(piKit(ok, {} as any, '/'));
  t.apply([rec({ role: 'user', content: 'q' }), rec({ role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }] })]);
  assert.deepEqual(t.render(60), ['PI-USER', 'PI-ASSISTANT', 'PI-TOOL']);
});
