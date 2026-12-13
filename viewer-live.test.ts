import './test-isolation.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { FocusView } from './viewer-focus.ts';
import { WorktreeGit } from './viewer-git.ts';
import { HubView } from './viewer-hub.ts';
import { plainKit, type Kit } from './viewer-render.ts';
import { gitFixture } from './tests/git-fixture.ts';
import { MEMBER_WORKTREE_DIR, type RunView } from './runtime/index.ts';
import { LIVE_TEXT_MAX, LIVE_TOOL_MAX, liveSnapshot } from './runtime/native/live.ts';
import { readLive, SessionTail, summarize } from './runtime/viewer-data.ts';

const folder = () => mkdtempSync(join(tmpdir(), 'pi-team-live-'));
const assistant = (text: string, extra: Record<string, unknown> = {}) => ({ role: 'assistant', timestamp: 1, content: [{ type: 'text', text }], ...extra });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function memberCheckout(t: TestContext, branch = 'feat/viewer') {
  const fixture = gitFixture(t);
  const { repo, git } = fixture;
  const path = join(dirname(repo), 'worktrees', basename(repo), MEMBER_WORKTREE_DIR, 'member');
  mkdirSync(dirname(path), { recursive: true });
  git(repo, 'worktree', 'add', '-qb', branch, path);
  return { ...fixture, path, branch };
}

test('the snapshot is written at most once per throttle window and carries the latest message', async () => {
  const dir = folder();
  let now = 1000;
  const live = liveSnapshot(dir, { throttleMs: 50, now: () => now });
  live.message(assistant('a'));
  assert.equal((readLive(dir)?.message as any).content[0].text, 'a');
  now += 10; live.message(assistant('ab'));
  now += 10; live.message(assistant('abc'));
  assert.equal((readLive(dir)?.message as any).content[0].text, 'a', 'a write inside the window waits');
  await wait(80);
  assert.equal((readLive(dir)?.message as any).content[0].text, 'abc', 'one timer writes the newest state');
  live.close();
  rmSync(dir, { recursive: true });
});

test('long text, thinking and tool output keep only their tail', () => {
  const dir = folder();
  const live = liveSnapshot(dir, { throttleMs: 0 });
  live.message({ ...assistant('x'.repeat(LIVE_TEXT_MAX + 500)), content: [{ type: 'text', text: 'x'.repeat(LIVE_TEXT_MAX + 500) }, { type: 'thinking', thinking: 'y'.repeat(LIVE_TEXT_MAX * 2), thinkingSignature: 'secret' }] });
  const message = readLive(dir)?.message as any;
  assert.equal(message.content[0].text.length, LIVE_TEXT_MAX);
  assert.ok(message.content[0].text.startsWith('…'));
  assert.equal(message.content[1].thinking.length, LIVE_TEXT_MAX);
  assert.equal('thinkingSignature' in message.content[1], false);
  live.toolStart('t1', 'bash', { command: 'ls' });
  live.toolUpdate('t1', { content: [{ type: 'text', text: `${'a'.repeat(LIVE_TOOL_MAX)}END` }] });
  const tool = readLive(dir)?.tools.t1;
  assert.equal(tool?.text.length, LIVE_TOOL_MAX);
  assert.ok(tool?.text.endsWith('END'));
  assert.equal(tool?.truncated, true);
  rmSync(dir, { recursive: true });
});

test('the finished message and tool leave the snapshot at once, and close empties it', () => {
  const dir = folder();
  const live = liveSnapshot(dir, { throttleMs: 10_000 });
  live.message(assistant('hello'));
  live.toolStart('t1', 'read', { path: 'a' });
  live.messageEnd();
  assert.equal(readLive(dir)?.message, undefined);
  live.toolEnd('t1');
  assert.deepEqual(readLive(dir)?.tools, {});
  live.message(assistant('again'));
  live.close();
  assert.deepEqual({ ...readLive(dir), at: 0 }, { v: 1, at: 0, tools: {} });
  rmSync(dir, { recursive: true });
});

test('a damaged or foreign snapshot reads as nothing, and an unwritable folder never throws', () => {
  const dir = folder();
  assert.equal(readLive(dir), undefined);
  writeFileSync(join(dir, 'live.json'), '{"v":2,"tools":{}}');
  assert.equal(readLive(dir), undefined);
  writeFileSync(join(dir, 'live.json'), '{"v":1,');
  assert.equal(readLive(dir), undefined);
  const live = liveSnapshot(join(dir, 'missing', 'deeper', 'x'), { throttleMs: 0 });
  assert.doesNotThrow(() => { live.message(assistant('a')); live.close(); });
  rmSync(dir, { recursive: true });
});

test('a session file read while it grows holds back the unfinished last line', () => {
  const dir = folder();
  const file = join(dir, 's.jsonl');
  const line = (id: string) => JSON.stringify({ type: 'message', id, message: { role: 'user', content: id } });
  writeFileSync(file, `${line('a')}\n${line('b').slice(0, 20)}`);
  const tail = new SessionTail(file);
  assert.deepEqual(tail.read().records.map(r => r.id), ['a']);
  assert.deepEqual(tail.read().records, [], 'nothing new, nothing returned');
  appendFileSync(file, `${line('b').slice(20)}\n${line('c')}\nnot json\n${line('d')}\n`);
  assert.deepEqual(tail.read().records.map(r => r.id), ['b', 'c', 'd'], 'the finished line is complete, the damaged line is skipped');
  rmSync(dir, { recursive: true });
});

test('a session file that is replaced or cut starts over, and a big file is read from its end', () => {
  const dir = folder();
  const file = join(dir, 's.jsonl');
  const line = (id: string) => JSON.stringify({ type: 'message', id, message: { role: 'user', content: id } });
  writeFileSync(file, `${line('a')}\n${line('b')}\n`);
  const tail = new SessionTail(file);
  tail.read();
  writeFileSync(file, `${line('z')}\n`);
  const again = tail.read();
  assert.equal(again.reset, true);
  assert.deepEqual(again.records.map(r => r.id), ['z']);
  const big = join(dir, 'big.jsonl');
  writeFileSync(big, Array.from({ length: 200 }, (_, i) => line(`m${i}`)).join('\n') + '\n');
  const small = new SessionTail(big, 600);
  const records = small.read().records;
  assert.ok(records.length > 0 && records.length < 200);
  assert.equal(records.at(-1)?.id, 'm199');
  assert.ok(records.every(r => /^m\d+$/.test(String(r.id))), 'the cut first line is not parsed');
  assert.equal(new SessionTail(join(dir, 'missing')).read().records.length, 0);
  assert.equal(readFileSync(file, 'utf8').length > 0, true);
  rmSync(dir, { recursive: true });
});

test('summarize adds cost and tokens over assistant messages and keeps the last context size', () => {
  const m = (cost: number, input: number, output: number, total: number, model = 'anthropic/x') => ({ type: 'message', message: { role: 'assistant', model, usage: { input, output, cacheRead: 100, cacheWrite: 5, totalTokens: total, cost: { total: cost } } } });
  const summary = summarize([m(0.01, 10, 20, 135), { type: 'message', message: { role: 'user' } }, m(0.02, 30, 40, 175, 'anthropic/y')]);
  assert.deepEqual(summary, { cost: 0.03, input: 50, output: 60, turns: 2, context: 175, model: 'anthropic/y' });
});

test('the arguments of a started tool are capped like those of a streaming call', () => {
  const dir = folder();
  const live = liveSnapshot(dir, { throttleMs: 0 });
  live.toolStart('t1', 'write', { path: 'a.ts', content: 'z'.repeat(50_000) });
  const args = readLive(dir)?.tools.t1.args as { path: string; content: string };
  assert.equal(args.path, 'a.ts');
  assert.ok(args.content.length < 10_000 && args.content.startsWith('…'));
  rmSync(dir, { recursive: true });
});

test('a multi-byte character cut by a read is decoded whole once the rest arrives', () => {
  const dir = folder();
  const file = join(dir, 's.jsonl');
  const bytes = Buffer.from(`${JSON.stringify({ type: 'message', id: '한글', message: { role: 'user', content: '가나다' } })}\n`);
  const cut = bytes.indexOf(Buffer.from('나')) + 1;
  writeFileSync(file, bytes.subarray(0, cut));
  const tail = new SessionTail(file);
  assert.deepEqual(tail.read().records, []);
  appendFileSync(file, bytes.subarray(cut));
  const [record] = tail.read().records;
  assert.equal(record.message.content, '가나다');
  assert.equal(record.id, '한글');
  rmSync(dir, { recursive: true });
});

test('the live message is converted when the snapshot is written, from the latest state', async () => {
  const dir = folder();
  let now = 1000;
  const live = liveSnapshot(dir, { throttleMs: 50, now: () => now });
  const message: any = assistant('a');
  live.message(message);
  message.content[0].text = 'abc';
  live.message(message);
  await wait(80);
  assert.equal((readLive(dir)?.message as any).content[0].text, 'abc');
  live.close();
  rmSync(dir, { recursive: true });
});

test('only the selected worktree is read: changes, three commits, detached HEAD and a missing checkout', async t => {
  const { repo, git, path, branch } = memberCheckout(t);
  git(path, 'commit', '-q', '--allow-empty', '-m', 'Prepare evidence');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'Check controls\x1b[2J API_TOKEN=fixture-value');
  for (const file of ['a.ts', 'b\x07.ts', 'c.ts', 'token=fixture-file']) writeFileSync(join(path, file), 'change');
  const watcher = new WorktreeGit({ branch, path }, repo);
  t.after(() => watcher.dispose());
  const gitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = join(repo, '.git');
  try { await Promise.all([watcher.refresh(), watcher.refresh()]); }
  finally { if (gitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = gitDir; }
  const status = watcher.snapshot;
  assert.ok('branch' in status, JSON.stringify(status));
  assert.equal(status.branch, branch);
  assert.equal(status.changed, 4);
  assert.deepEqual(status.files, ['?? a.ts', '?? b�.ts']);
  assert.equal(status.commits.length, 3);
  assert.match(status.commits[0], /Check controls�\[2J API_TOKEN=\*\*\*/);
  assert.match(status.commits[1], /Prepare evidence/);
  assert.match(status.commits[2], /base/);
  assert.doesNotMatch(JSON.stringify(status), /fixture-value|\\u001b|\\u0007/);
  rmSync(join(path, 'a.ts')); rmSync(join(path, 'b\x07.ts'));
  await watcher.refresh();
  assert.ok('files' in watcher.snapshot);
  assert.deepEqual(watcher.snapshot.files, ['?? c.ts', '?? token=***']);
  git(path, 'branch', '--set-upstream-to=main');
  await watcher.refresh();
  assert.ok('branch' in watcher.snapshot);
  assert.equal(watcher.snapshot.branch, 'feat/viewer...main [ahead 2]');
  git(path, 'checkout', '--detach', '-q');
  await watcher.refresh();
  assert.ok('branch' in watcher.snapshot);
  assert.equal(watcher.snapshot.branch, 'detached HEAD');
  rmSync(path, { recursive: true });
  await watcher.refresh();
  assert.deepEqual(watcher.snapshot, { note: 'worktree missing' });
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'Replacement checkout');
  await watcher.refresh();
  assert.deepEqual(watcher.snapshot, { note: 'worktree could not be verified' });
  rmSync(path, { recursive: true });
  symlinkSync(repo, path, 'dir');
  await watcher.refresh();
  assert.deepEqual(watcher.snapshot, { note: 'worktree could not be verified' });
});

test('Git rejects a nested checkout and disables configured clean filters in the member checkout', async t => {
  const { repo, git, path, branch } = memberCheckout(t);
  const nested = join(path, 'nested');
  mkdirSync(nested);
  const child = new WorktreeGit({ path: nested, branch }, repo);
  t.after(() => child.dispose());
  await child.refresh();
  assert.deepEqual(child.snapshot, { note: 'worktree could not be verified' });
  writeFileSync(join(path, '.gitattributes'), 'tracked.txt filter=viewer-fixture\n');
  writeFileSync(join(path, 'tracked.txt'), 'old');
  git(path, 'add', '.gitattributes', 'tracked.txt');
  git(path, 'commit', '-qm', 'Add a tracked file');
  git(repo, 'config', 'filter.viewer-fixture.clean', 'missing-viewer-fixture-executable');
  git(repo, 'config', 'filter.viewer-fixture.required', 'true');
  writeFileSync(join(path, 'tracked.txt'), 'new content');
  const checkout = new WorktreeGit({ path, branch }, repo);
  t.after(() => checkout.dispose());
  await checkout.refresh();
  assert.ok('files' in checkout.snapshot, JSON.stringify(checkout.snapshot));
  assert.deepEqual(checkout.snapshot.files, [' M tracked.txt']);
});

test('Git ignores signature-verifier, fsmonitor, external diff and pager settings', { skip: process.platform === 'win32' }, async t => {
  const { repo, git, path, branch } = memberCheckout(t);
  const marker = (name: string) => {
    const script = join(dirname(repo), name);
    writeFileSync(script, '#!/bin/sh\nprintf called > "$0.called"\nexit 1\n', { mode: 0o700 });
    return script;
  };
  // No signing key or actual verifier is needed: Git sees a signed header, and the test helper only writes a marker.
  const object = join(dirname(repo), 'signed-commit');
  const base = git(path, 'cat-file', '-p', 'HEAD');
  writeFileSync(object, base.replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n ZmFrZQ==\n -----END PGP SIGNATURE-----\n\n').replace(/base$/, 'Signed fixture') + '\n');
  git(path, 'reset', '--hard', git(path, 'hash-object', '-w', '-t', 'commit', object));
  const gpg = marker('gpg-marker');
  const fsmonitor = marker('fsmonitor-marker');
  const diff = marker('diff-marker');
  const pager = marker('pager-marker');
  for (const [key, value] of [['log.showSignature', 'true'], ['gpg.program', gpg], ['core.fsmonitor', fsmonitor],
    ['diff.external', diff], ['core.pager', pager], ['pager.log', 'true']]) git(repo, 'config', key, value);
  // Confirm that without the override this fixture really reaches the configured signature verifier.
  git(path, 'log', '-1', '--oneline');
  assert.ok(existsSync(`${gpg}.called`));
  rmSync(`${gpg}.called`);
  const checkout = new WorktreeGit({ path, branch }, repo);
  t.after(() => checkout.dispose());
  await checkout.refresh();
  assert.ok('commits' in checkout.snapshot, JSON.stringify(checkout.snapshot));
  assert.match(checkout.snapshot.commits[0], /Signed fixture/);
  for (const script of [gpg, fsmonitor, diff, pager]) assert.equal(existsSync(`${script}.called`), false, basename(script));
});

test('focus sanitizes and caps recorded replies and live tool arguments before passing them to the renderers', t => {
  const dir = folder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'message', message: assistant(`${'z'.repeat(60_000)}RECORDED\x1b[2J`) }) + '\n');
  writeFileSync(join(dir, 'live.json'), JSON.stringify({ v: 1, at: 5, message: assistant('LIVE\x07', { timestamp: 2 }), tools: {
    active: { name: 'bash', args: { command: `${'a'.repeat(12_000)}ARG\x1b[2J` }, text: 'OUTPUT\x07', startedAt: 2 },
  } }));
  const texts: string[] = [], args: Array<{ command: string }> = [], output: string[] = [];
  const kit: Kit = { ...plainKit,
    assistant: (message, hide) => { texts.push(message.content[0].text); return plainKit.assistant(message, hide); },
    tool: (name, id, value) => {
      args.push(value as { command: string });
      const tool = plainKit.tool(name, id, value);
      return { render: width => tool.render(width), updateArgs: a => tool.updateArgs(a), started: () => tool.started(), argsDone: () => tool.argsDone(),
        result: (r, partial) => { output.push(r.content[0]?.text ?? ''); tool.result(r, partial); }, setExpanded: next => tool.setExpanded(next) };
    },
  };
  const current: RunView = { runId: 'live', role: 'scout', label: 'check transcript', state: 'running', live: true, sessionFile: file };
  const view = new FocusView({ tui: { requestRender() {}, terminal: { rows: 20 } }, kit, run: () => current, runDir: () => dir, readOnly: true,
    actions: () => undefined, context: () => undefined, isExpandKey: () => false, back() {}, follow() {} });
  t.after(() => view.dispose());
  assert.equal(texts[0].length, 48_000);
  assert.match(texts[0], /^….*RECORDED�\[2J$/);
  assert.equal(texts[1], 'LIVE�');
  assert.ok(args[0].command.length < 8000);
  assert.match(args[0].command, /^….*ARG�\[2J$/);
  assert.equal(output[0], 'OUTPUT�');
});

test('hub and focus at 72, 100 and 160 columns, with a cached git summary and a short terminal', async t => {
  const { repo, git, path, branch } = memberCheckout(t);
  git(path, 'commit', '-q', '--allow-empty', '-m', 'Add viewer checks');
  git(path, 'commit', '-q', '--allow-empty', '-m', 'Show worktree summary');
  for (const file of ['notes.md', 'viewer.ts', 'viewer.test.ts']) writeFileSync(join(path, file), 'change');
  const dir = folder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  const tool = { type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'viewer.ts' } };
  const records = [assistant('The worktree summary is ready.', { content: [{ type: 'text', text: 'The worktree summary is ready.' }, tool] }),
    { role: 'toolResult', toolCallId: 'tool-1', content: [{ type: 'text', text: 'Read the viewer source.' }] }];
  writeFileSync(file, records.map(message => JSON.stringify({ type: 'message', message })).join('\n') + '\n');
  const row: RunView = { runId: 'r-demo-000001', role: 'reviewer', label: 'Review viewer', live: false, state: 'done', startedAt: 1000, endedAt: 5000,
    worktree: { branch, path }, sessionFile: file };
  const worktree = new WorktreeGit(row.worktree!, repo);
  await worktree.refresh();
  const terminal = { rows: 32 };
  const hub = new HubView({ runs: () => [row], actions: () => undefined, open() {}, close() {}, render() {}, title: 'demo-team', readOnly: true });
  const view = new FocusView({ tui: { requestRender() {}, terminal }, kit: plainKit, run: () => row, runDir: () => dir, readOnly: true, git: worktree,
    actions: () => undefined, context: () => undefined, isExpandKey: () => false, back() {}, follow() {} });
  t.after(() => view.dispose());
  const text = (lines: string[]) => lines.map(line => stripTerminalSequences(line).trimEnd()).filter(line => line.trim()).join('\n');
  for (const width of [72, 100, 160]) {
    const hubLines = hub.render(width, 8), focusLines = view.render(width);
    for (const line of [...hubLines, ...focusLines]) assert.ok(visibleWidth(line) <= width, `oversize line at width ${width}: ${line}`);
    assert.equal(focusLines.length, 32);
    assert.match(text(hubLines), /⎇ feat\/viewer/);
    const detail = text(focusLines);
    for (const part of ['run · r-demo-000001', 'worktree · ', 'feat/viewer · 3 changed files', 'notes.md', 'viewer.test.ts', '+1 more', 'Show worktree summary', 'Add viewer checks', 'base', 'The worktree summary is ready.', 'Read the viewer source.']) assert.ok(detail.includes(part), part);
    if (process.env.PI_TEAM_VIEWER_SAMPLES === '1') console.log(`\n${width} columns · hub (8 rows)\n${text(hubLines)}\n${width} columns · detail (32 rows)\n${detail}`);
  }
  terminal.rows = 24;
  const short = view.render(72);
  assert.equal(short.length, 24);
  assert.match(text(short), /3 changed files[\s\S]*Show worktree summary/);
  assert.doesNotMatch(text(short), /\?\? |Add viewer checks|\+1 more/);
});

test('Git reports a read error separately from a timed-out command', { skip: process.platform === 'win32' }, async t => {
  const { repo, git, path, branch } = memberCheckout(t);
  writeFileSync(join(path, 'tracked.txt'), 'tracked');
  git(path, 'add', 'tracked.txt');
  const gitDir = git(path, 'rev-parse', '--absolute-git-dir');
  writeFileSync(join(gitDir, 'index'), 'damaged');
  const checkout = new WorktreeGit({ path, branch }, repo);
  t.after(() => checkout.dispose());
  await checkout.refresh();
  assert.deepEqual(checkout.snapshot, { note: 'git read error' });
  const bin = join(repo, '..', 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 10\n', { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = `${bin}:${original ?? ''}`;
  try {
    await checkout.refresh();
    assert.deepEqual(checkout.snapshot, { note: 'git timed out' });
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});

test('focus shows the run id and abbreviates a wide worktree path inside HOME', t => {
  const path = join(homedir(), 'worktrees', '界'.repeat(90), 'members', 'viewer');
  const row: RunView = { runId: 'r-wide-000001', role: 'reviewer', label: 'Inspect', live: false, state: 'done', worktree: { branch: 'main', path } };
  const dir = folder();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const view = new FocusView({ tui: { requestRender() {}, terminal: { rows: 20 } }, kit: plainKit, run: () => row, runDir: () => dir, readOnly: true,
    actions: () => undefined, context: () => undefined, isExpandKey: () => false, back() {}, follow() {} });
  t.after(() => view.dispose());
  const lines = view.render(72).map(stripTerminalSequences);
  assert.ok(lines.includes('  run · r-wide-000001'));
  const worktree = lines.find(line => line.startsWith('  worktree · '));
  assert.ok(worktree);
  assert.match(worktree, /^  worktree · ~[/\\]worktrees[/\\]界+…$/);
  assert.ok(visibleWidth(worktree) <= 72);
});
