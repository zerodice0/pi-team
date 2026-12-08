// Run folders of the native member runtime: teams/<team>/runs/<runId>/. Everything a run needs to be
// controlled, watched and delivered lives on disk, so a lead /reload, a handoff to a new session or a
// second session on the same team only rereads files. Nothing here keeps run history in memory.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { identityDiffers, locked, mkdir, names, pidLive, readJson, recentIdentity, root, teamDir, teams, writeJson } from '../../registry.ts';

export type RunState = 'starting' | 'running' | 'done' | 'failed' | 'paused' | 'timed_out' | 'stopped' | 'lost';
export const finalStates: ReadonlySet<RunState> = new Set(['done', 'failed', 'paused', 'timed_out', 'stopped', 'lost']);

/** What the launching session records before the child starts. */
export interface RunSpec {
  v: 1; runId: string; team: string; role: string; preset: string; label: string; cwd: string;
  /** The session that launched the run; results go to whoever leads the team when the run ends. */
  ownerSession: string;
  background: boolean;
  timeoutMs?: number;
  /** Set on resume: the run whose session this one continues. */
  resumedFrom?: string;
  sessionFile?: string;
  createdAt: number;
}
/** Written by the member process, except `starting` (launcher) and `lost` (any reader). */
export interface RunStatus {
  v: 1; state: RunState; pid?: number; identity?: string; at: number; startedAt?: number; endedAt?: number;
  sessionFile?: string; step?: string; error?: string;
  /** A tool call that has shown no output for a while; shown by member_status, the panel and the board. */
  attention?: { tool: string; since: number; callId: string };
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
  /** Peak resident memory of the member process in KB, recorded when it ends. */
  maxRssKB?: number;
  /** Time the member has spent in team_wait, which does not count toward its time limit, and the start times of waits still open. The owner session needs both to apply the limit when the member cannot. */
  waitedMs?: number; waitingSince?: number[];
  /** Mail to this member still waiting when it exited, recorded as undelivered by the mailbox. */
  unreadMail?: number;
}
export interface Delivery { v: 1; state?: 'queued' | 'delivered' | 'inline'; sessionId?: string; at: number }

export const runsDir = (team: string) => join(teamDir(team), 'runs');
export const runDir = (team: string, runId: string) => join(runsDir(team), runId);
/** Member session files; they move to the archive with the team. */
export const sessionsDir = (team: string) => join(teamDir(team), 'sessions');
export const runFile = (team: string, runId: string, name: 'spec.json' | 'status.json' | 'delivery.json' | 'result.md' | 'brief.md' | 'system.md' | 'events.jsonl' | 'stderr.log') =>
  join(runDir(team, runId), name);
export const controlDir = (team: string, runId: string) => join(runDir(team, runId), 'control');
const runIdPattern = /^r-[0-9a-z]{8,12}-[0-9a-f]{6}$/;
export const isRunId = (id: string) => runIdPattern.test(id);
export const newRunId = (now = Date.now()) => `r-${now.toString(36)}-${randomBytes(3).toString('hex')}`;

export const readSpec = (team: string, runId: string) => readJson<RunSpec>(runFile(team, runId, 'spec.json'));
export const readStatus = (team: string, runId: string) => readJson<RunStatus>(runFile(team, runId, 'status.json'));
export const readDelivery = (team: string, runId: string) => readJson<Delivery>(runFile(team, runId, 'delivery.json'));
export function writeStatus(team: string, runId: string, status: Omit<RunStatus, 'v' | 'at'> & { at?: number }) {
  writeJson(runFile(team, runId, 'status.json'), { v: 1, ...status, at: status.at ?? Date.now() }, false);
}
export function createRunDir(team: string, runId: string) {
  mkdir(controlDir(team, runId));
  return runDir(team, runId);
}
export const runIds = (team: string) => names(runsDir(team)).filter(isRunId).sort();

/**
 * The state a reader should act on. A run whose process is gone without a final record is `lost`; the
 * first reader that sees it writes that down. A starting run whose process has not reported yet stays
 * `starting` for a short while.
 */
export function currentStatus(team: string, runId: string, now = Date.now()): RunStatus | undefined {
  const status = readStatus(team, runId);
  if (!status || finalStates.has(status.state)) return status;
  if (status.pid && alive(status.pid, status.identity)) return status;
  if (status.state === 'starting' && now - status.at < 30_000 && !status.pid) return status;
  // The process may have written its final record between the two reads.
  const again = readStatus(team, runId);
  if (again && finalStates.has(again.state)) return again;
  const lost: RunStatus = { ...status, state: 'lost', at: now, endedAt: now, error: status.error ?? 'The member process ended without a final record.' };
  try { writeStatus(team, runId, lost); } catch { /* a reader without write access still reports it */ }
  return lost;
}
export function alive(pid: number, identity?: string) {
  if (!pidLive(pid)) return false;
  if (!identity) return true;
  // Cached: a stale or unknown identity counts as the same process, never as proof of reuse.
  const current = recentIdentity(pid);
  return !current || !identityDiffers(identity, current);
}
export const isLiveState = (state: RunState | undefined) => state === 'starting' || state === 'running';

export interface RunRecord { team: string; runId: string; spec: RunSpec; status: RunStatus }
/** Runs of one team, newest last. `limit` keeps only the newest finished runs, all live ones stay. */
export function listRuns(team: string, opts: { limit?: number } = {}): RunRecord[] {
  const rows: RunRecord[] = [];
  for (const runId of runIds(team)) {
    const spec = readSpec(team, runId);
    const status = spec && currentStatus(team, runId);
    if (spec && status) rows.push({ team, runId, spec, status });
  }
  if (opts.limit === undefined) return rows;
  const finished = rows.filter(r => !isLiveState(r.status.state));
  const keep = new Set(finished.slice(-opts.limit));
  return rows.filter(r => isLiveState(r.status.state) || keep.has(r));
}
export function findRun(runId: string, team?: string): RunRecord | undefined {
  if (!isRunId(runId)) return undefined;
  for (const id of team ? [team] : teams().map(t => t.id)) {
    const spec = readSpec(id, runId);
    const status = spec && currentStatus(id, runId);
    if (spec && status) return { team: id, runId, spec, status };
  }
  return undefined;
}

export const hostLock = join(root, '.runs.lock');
/** Live member runs on this host across every team, for the host-wide cap. */
export function liveRunsOnHost() {
  let count = 0;
  for (const team of teams()) for (const runId of runIds(team.id)) if (isLiveState(currentStatus(team.id, runId)?.state)) count++;
  return count;
}
export const withHostLock = <T>(fn: () => T) => locked(hostLock, fn);
