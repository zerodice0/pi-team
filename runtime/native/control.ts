// Control commands for a running member travel as files in its run folder: the session that owns the
// run writes one, and the member extension inside the child claims it by renaming it. No socket or
// stdin pipe is used (a FIFO stdin stalled on large writes, see the design's P0-8).
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { names } from '../../registry.ts';
import { controlDir } from './store.ts';

export type Control =
  /** `from: 'user'` marks text the user typed in the member view; the member shows it as the user's, not the lead's. */
  | { type: 'steer' | 'follow_up'; message: string; from?: 'user' }
  | { type: 'interrupt' }
  | { type: 'stop' };

let sequence = 0;
/** Writes the command under a temporary name first, so the member never reads half a file. */
export function sendControl(team: string, runId: string, control: Control, now = Date.now()) {
  const dir = controlDir(team, runId);
  const name = `${now.toString(36).padStart(9, '0')}-${(sequence++).toString(36).padStart(4, '0')}-${randomBytes(3).toString('hex')}`;
  const temp = join(dir, `.${name}.tmp`);
  writeFileSync(temp, JSON.stringify(control), { mode: 0o600 });
  renameSync(temp, join(dir, `${name}.json`));
}

/** Claims every waiting command in order. A command another reader already claimed is skipped. */
export function takeControls(dir: string): Control[] {
  const taken: Control[] = [];
  for (const name of names(dir).filter(n => n.endsWith('.json')).sort()) {
    const path = join(dir, name);
    const done = `${path}.done`;
    try { renameSync(path, done); } catch { continue; }
    try {
      const value = JSON.parse(readFileSync(done, 'utf8')) as Control;
      if (value && (value.type === 'interrupt' || value.type === 'stop' ||
          ((value.type === 'steer' || value.type === 'follow_up') && typeof value.message === 'string' && value.message.trim()))) taken.push(value);
    } catch { /* a damaged command is dropped; the owner sees no effect and can send it again */ }
  }
  return taken;
}
