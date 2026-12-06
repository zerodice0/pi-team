import { ago } from './disk.ts';
import { send, type Address } from './mailbox.ts';
import { mainConfigPath, readJson } from './registry.ts';

export interface CheckpointLimits { cost: number; compactions: number }
const defaults: CheckpointLimits = { cost: 20, compactions: 5 };
export function checkpointLimits(value: unknown): CheckpointLimits | false {
  if (value === false) return false;
  if (value === undefined) return { ...defaults };
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => k !== 'cost' && k !== 'compactions')) {
    throw new Error('checkpoint must be false or an object with cost and/or compactions');
  }
  const { cost = defaults.cost, compactions = defaults.compactions } = value as Record<string, unknown>;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0 ||
      typeof compactions !== 'number' || !Number.isSafeInteger(compactions) || compactions <= 0) {
    throw new Error('checkpoint.cost must be a positive finite number and checkpoint.compactions a positive safe integer');
  }
  return { cost, compactions };
}
export const readCheckpointLimits = (path = mainConfigPath) => checkpointLimits(readJson<{ checkpoint?: unknown }>(path)?.checkpoint);

export interface CheckpointProgress { cost: number; turns: number; compactions: number; lastOutputAt?: number }
export interface CheckpointNotice extends CheckpointProgress { at: number; level: number; mailId: string }

// Cost and compactions share a ladder. Crossing the same level by the other metric is not a second notice.
export function checkpointLevel(progress: CheckpointProgress, limits: CheckpointLimits) {
  let level = 0;
  for (const [value, start] of [[progress.cost, limits.cost], [progress.compactions, limits.compactions]]) {
    if (!Number.isFinite(value)) continue;
    let reached = 0;
    for (let next = start; value >= next; next *= 2) reached++;
    level = Math.max(level, reached);
  }
  return level;
}

export function notifyCheckpoint(sender: Address, role: string, progress: CheckpointProgress, limits: CheckpointLimits | false,
  previous = 0, now = Date.now(), deliver = send, sessionId?: string): CheckpointNotice | undefined {
  if (!limits) return;
  const level = checkpointLevel(progress, limits);
  if (level <= previous) return;
  const age = progress.lastOutputAt === undefined ? undefined : Math.max(0, now - progress.lastOutputAt);
  const body = `Member ${sender.key} (${role}) reached checkpoint ${level}: $${progress.cost.toFixed(2)}, ${progress.turns} turns, ${progress.compactions} compactions.${
    age === undefined ? '' : ` Last known artifact or report: ${age < 60_000 ? `${Math.floor(age / 1000)}s` : ago(age)} ago.`} Ask the member for intermediate output by team mail (or steer if supported), then decide the next step. The member is still running.`;
  const [sent] = deliver(sender, { to: 'lead', subject: 'Member checkpoint', body,
    ...(sessionId === undefined ? {} : { checkpoint: { ...progress, level, sessionId } }) });
  if (sent?.state === 'sent' && sent.id) {
    if (sent.existingCheckpoint) {
      const { at, progress: { cost, turns, compactions, lastOutputAt, level } } = sent.existingCheckpoint;
      return { cost, turns, compactions, lastOutputAt, level, at, mailId: sent.id };
    }
    return { ...progress, at: now, level, mailId: sent.id };
  }
  throw new Error('Member checkpoint mail was not sent.');
}
