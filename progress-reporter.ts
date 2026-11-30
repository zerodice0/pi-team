import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DartReporter, type Counts } from './progress.ts';

const READ_SIZE = 64 * 1024;
const POLL_BUDGET = 1024 * 1024;
const LINE_LIMIT = 1024 * 1024;
export class DartReporterFile {
  readonly path: string;
  private directory: string;
  private reporter = new DartReporter();
  private offset = 0;
  private decoder = new StringDecoder('utf8');
  private pending = '';
  private discardLine = false;
  private buffer = Buffer.alloc(READ_SIZE);
  constructor() {
    this.directory = mkdtempSync(join(tmpdir(), 'pi-team-test-'));
    this.path = join(this.directory, 'report.jsonl');
  }

  poll(final = false): Counts | undefined {
    let fd: number | undefined;
    try {
      // A reporter file may not exist yet; never follow a symlink or wait on a FIFO.
      fd = openSync(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile()) return this.reporter.current();
      const end = Math.min(stat.size, final ? Infinity : this.offset + POLL_BUDGET);
      while (this.offset < end) {
        const count = readSync(fd, this.buffer, 0, Math.min(this.buffer.length, end - this.offset), this.offset);
        if (!count) break;
        this.offset += count;
        this.feed(this.decoder.write(this.buffer.subarray(0, count)));
      }
      if (final) {
        this.feed(this.decoder.end());
        if (this.pending && !this.discardLine) this.reporter.line(this.pending);
        this.pending = '';
      }
    } catch { /* A missing/unreadable reporter must not affect the user's command. */ }
    finally { if (fd !== undefined) closeSync(fd); }
    return this.reporter.current();
  }

  private feed(text: string) {
    const lines = text.split('\n');
    const tail = lines.pop()!;
    for (const line of lines) {
      if (!this.discardLine && this.pending.length + line.length <= LINE_LIMIT) this.reporter.line(this.pending + line);
      this.pending = '';
      this.discardLine = false;
    }
    if (!this.discardLine) this.pending += tail;
    if (this.pending.length > LINE_LIMIT) { this.pending = ''; this.discardLine = true; }
  }

  dispose() {
    try { rmSync(this.directory, { recursive: true, force: true }); } catch { /* Best-effort cleanup if the shell changed permissions. */ }
  }
}
