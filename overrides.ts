import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { agyRoute, candidates, levels, presetCatalog, readPresets, type Role } from './presets.ts';
import { agyTag } from './runtime/index.ts';
import type { Team } from './registry.ts';
import { effectiveModels, readOverrides, type Overrides, type RoleOverride } from './override-store.ts';
export * from './override-store.ts';

export interface TeamRoutes { overrides: Overrides; roles: ReadonlySet<string> }
export function teamRoutes(team: Team): TeamRoutes {
  const main = team.kind === 'main';
  const overrides = main ? readOverrides(team.session ? { main: team.session } : undefined) : readOverrides({ team: team.id });
  const roles = new Set<string>();
  // Main mode follows the current repository preset; worktree teams keep the preset they started with.
  if (Object.keys(overrides).length) {
    try {
      for (const [role, item] of Object.entries(readPresets(main ? team.repo : team.worktree, main ? undefined : team.id)[team.preset] ?? {}))
        if (item.runtime !== 'acp:agy') roles.add(role);
    } catch { /* An unreadable preset hides the routes line, not the whole card. */ }
  }
  return { overrides, roles };
}
export const isLevel = (s: string): s is ThinkingLevel => (levels as readonly string[]).includes(s);
// Accept provider/id[:level] or a model alias from the presets (opus, sol, ...), with an optional level.
export function parseModel(input: string, cwd: string, fallbackLevel: ThinkingLevel) {
  const m = /^([^:]+)(?::([a-z]+))?$/.exec(input.trim());
  if (!m || (m[2] && !isLevel(m[2]))) throw new Error(`Invalid model ${input}: use provider/model[:level] or an alias such as opus:high.`);
  const id = m[1].includes('/') ? m[1] : presetCatalog(cwd).models[m[1]];
  if (!id) throw new Error(`Unknown model alias ${m[1]}. Use provider/model or one of: ${Object.keys(presetCatalog(cwd).models).join(', ')}.`);
  return `${id}:${m[2] ?? fallbackLevel}`;
}
const short = (key: string) => key.split('/').pop()!.replace(/^claude-/, '');
// One line per role: where a request would go now, then the fallbacks; override marks and unusable candidates.
export function routeTable(roles: Record<string, Role>, registry: ExtensionContext['modelRegistry'], overrides: Overrides, current?: { role: string; model?: string; level?: string }, agyReason?: string) {
  const now = Date.now();
  const width = Math.max(...Object.keys(roles).map(r => r.length));
  return Object.entries(roles).map(([role, item]) => {
    if (item.runtime === 'acp:agy') return `${role.padEnd(width)}  ${agyRoute(item)}${agyReason ? ` (${agyTag(agyReason)})` : ''}`;
    const o = overrides[role];
    const chain = effectiveModels(item, o);
    const ready = candidates(chain, registry);
    const pick = ready.find(c => c.until <= now) ?? ready[0];
    const steps = chain.map((c, i) => {
      const [key, lvl] = [c.replace(/:[a-z]+$/, ''), c.split(':').pop()!];
      const state = ready.find(r => r.index === i);
      const level = o?.level ?? lvl;
      const mark = !state ? ' (no auth)' : state.until > now ? ' (cooling)' : '';
      return `${state && state === pick ? '▸' : ''}${short(key)}·${level}${mark}`;
    });
    const live = current?.role === role && current.model ? `  now ${short(current.model)}·${current.level ?? '?'}` : '';
    const tags = [o?.preset && `${o.preset} models`, o?.model && 'model override', o?.level && 'effort override'].filter(Boolean).join(', ');
    return `${role.padEnd(width)}  ${steps.join(' → ')}${tags ? `  [${tags}]` : ''}${live}`;
  }).join('\n');
}
