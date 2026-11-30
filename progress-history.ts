import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { locked, readJson, root, writeJson } from './registry.ts';
import { normalizeTestCommand } from './progress-command.ts';

interface Entry { key: string; total: number }
const LIMIT = 200;
export const progressHistoryFile = join(root, 'test-progress-history.json');
export const testHistoryKey = (repo: string, command: string, injectedFile?: string) =>
  createHash('sha256').update(repo).update('\0').update(normalizeTestCommand(command, injectedFile)).digest('hex');

function entries(file: string) {
  const data = readJson<unknown>(file);
  if (!Array.isArray(data)) return [];
  return data.filter((e): e is Entry => e && typeof e.key === 'string' && Number.isSafeInteger(e.total) && e.total > 0).slice(0, LIMIT);
}

export function testHistory(file = progressHistoryFile) {
  return {
    lookup(key: string) {
      try { return entries(file).find(e => e.key === key)?.total; } catch { return undefined; }
    },
    record(key: string, total: number) {
      if (!Number.isSafeInteger(total) || total <= 0) return;
      try {
        locked(`${file}.lock`, () => {
          let previous: Entry[] = [];
          try { previous = entries(file); } catch { /* Replace a damaged display cache. */ }
          // Persist only a hash and a count, never the command or path (which may contain secrets).
          writeJson(file, [{ key, total }, ...previous.filter(e => e.key !== key)].slice(0, LIMIT));
        }, 3);
      } catch { /* History is optional and must not affect a test result. */ }
    },
  };
}
