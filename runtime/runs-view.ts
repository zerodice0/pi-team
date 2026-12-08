// What the panel and board show about a team's member runs, read straight from the run folders so that
// drawing them never loads the backend. Delivered runs are skipped after one small read: a long team
// keeps many of them and they add nothing to the view.
import { join } from 'node:path';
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
}
type Spec = { role?: string; label?: string; createdAt?: number };
type Status = { state?: string; pid?: number; identity?: string; at?: number; startedAt?: number; step?: string; attention?: { tool: string; since: number } };
const LIVE = new Set(['starting', 'running']);
const STARTING_GRACE_MS = 30_000;

/** Runs of a team the lead has not received yet: live ones and finished ones whose result is still on its way. */
export function openRuns(team: string, now = Date.now()): RunView[] {
  const dir = join(teamDir(team), 'runs');
  const rows: RunView[] = [];
  for (const runId of names(dir)) {
    if (!RUN_ID_PATTERN.test(runId)) continue;
    try {
      const delivery = readJson<{ state?: string }>(join(dir, runId, 'delivery.json'))?.state;
      if (delivery === 'delivered' || delivery === 'inline') continue;
      const spec = readJson<Spec>(join(dir, runId, 'spec.json'));
      const status = readJson<Status>(join(dir, runId, 'status.json'));
      if (!spec?.role || !status?.state) continue;
      const alive = status.pid ? processAlive(status.pid, status.identity) : status.state === 'starting' && now - (status.at ?? 0) < STARTING_GRACE_MS;
      const live = LIVE.has(status.state) && alive;
      rows.push({ runId, role: spec.role, label: spec.label ?? '', state: LIVE.has(status.state) && !alive ? 'lost' : status.state, live,
        startedAt: status.startedAt ?? spec.createdAt, ...(live && status.step ? { step: status.step } : {}),
        ...(live && status.attention ? { quiet: { tool: status.attention.tool, since: status.attention.since } } : {}) });
    } catch { /* a run being written; the next refresh reads it */ }
  }
  return rows.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}
