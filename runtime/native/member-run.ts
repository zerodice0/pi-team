// The member side of a native run, loaded into the child by the pi-team member extension when
// PI_TEAM_RUN_DIR is set. It reports to the run folder (status.json, result.md), applies control
// files, and keeps the run's limits: a notice for a tool silent for 10 minutes, a 5-minute limit on
// fast built-in tools, and an optional deadline with one checkpoint steer before it. Notices go to
// status.json only; the lead's session turns them into messages.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { processIdentity, readJson, writeAtomic, writeJson } from '../../registry.ts';
import { RUN_DIR_ENV } from '../config.ts';
import { takeControls } from './control.ts';
import { liveSnapshot } from './live.ts';
import type { RunSpec, RunState, RunStatus } from './store.ts';

export const STALL_MS = 10 * 60_000;
export const FAST_TOOL_MS = 5 * 60_000;
export const FAST_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls', 'edit', 'write']);
/** Time spent here waiting for mail is not work, so it does not count toward a deadline. */
const WAIT_TOOLS: ReadonlySet<string> = new Set(['team_wait']);
export const CHECKPOINT = 'Your time limit is close. Finish the current step, save your changes and notes, and report what is done and what is left.';
const TICK_MS = 15_000;
/** Heads steer and follow-up text, which arrives as a user message: it is the lead's instruction, not the user's words. */
const LEAD_INSTRUCTION = '[Team lead instruction]';
/** The same for text the user typed in the member view: it is the user's own instruction. */
const USER_INSTRUCTION = '[User instruction]';
export const instructionText = (text: string, from?: 'user') => `${from === 'user' ? USER_INSTRUCTION : LEAD_INSTRUCTION}\n${text}`;
export const checkpointLeadMs = (timeoutMs: number) => Math.min(5 * 60_000, timeoutMs / 2);

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number }
type Entry = { type: string; timestamp?: string; message?: { role?: string; content?: unknown; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } }; stopReason?: string; errorMessage?: string } };

export function assistantText(entries: readonly Entry[]) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i].message;
    if (entries[i].type !== 'message' || m?.role !== 'assistant') continue;
    const content = Array.isArray(m.content) ? m.content as { type?: string; text?: string }[] : [];
    const text = content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').trim();
    return { text, stopReason: m.stopReason, error: m.errorMessage };
  }
  return { text: '', stopReason: undefined, error: undefined };
}
export function usageSince(entries: readonly Entry[], since: number): Usage {
  const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
  for (const e of entries) {
    const u = e.message?.role === 'assistant' ? e.message.usage : undefined;
    if (e.type !== 'message' || !u || (e.timestamp && Date.parse(e.timestamp) < since)) continue;
    total.input += u.input ?? 0; total.output += u.output ?? 0; total.cacheRead += u.cacheRead ?? 0; total.cacheWrite += u.cacheWrite ?? 0;
    total.cost += u.cost?.total ?? 0; total.turns++;
  }
  return total;
}

interface OpenCall { tool: string; startedAt: number; lastOutput: number; flagged?: boolean }
export function memberRun(pi: ExtensionAPI, dir = process.env[RUN_DIR_ENV], clock = { now: () => Date.now() }) {
  if (!dir) return;
  const spec = readJson<RunSpec>(join(dir, 'spec.json'));
  if (!spec) throw new Error(`The member run folder ${dir} has no spec.json.`);
  const statusPath = join(dir, 'status.json');
  const startedAt = clock.now();
  let status: RunStatus = { v: 1, state: 'running', pid: process.pid, at: startedAt, startedAt };
  let ending: { state: RunState; error?: string } | undefined;
  let ctxRef: ExtensionContext | undefined;
  const open = new Map<string, OpenCall>();
  const live = liveSnapshot(dir);
  let waited = 0;
  let checkpointed = false;
  let lastStep = 0;
  const write = (change: Partial<RunStatus>) => {
    status = { ...status, ...change, at: clock.now() };
    writeJson(statusPath, status, false);
  };
  // Written to the status so the owner session can apply the time limit the same way if this process stops answering.
  const waitingSince = () => { const since = [...open.values()].filter(c => WAIT_TOOLS.has(c.tool)).map(c => c.startedAt); return since.length ? since : undefined; };
  const end = (state: RunState, error?: string) => {
    if (!ending) ending = { state, error };
    ctxRef?.abort();
  };
  const applyControls = () => {
    for (const control of takeControls(join(dir, 'control'))) {
      if (control.type === 'steer' || control.type === 'follow_up') pi.sendUserMessage(instructionText(control.message, control.from), { deliverAs: control.type === 'steer' ? 'steer' : 'followUp' });
      else if (control.type === 'interrupt') end('paused');
      else { end('stopped'); ctxRef?.shutdown(); }
    }
  };
  const tick = () => {
    const now = clock.now();
    for (const [id, call] of open) {
      if (FAST_TOOLS.has(call.tool) && now - call.startedAt >= FAST_TOOL_MS) {
        end('timed_out', `${call.tool} ran for more than ${FAST_TOOL_MS / 60_000} minutes.`);
        return;
      }
      if (!call.flagged && !WAIT_TOOLS.has(call.tool) && now - call.lastOutput >= STALL_MS) {
        call.flagged = true;
        write({ attention: { tool: call.tool, since: call.lastOutput, callId: id } });
      }
    }
    if (spec.timeoutMs) {
      const waiting = [...open.values()].filter(c => WAIT_TOOLS.has(c.tool)).reduce((sum, c) => sum + now - c.startedAt, 0);
      const worked = now - startedAt - waited - waiting;
      const lead = checkpointLeadMs(spec.timeoutMs);
      if (!checkpointed && worked >= spec.timeoutMs - lead) {
        checkpointed = true;
        pi.sendUserMessage(CHECKPOINT, { deliverAs: 'steer' });
      }
      if (worked >= spec.timeoutMs) end('timed_out', `The run reached its ${Math.round(spec.timeoutMs / 60_000)}-minute limit.`);
    }
  };
  let watcher: ReturnType<typeof watch> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  pi.on('session_start', (_e, ctx) => {
    ctxRef = ctx;
    // The launcher recorded the start time of this pid as well; keep it when `ps` fails here under load.
    const launched = readJson<RunStatus>(statusPath);
    const identity = processIdentity(process.pid) ?? (launched?.pid === process.pid ? launched.identity : undefined);
    write({ state: 'running', pid: process.pid, identity, startedAt, sessionFile: ctx.sessionManager.getSessionFile() });
    try { watcher = watch(join(dir, 'control'), { persistent: false }, applyControls); } catch { /* the poll below still applies commands */ }
    poll = setInterval(applyControls, 1000); poll.unref();
    timer = setInterval(tick, TICK_MS); timer.unref();
    applyControls();
  });
  pi.on('message_update', e => live.message(e.message as Record<string, unknown>));
  pi.on('message_end', () => live.messageEnd());
  pi.on('tool_execution_start', e => {
    const now = clock.now();
    live.toolStart(e.toolCallId, e.toolName, e.args);
    open.set(e.toolCallId, { tool: e.toolName, startedAt: now, lastOutput: now });
    const newStep = now - lastStep >= 5000;
    if (newStep) lastStep = now;
    if (newStep || WAIT_TOOLS.has(e.toolName)) write({ ...(newStep ? { step: e.toolName } : {}), ...(WAIT_TOOLS.has(e.toolName) ? { waitingSince: waitingSince() } : {}) });
  });
  pi.on('tool_execution_update', e => { const call = open.get(e.toolCallId); if (call) call.lastOutput = clock.now(); live.toolUpdate(e.toolCallId, e.partialResult); });
  pi.on('tool_execution_end', e => {
    live.toolEnd(e.toolCallId);
    const call = open.get(e.toolCallId);
    open.delete(e.toolCallId);
    if (call && WAIT_TOOLS.has(call.tool)) { waited += clock.now() - call.startedAt; write({ waitedMs: waited, waitingSince: waitingSince() }); }
    if (call?.flagged && status.attention?.callId === e.toolCallId) write({ attention: undefined });
  });
  pi.on('agent_settled', (event, ctx) => {
    const entries = ctx.sessionManager.getBranch() as Entry[];
    const last = assistantText(entries);
    writeAtomic(join(dir, 'result.md'), last.text ? `${last.text}\n` : '');
    const state: RunState = ending?.state ?? (event.aborted ? 'paused' : last.stopReason === 'error' ? 'failed' : 'done');
    const error = ending?.error ?? (state === 'failed' ? last.error ?? 'The model request failed.' : undefined);
    write({ state, endedAt: clock.now(), attention: undefined, step: undefined, usage: usageSince(entries, startedAt),
      sessionFile: ctx.sessionManager.getSessionFile(), maxRssKB: process.resourceUsage().maxRSS, ...(error ? { error } : {}) });
  });
  pi.on('session_shutdown', () => {
    watcher?.close(); clearInterval(timer); clearInterval(poll); live.close();
    // Killed or shut down before the run settled: record it, so the owner does not wait for it.
    if (status.state === 'running') write({ state: ending?.state ?? 'stopped', endedAt: clock.now(), maxRssKB: process.resourceUsage().maxRSS, ...(ending?.error ? { error: ending.error } : {}) });
  });
  return { tick, applyControls };
}
