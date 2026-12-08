// The owner side of native runs: one watcher per lead or main session, active only while that team has
// live runs. When a run ends, its result goes into the session that leads the team at that moment and
// counts as delivered only once the entry is in the session. Size limits keep the messages under what
// pi-subagents sent (design 5.17): result ≤ 2,700 characters.
// A run whose tool shows no output for a while is not reported here: such notices cost the lead a turn
// over its whole context, and the lead nearly always chose to wait. member_status, the panel and the
// board show it from the run status instead.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import { fenceAgentText } from '../../fence.ts';
import { exists, mkdir, readText, writeJson } from '../../registry.ts';
import { endRun, overdue, timeoutNote } from './terminate.ts';
import { currentStatus, finalStates, isLiveState, readDelivery, readSpec, runFile, runIds, runsDir, type Delivery, type RunSpec, type RunStatus } from './store.ts';

export const RESULT_TYPE = 'pi-team-run-result';
export const REANNOUNCE_TYPE = 'pi-team-run-reannounce';
export const RESULT_TEXT_MAX = 2500;
const POLL_MS = 3000;

const oneLine = (text: string, max: number) => { const t = text.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
/**
 * The text a lead receives when a run ends. The member's answer is another agent's text, so it sits in a
 * fence under the data notice, and it is the only thing that does: the header line, the run id and the
 * result path are ours. The fence carries a fresh random id the member could not have written into its answer.
 */
export function resultMessage(spec: Pick<RunSpec, 'team' | 'runId' | 'role' | 'label'>, status: Pick<RunStatus, 'state' | 'error'>, text: string) {
  const path = runFile(spec.team, spec.runId, 'result.md');
  const body = text.trim() || '(The member gave no final answer.)';
  const cut = body.length > RESULT_TEXT_MAX;
  const head = `Member ${spec.role} ${status.state}: ${oneLine(spec.label, 80)}`;
  const meta = `Run ${spec.runId} · ${status.state}${status.error ? ` · ${oneLine(status.error, 60)}` : ''} · ${cut ? 'full result' : 'result'}: ${path}`;
  const fenced = fenceAgentText('result', `${spec.runId}-${randomBytes(8).toString('hex')}`, `member ${spec.role}`, cut ? body.slice(0, RESULT_TEXT_MAX) : body);
  return `${head}\n\n${fenced}${cut ? '\n[cut]' : ''}\n\n${meta}`;
}

export interface Owner {
  /** The team whose runs this session delivers; undefined while it leads none (main mode off). */
  team(): string | undefined;
  /** True while this session is the team's registered lead (or main session); only it delivers. */
  isOwner(): boolean;
  /** The session the team's registration names now; a result queued to another session is sent again. */
  ownerSession(): string | undefined;
}
type Waiter = { runIds?: Set<string>; resolve: () => void };
type Entry = { type: string; id?: string; customType?: string; details?: unknown; message?: { role?: string } };

export function runDelivery(pi: ExtensionAPI, owner: Owner) {
  let ctxRef: ExtensionContext | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  let watched: string | undefined;
  let poll: NodeJS.Timeout | undefined;
  const waiters = new Set<Waiter>();
  // Foreground runs this session is waiting on: their tool call returns the result, so no message is sent.
  const foreground = new Set<string>();
  const sessionId = () => ctxRef?.sessionManager.getSessionId();
  const entered = () => new Set((ctxRef?.sessionManager.getEntries() as Entry[] | undefined ?? []).flatMap(e =>
    e.type === 'custom_message' && e.customType === RESULT_TYPE ? [(e.details as { runId?: string } | undefined)?.runId] : []));
  const writeDelivery = (spec: RunSpec, change: Partial<Delivery>) => {
    const old = readDelivery(spec.team, spec.runId);
    writeJson(runFile(spec.team, spec.runId, 'delivery.json'), { v: 1, at: Date.now(), ...old, ...change }, false);
  };
  const watching = () => !!poll;
  const startWatching = (team: string) => {
    if (watched !== team) stopWatching();
    if (watching() || !ctxRef) return;
    watched = team;
    mkdir(runsDir(team));
    try { watcher = watch(runsDir(team), { persistent: false, recursive: true }, () => scan()); watcher.on('error', () => watcher?.close()); }
    catch { /* the poll still finds every change */ }
    poll = setInterval(() => scan(), POLL_MS); poll.unref();
  };
  const stopWatching = () => { watcher?.close(); watcher = undefined; clearInterval(poll); poll = undefined; watched = undefined; };

  /** Delivers what is due and reports whether anything still needs watching. */
  const scan = () => {
    const team = owner.team();
    if (!ctxRef || !team) { stopWatching(); return; }
    const mine = owner.isOwner();
    const inSession = entered();
    let pending = false;
    for (const runId of runIds(team)) {
      // Most runs of a long team are long delivered; read one small file for them.
      const delivery = readDelivery(team, runId);
      if (delivery?.state === 'delivered' || delivery?.state === 'inline') continue;
      const spec = readSpec(team, runId);
      const status = spec && currentStatus(team, runId);
      if (!spec || !status) continue;
      if (isLiveState(status.state)) {
        pending = true;
        // The member enforces its own limit; this is for one whose event loop is stuck. Only the owner acts.
        if (mine && overdue(spec, status)) void endRun(team, runId, { state: 'timed_out', error: timeoutNote(spec) }).catch(() => {});
        continue;
      }
      if (!finalStates.has(status.state) || foreground.has(runId)) continue;
      if (delivery?.state === 'queued' && delivery.sessionId === sessionId()) {
        if (inSession.has(runId)) writeDelivery(spec, { state: 'delivered' });
        else pending = true;
        continue;
      }
      // Queued to a session that no longer leads the team, or not queued yet.
      if (delivery?.state === 'queued' && delivery.sessionId === owner.ownerSession()) { pending = true; continue; }
      if (!mine) { pending = true; continue; }
      const text = readText(runFile(team, runId, 'result.md')) ?? '';
      pi.sendMessage({ customType: RESULT_TYPE, content: resultMessage(spec, status, text), display: true, details: { runId, state: status.state, role: spec.role } },
        { deliverAs: 'followUp', triggerTurn: true });
      writeDelivery(spec, { state: 'queued', sessionId: sessionId() });
      pending = true;
    }
    for (const waiter of waiters) {
      const done = waiter.runIds
        ? [...waiter.runIds].every(id => !isLiveState(currentStatus(team, id)?.state))
        : !runIds(team).some(id => isLiveState(currentStatus(team, id)?.state));
      if (done) { waiters.delete(waiter); waiter.resolve(); }
    }
    if (pending || waiters.size) startWatching(team); else stopWatching();
  };

  const start = (ctx: ExtensionContext) => { ctxRef = ctx; const team = owner.team(); if (team && exists(runsDir(team))) scan(); };
  pi.on('session_start', (_e, ctx) => start(ctx));
  pi.on('session_shutdown', () => { stopWatching(); for (const w of waiters) w.resolve(); waiters.clear(); ctxRef = undefined; });
  pi.on('turn_end', () => { if (watching()) scan(); });
  // A result compacted away before the lead answered after it is named again, one line each, without a new turn.
  pi.on('session_compact', (event, ctx) => {
    const branch = ctx.sessionManager.getBranch() as Entry[];
    const kept = branch.findIndex(e => e.id === event.compactionEntry.firstKeptEntryId);
    const cut = kept < 0 ? branch.length : kept;
    const lines: string[] = [];
    branch.slice(0, cut).forEach((e, i) => {
      if (e.type !== 'custom_message' || e.customType !== RESULT_TYPE) return;
      const answered = branch.slice(i + 1).some(x => x.type === 'message' && x.message?.role === 'assistant');
      if (answered) return;
      const d = e.details as { runId?: string; role?: string; state?: string } | undefined;
      const team = owner.team();
      if (d?.runId && team) lines.push(`- ${d.role ?? 'member'} ${d.runId} (${d.state ?? 'ended'}): ${runFile(team, d.runId, 'result.md')}`);
    });
    if (lines.length) pi.sendMessage({ customType: REANNOUNCE_TYPE, content: `Results compacted before you acted on them:\n${lines.join('\n')}`, display: true },
      { deliverAs: 'steer', triggerTurn: false });
  });

  return {
    /** Called after a launch so the watcher runs even when nothing else is pending. */
    kick() { scan(); },
    /** For a backend loaded after session_start (main mode): adopt the running session. */
    start,
    /** Resolves when the given runs (or every live run of the team) end, or after `ms`. */
    wait(ids: string[] | undefined, ms: number, signal?: AbortSignal) {
      return new Promise<'ended' | 'timeout' | 'cancelled'>(resolve => {
        let settled = false;
        const finish = (how: 'ended' | 'timeout' | 'cancelled') => { if (settled) return; settled = true; clearTimeout(timer); waiters.delete(waiter); signal?.removeEventListener('abort', abort); resolve(how); };
        const waiter: Waiter = { runIds: ids && new Set(ids), resolve: () => finish('ended') };
        const abort = () => finish('cancelled');
        const timer = setTimeout(() => finish('timeout'), ms);
        signal?.addEventListener('abort', abort, { once: true });
        waiters.add(waiter);
        scan();
      });
    },
    /** A foreground run: its tool call returns the result, unless the call ends first (then `release`). */
    hold(runId: string) { foreground.add(runId); },
    release(runId: string) { foreground.delete(runId); scan(); },
    /** Marks a foreground run's result as returned by its tool call. */
    inline(spec: RunSpec) { foreground.delete(spec.runId); writeDelivery(spec, { state: 'inline', sessionId: sessionId() }); },
    blockers() {
      let activeRuns = 0, undeliveredResults = 0;
      const team = owner.team();
      for (const runId of team ? runIds(team) : []) {
        const d = readDelivery(team!, runId)?.state;
        if (d === 'delivered' || d === 'inline') continue;
        const status = currentStatus(team!, runId);
        if (isLiveState(status?.state)) activeRuns++;
        else if (status && finalStates.has(status.state)) undeliveredResults++;
      }
      return { activeRuns, undeliveredResults };
    },
  };
}
export type RunDelivery = ReturnType<typeof runDelivery>;
