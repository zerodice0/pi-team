// Ending a member process from the session that owns the run: SIGTERM, then SIGKILL to the process group
// if it is still there. A signal goes out only while the pid is certainly still the run's process (same
// start time and boot as the member recorded), so a recycled pid never takes a signal meant for a member.
import { identityDiffers, pidLive, processIdentityAsync } from '../../registry.ts';
import { isLiveState, readSpec, readStatus, writeStatus, type RunSpec, type RunState, type RunStatus } from './store.ts';

/** Waits between the steps; tests shorten them. */
export const killTiming = {
  /** From a stop request until the owner sends SIGTERM to a member that has not ended. */
  termGraceMs: 10_000,
  /** From SIGTERM until SIGKILL. */
  killGraceMs: 5_000,
  /** How long past `timeoutMs` of work the owner lets a run live before it ends it. */
  overdueGraceMs: 2 * 60_000,
  /** The most one open team_wait takes off a run's worked time: its 120 s maximum and a margin. A member stuck inside a wait must still reach its limit. */
  waitCapMs: 150_000,
};

/** `same`: the recorded process holds the pid. `gone`: it does not exist any more. `unknown`: not provable either way. */
export type PidCheck = 'same' | 'gone' | 'unknown';
export async function checkProcess(pid: number | undefined, identity: string | undefined): Promise<PidCheck> {
  // Pid 1 and below are never a member (kill(-1) would reach every process the user owns).
  if (!pid || pid <= 1 || !pidLive(pid)) return 'gone';
  if (!identity) return 'unknown';
  // The lookup has its own timeout and does not block the session; a loaded host gets one more try.
  const current = await processIdentityAsync(pid) ?? await processIdentityAsync(pid);
  if (!current) return 'unknown';
  if (current === identity) return 'same';
  return identityDiffers(identity, current) ? 'gone' : 'unknown';
}

/** Time the run has worked: wall time since it started minus the time its member spent waiting for mail. */
export function workedMs(spec: Pick<RunSpec, 'createdAt'>, status: Pick<RunStatus, 'startedAt' | 'waitedMs' | 'waitingSince'>, now: number) {
  const waiting = (status.waitingSince ?? []).reduce((sum, since) => sum + Math.min(killTiming.waitCapMs, Math.max(0, now - since)), 0);
  return now - (status.startedAt ?? spec.createdAt) - (status.waitedMs ?? 0) - waiting;
}
/** True once a run with a time limit has outlived it by the owner's grace. Runs without a limit are never overdue. */
export const overdue = (spec: Pick<RunSpec, 'createdAt' | 'timeoutMs'>, status: RunStatus, now = Date.now()) =>
  !!spec.timeoutMs && isLiveState(status.state) && workedMs(spec, status, now) >= spec.timeoutMs + killTiming.overdueGraceMs;

export interface Ending { state: Extract<RunState, 'stopped' | 'timed_out'>; error?: string }
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref());
const running = new Map<string, Promise<void>>();

/**
 * Ends a run whose member process has not exited: SIGTERM now, SIGKILL after the kill grace if the process
 * is still the run's. Once the process is gone and the run has no final record of its own, `how` becomes
 * its final state. A pid that cannot be confirmed gets no signal and the run is left as it is.
 */
export function endRun(team: string, runId: string, how: Ending): Promise<void> {
  const key = `${team}/${runId}`;
  const old = running.get(key);
  if (old) return old;
  const job = (async () => {
    const signal = async (name: 'SIGTERM' | 'SIGKILL') => {
      const status = readStatus(team, runId);
      const spec = readSpec(team, runId);
      // The pid the launcher recorded, not the one in status.json: the member can rewrite that file, and a
      // signal to a group must never reach another process or, with pid 1, everything the user owns.
      const pid = spec?.pid ?? status?.pid;
      const identity = spec?.identity ?? (status?.pid === pid ? status?.identity : undefined);
      // The process decides, not the run's state: a member that wrote its final state and then hung while
      // shutting down is still a process to end.
      if (await checkProcess(pid, identity) !== 'same') return false;
      try { process.kill(-pid!, name); } catch { return false; }
      return true;
    };
    if (!await signal('SIGTERM')) { await record(team, runId, how, false); return; }
    await sleep(killTiming.killGraceMs);
    if (await signal('SIGKILL')) {
      // A zombie can report 'unknown' until reaped. Keep yielding so record() can confirm 'gone'.
      for (let i = 0; i < 40; i++) {
        const status = readStatus(team, runId);
        if (await checkProcess(status?.pid, status?.identity) === 'gone') break;
        await sleep(50);
      }
    }
    await record(team, runId, how, true);
  })().finally(() => running.delete(key));
  running.set(key, job);
  return job;
}
/**
 * Writes the final state once the process is gone. A `lost` or recovered `failed` status means the
 * host did not record its own ending. A `stopped` written in response to our signal also yields to
 * `timed_out` when the limit was the reason for the signal.
 */
async function record(team: string, runId: string, how: Ending, signalled: boolean) {
  const replaceable = (s: RunStatus) => isLiveState(s.state) || s.state === 'lost'
    || (s.state === 'failed' && s.recovered === 'exit')
    || (signalled && how.state === 'timed_out' && s.state === 'stopped');
  const status = readStatus(team, runId);
  if (!status || !replaceable(status) || await checkProcess(status.pid, status.identity) !== 'gone') return;
  // The member or another reader could have written a newer state during the process check.
  const latest = readStatus(team, runId);
  if (!latest || latest.pid !== status.pid || latest.identity !== status.identity || !replaceable(latest)) return;
  const { error: _old, recovered: _recovered, ...rest } = latest;
  writeStatus(team, runId, { ...rest, state: how.state, endedAt: Date.now(), ...(how.error ? { error: how.error } : {}) });
}
export const timeoutNote = (spec: Pick<RunSpec, 'timeoutMs'>) =>
  `The run passed its ${Math.round((spec.timeoutMs ?? 0) / 60_000)}-minute limit without ending; its owner session ended the process.`;
