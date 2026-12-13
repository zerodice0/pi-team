import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createReporterGate } from './progress-compat.ts';
import { testHistory } from './progress-history.ts';
import { formatProgress } from './progress.ts';
import { trackTestProgress } from './test-progress.ts';

function fixture(run: (f: ReturnType<typeof harness>) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-progress-run-'));
  const f = harness(cwd);
  try { run(f); }
  finally { f.call('session_shutdown', {}); rmSync(cwd, { recursive: true, force: true }); }
}
function harness(cwd: string) {
  const events = new Map<string, (e: unknown, ctx: typeof context) => void>();
  const context = { cwd };
  const pi = { on: (event: string, handle: (e: unknown, ctx: typeof context) => void) => events.set(event, handle) } as unknown as ExtensionAPI;
  const history = testHistory(join(cwd, 'history.json'));
  const f = trackTestProgress(pi, () => {}, history, createReporterGate());
  const call = (event: string, e: unknown) => events.get(event)?.(e, context);
  let next = 0;
  function begin(command: string) {
    const toolCallId = `call-${++next}`;
    const input = { command };
    call('tool_execution_start', { toolName: 'bash', args: input, toolCallId });
    call('tool_call', { toolName: 'bash', input, toolCallId });
    return {
      id: toolCallId, command: input.command,
      update: (text: string) => call('tool_execution_update', { toolCallId, partialResult: { content: [{ type: 'text', text }] } }),
      end: (text: string, isError = false) => call('tool_execution_end', { toolCallId, isError, result: { content: [{ type: 'text', text }] } }),
    };
  }
  return { cwd, call, begin, progress: f, text: () => { const p = f(); return p && formatProgress(p); } };
}

test('the injected reporter rejected behind a successful shell suffix is a failed run and is not offered again', () => fixture(f => {
  const bin = join(f.cwd, 'bin');
  mkdirSync(bin);
  writeFileSync(join(f.cwd, 'version'), '3.19.0');
  writeFileSync(join(bin, 'flutter'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const input = './bin/flutter test 2>&1 | tail -3';
  const first = f.begin(input);
  assert.match(first.command, /test --file-reporter json:.*\.jsonl 2>&1 \| tail -3$/);
  first.update('Could not find an option named "file-reporter".\n');
  first.end('Usage: flutter test [arguments]\n'); // Diagnostic clipped out of the final tail.
  assert.match(f.text()!, /^flutter test ✗ failed · /);
  const second = f.begin(input);
  assert.equal(second.command, input);
  second.end('');
  assert.match(f.text()!, /^flutter test finished · /);
}));

test('opaque successful shell calls end neutrally, but real tool errors are still shown', () => fixture(f => {
  f.begin('dart test | tail -3').end('Nothing parseable.');
  assert.equal(f.progress()?.finished?.ok, undefined);
  assert.match(f.text()!, /^dart test finished · /);
  f.begin('dart test').end('A runner error.', true);
  assert.equal(f.progress()?.finished?.ok, false);
  assert.match(f.text()!, /^dart test ✗ failed · /);
  f.begin('dart test').end('00:00 +0: loading example_test.dart\n');
  assert.match(f.text()!, /^dart test finished · /);
  const query = f.begin('dart test --help');
  assert.equal(f.progress(), undefined);
  query.end('Usage: dart test');
  assert.equal(f.progress(), undefined);
}));

test('failed, truncated and interrupted test runs never replace a complete estimate', () => fixture(f => {
  const command = 'cargo test 2>&1 || true';
  const ok = (n: number) => `running ${n} tests\ntest result: ok. ${n} passed; 0 failed; 0 ignored;\n`;
  const use = (n: number) => {
    const run = f.begin(command);
    assert.equal(f.progress()?.total, n);
    assert.equal(f.progress()?.totalIsEstimate, true);
    return run;
  };
  f.begin(command).end(ok(12));
  use(12).end('test result: FAILED. 1 passed; 1 failed; 0 ignored;\n');
  use(12).end(ok(8) + 'error: could not compile the test target\n');
  use(12).end(ok(6) + 'running 7 tests\ntest alpha ... ok\n');
  const clipped = use(12);
  f.call('tool_execution_end', { toolCallId: clipped.id, result: {
    content: [{ type: 'text', text: ok(10) }], details: { truncation: { truncated: true, totalLines: 50, outputLines: 3 } },
  } });
  assert.equal(clipped.command, command);
  use(12).end(ok(18), true);
  use(12).end(ok(16));
  use(16).end(ok(16));
}));
