import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESUME_MESSAGE } from './handoff/resume.ts';
import { RUN_ID_PATTERN } from './runtime/index.ts';
import { reworkCauses, type ReworkCause } from './quality.ts';
import type { RunStat } from './stats.ts';

// Delegated requests, joined from what retro already reads: the orchestrator session tree and the
// native run folders of the same team. Nothing is recorded live and nothing here is added to the
// existing run or session totals. A value that no record proves stays absent, which means unknown.

export type RequestOrigin = 'user' | 'teamGoal' | 'automaticResume';
export type RoundLink = { runId: string; tool: 'member_run' | 'member_resume'; role?: string; at: number };
export type RequestObservation = {
  origin: RequestOrigin; startedAt?: number; line: number; startedBeforeWindow: boolean;
  coordination: { turns: number; cost: number; compactions: number; turnsWithoutCost: number };
  rounds: RoundLink[]; unlinkedDelegations: number; failedLaunches: number;
};
export type RequestScan = { seen: Record<RequestOrigin, number>; delegating: RequestObservation[]; withoutRequest: number };

const launchTools = new Set(['member_run', 'member_resume']);
const labelPattern = /^[\w.-]{1,64}$/;
const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
// Opaque delegation backends can start work that member_run results cannot link to a run folder.
const otherDelegation = (name: unknown) => typeof name === 'string' && /^(?:subagent|subagents_)/.test(name);

/**
 * Follows one orchestrator session through its entry tree. An entry belongs to the nearest user message
 * above it, so a result that is appended after another branch began still goes to the request that
 * delegated, and an automatic continuation is never counted as something the user asked.
 */
export function requestTracker(since: number, until: number, teamGoalFirst: boolean) {
  const requests: (RequestObservation & { delegated: boolean })[] = [];
  const seen: Record<RequestOrigin, number> = { user: 0, teamGoal: 0, automaticResume: 0 };
  const owner = new Map<string, number>();
  const pending = new Map<string, { request: number; tool: 'member_run' | 'member_resume'; role?: string }>();
  let current: number | undefined;
  let withoutRequest = 0;
  return {
    // Call for every parsed entry in file order, before any filtering, so parent links stay complete.
    enter(entry: any, when: number, line: number): number | undefined {
      const id = typeof entry?.id === 'string' ? entry.id : undefined;
      let index: number | undefined;
      if (entry?.type === 'message' && entry.message?.role === 'user') {
        const automatic = textOf(entry.message.content).trim() === RESUME_MESSAGE;
        const origin: RequestOrigin = automatic ? 'automaticResume' : teamGoalFirst && !requests.length ? 'teamGoal' : 'user';
        // A request is seen in the window only when its own message is dated inside it.
        if (Number.isFinite(when) && when >= since && when <= until) seen[origin]++;
        requests.push({ origin, ...(Number.isFinite(when) ? { startedAt: when } : {}), line, startedBeforeWindow: when < since, delegated: false,
          coordination: { turns: 0, cost: 0, compactions: 0, turnsWithoutCost: 0 }, rounds: [], unlinkedDelegations: 0, failedLaunches: 0 });
        index = requests.length - 1;
        current = index;
      } else if (id) {
        index = typeof entry.parentId === 'string' ? owner.get(entry.parentId) : undefined;
      } else index = current; // Old sessions without entry ids are one line of entries.
      if (id && index !== undefined) owner.set(id, index);
      return index;
    },
    compaction(index: number | undefined) {
      if (index !== undefined) requests[index]!.coordination.compactions++;
    },
    turn(index: number | undefined, cost: number | undefined) {
      if (index === undefined) return;
      requests[index]!.coordination.turns++;
      if (money(cost)) requests[index]!.coordination.cost += cost;
      else requests[index]!.coordination.turnsWithoutCost++;
    },
    // An answer with no usage record: its cost is unknown, not zero.
    unmeasured(index: number | undefined) {
      if (index !== undefined) requests[index]!.coordination.turnsWithoutCost++;
    },
    // Pair member_run/member_resume calls with their results; other results never create a round.
    message(index: number | undefined, m: any, when: number) {
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        for (const call of m.content) {
          if (call?.type !== 'toolCall' || !(launchTools.has(call.name) || otherDelegation(call.name))) continue;
          if (index === undefined) { withoutRequest++; continue; }
          const request = requests[index]!;
          request.delegated = true;
          if (launchTools.has(call.name) && typeof call.id === 'string') {
            const role = typeof call.arguments?.role === 'string' && labelPattern.test(call.arguments.role) ? call.arguments.role : undefined;
            pending.set(call.id, { request: index, tool: call.name, role });
          } else request.unlinkedDelegations++;
        }
      } else if (m.role === 'toolResult' && typeof m.toolCallId === 'string' && launchTools.has(m.toolName)) {
        const call = pending.get(m.toolCallId);
        if (!call) return;
        pending.delete(m.toolCallId);
        const details = m.details as { runId?: unknown; role?: unknown } | undefined;
        const runId = typeof details?.runId === 'string' && RUN_ID_PATTERN.test(details.runId) ? details.runId : undefined;
        const owned = requests[call.request]!;
        if (runId && m.isError !== true) {
          const role = typeof details?.role === 'string' && labelPattern.test(details.role) ? details.role : call.role;
          owned.rounds.push({ runId, tool: call.tool, ...(role ? { role } : {}), at: when });
        } else if (m.isError === true) owned.failedLaunches++;
        else owned.unlinkedDelegations++;
      }
    },
    finish(): RequestScan {
      // A launch call whose result was not read (beyond the window or missing) cannot be linked.
      for (const call of pending.values()) requests[call.request]!.unlinkedDelegations++;
      return { seen, withoutRequest, delegating: requests.filter(r => r.delegated).map(({ delegated: _, ...r }) => r) };
    },
  };
}

type RunJson = { spec?: Record<string, unknown>; status?: Record<string, unknown> };
// Only a regular file directly inside the team's own run folder, never a link.
function readRunFile(dir: string, name: 'spec.json' | 'status.json'): unknown {
  try {
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return;
      return JSON.parse(readFileSync(fd, 'utf8'));
    } finally { closeSync(fd); }
  } catch { /* an absent or unreadable record means unknown */ }
}
// Values bound for the report schema: a number it cannot hold or a date JavaScript cannot print is unknown.
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const finalState = (state: unknown) => typeof state === 'string' && ['done', 'failed', 'paused', 'timed_out', 'stopped', 'lost'].includes(state);
const iso = (ms: unknown) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

export type Round = {
  runId: string; role: string; kind: 'run' | 'resume'; resumedFrom?: string; state?: string; cost?: number; turns?: number; startedAt?: number; endedAt?: number;
  endedAfterWindow?: true;
  quality?: { firstResult?: { accepted?: boolean; reworkRounds?: number; reworkCauses?: ReworkCause[]; userRejectedOrReverted?: boolean; followUp?: boolean;
    reviewerP0?: number; reviewerP1?: number; candidateRework?: 0 | 1 }; verification?: { failed: number; notRun: number; unmet: number } };
};

/**
 * Reads run folders of one team. A linked team or runs folder is never followed, neither to read a run
 * nor to list the folder. Anything that cannot be read stays unknown; there is no read limit that could
 * make a partial listing look complete, and a resume chain that loops is simply unknown.
 */
export function runReader(teamPath: string, until: number) {
  const dir = (runId: string) => join(teamPath, 'runs', runId);
  const cache = new Map<string, RunJson | undefined>();
  let folder: boolean | undefined;
  const usable = () => folder ??= (() => {
    try { return lstatSync(teamPath).isDirectory() && lstatSync(join(teamPath, 'runs')).isDirectory(); } catch { return false; }
  })();
  const get = (runId: string): RunJson | undefined => {
    if (!RUN_ID_PATTERN.test(runId)) return;
    if (cache.has(runId)) return cache.get(runId);
    let found: RunJson | undefined;
    try {
      if (usable() && lstatSync(dir(runId)).isDirectory()) {
        const spec = object(readRunFile(dir(runId), 'spec.json')), status = object(readRunFile(dir(runId), 'status.json'));
        if (spec || status) found = { spec, status };
      }
    } catch { /* the folder was removed with its team or never existed */ }
    cache.set(runId, found);
    return found;
  };
  let resumed: Set<string> | undefined | null = null;
  // The runs that a run created by `until` resumed, or undefined when the folder cannot be listed completely.
  const resumedRuns = () => {
    if (resumed !== null) return resumed;
    try {
      if (!usable()) return resumed = undefined;
      const next = new Set<string>();
      for (const id of readdirSync(join(teamPath, 'runs')).filter(name => RUN_ID_PATTERN.test(name))) {
        const spec = get(id)?.spec;
        if (!spec || !iso(spec.createdAt)) return resumed = undefined;
        if ((spec.createdAt as number) <= until && typeof spec.resumedFrom === 'string') next.add(spec.resumedFrom);
      }
      return resumed = next;
    } catch { return resumed = undefined; }
  };
  // The first run of the resume chain and how many resumes lie between it and this run.
  const chain = (runId: string, spec: Record<string, unknown>) => {
    const visited = new Set([runId]);
    let last = runId, from = spec.resumedFrom, hops = 0;
    while (typeof from === 'string') {
      if (visited.has(from)) return;
      visited.add(from);
      last = from;
      hops++;
      const previous = get(from)?.spec;
      if (!previous) return;
      from = previous.resumedFrom;
    }
    return { root: last, hops };
  };
  return { get, chain, resumedRuns };
}

type RoundContext = { team: string; session: string; until: number };
/**
 * The round's own usage and the quality that existing records tie to that round, never inherited from
 * another. A run folder counts only when it names this team, this run and the launching session, and a
 * round that finished after the window is shown as still running, with nothing from its end.
 */
export function roundFor(link: RoundLink, reader: ReturnType<typeof runReader>, context: RoundContext, stats: Map<string, RunStat>,
  statKey: (team: string, sessionId: string) => string): Round | undefined {
  const run = reader.get(link.runId);
  const spec = run?.spec, status = run?.status;
  if (spec && (spec.team !== context.team || spec.runId !== link.runId || spec.ownerSession !== context.session)) return;
  const resumedFrom = typeof spec?.resumedFrom === 'string' && RUN_ID_PATTERN.test(spec.resumedFrom) ? spec.resumedFrom : undefined;
  const kind = spec ? resumedFrom ? 'resume' : 'run' : link.tool === 'member_resume' ? 'resume' : 'run';
  const label = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) ? value : undefined;
  const role = label(spec?.role) ?? link.role ?? 'unknown';
  const recorded = label(status?.state);
  const endedAt = money(status?.endedAt) && iso(status.endedAt) ? status.endedAt : undefined;
  const late = finalState(recorded) && endedAt !== undefined && endedAt > context.until;
  // usage and the final state are written together when a round settles; without that, nothing is known.
  const settled = !late && finalState(recorded) && endedAt !== undefined;
  const state = late ? 'running' : recorded;
  const usage = object(status?.usage);
  // A record without a spec could belong to an agent host, which reports tokens and a zero cost.
  const priced = !!spec && spec.runtime === undefined;
  const cost = settled && priced && money(usage?.cost) ? usage.cost : undefined;
  const startedAt = money(status?.startedAt) && iso(status.startedAt) && status.startedAt <= context.until ? status.startedAt : undefined;
  const round: Round = { runId: link.runId, role, kind, ...(resumedFrom ? { resumedFrom } : {}), ...(state ? { state } : {}),
    ...(cost !== undefined ? { cost } : {}), ...(settled && priced && count(usage?.turns) ? { turns: usage.turns } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}), ...(settled ? { endedAt } : {}), ...(late ? { endedAfterWindow: true as const } : {}) };
  // The stat of a session accumulates every round and holds the first result and the latest report.
  // Tie the first-result outcomes to the round that made that result and the verification to the last round.
  const position = spec ? reader.chain(link.runId, spec) : undefined;
  const stat = position ? stats.get(statKey(context.team, position.root)) : undefined;
  if (!stat || !position || late) return round;
  const quality: NonNullable<Round['quality']> = {};
  if (position.hops === 0) {
    const coordinator = stat.quality?.coordinator, automatic = stat.quality?.automatic;
    // A value entered after the window, or a result first made after it, does not belong to this view.
    const entered = <T>(item?: { value: T; at: number }) => item && item.at <= context.until ? item.value : undefined;
    const first: NonNullable<NonNullable<Round['quality']>['firstResult']> = {};
    const accepted = entered(coordinator?.firstResultAccepted), rework = entered(coordinator?.reworkRounds), rejected = entered(coordinator?.userRejectedOrReverted);
    const followUp = entered(coordinator?.followUp);
    if (typeof accepted === 'boolean') first.accepted = accepted;
    if (count(rework)) first.reworkRounds = rework;
    // The causes belong to the confirmed rounds: one main cause per round, extra entries and unknown identifiers are not exported.
    const stated = entered(coordinator?.reworkCauses);
    if (count(rework) && Array.isArray(stated)) {
      const causes = (stated as readonly unknown[]).slice(0, Math.min(rework, 100)) /* the export schema's table limit */.filter((cause): cause is ReworkCause => (reworkCauses as readonly unknown[]).includes(cause));
      if (causes.length) first.reworkCauses = causes;
    }
    if (typeof rejected === 'boolean') first.userRejectedOrReverted = rejected;
    if (typeof followUp === 'boolean') first.followUp = followUp;
    const resultInWindow = typeof automatic?.firstResultAt === 'number' && automatic.firstResultAt <= context.until;
    const findings = resultInWindow ? automatic?.reviewerFindings : undefined;
    if (findings && count(findings.p0) && count(findings.p1)) { first.reviewerP0 = findings.p0; first.reviewerP1 = findings.p1; }
    if (resultInWindow && (automatic?.candidateReworkCount === 0 || automatic?.candidateReworkCount === 1)) first.candidateRework = automatic.candidateReworkCount;
    if (Object.keys(first).length) quality.firstResult = first;
  }
  // The stat holds only the newest report. It is this round's when the round is settled, nothing resumed it by
  // the end of the window, the stat counts exactly this many resumes and was saved after this round ended and by the window's end.
  const verification = stat.report?.structured;
  if (verification && settled && endedAt !== undefined && reader.resumedRuns()?.has(link.runId) === false
    && stat.quality?.automatic?.resumeCount === position.hops && finalState(stat.state) && stat.endedAt >= endedAt && stat.endedAt <= context.until
    && count(verification.failed) && count(verification.notRun) && count(verification.unmet)) {
    quality.verification = { failed: verification.failed, notRun: verification.notRun, unmet: verification.unmet };
  }
  return Object.keys(quality).length ? { ...round, quality } : round;
}

export type RequestSource = { team: string; member: string; role: string; path: string; scan: RequestScan; session: string; teamPath?: string };

/**
 * One row per delegating request. A run belongs to the request whose tool call launched it, only once
 * even if two sessions of a team recorded it. Costs are separate streams (the orchestrator's own turns
 * and each member round's own usage), so a request may add them, but the sum is never added to the
 * run or session totals, which already contain the same spending.
 */
export function delegatedRequests(sources: RequestSource[], stats: Map<string, RunStat>, statKey: (team: string, sessionId: string) => string,
  limit: number, roundLimit: number, until: number) {
  const claimed = new Set<string>();
  const readers = new Map<string, ReturnType<typeof runReader>>();
  const coverage = { orchestratorSessions: sources.length, requestsSeen: { user: 0, teamGoal: 0, automaticResume: 0 }, delegatingRequests: 0,
    linkedRounds: 0, duplicateRounds: 0, roundsWithoutRecord: 0, roundsEndedAfterWindow: 0, roundsWithoutCost: 0, unlinkedDelegations: 0, failedLaunches: 0 };
  const rows = sources.flatMap(source => {
    coverage.unlinkedDelegations += source.scan.withoutRequest;
    for (const origin of Object.keys(coverage.requestsSeen) as RequestOrigin[]) coverage.requestsSeen[origin] += source.scan.seen[origin];
    let reader = readers.get(source.team);
    if (!reader && source.teamPath) readers.set(source.team, reader = runReader(source.teamPath, until));
    return source.scan.delegating.map(request => {
      const rounds: Round[] = [];
      let unlinked = request.unlinkedDelegations;
      for (const link of request.rounds) {
        const key = `${source.team}/${link.runId}`;
        const round = reader && roundFor(link, reader, { team: source.team, session: source.session, until }, stats, statKey);
        if (!round) { unlinked++; continue; }
        if (claimed.has(key)) { coverage.duplicateRounds++; continue; }
        claimed.add(key);
        coverage.linkedRounds++;
        if (round.state === undefined && round.startedAt === undefined) coverage.roundsWithoutRecord++;
        if (round.endedAfterWindow) coverage.roundsEndedAfterWindow++;
        if (round.cost === undefined) coverage.roundsWithoutCost++;
        rounds.push(round);
      }
      coverage.delegatingRequests++;
      coverage.unlinkedDelegations += unlinked;
      coverage.failedLaunches += request.failedLaunches;
      const memberCost = rounds.reduce((sum, r) => sum + (r.cost ?? 0), 0);
      const unknownRounds = rounds.filter(r => r.cost === undefined).length;
      const { cost } = request.coordination;
      return { team: source.team, member: source.member, role: source.role, path: source.path, line: request.line, origin: request.origin,
        ...(iso(request.startedAt) ? { startedAt: iso(request.startedAt) } : {}), startedBeforeWindow: request.startedBeforeWindow,
        coordination: request.coordination, memberCost, knownCost: cost + memberCost, unknownRounds, unlinkedDelegations: unlinked,
        failedLaunches: request.failedLaunches, costComplete: !unknownRounds && !unlinked && !request.coordination.turnsWithoutCost,
        rounds: { total: rounds.length, omitted: Math.max(0, rounds.length - roundLimit),
          items: rounds.slice(0, roundLimit).map(({ startedAt, endedAt, ...round }) => ({ ...round,
            ...(iso(startedAt) ? { startedAt: iso(startedAt) } : {}), ...(iso(endedAt) ? { endedAt: iso(endedAt) } : {}) })) } };
    });
  });
  rows.sort((a, b) => b.knownCost - a.knownCost || a.team.localeCompare(b.team) || a.line - b.line);
  return { total: rows.length, omitted: Math.max(0, rows.length - limit), items: rows.slice(0, limit), coverage, notAddedToTotals: true as const };
}
