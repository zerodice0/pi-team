import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { namePattern, readJson, root, type Team } from './registry.ts';
import { skillHitLines, skillHitSummary } from './skill-hits.ts';
import { loadStats, type RunStat } from './stats.ts';
import { memberRunSignals } from './stats-report.ts';

const localDate = (date: Date) => [String(date.getFullYear()).padStart(4, '0'), date.getMonth() + 1, date.getDate()]
  .map(part => String(part).padStart(2, '0')).join('-');
export const retroUsage = '/team retro [--since <YYYY-MM-DD>] [--all] [--json | --hosts]';
const usage = `Usage: ${retroUsage}`;
const defaultLimit = 10;

export function retroOptions(args: string, now: Date) {
  const words = args.trim().split(/\s+/).filter(Boolean);
  let all = false, since: Date | undefined, mode: 'text' | 'json' | 'hosts' = 'text';
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--all' && !all) all = true;
    else if ((words[i] === '--json' || words[i] === '--hosts') && mode === 'text') mode = words[i] === '--json' ? 'json' : 'hosts';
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
  return { since, day: localDate(since), all, mode };
}

interface Draft { team: string; path: string; written: number; runs: number; cents: number; turns: number; header: string; signals: string }
function readingDraft(team: string, dir: string, since: number, until: number): Draft | undefined {
  const path = join(dir, team, 'retro.md');
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mtimeMs < since || stat.mtimeMs > until) return;
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    const header = lines.find(line => line.trim() && !line.startsWith('#'));
    if (!header) return;
    const counts = /^(\d+) runs · \$(\d+)\.(\d{2}) · (\d+) turns(?: · |$)/.exec(header);
    const start = lines.findIndex(line => /^## Signals\s*$/.test(line));
    if (!counts || start < 0) return;
    const rest = lines.slice(start + 1);
    const next = rest.findIndex(line => /^#{1,2}\s/.test(line));
    return { team, path, written: stat.mtimeMs, runs: Number(counts[1]), cents: Number(counts[2]) * 100 + Number(counts[3]), turns: Number(counts[4]), header,
      signals: rest.slice(0, next < 0 ? undefined : next).join('\n').trim() };
  } catch { /* a draft can disappear as a team is archived */ }
}

type Totals = { runs: number; cost: number; turns: number };
const totals = (): Totals => ({ runs: 0, cost: 0, turns: 0 });
const addRun = (total: Totals, run: { cost: number; turns: number }) => {
  total.runs++; total.cost += run.cost; total.turns += run.turns;
};
const format = (total: Totals) => `${total.runs} runs · $${total.cost.toFixed(2)} · ${total.turns} turns`;

function mainActivity(dir: string, since: number, until: number, kinds: Map<string, 'main' | 'worktree'>) {
  const teams = new Map<string, { total: Totals; roles: Map<string, Totals>; runs: RunStat[] }>();
  const total = totals();
  let unfinished = 0;
  for (const run of loadStats(join(dir, 'stats'))) {
    if (run.role === 'orchestrator' || !namePattern.test(run.team) || !Number.isFinite(run.startedAt) ||
        run.startedAt < since || run.startedAt > until || !Number.isFinite(run.cost) || !Number.isFinite(run.turns) ||
        (run.teamKind ?? kinds.get(run.team)) !== 'main') continue;
    const team = teams.get(run.team) ?? { total: totals(), roles: new Map<string, Totals>(), runs: [] };
    team.runs.push(run);
    const role = team.roles.get(run.role) ?? totals();
    team.roles.set(run.role, role);
    teams.set(run.team, team);
    addRun(role, run); addRun(team.total, run); addRun(total, run);
    if (!['done', 'failed', 'stopped'].includes(run.state)) unfinished++;
  }
  return ['## Main-mode activity',
    `Member run records only (no lead cost), started from local midnight on the since date through ${new Date(until).toISOString()}. Includes saved in-progress snapshots (${unfinished}); resumed runs keep their original start and cumulative totals. Cost and turns are whole recorded runs, not sliced by turn time.`,
    ...[...teams].sort(([a], [b]) => a.localeCompare(b)).map(([id, team]) =>
      [`### ${id}`, format(team.total), ...[...team.roles].sort(([a], [b]) => a.localeCompare(b)).map(([role, counts]) => `- ${role}: ${format(counts)}`),
        ...memberRunSignals(team.runs).map(note => `- ${note}`)].join('\n')),
    `Main-mode total: ${teams.size} teams · ${format(total)}`];
}

export function retroInventory(dir: string, since: number, until: number) {
  const drafts = new Map<string, Draft>();
  const kinds = new Map<string, 'main' | 'worktree'>();
  const folders = new Map<string, { path: string; team?: Team; archived?: true }>();
  let unreadableDirectories = 0;
  // Visit current teams first so an archive move during the scan does not omit the draft.
  for (const parent of [dir, join(dir, 'archive')]) {
    try {
      const archived = parent !== dir;
      // Inventory still includes a linked archive, but its sessions cannot be re-resolved.
      const canResolveArchive = archived && lstatSync(parent).isDirectory();
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !namePattern.test(entry.name) || ['archive', 'vendor', 'stats'].includes(entry.name)) continue;
        // Older run records lack a mode; use the current or archived team record, not the ID shape.
        try {
          const registry = join(parent, entry.name, 'team.json');
          const team = !canResolveArchive || lstatSync(registry).isFile() ? readJson<Team>(registry) : undefined;
          if (team?.id === entry.name && !kinds.has(entry.name)) {
            kinds.set(entry.name, team.kind ?? 'worktree');
            folders.set(entry.name, { path: join(parent, entry.name), team, ...(canResolveArchive ? { archived: true } : {}) });
          }
          if (team?.kind === 'main' || kinds.get(entry.name) === 'main') continue;
        } catch { /* the draft is still readable without a registry record */ }
        const draft = readingDraft(entry.name, parent, since, until);
        if (draft && (drafts.get(entry.name)?.written ?? -Infinity) < draft.written) {
          drafts.set(entry.name, draft);
          if (!folders.has(entry.name)) folders.set(entry.name, { path: join(parent, entry.name) });
        }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableDirectories++; }
  }
  return { drafts: [...drafts.values()].sort((a, b) => b.written - a.written || a.team.localeCompare(b.team)), kinds, folders, unreadableDirectories };
}

export function weeklyRetro(args: string, dir = root, now = new Date()): string {
  const { since, all, day, mode } = retroOptions(args, now);
  if (mode !== 'text') throw new Error(usage);
  const until = now.getTime();
  const { drafts: newest, kinds } = retroInventory(dir, since.getTime(), until);
  const runs = newest.reduce((sum, draft) => sum + draft.runs, 0);
  const cost = newest.reduce((sum, draft) => sum + draft.cents, 0) / 100;
  const shown = all ? newest : newest.slice(0, defaultLimit);
  const omitted = newest.length - shown.length;
  return [`# Team retrospectives since ${day}`, '## Saved worktree drafts',
    ...shown.map(draft => `### ${draft.team}\nSaved: ${new Date(draft.written).toISOString()}\n${draft.header}\n\n#### Signals\n${draft.signals}`),
    ...(omitted ? [`Showing the newest ${shown.length}; ${omitted} omitted. Use --all to show every matching draft.`] : []),
    `Worktree draft total: ${newest.length} teams · ${runs} runs · $${cost.toFixed(2)}`,
    ...mainActivity(dir, since.getTime(), until, kinds),
    ['## team_skills hits', ...skillHitLines(skillHitSummary(loadStats(join(dir, 'stats')).filter(r => (r.teamKind ?? kinds.get(r.team)) !== 'main'), { since: since.getTime(), until }))].join('\n')].join('\n\n');
}
