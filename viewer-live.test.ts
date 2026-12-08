import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LIVE_TEXT_MAX, LIVE_TOOL_MAX, liveSnapshot } from './runtime/native/live.ts';
import { readLive, SessionTail, summarize } from './runtime/viewer-data.ts';

const folder = () => mkdtempSync(join(tmpdir(), 'pi-team-live-'));
const assistant = (text: string, extra: Record<string, unknown> = {}) => ({ role: 'assistant', timestamp: 1, content: [{ type: 'text', text }], ...extra });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
