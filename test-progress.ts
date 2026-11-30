import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { findTestCommand, reporterInsertion, rewriteReporterCommand } from './progress-command.ts';
import { testHistory, testHistoryKey } from './progress-history.ts';
import { DartReporterFile } from './progress-reporter.ts';
import { OutputProgress, PROGRESS_TICK_MS, RESULT_MS, progressAt, visibleProgress, type OutputSnapshot, type TestProgress, type TestRunner } from './progress.ts';
import { repoRoot } from './registry.ts';

interface Running {
  command: string;
  runner: TestRunner;
  startedAt: number;
  key: string;
  estimate?: number;
  output: OutputProgress;
  reporter?: DartReporterFile;
  snapshot: TestProgress;
}

function outputSnapshot(value: unknown, final = false): OutputSnapshot | undefined {
  if (!value || typeof value !== 'object') return;
  const result = value as { content?: { type: string; text?: string }[]; details?: { truncation?: OutputSnapshot['truncation'] & { outputBytes?: number } }; structuredContent?: { output?: string; truncated?: boolean } };
  // The final bash result may include Pi's own truncation or exit-code notice. Prefer real output.
  if (final && typeof result.structuredContent?.output === 'string' && !result.structuredContent.truncated) return { text: result.structuredContent.output };
  if (!Array.isArray(result.content)) return;
  let text = result.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  const truncation = result.details?.truncation;
  if (final && truncation?.outputBytes !== undefined) text = Buffer.from(text).subarray(0, truncation.outputBytes).toString();
  return { text, truncation };
}

// One tracker handles the row and above-editor widget, whether or not this session has an active
// team. Each call has its own parsers, even when Pi executes sibling bash calls concurrently.
export function trackTestProgress(pi: ExtensionAPI, changed: (event: 'start' | 'end' | 'timer') => void) {
  const active = new Map<string, Running>();
  const history = testHistory();
  let recent: TestProgress | undefined;
  let timer: NodeJS.Timeout | undefined;
  let expires: NodeJS.Timeout | undefined;

  const snapshot = (run: Running, now: number) => progressAt(run.runner, run.reporter?.poll() ?? run.output.current(), run.startedAt, now, run.estimate);
  const current = () => [...active.values()].at(-1)?.snapshot ?? visibleProgress(recent);
  const dropResult = () => { recent = undefined; clearTimeout(expires); expires = undefined; };
  const tick = () => {
    const now = Date.now();
    for (const run of active.values()) run.snapshot = snapshot(run, now);
    changed('timer');
  };
  const syncTimer = () => {
    if (active.size && !timer) timer = setInterval(tick, PROGRESS_TICK_MS).unref();
    else if (!active.size && timer) { clearInterval(timer); timer = undefined; }
  };
  const create = (command: string, cwd: string, startedAt: number): Running | undefined => {
    const test = findTestCommand(command, cwd);
    if (!test) return;
    const key = testHistoryKey(repoRoot(test.cwd) ?? test.cwd, command);
    const estimate = history.lookup(key);
    const output = new OutputProgress(test.runner);
    return { command, runner: test.runner, startedAt, key, estimate, output,
      snapshot: progressAt(test.runner, output.current(), startedAt, startedAt, estimate) };
  };

  pi.on('tool_execution_start', (e, ctx) => {
    const hadResult = !!recent;
    dropResult();
    const run = e.toolName === 'bash' && typeof e.args?.command === 'string' ? create(e.args.command, ctx.cwd, Date.now()) : undefined;
    if (run) active.set(e.toolCallId, run);
    if (run || hadResult) changed('start');
    syncTimer();
  });
  pi.on('tool_call', (e, ctx) => {
    if (e.toolName !== 'bash' || typeof e.input.command !== 'string') return;
    const command = e.input.command;
    let run = active.get(e.toolCallId);
    if (run?.command !== command) {
      const startedAt = run?.startedAt ?? Date.now();
      const wasTracked = active.delete(e.toolCallId);
      run = create(command, ctx.cwd, startedAt);
      if (run) active.set(e.toolCallId, run);
      if (run || wasTracked) changed('timer');
      syncTimer();
    }
    if (!run || (run.runner !== 'dart test' && run.runner !== 'flutter test') || reporterInsertion(command) === undefined) return;
    try {
      run.reporter = new DartReporterFile();
      const rewritten = rewriteReporterCommand(command, run.reporter.path);
      if (rewritten) e.input.command = rewritten;
    } catch { /* Fall back to the runner's regular console output. */ }
  });
  pi.on('tool_execution_update', e => {
    const run = active.get(e.toolCallId);
    if (!run) return;
    const partial = outputSnapshot(e.partialResult);
    if (partial) run.output.update(partial);
  });
  pi.on('tool_execution_end', e => {
    const run = active.get(e.toolCallId);
    if (!run) return;
    active.delete(e.toolCallId);
    dropResult();
    const now = Date.now();
    let counts;
    try { counts = run.reporter?.poll(true) ?? run.output.finish(outputSnapshot(e.result, true)); }
    finally { run.reporter?.dispose(); }
    // The reporter can see a failure that was hidden by a pipe's exit code. Don't rewrite pipefail
    // or otherwise change the original shell command's exit semantics to obtain a status.
    const ok = !e.isError && counts.verdict !== false;
    if (counts.completeCount && (ok || counts.verdict === false)) history.record(run.key, counts.done);
    recent = { ...progressAt(run.runner, counts, run.startedAt, now, run.estimate),
      finished: { ok, durationMs: e.durationMs ?? now - run.startedAt } };
    expires = setTimeout(() => { dropResult(); changed('timer'); }, RESULT_MS).unref();
    changed('end');
    syncTimer();
  });
  pi.on('session_shutdown', () => {
    for (const run of active.values()) run.reporter?.dispose();
    active.clear();
    syncTimer();
    dropResult();
  });
  return current;
}
