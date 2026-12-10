import { skillName } from './skill-list.ts';
import type { RunStat } from './stats.ts';

// How well the order of team_skills output matches what members then use. A lead's call is recorded on its
// run record; a hit is a skill that a member of the same team used beyond its role's defaults, ranked in the
// latest earlier call that could have shown it.
export const skillSearchMethods = ['semantic', 'fallback', 'no-query'] as const;
export type SkillSearchMethod = typeof skillSearchMethods[number];
/** How many calls a lead's run record keeps; older ones drop out so the record file stays small. */
export const maxSkillSearches = 200;
export interface SkillSearchRecord {
  at: number;
  /** Words the lead searched for, masked and clipped; absent for a listing without a query. */
  query?: string;
  /** The role whose defaults were requested; absent when the call was not about one role. */
  role?: string;
  method: SkillSearchMethod;
  /** Why the keyword filter ran instead of the ranking (fallback only). */
  reason?: string;
  /** How many skills the call could show. */
  limit: number;
  /** The skill names that the output listed, best first. */
  shown: string[];
}

// Whole reads only: a partial read does not count as use. Records from old versions can lack the skills part.
export const wholeReads = (r: Pick<RunStat, 'skills'>) => new Set((r.skills?.read ?? []).filter(x => !x.partial && x.kind !== 'partial' && skillName(x.name)).map(x => x.name));
export const usedSkills = (r: Pick<RunStat, 'skills'>, read = wholeReads(r)) => new Set([...read, ...(r.skills?.scripts ?? []).map(s => s.name)].filter(skillName));

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** The call that a team_skills result describes in its details, or nothing when the details are not ours. */
export function skillSearchFrom(details: unknown, at: number): SkillSearchRecord | undefined {
  const found = record(details) ? details.skillSearch : undefined;
  if (!record(found) || !skillSearchMethods.includes(found.method as SkillSearchMethod) || !Array.isArray(found.shown) || typeof found.limit !== 'number') return;
  const text = (v: unknown, max: number) => typeof v === 'string' && v ? v.slice(0, max) : undefined;
  return { at, method: found.method as SkillSearchMethod, limit: found.limit,
    shown: found.shown.filter((n): n is string => typeof n === 'string').slice(0, 40),
    ...(text(found.query, 200) ? { query: text(found.query, 200) } : {}),
    ...(text(found.role, 80) ? { role: text(found.role, 80) } : {}),
    ...(text(found.reason, 300) ? { reason: text(found.reason, 300) } : {}) };
}

export interface SkillHit {
  team: string; role: string; skill: string; member: string;
  /** The call that decides the rank; absent when no call preceded the member's start. */
  call?: SkillSearchRecord;
  /** One-based position in that call's output; absent when the call did not show the skill. */
  rank?: number;
}
const beyondDefaults = (r: RunStat, name: string) => {
  const sources = r.skills?.sources && Object.hasOwn(r.skills.sources, name) ? r.skills.sources[name] : undefined;
  return !!sources?.length && sources.every(s => s === 'other') && !r.skills.core?.includes(name);
};

/**
 * Uses that follow a search. A use is a skill a member read whole or ran a script from, that its role did not
 * list by default (the lead added it, which is what a search informs). Each is matched to the latest call of
 * the same team, no later than the member's start, that was for its role or for no role. When that call had no
 * query (a role's defaults lookup), the latest earlier call with a query stands in for it, if there is one.
 * Main-mode members are left out: team_skills exists only for worktree leads, so they could not have searched.
 */
export function skillHits(runs: RunStat[], window?: { since: number; until: number }) {
  const inWindow = (at: number) => !window || (at >= window.since && at <= window.until);
  const calls = runs.flatMap(r => (r.skillSearches ?? []).map(call => ({ team: r.team, call })));
  const hits: SkillHit[] = [];
  for (const r of runs) {
    if (r.role === 'orchestrator' || r.teamKind === 'main' || !inWindow(r.startedAt)) continue;
    const candidates = calls.filter(c => c.team === r.team && c.call.at <= r.startedAt && (!c.call.role || c.call.role === r.role))
      .sort((a, b) => b.call.at - a.call.at).map(c => c.call);
    const earlier = candidates[0]?.query ? candidates[0] : candidates.find(c => c.query) ?? candidates[0];
    for (const skill of usedSkills(r)) {
      if (!beyondDefaults(r, skill)) continue;
      const index = earlier?.shown.indexOf(skill) ?? -1;
      hits.push({ team: r.team, role: r.role, skill, member: r.key, call: earlier, ...(index >= 0 ? { rank: index + 1 } : {}) });
    }
  }
  return { calls: calls.filter(c => inWindow(c.call.at)).map(c => c.call), hits };
}

export interface SkillHitGroup { method: SkillSearchMethod; calls: number; uses: number; hit1: number; hit3: number; hitLimit: number; notShown: number }
/** Uses per method that are needed before semantic and fallback hit rates are worth comparing. */
export const minComparableUses = 10;
export function skillHitSummary(runs: RunStat[], window?: { since: number; until: number }) {
  const { calls, hits } = skillHits(runs, window);
  const groups: SkillHitGroup[] = skillSearchMethods.map(method => {
    const mine = hits.filter(h => h.call?.method === method);
    return { method, calls: calls.filter(c => c.method === method).length, uses: mine.length,
      hit1: mine.filter(h => h.rank === 1).length, hit3: mine.filter(h => h.rank !== undefined && h.rank <= 3).length,
      hitLimit: mine.filter(h => h.rank !== undefined && h.rank <= h.call!.limit).length, notShown: mine.filter(h => h.rank === undefined).length };
  });
  const [semantic, fallback] = groups;
  return { calls: calls.length, uses: hits.filter(h => h.call).length, unsearched: hits.filter(h => !h.call).length, minUses: minComparableUses,
    comparable: semantic.uses >= minComparableUses && fallback.uses >= minComparableUses, groups };
}
export type SkillHitSummary = ReturnType<typeof skillHitSummary>;

const share = (n: number, of: number) => `${n} (${of ? Math.round(100 * n / of) : 0}%)`;
const label: Record<SkillSearchMethod, string> = { semantic: 'semantic', fallback: 'keyword fallback', 'no-query': 'no query (catalog order)' };
export function skillHitLines(s: SkillHitSummary): string[] {
  const by = (m: SkillSearchMethod) => s.groups.find(g => g.method === m)!;
  const lines = [`team_skills calls: ${s.calls} (semantic ${by('semantic').calls}, keyword fallback ${by('fallback').calls}, no query ${by('no-query').calls})`];
  if (!s.calls && !s.uses && !s.unsearched) return lines;
  lines.push(`Uses matched to a call: ${s.uses}; used skills beyond the role's defaults with no earlier call: ${s.unsearched}. A use is a skill a member read whole or ran a script from; hit@N counts uses ranked N or better in the latest earlier call for that role or for no role, hit@limit counts uses shown at all.`);
  for (const g of s.groups) {
    if (!g.calls && !g.uses) continue;
    lines.push(`- ${label[g.method]}: ${g.calls} calls, ${g.uses} uses; hit@1 ${share(g.hit1, g.uses)}, hit@3 ${share(g.hit3, g.uses)}, hit@limit ${share(g.hitLimit, g.uses)}, not shown ${share(g.notShown, g.uses)}`);
  }
  if (!s.comparable) lines.push(`Too few uses to compare semantic with keyword fallback (semantic ${by('semantic').uses}, fallback ${by('fallback').uses}; ${s.minUses} each needed): read these as examples, not as a ranking result.`);
  return lines;
}
