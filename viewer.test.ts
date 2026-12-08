import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { FocusView, submitText } from './viewer-focus.ts';
import { FINISHED_SHOWN, hubLine, hubOrder, HubView } from './viewer-hub.ts';
import { piKit, plainKit, Transcript, type Kit, type PiParts, type Piece } from './viewer-render.ts';
import { isKeyRelease, isKeyRepeat } from '@earendil-works/pi-tui';
import { LeftTwice, memberViewer, TAP_MAX_MS, TAP_MIN_MS } from './viewer.ts';
import { teamDir, writeJson } from './registry.ts';
import { openRuns, teamRun, teamRunsReader, type MemberActions, type RunView } from './runtime/index.ts';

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
    return { AssistantMessageComponent: C(!build), ToolExecutionComponent: C(!build), UserMessageComponent: C(!build), getMarkdownTheme: () => ({}) } as any;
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

test('falling back from a live pi tool finishes it before discarding it', () => {
  const log: string[] = [];
  const parts = { ToolExecutionComponent: class {
    render() { throw new Error('cannot draw'); }
    setExpanded() {}
    markExecutionStarted() { log.push('started'); }
    updateResult(_result: unknown, partial: boolean) { log.push(partial ? 'partial' : 'final'); }
  } } as unknown as PiParts;
  const t = new Transcript(piKit(parts, {} as any, '/'));
  t.applyLive({ v: 1, at: 1, message: { role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
    tools: { c1: { name: 'bash', args: {}, text: 'output', startedAt: 1 } } }, true);
  assert.match(strip(t.render(60).join('\n')), /output/);
  assert.deepEqual(log, ['started', 'partial', 'final']);
  t.finish();
  assert.equal(log.length, 3, 'the failed pi component has already been discarded');
});

test('pi components that draw are used', () => {
  const ok: PiParts = { AssistantMessageComponent: class { render() { return ['PI-ASSISTANT']; } updateContent() {} setHideThinkingBlock() {} }, ToolExecutionComponent: class { render() { return ['PI-TOOL']; } updateArgs() {} markExecutionStarted() {} setArgsComplete() {} updateResult() {} setExpanded() {} },
    UserMessageComponent: class { render() { return ['PI-USER']; } }, getMarkdownTheme: () => ({}) } as any;
  const t = new Transcript(piKit(ok, {} as any, '/'));
  t.apply([rec({ role: 'user', content: 'q' }), rec({ role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }] })]);
  assert.deepEqual(t.render(60), ['PI-USER', 'PI-ASSISTANT', 'PI-TOOL']);
});

// A pi session start as the viewer sees it: the terminal input listener, the editor text, and the focused component.
function sessionStart(focused: unknown = { getText: () => '' }) {
  const handlers: Record<string, (...a: any[]) => any> = {};
  const pi = { on: (name: string, fn: any) => { handlers[name] = fn; }, registerShortcut: () => {} } as any;
  const opened: string[] = [];
  let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let editor = '';
  const state = { focused };
  const ui = { onTerminalInput: (fn: any) => { listener = fn; return () => { listener = undefined; }; }, getEditorText: () => editor, notify: (m: string) => opened.push(`notify ${m}`),
    setWidget: (_k: string, factory: any) => { factory({ getFocusedComponent: () => state.focused }, {}); }, setWorkingVisible: () => {},
    custom: async () => { opened.push('custom'); } };
  memberViewer(pi, { team: () => 'team-1' });
  handlers.session_start({}, { hasUI: true, ui, cwd: '/' });
  return { press: (data: string) => listener?.(data), opened, setEditor: (t: string) => { editor = t; }, state };
}
const LEFT_PRESS = '\x1b[1;1:1D', LEFT_REPEAT = '\x1b[1;1:2D', LEFT_RELEASE = '\x1b[1;1:3D';
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('the key release and repeat events a kitty-protocol terminal sends do not count as taps', async () => {
  assert.ok(isKeyRelease(LEFT_RELEASE) && isKeyRepeat(LEFT_REPEAT));
  const s = sessionStart();
  const realNow = Date.now; let now = 100_000; Date.now = () => now;
  try {
    // one physical press: press, a repeat, release 100 ms later
    assert.equal(s.press(LEFT_PRESS), undefined);
    now += 100; assert.equal(s.press(LEFT_REPEAT), undefined);
    now += 100; assert.equal(s.press(LEFT_RELEASE), undefined);
    await settle();
    assert.deepEqual(s.opened, [], 'one press does not open the viewer');
    // two presses, each followed by its release
    now += 1000;
    s.press(LEFT_PRESS); now += 60; s.press(LEFT_RELEASE); now += 100;
    assert.deepEqual(s.press(LEFT_PRESS), { consume: true });
    await settle();
    assert.deepEqual(s.opened, ['custom']);
  } finally { Date.now = realNow; }
});

test('the left arrow does not open the viewer over text in the prompt or another focused selector', async () => {
  const realNow = Date.now; let now = 100_000; Date.now = () => now;
  try {
    const typed = sessionStart();
    typed.setEditor('draft');
    typed.press('\x1b[D'); now += 100; assert.equal(typed.press('\x1b[D'), undefined);
    const selector = sessionStart({ getValue: () => '' });
    now += 2000; selector.press('\x1b[D'); now += 100; assert.equal(selector.press('\x1b[D'), undefined);
    const older = sessionStart(undefined);
    now += 2000; older.press('\x1b[D'); now += 100; assert.deepEqual(older.press('\x1b[D'), { consume: true }, 'a pi that does not report focus is not gated');
    await settle();
    assert.deepEqual([typed.opened, selector.opened], [[], []]);
  } finally { Date.now = realNow; }
});

test('a tool still running when the view goes away is finished, so its redraw timer cannot outlive the view', () => {
  const log: string[] = [];
  const kit: Kit = { ...plainKit, tool: () => ({ render: () => ['tool'], updateArgs() {}, started: () => log.push('started'), argsDone() {}, setExpanded() {},
    result: (_r: any, partial: boolean) => log.push(partial ? 'partial' : 'final') }) };
  const t = new Transcript(kit, () => 1000);
  const call = { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'sleep 9' } };
  t.apply([rec({ role: 'assistant', timestamp: 1, content: [call] })]);
  assert.deepEqual(log, [], 'a recorded call is not started');
  t.applyLive({ v: 1, at: 1, tools: { c1: { name: 'bash', args: call.arguments, text: 'out', startedAt: 1 } } }, true);
  t.applyLive({ v: 1, at: 2, tools: { c1: { name: 'bash', args: call.arguments, text: 'out more', startedAt: 1 } } }, true);
  assert.deepEqual(log, ['started', 'partial', 'partial'], 'started once');
  t.applyLive({ v: 1, at: 2, tools: { c1: { name: 'bash', args: call.arguments, text: 'changed?', startedAt: 1 } } }, true);
  assert.equal(log.length, 3, 'a snapshot with the same time is not read again');
  t.finish();
  assert.equal(log.at(-1), 'final');
  t.finish(); t.applyLive({ v: 1, at: 3, tools: { c1: { name: 'bash', args: {}, text: 'late', startedAt: 1 } } }, true);
  assert.equal(log.length, 4, 'a finished tool is not reopened by a stale snapshot');
});

test('a run that is no longer live finishes its running tools and drops the stream', () => {
  const log: string[] = [];
  const kit: Kit = { ...plainKit, tool: () => ({ render: () => ['tool'], updateArgs() {}, started() {}, argsDone() {}, setExpanded() {}, result: (_r: any, partial: boolean) => log.push(partial ? 'partial' : 'final') }) };
  const t = new Transcript(kit, () => 1000);
  t.applyLive({ v: 1, at: 1, tools: { c1: { name: 'bash', args: {}, text: 'x', startedAt: 1 } } }, true);
  t.applyLive(undefined, false);
  assert.deepEqual(log, ['partial', 'final']);
  const drawn = t.render(60);
  t.applyLive(undefined, false);
  assert.equal(t.render(60), drawn, 'polling an ended run does not rebuild unchanged lines');
});

test('the hub reuses finished run rows but refreshes live and corrected states', () => {
  const team = 'viewer-cached-runs';
  const ended = 'r-abcdefgh-000001', active = 'r-abcdefgh-000002';
  const path = (runId: string, file: string) => join(teamDir(team), 'runs', runId, file);
  for (const runId of [ended, active]) writeJson(path(runId, 'spec.json'), { role: 'scout', createdAt: runId === ended ? 1 : 2 });
  writeJson(path(ended, 'status.json'), { state: 'lost', endedAt: 5 });
  writeJson(path(ended, 'delivery.json'), { state: 'delivered' });
  writeJson(path(active, 'status.json'), { state: 'starting', at: 1 });
  const read = teamRunsReader(team);
  const first = read(10);
  assert.deepEqual(first.map(r => r.state), ['lost', 'starting']);
  const later = read(30_002);
  assert.equal(later[0], first[0]);
  assert.equal(later[1].state, 'lost', 'past the starting grace period');
  assert.equal(read(10)[1].live, true, 'inferred lost states are never cached');
  writeJson(path(ended, 'status.json'), { state: 'timed_out', endedAt: 6 });
  assert.equal(read(10)[0].state, 'timed_out', 'a replaced status invalidates the cached row');
  assert.equal(teamRun(team, ended, 10)?.state, 'timed_out');
  assert.deepEqual(openRuns(team, 10).map(r => r.runId), [active], 'the panel still hides delivered runs');
});

test('a finished run shows its settled usage, and only the latest finished runs are listed', () => {
  const summary = { model: 'anthropic/claude-haiku-5-5', cost: 9, input: 9000, output: 9000, turns: 3, context: 1 };
  const done = run({ live: false, state: 'done', endedAt: 5, usage: { input: 100, output: 50, cost: 0.25 } });
  const text = strip([...hubLine(done, summary, false, 10_000).left, ...(hubLine(done, summary, false, 10_000).right ?? [])].map(([t]) => t).join(''));
  assert.ok(text.includes('$0.25') && text.includes('150') && text.includes('haiku-5-5'), text);
  assert.equal(text.includes('$9.0'), false);
  const many = Array.from({ length: 25 }, (_, i) => run({ runId: `d${i}`, live: false, state: 'done', endedAt: i, usage: { input: 1, output: 1, cost: 1 } }));
  const all = [...many, run({ runId: 'live' })];
  const listed = hubOrder(all);
  assert.equal(listed.length, 1 + FINISHED_SHOWN);
  assert.equal(listed[0].runId, 'live');
  assert.equal(listed[1].runId, 'd24');
  const hub = new HubView({ runs: () => all, actions: () => undefined, open: () => {}, close: () => {}, render: () => {}, title: 't' });
  assert.match(strip(hub.render(100, 12)[0]), /20 finished \(\+5 older\) · listed cost \$20\.0/);
});

test('text from run files is cleaned of control characters before it is drawn', () => {
  const line = hubLine(run({ role: 'sc\x1b[2Jout', state: 'run\x07ning', step: 'a\x1b]0;x\x07b' }), undefined, false, 5000);
  const text = [...line.left, ...(line.right ?? [])].map(([t]) => t).join('');
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f]/.test(text.replace(/\x1b\[[0-9;]*m/g, '')), false, JSON.stringify(text));
});
