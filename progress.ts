import { stripVTControlCharacters } from 'node:util';
import { maskSecrets } from './step.ts';

export interface TestProgress {
  runner: TestRunner;
  /** Completed tests, including failures and skips. */
  done: number;
  failed: number;
  skipped?: number;
  total?: number;
  totalIsEstimate?: boolean;
  filesDone?: number;
  filesTotal?: number;
  /** Distinguish a run with no usable counts from a confirmed zero-test result. */
  countKnown?: boolean;
  lastFailure?: string;
  startedAt: number;
  updatedAt: number;
  finished?: { ok?: boolean; durationMs: number };
}

export const PROGRESS_TICK_MS = 2_000;
export const RESULT_MS = 15_000;
export const visibleProgress = (p: TestProgress | undefined, now = Date.now()) => p && (!p.finished || now - p.updatedAt < RESULT_MS) ? p : undefined;

export function failureLabel(name: string) {
  const safe = maskSecrets(stripVTControlCharacters(name)).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...safe];
  return chars.length > 50 ? `${chars.slice(0, 49).join('').trimEnd()}…` : safe;
}
function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const clock = `${Math.floor(seconds / 60) % 60}:${String(seconds % 60).padStart(2, '0')}`;
  return seconds < 3600 ? clock : `${Math.floor(seconds / 3600)}:${clock.padStart(5, '0')}`;
}
const percent = (done: number, total: number) => Math.min(100, Math.floor(100 * done / total));
export function formatProgress(p: TestProgress, now = Date.now()) {
  const last = p.failed && p.lastFailure ? `: ${failureLabel(p.lastFailure)}` : '';
  const time = elapsed(p.finished?.durationMs ?? now - p.startedAt);
  if (p.finished) {
    const skip = p.skipped ? ` · ${p.skipped} skipped` : '';
    const known = p.countKnown || p.done > 0;
    if (p.finished.ok === false) return `${p.runner} ✗ ${p.failed ? `${p.failed} failed of ${p.done}${last}` : 'failed'}${skip} · ${time}`;
    if (p.finished.ok && known) return `${p.runner} ✓ ${Math.max(0, p.done - p.failed - (p.skipped ?? 0))} passed${skip} · ${time}`;
    return `${p.runner} finished · ${time}`;
  }
  const noHistoryCounts = p.total === undefined;
  const amount = p.total && p.total > 0 ? `${p.done}/${p.totalIsEstimate ? '~' : ''}${p.total} (${percent(p.done, p.total)}%)`
    : noHistoryCounts && p.filesTotal && p.filesTotal > 0 ? `${p.filesDone ?? 0}/${p.filesTotal} files (${percent(p.filesDone ?? 0, p.filesTotal)}%)`
    : p.countKnown || p.done ? `${p.done} done` : p.filesDone ? `${p.filesDone} ${p.filesDone === 1 ? 'file' : 'files'} done` : 'running';
  return `${p.runner} ${amount}${amount === 'running' ? '' : ` · ${p.failed} failed${last}`} · ${time}`;
}

export type Counts = Pick<TestProgress, 'done' | 'failed' | 'skipped' | 'total' | 'lastFailure' | 'filesDone' | 'filesTotal' | 'countKnown'> & {
  verdict?: boolean;
  /** An authoritative final test count, not just the last observed progress line. */
  completeCount?: boolean;
};
export const emptyCounts = (): Counts => ({ done: 0, failed: 0 });
export function progressAt(runner: TestRunner, counts: Counts, startedAt: number, updatedAt: number, estimate?: number): TestProgress {
  const { verdict: _verdict, completeCount: _completeCount, ...fields } = counts;
  if (fields.total === undefined && estimate !== undefined && estimate > 0) return { runner, ...fields, total: estimate, totalIsEstimate: true, startedAt, updatedAt };
  return { runner, ...fields, startedAt, updatedAt };
}

type Outcome = 'pass' | 'skip' | 'fail' | 'hidden';
interface Test { name: string; suite?: number; loader: boolean; outcome?: Outcome }

// Dart test uses newline-delimited JSON. The same suite ID refers to the loader and the tests it
// discovers. A suite has no completion event; file progress therefore counts completed loads.
export class DartReporter {
  private counts = emptyCounts();
  private tests = new Map<number, Test>();
  private files = new Set<number>();
  private hasCounts = false;
  private ended = false;

  current(): Counts | undefined { return this.hasCounts ? { ...this.counts } : undefined; }

  line(line: string) {
    if (this.ended) return;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'allSuites' && typeof event.count === 'number' && Number.isSafeInteger(event.count) && event.count >= 0) {
      this.counts.filesTotal = event.count;
      this.hasCounts = true;
    } else if (event.type === 'testStart' && event.test && typeof event.test === 'object') {
      const { id, name, suiteID, groupIDs } = event.test as Record<string, unknown>;
      if (typeof id !== 'number' || typeof name !== 'string') return;
      this.tests.set(id, { name: failureLabel(name), suite: typeof suiteID === 'number' ? suiteID : undefined,
        loader: name.startsWith('loading ') && Array.isArray(groupIDs) && groupIDs.length === 0 });
    } else if (event.type === 'testDone' && ['success', 'failure', 'error'].includes(String(event.result))) {
      const test = this.test(event.testID);
      if (!test || test.outcome) return;
      // A failed load is not hidden and is reported by Dart as a failed test.
      if (test.loader && test.suite !== undefined) {
        this.files.add(test.suite);
        this.counts.filesDone = this.files.size;
        this.hasCounts = true;
      }
      if (event.hidden === true) test.outcome = 'hidden';
      else this.add(test, event.result !== 'success' ? 'fail' : event.skipped === true ? 'skip' : 'pass');
    } else if (event.type === 'error') {
      const test = this.test(event.testID);
      if (!test) return;
      // The protocol can report an error after testDone without sending testDone again.
      if (test.outcome === 'pass' || test.outcome === 'skip' || test.outcome === 'hidden') this.add(test, 'fail');
    } else if (event.type === 'done' && (event.success === null || typeof event.success === 'boolean')) {
      this.ended = true;
      this.hasCounts = true;
      this.counts.countKnown = true;
      this.counts.verdict = event.success === true;
      // False can include a suite that failed to load; null indicates interruption.
      this.counts.completeCount = this.counts.verdict && [...this.tests.values()].every(test => test.outcome !== undefined);
    }
  }

  private test(id: unknown): Test | undefined {
    if (typeof id !== 'number') return;
    let test = this.tests.get(id);
    if (!test) { test = { name: '', loader: false }; this.tests.set(id, test); }
    return test;
  }

  private add(test: Test, result: Exclude<Outcome, 'hidden'>) {
    this.hasCounts = true;
    this.counts.countKnown = true;
    if (!test.outcome || test.outcome === 'hidden') this.counts.done++;
    if (test.outcome === 'skip') this.counts.skipped = (this.counts.skipped ?? 0) - 1;
    if (result === 'skip') this.counts.skipped = (this.counts.skipped ?? 0) + 1;
    if (result === 'fail') {
      this.counts.failed++;
      if (test.name) this.counts.lastFailure = test.name;
    }
    test.outcome = result;
  }
}

// The incomplete last output line can change between snapshots. Parsers that understand it return
// a preview without committing counts; they will ingest that line once, when it is complete.
type Parser = (current: Counts, line: string) => void;
type Preview = (current: Counts, line: string) => Counts;
type RunnerParser = { line: Parser; preview?: Preview };

function dartStatus(c: Counts, line: string) {
  const match = /^\s*\d+:\d+(?::\d+)?\s+\+(\d+)(?:\s*~(\d+))?(?:\s*-(\d+))?(?:\s|:|$)(.*)/.exec(line);
  if (!match) return;
  const pass = Number(match[1]), skip = Number(match[2] ?? 0), fail = Number(match[3] ?? 0);
  const label = match[4].replace(/^:\s*/, '').trim();
  if (pass + skip + fail < c.done) return;
  const failure = /^(.*?)\s*\[E\]/.exec(label)?.[1];
  if (fail && failure) c.lastFailure = failureLabel(failure);
  c.done = pass + skip + fail;
  c.failed = fail;
  c.skipped = skip;
  c.countKnown = true;
  if (/^(?:All tests passed|Some tests failed)!/.test(label)) {
    c.verdict = fail === 0 && label.startsWith('All tests passed');
    c.completeCount = c.verdict;
  }
}

function pytestLine(c: Counts, line: string) {
  const collect = /\bcollected\s+(\d+)\s+items?\b/.exec(line);
  if (collect) {
    const selected = /\/\s*(\d+)\s+selected\b/.exec(line);
    c.total = selected ? Number(selected[1]) : Number(collect[1]);
    return;
  }
  const shortFailure = /^(?:FAILED|ERROR)\s+(\S+)(?:\s+-|$)/.exec(line);
  if (shortFailure) { c.lastFailure = failureLabel(shortFailure[1]); return; }
  const verbose = /^(\S.*?::.*?)\s+(PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)(?=\s|$)/.exec(line);
  const marks = /^\S.*?\.py\s+([.FsxXE]+)(?=\s|$)/.exec(line) ?? /^\s*([.FsxXE]+)(?:\s+\[\s*\d+%\]|\s*$)/.exec(line);
  const summary = /^(?:=+\s*)?(.*?)\s+in\s+[\d.]+s(?:\s+\([^)]*\))?(?:\s*=+)?\s*$/.exec(line);
  if (verbose) {
    c.done++;
    c.countKnown = true;
    if (['FAILED', 'ERROR'].includes(verbose[2])) { c.failed++; c.lastFailure = failureLabel(verbose[1]); }
    if (['SKIPPED', 'XFAIL'].includes(verbose[2])) c.skipped = (c.skipped ?? 0) + 1;
  } else if (marks) {
    c.done += marks[1].length;
    c.countKnown = true;
    c.failed += (marks[1].match(/[FE]/g) ?? []).length;
    c.skipped = (c.skipped ?? 0) + (marks[1].match(/[sx]/g) ?? []).length;
  } else if (summary) {
    const nums = [...summary[1].matchAll(/\b(\d+)\s+(passed|failed|skipped|errors?|xfailed|xpassed)\b/g)];
    if (!nums.length && !/\bno tests ran\b/.test(summary[1])) return;
    const sum = (type: RegExp) => nums.reduce((n, [, count, label]) => n + (type.test(label) ? Number(count) : 0), 0);
    c.done = sum(/./);
    // A teardown ERROR can occur after its test has already been counted as passed/failed.
    if (c.total !== undefined && c.total > 0) c.done = Math.min(c.done, c.total);
    c.failed = sum(/^(?:failed|errors?)$/);
    c.skipped = sum(/^(?:skipped|xfailed)$/);
    c.countKnown = true;
    c.verdict = c.failed === 0 && c.done > 0;
    c.completeCount = c.total === undefined ? c.verdict : c.total === c.done;
  }
}

function cargoParser(): RunnerParser {
  let baseDone = 0, baseFailed = 0, baseSkipped = 0, inBinary = false;
  const beginBinary = (c: Counts) => {
    baseDone = c.done; baseFailed = c.failed; baseSkipped = c.skipped ?? 0;
    inBinary = true;
    c.completeCount = false;
    if (c.verdict !== false) c.verdict = undefined;
  };
  return { line(c, line) {
    if (/^\s*running \d+ tests?\s*$/.test(line)) { beginBinary(c); return; }
    const test = /^test (.+?)\s+\.\.\.\s+(ok|FAILED|ignored)(?:\s|,|$)/.exec(line);
    const summary = /^test result: (ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;/.exec(line);
    if (test) {
      // A clipped tail can start after the harness's `running ...` banner.
      if (!inBinary) beginBinary(c);
      c.done++;
      c.countKnown = true;
      if (test[2] === 'FAILED') { c.failed++; c.lastFailure = failureLabel(test[1]); }
      if (test[2] === 'ignored') c.skipped = (c.skipped ?? 0) + 1;
    } else if (summary) {
      if (!inBinary) beginBinary(c);
      const pass = Number(summary[2]), fail = Number(summary[3]), skip = Number(summary[4]);
      c.done = baseDone + pass + fail + skip;
      c.failed = baseFailed + fail;
      c.skipped = baseSkipped + skip;
      c.countKnown = true;
      c.verdict = c.verdict !== false && summary[1] === 'ok';
      c.completeCount = c.verdict; // Cargo may stop before running later binaries after a failure.
      inBinary = false;
    } else if (/^error(?:\[[A-Z0-9]+\])?:/.test(line)) {
      c.verdict = false; c.completeCount = false;
    } else if (/^\s+[^\s].*--- FAILED$/.test(line)) c.lastFailure = failureLabel(line.replace(/--- FAILED$/, ''));
  } };
}

function jestLine(c: Counts, line: string) {
  const fileStatus = /^\s*(PASS|FAIL)\s+\S/.exec(line);
  if (fileStatus) {
    c.filesDone = (c.filesDone ?? 0) + 1;
    if (fileStatus[1] === 'FAIL') c.verdict = false;
  }
  const file = /^Test Suites:.*?\b(\d+)(?: of (\d+))? total\b/.exec(line);
  const test = /^Tests:\s+(.*?)\b(\d+) total\b/.exec(line);
  const failure = /^\s*●\s+(.+?)\s*$/.exec(line);
  if (file) {
    c.filesDone = Number(file[1]);
    c.filesTotal = Number(file[2] ?? file[1]);
    if (/\b[1-9]\d* failed\b/.test(line)) c.verdict = false;
  }
  if (failure) {
    if (/^(?:Test suite failed to run|Validation|Configuration)/.test(failure[1])) c.completeCount = false;
    else c.lastFailure = failureLabel(failure[1]);
  }
  if (!test) return;
  c.done = Number(test[2]);
  c.failed = Number(/(\d+) failed/.exec(test[1])?.[1] ?? 0);
  c.skipped = Number(/(\d+) skipped/.exec(test[1])?.[1] ?? 0) + Number(/(\d+) todo/.exec(test[1])?.[1] ?? 0);
  c.countKnown = true;
  c.verdict = c.failed === 0 && c.verdict !== false;
  c.completeCount = c.completeCount !== false && (c.filesTotal === undefined ? c.verdict : c.filesDone === c.filesTotal);
}

function vitestLine(c: Counts, line: string) {
  const file = /^\s*[✓❯×]\s+.+?\s+\((\d+) tests?\b([^)]*)\)/.exec(line);
  const failure = /^\s*(?:FAIL|×)\s+(?!\S+\s+\(\d+ tests?\b)(.+?)\s*$/.exec(line);
  if (file) {
    c.filesDone = (c.filesDone ?? 0) + 1;
    c.done += Number(file[1]);
    c.failed += Number(/(\d+) failed/.exec(file[2])?.[1] ?? 0);
    c.skipped = (c.skipped ?? 0) + Number(/(\d+) skipped/.exec(file[2])?.[1] ?? 0);
    c.countKnown = true;
  }
  if (failure) c.lastFailure = failureLabel(failure[1]);
  const summary = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/.exec(line);
  if (summary) {
    c.done = Number(summary[2]);
    c.failed = Number(/(\d+) failed/.exec(summary[1])?.[1] ?? 0);
    c.skipped = Number(/(\d+) skipped/.exec(summary[1])?.[1] ?? 0) + Number(/(\d+) todo/.exec(summary[1])?.[1] ?? 0);
    c.countKnown = true;
    c.verdict = c.failed === 0;
    c.completeCount = c.verdict;
  }
}

function gradleParser(): RunnerParser {
  let taskDone = 0, taskFailed = 0, taskSkipped = 0;
  let done = 0, failed = 0, skipped = 0;
  const apply = (c: Counts) => {
    c.done = done + taskDone; c.failed = failed + taskFailed; c.skipped = skipped + taskSkipped; c.countKnown = true;
  };
  const nextTask = () => { done += taskDone; failed += taskFailed; skipped += taskSkipped; taskDone = taskFailed = taskSkipped = 0; };
  return { line(c, line) {
    if (/^> Task \S/.test(line)) { nextTask(); return; }
    const test = /^\S.*? > .+\s+(PASSED|FAILED|SKIPPED)\s*$/.exec(line);
    const summary = /^\s*(\d+) tests? completed(?:,\s*(\d+) failed)?(?:,\s*(\d+) skipped)?\s*$/.exec(line);
    if (test) {
      taskDone++;
      if (test[1] === 'FAILED') { taskFailed++; c.lastFailure = failureLabel(line.replace(/\s+FAILED\s*$/, '')); }
      if (test[1] === 'SKIPPED') taskSkipped++;
      apply(c);
    } else if (summary) {
      taskDone = Number(summary[1]); taskFailed = Number(summary[2] ?? 0); taskSkipped = Number(summary[3] ?? 0);
      apply(c);
    } else if (/^BUILD (?:SUCCESSFUL|FAILED)\b/.test(line)) c.verdict = /^BUILD SUCCESSFUL/.test(line);
    // A successful default Gradle console usually emits no test counts. Do not guess a total.
  } };
}

function xcodeLine(c: Counts, line: string) {
  const xc = /^Test [Cc]ase '(.+?)' (passed|failed|skipped)(?:\s|\.)/.exec(line);
  const swift = /^[✔✘↷]\s+Test\s+(.+?)\s+(passed|failed|skipped)\b/.exec(line);
  const row = xc ?? swift;
  if (row) {
    c.done++;
    c.countKnown = true;
    if (row[2] === 'failed') { c.failed++; c.lastFailure = failureLabel(row[1]); }
    if (row[2] === 'skipped') c.skipped = (c.skipped ?? 0) + 1;
  } else if (/^\*\* TEST (?:SUCCEEDED|FAILED) \*\*/.test(line)) {
    c.verdict = line.includes('SUCCEEDED');
    c.completeCount = c.verdict && c.countKnown;
  }
}

const previewLine = (line: Parser): Preview => (c, text) => { const copy = { ...c }; line(copy, text); return copy; };
function dartConsole(): RunnerParser {
  const reporter = new DartReporter();
  let jsonCounts = false;
  return {
    line(c, line) {
      if (line.trimStart().startsWith('{')) {
        reporter.line(line);
        const counts = reporter.current();
        if (counts) { jsonCounts = true; Object.assign(c, counts); }
      } else if (!jsonCounts) dartStatus(c, line);
    },
    preview: (c, text) => jsonCounts ? c : previewLine(dartStatus)(c, text),
  };
}
interface Runner { matches: (program: string, args: string[]) => boolean; parser: () => RunnerParser }
const runners = {
  'flutter test': { matches: (p, [cmd]) => p === 'flutter' && cmd === 'test', parser: dartConsole },
  'dart test': { matches: (p, [cmd]) => p === 'dart' && cmd === 'test', parser: dartConsole },
  pytest: {
    matches: (p, args) => p === 'pytest' || (/^python(?:[23](?:\.\d+)?)?$/.test(p) && args[0] === '-m' && args[1] === 'pytest'),
    parser: () => ({ line: pytestLine, preview: previewLine(pytestLine) }),
  },
  'cargo test': { matches: (p, [cmd, sub]) => p === 'cargo' && (cmd?.startsWith('+') ? sub : cmd) === 'test', parser: cargoParser },
  jest: { matches: p => p === 'jest', parser: () => ({ line: jestLine }) },
  vitest: { matches: p => p === 'vitest', parser: () => ({ line: vitestLine }) },
  'Gradle test': { matches: (p, args) => ['gradle', 'gradlew'].includes(p) && args.some(v => /^(?:[\w.:-]*:)?test$/.test(v)), parser: gradleParser },
  'xcodebuild test': { matches: (p, args) => p === 'xcodebuild' && args.includes('test'), parser: () => ({ line: xcodeLine }) },
} satisfies Record<string, Runner>;
export type TestRunner = keyof typeof runners;
const runnerNames = Object.keys(runners) as TestRunner[];
export function detectTestRunner(program: string | undefined, args: string[]) {
  if (program) return runnerNames.find(name => runners[name].matches(program, args));
}

export interface OutputSnapshot {
  text: string;
  truncation?: { totalLines: number; outputLines: number; lastLinePartial?: boolean };
}
export class OutputProgress {
  private counts = emptyCounts();
  private parser: RunnerParser;
  private nextLine = 0;
  private pending = '';
  private pendingOffset = 0;
  private lostLines = false;
  private readonly runner: TestRunner;
  constructor(runner: TestRunner) { this.runner = runner; this.parser = runners[runner].parser(); }

  update({ text, truncation }: OutputSnapshot) {
    if (!text) return;
    // Absolute line numbers distinguish repeated equal test output in adjacent windows. Pi can
    // omit a trailing newline when clipping; the last line waits for the next update or finish.
    const offset = Math.max(0, (truncation?.totalLines ?? 0) - (truncation?.outputLines ?? 0));
    const lines = text.split('\n');
    const pending = lines.pop()!;
    if (offset > this.nextLine || truncation?.lastLinePartial) this.lostLines = true;
    for (let i = Math.max(0, this.nextLine - offset); i < lines.length; i++) {
      this.consume(lines[i]);
      this.nextLine = offset + i + 1;
    }
    this.pendingOffset = offset + lines.length;
    // With byte clipping Pi can return a suffix of one overlong line, not a complete record.
    this.pending = truncation?.lastLinePartial ? '' : pending;
  }

  private consume(line: string) {
    // Compact Dart output rewrites a line with CR. Normal line-oriented reporters just see one row.
    for (const record of stripVTControlCharacters(line).split('\r')) if (record) this.parser.line(this.counts, record);
  }

  current(): Counts {
    if (this.pendingOffset < this.nextLine || !this.parser.preview || !this.pending) return { ...this.counts };
    let result = this.counts;
    for (const record of stripVTControlCharacters(this.pending).split('\r')) if (record) result = this.parser.preview(result, record);
    return { ...result };
  }

  finish(fallback?: OutputSnapshot): Counts {
    if (fallback && this.lostLines && !fallback.truncation) return new OutputProgress(this.runner).finish(fallback);
    if (fallback) this.update(fallback);
    if (this.pending && this.pendingOffset >= this.nextLine) this.consume(this.pending);
    this.pending = '';
    // If the tail jumped beyond what we saw, incremental runners may have missed whole suites.
    return { ...this.counts, ...(this.lostLines ? { completeCount: false } : {}) };
  }
}
