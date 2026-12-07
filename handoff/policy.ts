export const IDLE_LIMIT = 4 * 60 * 60_000;
export function planIdle(cacheAt: number, idleUntil: number, ttl: number, delay: number) {
  const refresh = cacheAt + delay;
  const margin = Math.floor((ttl - delay) / 2);
  const latestHandoff = cacheAt + ttl - margin;
  if (idleUntil <= refresh) return { action: 'handoff', due: idleUntil, latest: latestHandoff } as const;
  return { action: 'refresh', due: refresh, latest: Math.min(idleUntil - 1, refresh + margin) } as const;
}

export type Threshold = 'none' | 'defer' | 'handoff' | 'compact';
export function thresholdAction(tokens: number, window: number, trigger: number, reserve: number, midRun: boolean): Threshold {
  if (!(window > 0 && trigger > 0 && tokens >= trigger)) return 'none';
  if (tokens >= window - Math.max(reserve, Math.ceil(window * 0.04))) return 'compact';
  return midRun ? 'defer' : 'handoff';
}

export class AttemptState {
  phase: 'waiting' | 'document' | 'switching' = 'waiting';
  pending = false;
  mark() { this.pending = true; }
  begin() {
    if (this.phase !== 'waiting') return false;
    this.phase = 'document';
    this.pending = false;
    return true;
  }
  switching() {
    if (this.phase !== 'document') return false;
    this.phase = 'switching';
    return true;
  }
  clear() { this.phase = 'waiting'; this.pending = false; }
}
