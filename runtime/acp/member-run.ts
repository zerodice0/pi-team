// The agy host translates the bridge's events and the run folder. The bridge owns the agent session
// and queue; the host never uses the Pi model or Pi's turn APIs for an ACP run.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { appendFileSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { briefWithCriteria } from '../../brief-report.ts';
import { fenceResultText } from '../../fence.ts';
import { processIdentity, readJson, readText, writeAtomic, writeJson } from '../../registry.ts';
import { maskSecrets } from '../../step.ts';
import { takeControls } from '../native/control.ts';
import { liveSnapshot, LIVE_TEXT_MAX } from '../native/live.ts';
import { CHECKPOINT, checkpointLeadMs, instructionText, STALL_MS } from '../native/member-run.ts';
import { isRunId, type RunSpec, type RunState, type RunStatus } from '../native/store.ts';
import { ACP_RUN_CONTROL, ACP_RUN_START, ACP_RUN_UPDATE, type AcpControlAction, type AcpRunControl, type AcpRunStart, type AcpRunUpdate } from './contract.ts';

type ToolUpdate = Extract<AcpRunUpdate, { type: 'tool' }>;
type EndUpdate = Extract<AcpRunUpdate, { type: 'end' }>;
type Ending = { state: 'paused' | 'timed_out' | 'stopped'; error?: string };
type Outcome = { state: Exclude<RunState, 'starting' | 'running' | 'lost'>; error?: string };
type Options = { now?: () => number; beforeStart?: (spec: RunSpec) => void; onState?: (state: 'working' | 'done' | 'failed' | 'stopped') => void };
interface OpenCall { tool: string; wait: boolean; startedAt: number; lastOutput: number; output?: string; phase: ToolUpdate['status'] }

function outcome(update: EndUpdate, ending?: Ending): Outcome {
  const { stopReason, cancelledBy, error } = update;
  switch (stopReason) {
    case 'cancelled': return ending?.state === 'timed_out' ? ending :
      { state: cancelledBy === 'stop' ? 'stopped' : cancelledBy === 'interrupt' ? 'paused' : ending?.state ?? 'paused' };
    case 'refusal':
    case 'error': return { state: 'failed', error: error || `agy ended with ${stopReason}.` };
    case 'max_tokens':
    case 'max_turn_requests': return { state: 'done', error: error ? `${stopReason}: ${error}` : stopReason };
    case 'end_turn': return { state: 'done' };
  }
}

function modelSelection({ model, effort }: NonNullable<RunSpec['acp']>): Pick<AcpRunStart, 'model' | 'effort'> {
  const suffix = model?.match(/-(low|medium|high|xhigh)$/);
  if (model && suffix) {
    const implied = suffix[1] as AcpRunStart['effort'];
    if (effort && effort !== implied) throw new Error(`The agy model's effort suffix (${implied}) conflicts with configured effort (${effort}).`);
    if (!suffix.index) throw new Error('The agy model has an effort suffix but no model ID.');
    model = model.slice(0, suffix.index);
    effort = implied;
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export function memberRun(pi: ExtensionAPI, dir: string, { now = Date.now, beforeStart, onState }: Options = {}) {
  const spec = readJson<RunSpec>(join(dir, 'spec.json'));
  if (!spec || spec.runtime !== 'acp:agy') throw new Error(`The run folder ${dir} has no ACP member spec.`);
  const { runId, timeoutMs } = spec;
  const statusPath = join(dir, 'status.json');
  const controlPath = join(dir, 'control');
  const live = liveSnapshot(dir, { now });
  const open = new Map<string, OpenCall>();
  const mailControls = new Map<string, string>();
  let status: RunStatus = { v: 1, state: 'starting', at: now() };
  let ctx: ExtensionContext | undefined;
  let accepted = false;
  let finished = false;
  let ending: Ending | undefined;
  let waitedMs = 0;
  let checkpointed = false;
  let controlNumber = 0;
  let watcher: ReturnType<typeof watch> | undefined;
  let tickTimer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  let text = '', thought = '';
  const write = (change: Partial<RunStatus>) => {
    status = { ...status, ...change, at: now() };
    writeJson(statusPath, status, false);
  };
  const waitingSince = () => [...open.values()].filter(c => c.wait).map(c => c.startedAt);
  const openWaitMs = (at: number) => waitingSince().reduce((sum, since) => sum + Math.max(0, at - since), 0);
  const cleanup = () => {
    watcher?.close(); clearInterval(tickTimer); clearInterval(poll); unsubscribe?.();
    mailControls.clear();
    live.close();
  };
  const finish = (final: Outcome, result: string, agentSessionId?: string) => {
    if (finished) return;
    finished = true;
    cleanup();
    const endedAt = now();
    const error = final.error && maskSecrets(final.error);
    if (final.state === 'failed' && error && !result.includes(error)) result = result ? `${result.trimEnd()}\n\n${error}` : error;
    writeAtomic(join(dir, 'result.md'), result && !result.endsWith('\n') ? `${result}\n` : result);
    write({ ...final, error, endedAt, attention: undefined, step: undefined,
      waitedMs: waitedMs + openWaitMs(endedAt), waitingSince: undefined, maxRssKB: process.resourceUsage().maxRSS,
      agentSessionId: agentSessionId ?? status.agentSessionId });
    open.clear();
    onState?.(final.state === 'done' || final.state === 'failed' ? final.state : 'stopped');
  };
  const finishAndShutdown = (final: Outcome, result = '', id?: string) => {
    finish(final, result, id);
    // Let the event dispatch and any mailbox ledger write finish before the host tears down its listeners.
    queueMicrotask(() => ctx?.shutdown());
  };
  const logControl = (entry: { at: number; controlId: string; action: string; outcome: 'dropped' | 'rejected'; reason?: string }) => {
    // Keep the ID to identify discarded mail without writing the control's text a second time.
    appendFileSync(join(dir, 'control-events.jsonl'), JSON.stringify({ ...entry, reason: entry.reason && maskSecrets(entry.reason) }) + '\n', { mode: 0o600 });
  };
  const send = (action: AcpControlAction, text?: string, mailId?: string) => {
    if (!accepted || finished) return false;
    const request: AcpRunControl = { version: 1, runId, controlId: mailId ? `mail-${mailId}` : `${runId}-${++controlNumber}`,
      action, ...(text === undefined ? {} : { text }) };
    // A bridge can emit an update synchronously, before it fills the reply.
    if (mailId) mailControls.set(request.controlId, mailId);
    pi.events.emit(ACP_RUN_CONTROL, request);
    const reply = request.reply;
    if (reply && 'queued' in reply && reply.queued) return true;
    mailControls.delete(request.controlId);
    const reason = !reply ? 'No bridge reply.' : 'error' in reply ? reply.error : 'The bridge did not queue the control.';
    logControl({ at: now(), controlId: request.controlId, action, outcome: 'rejected', reason });
    return false;
  };
  const cancel = (action: 'interrupt' | 'stop', how: Ending) => {
    if (ending) return;
    ending = how; // The bridge may answer with cancelled before emit() returns.
    if (!send(action) && !finished) {
      if (how.state === 'timed_out') finishAndShutdown(how, text);
      else ending = undefined;
    }
  };
  const applyControls = () => {
    if (!accepted || finished || ending) return;
    for (const control of takeControls(controlPath)) {
      if (finished || ending) break;
      switch (control.type) {
        case 'steer':
        case 'follow_up': send(control.type === 'steer' ? 'steer' : 'followUp', instructionText(control.message, control.from)); break;
        case 'interrupt': cancel('interrupt', { state: 'paused' }); break;
        case 'stop': cancel('stop', { state: 'stopped' }); break;
      }
    }
  };
  const tick = () => {
    if (!accepted || finished || ending) return;
    const at = now();
    if (!status.attention) {
      for (const [callId, call] of open) if (!call.wait && at - call.lastOutput >= STALL_MS) {
        write({ attention: { tool: call.tool, since: call.lastOutput, callId } }); break;
      }
    }
    if (!timeoutMs) return;
    const worked = at - (status.startedAt ?? at) - waitedMs - openWaitMs(at);
    if (worked >= timeoutMs) cancel('interrupt', { state: 'timed_out', error: `The run reached its ${Math.round(timeoutMs / 60_000)}-minute limit.` });
    else if (!checkpointed && worked >= timeoutMs - checkpointLeadMs(timeoutMs)) {
      checkpointed = true;
      send('steer', CHECKPOINT);
    }
  };
  const showMessage = (at: number) => live.message({ role: 'assistant', provider: 'acp-agy', model: spec.acp?.model, timestamp: at,
    content: [...(thought ? [{ type: 'thinking', thinking: thought }] : []), ...(text ? [{ type: 'text', text }] : [])] });
  const append = (tail: string, chunk: string) => {
    const next = tail + chunk;
    return next.length > LIVE_TEXT_MAX ? `…${next.slice(1 - LIVE_TEXT_MAX)}` : next;
  };
  const showTool = (update: ToolUpdate) => {
    const { callId, source, piTool, title, locations, output, status: phase } = update;
    const call = open.get(callId);
    const at = now();
    if (phase === 'completed' || phase === 'failed') {
      if (!call) return;
      open.delete(callId); live.toolEnd(callId);
      const change: Partial<RunStatus> = { step: [...open.values()].at(-1)?.tool };
      if (call.wait) {
        waitedMs += Math.max(0, at - call.startedAt);
        const waiting = waitingSince();
        Object.assign(change, { waitedMs, waitingSince: waiting.length ? waiting : undefined });
      }
      if (status.attention?.callId === callId) change.attention = undefined;
      write(change);
      return;
    }
    if (!call) {
      const tool = maskSecrets(source === 'gateway' && piTool ? piTool : title);
      const wait = source === 'gateway' && piTool === 'team_wait';
      open.set(callId, { tool, wait, startedAt: at, lastOutput: at, phase, output });
      live.toolStart(callId, tool, locations?.[0] ? { path: locations[0] } : {});
      write({ step: tool, ...(wait ? { waitingSince: waitingSince() } : {}) });
    } else if (call.phase !== phase || (output !== undefined && call.output !== output)) {
      call.phase = phase;
      call.lastOutput = at;
      if (output !== undefined) call.output = output;
      if (status.attention?.callId === callId) write({ attention: undefined });
    }
    if (output !== undefined) live.toolUpdate(callId, { content: [{ type: 'text', text: output }] });
  };
  const handle = (event: AcpRunUpdate) => {
    if (finished) return;
    switch (event.type) {
      case 'session': write({ agentSessionId: event.agentSessionId, mcpServer: event.mcpServer, opened: event.opened }); break;
      case 'message':
        if (event.final) { text = thought = ''; live.messageEnd(); }
        else { text = append(text, event.text); showMessage(event.at); }
        break;
      case 'thought': thought = append(thought, event.text); showMessage(event.at); break;
      case 'tool': showTool(event); break;
      case 'usage': {
        const { input, output, cacheRead, cacheWrite } = event.total;
        write({ usage: { input, output, cacheRead, cacheWrite, cost: 0, turns: event.responses } });
        break;
      }
      case 'quota': write({ quota: { remainingFraction: event.remainingFraction, resetAt: event.resetAt, at: event.at } }); break;
      case 'control': {
        const mailId = mailControls.get(event.controlId);
        if (event.outcome !== 'deferred') mailControls.delete(event.controlId);
        if (event.outcome === 'dropped') {
          if (mailId && !status.droppedMailIds?.includes(mailId)) write({ droppedMailIds: [...status.droppedMailIds ?? [], mailId] });
          logControl({ at: event.at, controlId: event.controlId, action: event.action, outcome: 'dropped', reason: event.reason });
        }
        break;
      }
      case 'end': finishAndShutdown(outcome(event, ending), event.result, event.agentSessionId); break;
      // All non-terminal bridge phases are live to pi-team. The bridge records permission and question details.
      case 'state':
      case 'permission':
      case 'question': break;
    }
  };
  pi.on('session_start', (_e, current) => {
    if (ctx || finished) return;
    ctx = current;
    const launched = readJson<RunStatus>(statusPath);
    const identity = processIdentity(process.pid) ?? (launched?.pid === process.pid ? launched.identity : undefined);
    write({ state: 'running', pid: process.pid, identity, startedAt: now(), sessionFile: ctx.sessionManager.getSessionFile() });
    onState?.('working');
    let mcpServer: string;
    const pending: AcpRunUpdate[] = [];
    try {
      beforeStart?.(spec);
      let prompt = readText(join(dir, 'brief.md'));
      const systemPromptAppend = readText(join(dir, 'system.md'));
      if (prompt === undefined || !spec.acp) throw new Error('The ACP run has no brief or ACP settings.');
      const selection = modelSelection(spec.acp);
      let resume: AcpRunStart['resume'];
      if (spec.resumedFrom) {
        if (!isRunId(spec.resumedFrom)) throw new Error('Invalid previous run ID for ACP resume.');
        const previousLogDir = join(dirname(dir), spec.resumedFrom);
        const agentSessionId = readJson<RunStatus>(join(previousLogDir, 'status.json'))?.agentSessionId;
        if (agentSessionId) resume = { agentSessionId, previousLogDir };
        else {
          const previousResult = readText(join(previousLogDir, 'result.md'))?.trimEnd();
          // A new session has none of the earlier conversation, so this run's own saved criteria go with the task, as in a first run.
          const criteria = spec.criteriaRoot ? readText(join(dir, 'criteria.md')) : undefined;
          if (criteria) prompt = briefWithCriteria(prompt, criteria);
          if (previousResult) prompt = `Previous run result (for context only):\n${fenceResultText(runId, previousResult)}\n\nCurrent task:\n${prompt}`;
          write({ resumeFallback: { reason: 'missing_agent_session_id', previousResultIncluded: !!previousResult } });
        }
      }
      const request: AcpRunStart = { version: 1, runId, agent: 'agy', cwd: spec.cwd, prompt, systemPromptAppend, ...selection,
        policy: { readOnly: false, exposeTools: spec.acp.exposeTools }, logDir: dir, ...(resume ? { resume } : {}) };
      unsubscribe = pi.events.on(ACP_RUN_UPDATE, data => {
        if (!data || typeof data !== 'object') return;
        const event = data as AcpRunUpdate;
        if (event.version !== 1 || event.runId !== runId) return;
        if (accepted) handle(event); else pending.push(event);
      });
      pi.events.emit(ACP_RUN_START, request);
      const reply = request.reply;
      if (!reply) throw new Error('No reply from pi-acp-bridge; is the bridge loaded in the member host?');
      if ('error' in reply) throw new Error(`pi-acp-bridge rejected run.start: ${reply.error}`);
      mcpServer = reply.mcpServer;
    } catch (error) {
      finishAndShutdown({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    accepted = true;
    write({ mcpServer });
    for (const event of pending) handle(event);
    pending.length = 0;
    if (finished) return;
    try {
      watcher = watch(controlPath, { persistent: false }, applyControls);
      watcher.on('error', () => watcher?.close());
    } catch { /* The poll still applies commands. */ }
    poll = setInterval(applyControls, 1000).unref();
    tickTimer = setInterval(tick, 15_000).unref();
    applyControls();
  });
  pi.on('session_shutdown', () => {
    if (ctx && !finished) finish(ending ?? { state: 'stopped' }, text);
  });
  return { tick, applyControls, deliverMail: (text: string, mailId: string) => !ending && send('steer', text, mailId) };
}
