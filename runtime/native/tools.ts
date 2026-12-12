// The tools a lead or main session uses with the native runtime. Their descriptions and parameters
// together stay under 2,500 characters (the pi-subagents tools they replace take about 4,900), and every
// result is a few short lines: what the model reads here is paid on every later turn.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { clip } from '../../fence.ts';
import { memberActions, setMemberActions, type MemberActions } from '../actions.ts';
import { readText } from '../../registry.ts';
import { sendControl } from './control.ts';
import { resultMessage, type RunDelivery } from './delivery.ts';
import { endRun, killTiming } from './terminate.ts';
import { insideFolder, quotaPercent } from '../runs-view.ts';
import { launch, LaunchRefused, type LaunchRequest } from './launch.ts';
import { currentStatus, findRun, isLiveState, isRunId, listRuns, runFile, sessionsDir, type RunRecord, type RunSpec } from './store.ts';
import { createRunWorktree, discardRunWorktree, inRepository, locateWorktree, memberCwd, missingLeadItems, rebaseDefinition, recordRunWorktree, recordedWorktree, recreateRunWorktree, verifyRunWorktree, WorktreeBranchExists, worktreeBeingRemoved, worktreeLabel, worktreeRemovalError } from './worktree.ts';

export interface MemberToolDeps {
  worktrees?: boolean;
  team(): string;
  /** Everything but the task for a role (an extra skill not installed is left out and named in definition.skipped); throws a model-readable error for a role it cannot run. */
  prepare(role: string, ctx: ExtensionContext, extraSkills?: string[]): Omit<LaunchRequest, 'task' | 'label' | 'background' | 'timeoutMs' | 'ownerSession' | 'resume' | 'skills' | 'worktree'>;
  delivery: RunDelivery;
  /** Called once a member process exists (the team is working again). */
  launched?(spec: RunSpec): void;
}
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} });
const minutes = (value?: number) => value && value > 0 ? Math.round(value * 60_000) : undefined;
const ago = (at: number, now = Date.now()) => { const s = Math.max(0, Math.round((now - at) / 1000)); return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
export function statusLine(r: RunRecord, now = Date.now()) {
  const s = r.status;
  const since = isLiveState(s.state) ? s.startedAt ?? r.spec.createdAt : s.endedAt ?? s.at;
  const quiet = isLiveState(s.state) && s.attention ? ` · ${s.attention.tool} quiet ${ago(s.attention.since, now)}` : '';
  return `${r.runId} ${r.spec.role} ${s.state}${s.step && isLiveState(s.state) ? ` (${s.step})` : ''} ${ago(since, now)}${quiet} · ${clip(r.spec.label, 60)}`;
}
export function registerMemberTools(pi: ExtensionAPI, deps: MemberToolDeps) {
  const own = (run: string) => {
    const found = findRun(run.trim(), deps.team());
    if (!found) throw new Error(`No run ${run} in this team. member_status lists them.`);
    return found;
  };
  // The criteria a run stored, or undefined when it has none (an older run, or one started without criteria).
  const savedCriteria = (r: RunRecord): LaunchRequest['criteria'] => {
    const root = r.spec.criteriaRoot, saved = root && isRunId(root) ? readText(runFile(r.team, r.runId, 'criteria.md')) : undefined;
    return saved?.trim() ? { text: saved, root } : undefined;
  };
  // Checked before anything is started or created. Criteria are never inherited unasked: only a run of this team and
  // this session, named by its id, can lend them.
  const requestedCriteria = (p: { criteria?: string | null; criteriaFrom?: string | null }, ctx: ExtensionContext): LaunchRequest['criteria'] => {
    const { criteria, criteriaFrom } = p;
    if (criteria != null && criteriaFrom != null) throw new Error('Give criteria or criteriaFrom, not both.');
    if (criteria != null) {
      if (typeof criteria !== 'string' || !criteria.trim()) throw new Error('criteria must not be empty.');
      return { text: criteria };
    }
    if (criteriaFrom == null) return undefined;
    const id = typeof criteriaFrom === 'string' ? criteriaFrom.trim() : '';
    if (!id) throw new Error('criteriaFrom must be a run id.');
    const found = findRun(id, deps.team());
    if (!found || found.spec.ownerSession !== ctx.sessionManager.getSessionId())
      throw new Error(`No run ${id} of this session in this team to take criteria from. Pass criteria for new ones.`);
    const saved = savedCriteria(found);
    if (!saved) throw new Error(`Run ${found.runId} has no shared criteria. Pass criteria for new ones.`);
    return saved;
  };
  const start = (request: LaunchRequest, signal?: AbortSignal) => {
    if (request.worktree && deps.team() !== request.team) throw new Error('Main team changed before the worktree run started.');
    if (request.worktree) signal?.throwIfAborted();
    try { return launch(request); }
    catch (e) { if (e instanceof LaunchRefused) throw new Error(e.message); throw e; }
  };
  const finish = async (spec: RunSpec, signal: AbortSignal | undefined) => {
    deps.launched?.(spec);
    // The board reads these details to pair the call with its run and the result message.
    const details = { runId: spec.runId, role: spec.role, label: spec.label, ...(spec.resumedFrom ? { resumedFrom: spec.resumedFrom } : {}),
      ...(spec.worktree ? { worktree: { branch: spec.worktree.branch, path: spec.worktree.path } } : {}) };
    if (spec.background) { deps.delivery.kick(); return { ...text(`Started ${spec.role} run ${spec.runId}. Its result arrives as a message, or in member_wait if the run ends during a wait; do not poll for it.`), details }; }
    deps.delivery.hold(spec.runId);
    const how = await deps.delivery.wait([spec.runId], 7 * 24 * 3_600_000, signal);
    if (how === 'shutdown') { deps.delivery.release(spec.runId); return { ...text(`The session closed; run ${spec.runId} keeps running.`), details }; }
    if (how !== 'ended') {
      sendControl(spec.team, spec.runId, { type: 'stop' });
      deps.delivery.release(spec.runId);
      return { ...text(`Cancelled; run ${spec.runId} was asked to stop.`), details: { ...details, state: 'stopped' } };
    }
    const status = currentStatus(spec.team, spec.runId)!;
    deps.delivery.inline(spec);
    return { ...text(resultMessage(spec, status, readText(runFile(spec.team, spec.runId, 'result.md')) ?? '')), details: { ...details, state: status.state } };
  };

  const steer = (run: string, message: string, type: 'steer' | 'follow_up', from?: 'user') => {
    const r = own(run);
    if (!isLiveState(r.status.state)) throw new Error(`Run ${r.runId} is ${r.status.state}; use member_resume.`);
    sendControl(r.team, r.runId, { type, message, ...(from ? { from } : {}) });
    return `Sent to ${r.runId}.`;
  };
  const stop = (run: string, mode: 'interrupt' | 'stop' = 'interrupt') => {
    const r = own(run);
    if (!isLiveState(r.status.state)) return `Run ${r.runId} is already ${r.status.state}.`;
    sendControl(r.team, r.runId, { type: mode });
    // A member that has not ended by itself after the grace gets SIGTERM, then SIGKILL (see terminate.ts).
    // The check is of the process, not the run's state: a member that recorded `stopped` and then hung
    // while shutting down still gets the signals, and an exited one gets none.
    if (mode === 'stop') setTimeout(() => { void endRun(r.team, r.runId, { state: 'stopped' }).catch(() => {}); }, killTiming.termGraceMs).unref();
    return `${mode === 'stop' ? 'Stopping' : 'Interrupting'} ${r.runId}.`;
  };
  const resume = async (run: string, message: string, ctx: ExtensionContext, signal: AbortSignal | undefined, background: boolean, timeoutMinutes?: number) => {
    const old = own(run);
    if (isLiveState(old.status.state)) throw new Error(`Run ${old.runId} is still ${old.status.state}; use member_steer.`);
    const sessionFile = old.status.sessionFile ?? old.spec.sessionFile;
    if (!sessionFile || !insideFolder(sessionFile, sessionsDir(old.team))) throw new Error(`Run ${old.runId} has no session of this team to resume.`);
    const prepared = deps.prepare(old.spec.role, ctx, old.spec.skills);
    if (!!prepared.definition.acp !== (old.spec.runtime === 'acp:agy')) throw new Error(`Run ${run} uses a different runtime from the current role; start a new run instead.`);
    const { skipped } = prepared.definition;
    const request = { ...prepared, skills: old.spec.skills?.filter(name => !skipped.includes(name)), task: message, label: old.spec.label, background, timeoutMs: minutes(timeoutMinutes),
      ownerSession: ctx.sessionManager.getSessionId(), resume: { from: old.runId, sessionFile },
      // Only this session's own criteria carry over, so a resume cannot hand another session's criteria to criteriaFrom.
      criteria: old.spec.ownerSession === ctx.sessionManager.getSessionId() ? savedCriteria(old) : undefined };
    const w = old.spec.worktree;
    let spec: RunSpec;
    if (w) {
      const ensureNotRemoving = () => {
        if (worktreeBeingRemoved(w.path, w.createdBy)) throw new Error(worktreeRemovalError(w.path));
      };
      ensureNotRemoving();
      spec = await inRepository(w.repo, async () => {
        ensureNotRemoving();
        const { leadTop } = await locateWorktree(request.cwd);
        const recorded = recordedWorktree(w);
        const worktree = await verifyRunWorktree(recorded) ?? await recreateRunWorktree(recorded, old.runId);
        const cwd = memberCwd(worktree, relative(w.path, old.spec.cwd));
        const definition = rebaseDefinition(request.definition, leadTop, worktree.path);
        return start({ ...request, cwd, worktree, definition }, signal);
      });
    } else spec = start(request, signal);
    const result = await finish(spec, signal);
    if (skipped.length) result.content[0].text = `Not installed any more, left out: ${skipped.join(', ')}.\n${result.content[0].text}`;
    return result;
  };
  const actions: MemberActions = {
    steer: (run, message, from) => steer(run, message, 'steer', from),
    stop,
    resume: async (run, message, ctx) => (await resume(run, message, ctx, undefined, true)).content[0].text,
  };
  setMemberActions(actions);
  pi.on('session_shutdown', () => { if (memberActions() === actions) setMemberActions(undefined); });
  pi.registerTool({ name: 'member_run', label: 'Run member',
    description: 'Start a team member on a task. Returns the run id at once and delivers the result as a message later; background=false waits and returns the result. Call it several times in one turn to run members in parallel.',
    parameters: Type.Object({
      role: Type.String(), task: Type.String({ description: 'The full brief' }), label: Type.Optional(Type.String({ description: "Always: a short name for lists, in the user's language" })),
      background: Type.Optional(Type.Boolean()), timeoutMinutes: Type.Optional(Type.Number({ description: 'Only to cap a run on purpose' })),
      skills: Type.Optional(Type.Array(Type.String(), { description: 'Extra skills, added to the role defaults' })),
      criteria: Type.Optional(Type.String({ description: "This request's goal, approved scope, behavior to keep and done-when, saved once and added after task" })),
      criteriaFrom: Type.Optional(Type.String({ description: 'Run id from this session whose saved criteria to reuse unchanged; not with criteria' })),
      ...(deps.worktrees ? { worktree: Type.Optional(Type.String({ description: 'New branch name: run in its own git worktree' })) } : {}),
    }),
    async execute(_id, p, signal, _update, ctx) {
      const criteria = requestedCriteria(p, ctx);
      const prepared = deps.prepare(p.role, ctx, p.skills), unknown = prepared.definition.skipped;
      if (unknown.length) throw new Error(`Unknown skill${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. team_skills lists installed ones.`);
      const request = { ...prepared, task: p.task, label: p.label, criteria, background: p.background !== false, skills: p.skills,
        timeoutMs: minutes(p.timeoutMinutes), ownerSession: ctx.sessionManager.getSessionId() };
      const branchName = p.worktree;
      if (branchName === undefined) return finish(start(request, signal), signal);
      if (!deps.worktrees) throw new Error('Worktree runs are available only in main mode.');
      if (typeof branchName !== 'string') throw new Error('Worktree branch name must be a string.');
      const location = await locateWorktree(request.cwd);
      const { spec, missing } = await inRepository(location.mainCheckout, async () => {
        signal?.throwIfAborted();
        const attempt = await createRunWorktree(request.cwd, branchName, location).catch(e => {
          if (!(e instanceof WorktreeBranchExists)) throw e;
          const previous = listRuns(request.team).reverse().find(r => {
            const w = r.spec.worktree, session = r.status.sessionFile ?? r.spec.sessionFile;
            return w?.repo === location.mainCheckout && w.branch === branchName && !isLiveState(r.status.state)
              && session && insideFolder(session, sessionsDir(r.team));
          });
          if (previous) throw new Error(`${worktreeLabel(previous.spec.worktree!)} Use member_resume with run ${previous.runId} to continue it, or choose a new branch name.`, { cause: e });
          throw e;
        });
        const { repo, path, branch, baseCommit } = attempt;
        let spec: RunSpec;
        let missing: string | undefined;
        try {
          const cwd = memberCwd(attempt, relative(location.leadTop, realpathSync(request.cwd)));
          const definition = rebaseDefinition(request.definition, location.leadTop, path);
          missing = await missingLeadItems(location.leadTop, path).catch(() => undefined);
          spec = start({ ...request, cwd, definition, worktree: { repo, path, branch, baseCommit } }, signal);
        } catch (e) {
          try { await discardRunWorktree(attempt); }
          catch (rollback) { throw new Error(`${e instanceof Error ? e.message : e} Could not roll back ${worktreeLabel(attempt)}`, { cause: rollback }); }
          throw e;
        }
        try { recordRunWorktree(spec); }
        catch { missing = [missing, 'Could not record this worktree for /team worktrees; keep its path for manual cleanup.'].filter(Boolean).join('\n'); }
        return { spec, missing };
      });
      const result = await finish(spec, signal);
      result.content[0].text += `\n${[missing, worktreeLabel(spec.worktree!)].filter(Boolean).join('\n')}`;
      return result;
    } });
  pi.registerTool({ name: 'member_resume', label: 'Resume member',
    description: 'Continue an ended or paused run in its own session with a new message; it keeps what it read.',
    parameters: Type.Object({ run: Type.String(), message: Type.String(), background: Type.Optional(Type.Boolean()), timeoutMinutes: Type.Optional(Type.Number()) }),
    execute: (_id, p, signal, _update, ctx) => resume(p.run, p.message, ctx, signal, p.background !== false, p.timeoutMinutes) });
  pi.registerTool({ name: 'member_steer', label: 'Steer member', description: 'Add guidance to a running member.',
    parameters: Type.Object({ run: Type.String(), message: Type.String(), afterTurn: Type.Optional(Type.Boolean()) }),
    async execute(_id, p) { return text(steer(p.run, p.message, p.afterTurn ? 'follow_up' : 'steer')); } });
  pi.registerTool({ name: 'member_stop', label: 'Stop member',
    description: 'interrupt (default) ends the current turn and leaves the run resumable; stop ends the run and its processes.',
    parameters: Type.Object({ run: Type.String(), mode: Type.Optional(Type.Union([Type.Literal('interrupt'), Type.Literal('stop')])) }),
    async execute(_id, p) { return text(stop(p.run, p.mode)); } });
  pi.registerTool({ name: 'member_status', label: 'Member status', description: 'One line per run of this team, or one run in detail.',
    parameters: Type.Object({ run: Type.Optional(Type.String()) }),
    async execute(_id, p) {
      if (!p.run) {
        const rows = listRuns(deps.team(), { limit: 10 });
        return text(rows.length ? rows.map(r => statusLine(r)).join('\n') : 'No runs.');
      }
      const r = own(p.run);
      const u = r.status.usage;
      const acp = r.spec.runtime === 'acp:agy';
      const quota = acp ? quotaPercent(r.status.quota?.remainingFraction) : undefined;
      return text([statusLine(r), r.status.error && `Error: ${r.status.error}`, `Result: ${runFile(r.team, r.runId, 'result.md')}`,
        u && `Usage: ${u.turns} turns, ${acp ? `${(u.input + u.output).toLocaleString('en-US')} tokens` : `$${u.cost.toFixed(2)}`}`,
        quota && `Quota: ${quota} remaining`, r.spec.resumedFrom && `Resumed from ${r.spec.resumedFrom}`].filter(Boolean).join('\n'));
    } });
  pi.registerTool({ name: 'member_wait', label: 'Wait for members',
    description: 'Wait up to 120 s for the given runs, or all live runs, to end. Returns the result of each run that ended meanwhile; it is not sent again.',
    parameters: Type.Object({ runs: Type.Optional(Type.Array(Type.String())), seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) }),
    async execute(_id, p, signal) {
      const ids = p.runs?.map(id => own(id).runId);
      const { how, covered, queued, results } = await deps.delivery.collect(ids, (p.seconds ?? 120) * 1000, signal);
      const returned = new Set(results.map(r => r.runId));
      const rows = covered.filter(id => !returned.has(id)).map(id => findRun(id, deps.team())).filter((r): r is RunRecord => !!r)
        .map(r => statusLine(r) + (queued.includes(r.runId) ? ' · result already waiting as a message' : ''));
      const head = how === 'ended' ? 'Ended.' : how === 'timeout' ? 'Still running.' : 'Cancelled.';
      const lines = [head, ...rows, ...(rows.length || results.length ? [] : ['No live runs.'])].join('\n');
      // The board pairs these with the runs it saw start, so a result taken here does not stay in progress there.
      return { ...text([lines, ...results.map(r => r.text)].join('\n\n')), details: { results } };
    } });
}
