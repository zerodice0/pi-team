import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { namePattern, root } from './registry.ts';

const localDate = (date: Date) => [String(date.getFullYear()).padStart(4, '0'), date.getMonth() + 1, date.getDate()]
  .map(part => String(part).padStart(2, '0')).join('-');
const usage = 'Usage: /team retro [--since <YYYY-MM-DD>] [--all]';
const defaultLimit = 10;

function options(args: string, now: Date) {
  const words = args.trim().split(/\s+/).filter(Boolean);
  let all = false, since: Date | undefined;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--all' && !all) all = true;
    else if (words[i] === '--since' && !since) {
      const day = words[++i];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) throw new Error(usage);
      since = new Date(`${day}T00:00:00`);
      if (localDate(since) !== day) throw new Error(`Invalid date: ${day}. ${usage}`);
    } else throw new Error(usage);
  }
  if (!since) {
    since = new Date(now);
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - (since.getDay() + 6) % 7);
  }
  return { since, all };
}

interface Draft { team: string; written: number; runs: number; cents: number; header: string; signals: string }
function readingDraft(team: string, dir: string, since: number): Draft | undefined {
  const path = join(dir, team, 'retro.md');
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mtimeMs < since) return;
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    const header = lines.find(line => line.trim() && !line.startsWith('#'));
    if (!header) return;
    const counts = /^(\d+) runs · \$(\d+)\.(\d{2}) · \d+ turns(?: · |$)/.exec(header);
    const start = lines.findIndex(line => /^## Signals\s*$/.test(line));
    if (!counts || start < 0) return;
    const rest = lines.slice(start + 1);
    const next = rest.findIndex(line => /^#{1,2}\s/.test(line));
    return { team, written: stat.mtimeMs, runs: Number(counts[1]), cents: Number(counts[2]) * 100 + Number(counts[3]), header,
      signals: rest.slice(0, next < 0 ? undefined : next).join('\n').trim() };
  } catch { /* a draft can disappear as a team is archived */ }
}

// Saved drafts are the source of truth here, not regenerated reports or current run stats.
export function weeklyRetro(args: string, dir = root, now = new Date()): string {
  const { since, all } = options(args, now);
  const drafts = new Map<string, Draft>();
  // Visit current teams first so an archive move during the scan does not omit the draft.
  for (const parent of [dir, join(dir, 'archive')]) {
    try {
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !namePattern.test(entry.name) || ['archive', 'vendor', 'stats'].includes(entry.name)) continue;
        const draft = readingDraft(entry.name, parent, since.getTime());
        if (draft && (drafts.get(entry.name)?.written ?? -Infinity) < draft.written) drafts.set(entry.name, draft);
      }
    } catch { /* the team or archive directory may not exist yet */ }
  }
  const newest = [...drafts.values()].sort((a, b) => b.written - a.written || a.team.localeCompare(b.team));
  const runs = newest.reduce((sum, draft) => sum + draft.runs, 0);
  const cost = newest.reduce((sum, draft) => sum + draft.cents, 0) / 100;
  const shown = all ? newest : newest.slice(0, defaultLimit);
  const omitted = newest.length - shown.length;
  return [`# Team retrospectives since ${localDate(since)}`,
    ...shown.map(draft => `## ${draft.team}\n${draft.header}\n\n### Signals\n${draft.signals}`),
    ...(omitted ? [`Showing the newest ${shown.length}; ${omitted} omitted. Use --all to show every matching team.`] : []),
    `Total: ${newest.length} teams · ${runs} runs · $${cost.toFixed(2)}`].join('\n\n');
}
