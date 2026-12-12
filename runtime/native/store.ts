// Run folders of the native member runtime: teams/<team>/runs/<runId>/. Everything a run needs to be
// controlled, watched and delivered lives on disk, so a lead /reload, a handoff to a new session or a
// second session on the same team only rereads files. Nothing here keeps run history in memory.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { plainText } from '../../fence.ts';
import { locked, mkdir, names, processAlive, readJson, root, teamDir, teams, writeJson } from '../../registry.ts';
import { maskSecrets } from '../../step.ts';
import type { AcpEffort, AcpSessionOpened } from '../acp/contract.ts';

export type RunState = 'starting' | 'running' | 'done' | 'failed' | 'paused' | 'timed_out' | 'stopped' | 'lost';
export const finalStates: ReadonlySet<RunState> = new Set(['done', 'failed', 'paused', 'timed_out', 'stopped', 'lost']);

/** What the launching session records before the child starts. */
export interface RunSpec {
  v: 1; runId: string; team: string; role: string; preset: string; label: string; cwd: string;
  /** The session that launched the run; results go to whoever leads the team when the run ends. */
  ownerSession: string;
  background: boolean;
  timeoutMs?: number;
  /** The extra skills the run was asked for; a resume asks for them again. */
  skills?: string[];
  /** Set on resume: the run whose session this one continues. */
  resumedFrom?: string;
  /** The run that first stored this request's shared criteria (criteria.md here is a copy of its text); a run started with criteriaFrom or resumed keeps the original. */
  criteriaRoot?: string;
  sessionFile?: string;
  runtime?: 'acp:agy';
  acp?: { model?: string; effort?: AcpEffort; exposeTools: string[] };
  /** The git worktree pi-team made for this run, or for the run it resumes. cwd is inside it. */
  worktree?: {
    path: string;       // realpath of the worktree root
    branch: string;     // the branch checked out there
    repo: string;       // the main checkout, found through the git common dir
    baseCommit: string; // full commit id the branch started from
    createdBy: string;  // run id that first created it; a resume copies the original value
  };
  createdAt: number;
  /** The process the launcher started, and its start time. Signals go to this, not to the pid in status.json, which the member rewrites. */
  pid?: number; identity?: string;
}
/** Written by the member process, or by the launcher or a reader when the process cannot report. */
export interface RunStatus {
  v: 1; state: RunState; pid?: number; identity?: string; at: number; startedAt?: number; endedAt?: number;
  sessionFile?: string; step?: string; error?: string;
  /** The host exited without a final record; an explicit stop or timeout can replace this failure. */
  recovered?: 'exit';
  agentSessionId?: string;
  mcpServer?: string;
  opened?: AcpSessionOpened;
  /** No ACP session ID was recorded for the previous run, so the host requested a new session. */
  resumeFallback?: { reason: 'missing_agent_session_id'; previousResultIncluded: boolean };
  /** Bridge-dropped mail steers. The original messages are still in the team's inbox files. */
  droppedMailIds?: string[];
  quota?: { remainingFraction?: number; resetAt?: string; at: number };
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
export const runFile = (team: string, runId: string, name: 'spec.json' | 'status.json' | 'delivery.json' | 'result.md' | 'brief.md' | 'criteria.md' | 'system.md' | 'stderr.log') =>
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

const AGY_STDERR_BYTES = 8192;
const AGY_ERROR_CHARS = 2000;

function agyStderrTail(team: string, runId: string): string | undefined {
  try {
    const fd = openSync(runFile(team, runId, 'stderr.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return undefined;
      const buffer = Buffer.alloc(Math.min(stat.size, AGY_STDERR_BYTES));
      const offset = stat.size - buffer.length;
      const size = readSync(fd, buffer, 0, buffer.length, offset);
      const chars = Array.from(plainText(maskSecrets(buffer.toString('utf8', 0, size))).trim());
      if (!chars.length) return undefined;
      if (offset || chars.length > AGY_ERROR_CHARS) return `…${chars.slice(1 - AGY_ERROR_CHARS).join('')}`;
      return chars.join('');
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** A host may exit before the extension can write its own failure. Keep the same diagnostic on recovery. */
export function agyHostFailure(team: string, runId: string, status: RunStatus, now = Date.now()): RunStatus {
  return { ...status, state: 'failed', recovered: 'exit', at: now, endedAt: now,
    error: agyStderrTail(team, runId) ?? status.error ?? 'The agy host exited without a final record.' };
}

/**
 * The state a reader should act on. When the process is gone without a final record, the first reader
 * records a failure for agy or `lost` for native pi. A starting run without a PID has a short grace period.
 */
export function currentStatus(team: string, runId: string, now = Date.now()): RunStatus | undefined {
  const status = readStatus(team, runId);
  if (!status || finalStates.has(status.state)) return status;
  if (status.pid && processAlive(status.pid, status.identity)) return status;
  if (status.state === 'starting' && now - status.at < 30_000 && !status.pid) return status;
  const ended: RunStatus = readSpec(team, runId)?.runtime === 'acp:agy' ? agyHostFailure(team, runId, status, now)
    : { ...status, state: 'lost', at: now, endedAt: now, error: status.error ?? 'The member process ended without a final record.' };
  // The member or the launcher's exit handler may have recorded the end while we checked the process or stderr.
  const again = readStatus(team, runId);
  if (again && finalStates.has(again.state)) return again;
  try { writeStatus(team, runId, ended); } catch { /* a reader without write access still reports it */ }
  return ended;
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
/** Check matching specs first, so unrelated runs do not need a process lookup. */
export function liveRunUsing(path: string) {
  return teams().some(team => runIds(team.id).some(runId => {
    const spec = readSpec(team.id, runId);
    if (!spec) return false;
    const sub = relative(path, spec.cwd);
    const usesPath = spec.worktree?.path === path || (sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub));
    return usesPath && isLiveState(currentStatus(team.id, runId)?.state);
  }));
}
export const withHostLock = <T>(fn: () => T) => locked(hostLock, fn);
