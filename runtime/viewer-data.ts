// What a viewer reads of a member run without loading the backend: the session file (read only, as it
// grows) and the live snapshot the member keeps (see native/live.ts). pi writes the session file while it
// is open, so a last line may be half written; it is left until its line end arrives.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, teamDir } from '../registry.ts';
import { LIVE_FILE } from './config.ts';

export type { LiveSnapshot } from './native/live.ts';
import type { LiveSnapshot } from './native/live.ts';

/** The folder of one run of a team. */
export const runFolder = (team: string, runId: string) => join(teamDir(team), 'runs', runId);
/** The snapshot of the message and tools being generated now, or undefined when there is none or it is unreadable. */
export function readLive(runDir: string): LiveSnapshot | undefined {
  try {
    const value = readJson<LiveSnapshot>(join(runDir, LIVE_FILE));
    return value?.v === 1 && value.tools && typeof value.tools === 'object' ? value : undefined;
  } catch { return undefined; }
}

/** One line of a session file. `message` is set for the entries that carry a conversation message. */
export interface SessionRecord { type: string; id?: string; timestamp?: string; message?: any; summary?: string }
/** A file bigger than this is read from its end only. */
export const TAIL_MAX_BYTES = 4_000_000;

/** Reads a growing JSON Lines file in pieces: each call returns the complete lines added since the last one. */
export class SessionTail {
  private offset = 0;
  // Bytes of a line still being written; kept as bytes so a multi-byte character cut by the read is not decoded halfway.
  private rest: Buffer = Buffer.alloc(0);
  private identity = '';
  private fragment = false;
  readonly file: string;
  private readonly maxBytes: number;
  constructor(file: string, maxBytes = TAIL_MAX_BYTES) { this.file = file; this.maxBytes = maxBytes; }
  /** `reset` is true when the file was replaced or cut, so the caller starts its model over. */
  read(): { records: SessionRecord[]; reset: boolean } {
    let fd: number | undefined;
    try {
      fd = openSync(this.file, 'r');
      const stat = fstatSync(fd);
      const identity = `${stat.dev}:${stat.ino}`;
      const reset = this.identity !== '' && (identity !== this.identity || stat.size < this.offset);
      if (reset || !this.identity) {
        this.offset = Math.max(0, stat.size - this.maxBytes);
        this.fragment = this.offset > 0;
        this.rest = Buffer.alloc(0);
        this.identity = identity;
      }
      if (stat.size <= this.offset) return { records: [], reset };
      const buffer = Buffer.alloc(stat.size - this.offset);
      const read = readSync(fd, buffer, 0, buffer.length, this.offset);
      this.offset += read;
      let bytes = Buffer.concat([this.rest, buffer.subarray(0, read)]);
      // After starting in the middle of a file the first line is a fragment: drop it once its end arrives.
      if (this.fragment) {
        const at = bytes.indexOf(0x0a);
        if (at < 0) { this.rest = bytes; return { records: [], reset }; }
        bytes = bytes.subarray(at + 1); this.fragment = false;
      }
      // Only whole lines are decoded; what follows the last newline waits for the next read.
      const end = bytes.lastIndexOf(0x0a);
      this.rest = end < 0 ? bytes : bytes.subarray(end + 1);
      const records: SessionRecord[] = [];
      for (const line of end < 0 ? [] : bytes.toString('utf8', 0, end).split('\n')) {
        if (!line.trim()) continue;
        try { const value = JSON.parse(line) as SessionRecord; if (value && typeof value.type === 'string') records.push(value); } catch { /* a damaged line is skipped */ }
      }
      return { records, reset };
    } catch { return { records: [], reset: false }; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
}

export interface Summary { model?: string; cost: number; input: number; output: number; turns: number; context: number }
/** Adds the assistant messages among `records` to a running total: model, cost, tokens (input not read from the cache, and output) and the size of the last context. */
export function summarize(records: readonly SessionRecord[], total: Summary = { cost: 0, input: 0, output: 0, turns: 0, context: 0 }): Summary {
  for (const record of records) {
    const m = record.type === 'message' ? record.message : undefined;
    if (m?.role !== 'assistant') continue;
    const u = m.usage ?? {};
    total.cost += u.cost?.total ?? 0;
    total.input += (u.input ?? 0) + (u.cacheWrite ?? 0);
    total.output += u.output ?? 0;
    total.turns++;
    total.context = u.totalTokens ?? ((u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0));
    if (typeof m.model === 'string') total.model = m.model;
  }
  return total;
}
