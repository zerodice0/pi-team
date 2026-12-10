// What the panel and board show about a team's member runs, read straight from the run folders so that
// drawing them never loads the backend. Delivered runs are skipped after one small read: a long team
// keeps many of them and they add nothing to the view.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { plainText } from '../fence.ts';
import { names, processAlive, readJson, teamDir } from '../registry.ts';
import { RUN_ID_PATTERN } from './config.ts';

export interface RunView {
  runId: string; role: string; label: string;
  /** As the run recorded it, except that a live state whose process is gone reads `lost`. */
  state: string;
  live: boolean;
  startedAt?: number;
  step?: string;
  /** A tool call that has shown no output since `since`; shown, never sent to the lead. */
  quiet?: { tool: string; since: number };
  /** Set once the run has ended. */
  endedAt?: number;
  /** The pi session file of the run, if the path recorded by the member is inside the team's sessions folder. */
  sessionFile?: string;
  /** Tokens and cost the run recorded when it settled; a live run has none yet. */
  usage?: { input: number; output: number; cost: number };
  acp?: { tokens?: number; remainingFraction?: number };
  error?: string;
  cwd?: string;
  worktree?: { branch: string; path: string };
}
type Spec = { runtime?: 'acp:agy'; role?: string; label?: string; createdAt?: number; cwd?: string; worktree?: RunView['worktree'] };
type Status = { state?: string; pid?: number; identity?: string; at?: number; startedAt?: number; endedAt?: number; step?: string; sessionFile?: string; error?: string; usage?: RunView['usage']; quota?: { remainingFraction?: number }; attention?: { tool: string; since: number } };
type FinishedRun = { ino: bigint; changedAt: bigint; row: RunView };
const LIVE = new Set(['starting', 'running']);
const STARTING_GRACE_MS = 30_000;
const MAX_CACHED_WORKTREES = 512;
const worktrees = new Map<string, RunView['worktree']>();

/** Resolve both paths so that a symlink pointing outside the folder does not count. */
export function insideFolder(file: string, folder: string): boolean {
  try { const rel = relative(realpathSync(folder), realpathSync(file)); return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); } catch { return false; }
}
function worktreeView(spec: Spec): RunView['worktree'] {
  const w = spec.worktree;
  // Clean the display label, not the filesystem path.
  return typeof w?.branch === 'string' && typeof w.path === 'string' ? { branch: plainText(w.branch), path: w.path } : undefined;
}
/** A run's immutable worktree metadata, including for runs no longer in openRuns. */
export function runWorktree(team: string, runId: string): RunView['worktree'] {
  if (!RUN_ID_PATTERN.test(runId)) return undefined;
  try {
    const path = join(teamDir(team), 'runs', runId, 'spec.json');
    if (worktrees.has(path)) return worktrees.get(path);
    const spec = readJson<Spec>(path);
    if (!spec) return undefined;
    const worktree = worktreeView(spec);
    worktrees.set(path, worktree);
    if (worktrees.size > MAX_CACHED_WORKTREES) {
      const oldest = worktrees.keys().next();
      if (!oldest.done) worktrees.delete(oldest.value);
    }
    return worktree;
  } catch { return undefined; }
}

/** Runs of a team the lead has not received yet: live ones and finished ones whose result is still on its way. */
export const openRuns = (team: string, now = Date.now()): RunView[] => runViews(team, now, false);
/** Reads all runs of a team, including delivered ones; keep one reader per open viewer. */
export function teamRunsReader(team: string) {
  const finished = new Map<string, FinishedRun>();
  return (now = Date.now()): RunView[] => runViews(team, now, true, undefined, finished);
}
/** Reads a single run without a cache. */
export const teamRun = (team: string, runId: string, now = Date.now()): RunView | undefined => runViews(team, now, true, runId)[0];
function runViews(team: string, now: number, delivered: boolean, only?: string, finished?: Map<string, FinishedRun>): RunView[] {
  const folder = teamDir(team);
  const dir = join(folder, 'runs');
  const sessions = join(folder, 'sessions');
  const rows: RunView[] = [];
  const ids = only ? [only] : names(dir);
  if (finished?.size) {
    const present = new Set(ids);
    for (const id of finished.keys()) if (!present.has(id)) finished.delete(id);
  }
  for (const runId of ids) {
    if (!RUN_ID_PATTERN.test(runId)) continue;
    try {
      const statusPath = join(dir, runId, 'status.json');
      // The owner can correct a final state; a replaced status file invalidates the cached row.
      const stamp = finished && statSync(statusPath, { bigint: true, throwIfNoEntry: false });
      const cached = finished?.get(runId);
      if (cached && stamp?.ino === cached.ino && stamp.ctimeNs === cached.changedAt) {
        const row = cached.row;
        // The session path can change targets without a write to the status file.
        rows.push(row.sessionFile && !insideFolder(row.sessionFile, sessions) ? { ...row, sessionFile: undefined } : row);
        continue;
      }
      finished?.delete(runId);
      const delivery = readJson<{ state?: string }>(join(dir, runId, 'delivery.json'))?.state;
      if (!delivered && (delivery === 'delivered' || delivery === 'inline')) continue;
      const spec = readJson<Spec>(join(dir, runId, 'spec.json'));
      const status = readJson<Status>(statusPath);
      if (!spec?.role || !status?.state) continue;
      // A run that has ended has no process to look for (its pid may belong to another program by now).
      const running = LIVE.has(status.state);
      const live = running && (status.pid ? processAlive(status.pid, status.identity) : status.state === 'starting' && now - (status.at ?? 0) < STARTING_GRACE_MS);
      const worktree = worktreeView(spec);
      // status.json is rewritable by the member; do not let it point a transcript reader outside this team.
      const sessionFile = delivered && typeof status.sessionFile === 'string' && insideFolder(status.sessionFile, sessions)
        ? status.sessionFile : undefined;
      const row: RunView = { runId, role: spec.role, label: spec.label ?? '', state: running && !live ? 'lost' : status.state, live,
        startedAt: status.startedAt ?? spec.createdAt, ...(live && status.step ? { step: status.step } : {}),
        ...(live && status.attention ? { quiet: { tool: status.attention.tool, since: status.attention.since } } : {}),
        ...(spec.runtime === 'acp:agy' ? { acp: { tokens: status.usage && status.usage.input + status.usage.output, remainingFraction: status.quota?.remainingFraction } } : {}),
        ...(worktree ? { worktree } : {}),
        ...(delivered ? { endedAt: status.endedAt, sessionFile, usage: status.usage, error: status.error, cwd: spec.cwd } : {}) };
      rows.push(row);
      if (!running && stamp) finished?.set(runId, { ino: stamp.ino, changedAt: stamp.ctimeNs, row });
    } catch { /* a run being written; the next refresh reads it */ }
  }
  return rows.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

export const quotaPercent = (fraction: number | undefined) =>
  fraction !== undefined && Number.isFinite(fraction) ? `${Math.round(fraction * 100)}%` : undefined;
