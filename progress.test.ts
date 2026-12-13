import './test-isolation.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DartReporterFile, sweepStaleReporters } from './progress-reporter.ts';
import { DartReporter, emptyCounts, formatProgress, OutputProgress, progressAt, RESULT_MS, visibleProgress, type Counts } from './progress.ts';

const progressCases = [
  ['pytest', [
    '============================= test session starts ==============================\ncollected 3 items\n\ntest_negative.py .',
    'sF                                                     [100%]\n\n=================================== FAILURES ===================================\n',
    '=========================== short test summary info ============================\nFAILED test_negative.py::test_failure - assert False\n==================== 1 failed, 1 passed, 1 skipped in 0.02s ====================\n',
  ], { done: 3, failed: 1, skipped: 1, total: 3, verdict: false, lastFailure: 'test_negative.py::test_failure' }],
  ['cargo test', [
    'running 3 tests\ntest case_00 ... ok\ntest case_',
    '01 ... ignored, experimental\ntest case_02 ... FAILED\n',
    'test result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s\n',
  ], { done: 3, failed: 1, skipped: 1, verdict: false, lastFailure: 'case_02' }],
  ['jest', [
    'FAIL ./checking.jest.test.js\n  ● fa', 'il\n\n    expect(received).toBe(expected) // Object.is equality\n',
    'Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 skipped, 1 passed, 3 total\n',
  ], { done: 3, failed: 1, skipped: 1, filesTotal: 1, verdict: false, lastFailure: 'fail' }],
  ['vitest', [
    ' RUN  v5.1.2 /tmp/project\n\n ❯ progress.test.mjs ', '(3 tests | 1 failed | 1 skipped) 5ms\n   × fail 3ms\n',
    ' FAIL  progress.test.mjs > fail\n Test Files  1 failed (1)\n      Tests  1 failed | 1 passed | 1 skipped (3)\n',
  ], { done: 3, failed: 1, skipped: 1, verdict: false, lastFailure: 'progress.test.mjs > fail' }],
  ['Gradle test', [
    '> Task :app:test\n\nExampleTest > shouldW', 'ork PASSED\nExampleTest > shouldBeIgnored SKIPPED\n',
    'ExampleTest > shouldFail FAILED\n\n3 tests completed, 1 failed, 1 skipped\n> Task :app:test FAILED\nBUILD FAILED in 2s\n',
  ], { done: 3, failed: 1, skipped: 1, verdict: false, lastFailure: 'ExampleTest > shouldFail' }],
  ['xcodebuild test', [
    "Test Suite 'ExampleTests' started\nTest Case '-[ExampleTests testOk]' started.\n",
    "Test Case '-[ExampleTests testOk]' passed (0.001 seconds).\n✘ Test shouldFail() failed after 0.001 seconds with 1 issue.\n",
    "Test Case '-[ExampleTests testSkip]' skipped (0.001 seconds).\n** TEST FAILED **\n",
  ], { done: 3, failed: 1, skipped: 1, verdict: false, lastFailure: 'shouldFail()' }],
  ...(['flutter test', 'dart test'] as const).map(r => [r, [
    '\r00:00 +0: loading test/example_test.dart\r00:01 +1: should work',
    '\r00:01 +1 ~1 -1: should fail [E]\n  Expected: true\n',
    '00:01 +1 ~1 -1: Some tests failed!\n',
  ], { done: 3, failed: 1, skipped: 1, verdict: false, lastFailure: 'should fail' }] as const),
] as const;

for (const [runner, chunks, expected] of progressCases) {
  test(`${runner} parses chunked, overlapping console snapshots`, () => {
    const parser = new OutputProgress(runner);
    let text = '';
    for (const chunk of chunks) {
      text += chunk;
      parser.update({ text });
      parser.update({ text }); // Pi may deliver an identical final update.
    }
    const c = parser.finish({ text });
    for (const [k, value] of Object.entries(expected)) assert.equal(c[k as keyof typeof c], value, k);
  });
}

test('pytest previews a growing progress line without double counting, and accepts tail-only summaries', () => {
  const p = new OutputProgress('pytest');
  p.update({ text: 'collected 10 items / 6 deselected / 4 selected\n\ntest_example.py ..' });
  assert.equal(p.current().done, 2);
  assert.equal(p.current().total, 4);
  p.update({ text: 'collected 10 items / 6 deselected / 4 selected\n\ntest_example.py ...' });
  assert.equal(p.current().done, 3);
  p.update({ text: 'collected 10 items / 6 deselected / 4 selected\n\ntest_example.py .... [100%]\n' });
  assert.equal(p.finish().done, 4);
  const piped = new OutputProgress('pytest');
  assert.equal(formatProgress(progressAt('pytest', piped.current(), 0, 0), 2000), 'pytest running · 0:02');
  const c = piped.finish({ text: 'test_example.py .... [100%]\n\n============================== 4 passed in 3.20s ===============================\n' });
  assert.equal(c.done, 4);
  assert.equal(c.completeCount, true);
});

test('Cargo uses snapshot line positions rather than deduplicating equal text', () => {
  const p = new OutputProgress('cargo test');
  p.update({ text: 'running 2 tests\ntest repeated ... ok\nnoise\n' });
  assert.equal(p.current().done, 1);
  const tail = (text: string, totalLines: number, outputLines: number) => ({ text, truncation: { totalLines, outputLines } });
  p.update(tail('test repeated ... ok\nnoise\ntest repeated ... ok', 4, 3));
  p.update(tail('noise\ntest repeated ... ok\nextra', 5, 3));
  assert.equal(p.current().done, 2);
  p.update(tail('test repeated ... ok\nextra\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured', 6, 3));
  assert.equal(p.current().done, 2);
  const final = p.finish(tail('extra\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured', 6, 2));
  assert.equal(final.done, 2);
  assert.equal(final.completeCount, true);
});

test('Cargo reconciles a tail starting inside a binary without counting its visible cases twice', () => {
  const p = new OutputProgress('cargo test');
  const text = 'test last ... ok\ntest result: ok. 6 passed; 0 failed; 0 ignored;';
  assert.equal(p.finish({ text, truncation: { totalLines: 25, outputLines: 2 } }).done, 6);
});

test('do not trust a byte-clipped line or record incomplete history after a tail gap', () => {
  const p = new OutputProgress('cargo test');
  p.update({ text: 'test only_a_suffix ... ok', truncation: { totalLines: 2, outputLines: 1, lastLinePartial: true } });
  assert.equal(p.current().done, 0);
  p.update({ text: 'running 1 test\ntest left ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored;', truncation: { totalLines: 8, outputLines: 3 } });
  const finish = p.finish();
  assert.equal(finish.done, 1);
  assert.equal(finish.completeCount, false);
  const complete = ['running 1 test\ntest first ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored;', 'running 1 test\ntest left ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored;'].join('\n');
  const recovered = p.finish({ text: complete });
  assert.equal(recovered.done, 2);
  assert.equal(recovered.completeCount, true);
});

test('Dart counts completed file loads, skipped tests and errors without counting hidden loaders', () => {
  const reporter = new DartReporter();
  const events = [
    { type: 'start', protocolVersion: '0.1.1', runnerVersion: '1.31.1', pid: 1234, time: 0 },
    { type: 'allSuites', count: 2, time: 5 },
    { type: 'suite', suite: { id: 0, platform: 'vm', path: 'test/a_test.dart' }, time: 11 },
    { type: 'testStart', test: { id: 1, name: 'loading test/a_test.dart', suiteID: 0, groupIDs: [], metadata: { skip: false } }, time: 12 },
    { type: 'testDone', testID: 1, result: 'success', skipped: false, hidden: true, time: 100 },
    { type: 'testStart', test: { id: 3, name: 'skip', suiteID: 0, groupIDs: [2], metadata: { skip: true } }, time: 101 },
    { type: 'testDone', testID: 3, result: 'success', skipped: true, hidden: false, time: 102 },
    { type: 'testStart', test: { id: 4, name: 'guard token=hide-this', suiteID: 0, groupIDs: [2], metadata: { skip: false } }, time: 103 },
    { type: 'testDone', testID: 4, result: 'success', skipped: false, hidden: false, time: 104 },
    { type: 'error', testID: 4, error: 'late error', stackTrace: '', isFailure: false, time: 106 },
    { type: 'done', success: false, time: 110 },
  ];
  const send = (from: number, until?: number) => events.slice(from, until).forEach(e => reporter.line(JSON.stringify(e)));
  send(0, 5);
  assert.equal(formatProgress(progressAt('flutter test', reporter.current()!, 0, 0), 2123), 'flutter test 1/2 files (50%) · 0 failed · 0:02');
  send(5);
  assert.deepEqual(reporter.current(), { done: 2, failed: 1, skipped: 1, filesTotal: 2, filesDone: 1, countKnown: true,
    lastFailure: 'guard token=***', verdict: false, completeCount: false });
});

test('Dart console JSON ignores errors from a passing retry and does not count interrupted runs as complete', () => {
  const p = new OutputProgress('dart test');
  const prefix = [
    { type: 'testStart', test: { id: 1, name: 'flaky test' } },
    { type: 'error', testID: 1, error: 'first attempt', isFailure: true },
    { type: 'testDone', testID: 1, result: 'success', skipped: false, hidden: false, retried: true },
  ].map(e => JSON.stringify(e)).join('\n') + '\n';
  p.update({ text: prefix });
  assert.equal(p.current().done, 1);
  assert.equal(p.current().failed, 0);
  const c = p.finish({ text: prefix + '{"type":"done","success":null}\n' });
  assert.equal(c.verdict, false);
  assert.equal(c.completeCount, false);
});

test('Dart reporter file polls by byte offset, handles split Unicode and JSON records, and cleans up', () => {
  const reporter = new DartReporterFile();
  const record = (event: object) => `${JSON.stringify(event)}\n`;
  try {
    assert.equal(reporter.poll(), undefined);
    appendFileSync(reporter.path, record({ type: 'allSuites', count: 1 }));
    const start = Buffer.from(record({ type: 'testStart', test: { id: 1, name: '실패한 테스트', suiteID: 0, groupIDs: [2] } }));
    const split = start.indexOf(Buffer.from('실')) + 1;
    appendFileSync(reporter.path, start.subarray(0, split));
    assert.equal(reporter.poll()?.filesTotal, 1);
    assert.equal(reporter.poll()?.done, 0);
    appendFileSync(reporter.path, start.subarray(split));
    appendFileSync(reporter.path, record({ type: 'message', testID: 1, messageType: 'print', message: 'x'.repeat(2 * 1024 * 1024) }));
    appendFileSync(reporter.path, record({ type: 'testDone', testID: 1, result: 'failure', skipped: false, hidden: false }));
    appendFileSync(reporter.path, '{"type":"done","success":false}');
    assert.equal(reporter.poll()?.done, 0); // Tick has a byte budget; the final drain may finish it.
    const end = reporter.poll(true);
    assert.equal(end?.done, 1);
    assert.equal(end?.failed, 1);
    assert.equal(end?.lastFailure, '실패한 테스트');
    assert.equal(end?.verdict, false);
  } finally { reporter.dispose(); }
  assert.equal(existsSync(reporter.path), false);
});

test('format exact, estimated, unknown, running and finished progress; mask and limit failure names', () => {
  const done = { done: 4120, failed: 0 };
  const at = (counts: Counts = done, estimate?: number) => progressAt('flutter test', counts, 0, 0, estimate);
  assert.equal(formatProgress(at({ ...done, total: 8025 }), 370000), 'flutter test 4120/8025 (51%) · 0 failed · 6:10');
  assert.equal(formatProgress(at(done, 8025), 370000), 'flutter test 4120/~8025 (51%) · 0 failed · 6:10');
  assert.equal(formatProgress(at(done), 370000), 'flutter test 4120 done · 0 failed · 6:10');
  assert.equal(formatProgress(at(emptyCounts()), 370000), 'flutter test running · 6:10');
  assert.equal(at({ done: 0, failed: 0, total: 0 }, 8025).total, 0);
  const failure = { ...at({ done: 8025, failed: 3, lastFailure: `curl token=real-secret\n\x1b[31m${'check '.repeat(12)}` }),
    finished: { ok: false, durationMs: 744000 }, updatedAt: 100 };
  assert.match(formatProgress(failure), /^flutter test ✗ 3 failed of 8025: curl token=\*\*\* [a-z ]+… · 12:24$/);
  assert.equal(visibleProgress(failure, 100 + RESULT_MS - 1), failure);
  assert.equal(visibleProgress(failure, 100 + RESULT_MS), undefined);
  assert.equal(formatProgress({ ...at({ done: 8025, failed: 0 }), finished: { ok: true, durationMs: 744000 } }), 'flutter test ✓ 8025 passed · 12:24');
});

test('reporter sweep skips active, recent, legacy and symlinked paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-progress-sweep-'));
  const now = Date.now(), old = new Date(now - 25 * 60 * 60 * 1_000);
  const make = (name: string, elapsed = true) => {
    const path = join(dir, name);
    mkdirSync(path);
    if (elapsed) utimesSync(path, old, old);
    return path;
  };
  try {
    const gone = make('pi-team-test-2147483647-old123');
    const active = make(`pi-team-test-${process.pid}-live12`);
    const newer = make('pi-team-test-2147483647-new123', false);
    const freshReport = make('pi-team-test-2147483647-report');
    writeFileSync(join(freshReport, 'report.jsonl'), '\n');
    utimesSync(freshReport, old, old);
    const legacy = make('pi-team-test-old456');
    const link = join(dir, 'pi-team-test-2147483647-link12');
    symlinkSync(legacy, link);
    sweepStaleReporters(dir, now);
    assert.equal(existsSync(gone), false);
    for (const kept of [active, newer, freshReport, legacy, link]) assert.equal(existsSync(kept), true, kept);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
