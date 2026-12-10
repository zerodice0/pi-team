import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { effectiveModels, isLevel, parseModel, readOverrides, routeTable, setOverride, type RoleOverride, type Scope } from './overrides.ts';
import { agyRoute, agyRouteError, candidates, presetCatalog, readPresets, type Role } from './presets.ts';
import { getLead, getTeam, isLive, log, members, teamTitle } from './registry.ts';

// Where /team effort, /team model and /team routes act:
//  - lead: its own team; the orchestrator is the lead's own session model and thinking level
//  - main session with --team <id>: that team's member roles, through its overrides file. The lead's
//    model belongs to its session, so it is changed in the lead pane.
//  - main session in main mode: the main preset; the orchestrator is the main model itself
export interface RouteTarget {
  scope: Scope; roles: Record<string, Role>; cwd: string; label: string;
  self?: 'lead' | 'main';
  current?: { model?: string; level?: string };
}
export function teamTarget(id: string, self = false): RouteTarget {
  const team = getTeam(id);
  if (!team) throw new Error(`Unknown team: ${id}`);
  if (team.kind === 'main') throw new Error('Manage main-team routing in its own session without --team.');
  const lead = getLead(id);
  return { scope: { team: id }, roles: readPresets(team.worktree, id)[team.preset], cwd: team.worktree, label: `${teamTitle(team)} (${id}, ${team.preset})`,
    self: self ? 'lead' : undefined, current: lead ? { model: lead.model, level: lead.level } : undefined };
}
export const cacheNote = 'Applies from the next request; a changed effort or model can rebuild part of the prompt cache once.';
const firstLevel = (item: Role) => (item.models[0]?.split(':').pop() ?? 'medium') as ThinkingLevel;
// Who changed a team's routing and on what grounds, kept in the team ledger for the board and summary.
export interface RouteActor { by: 'user' | 'lead'; basis?: string }
const record = (t: RouteTarget, note: string, actor: RouteActor = { by: 'user' }) => {
  if ('team' in t.scope) log(t.scope.team, { event: 'route', at: Date.now(), from: actor.by, subject: note, ...(actor.basis ? { body: actor.basis } : {}) });
  return note;
};

const leadElsewhere = (t: RouteTarget) => new Error(`The lead of ${t.label} runs on its own session model; change its model or effort in the lead pane (/model, shift+tab, or /team model|effort orchestrator there).`);
// Change one role's effort (null resets it). The orchestrator of this very session is pi's own thinking level.
export function applyEffort(pi: ExtensionAPI, t: RouteTarget, role: string, level: ThinkingLevel | null, leadLevel?: () => ThinkingLevel | undefined, actor?: RouteActor) {
  const item = t.roles[role];
  if (item?.runtime === 'acp:agy') throw new Error(agyRouteError(role));
  if (role === 'orchestrator' && t.self) {
    const next = level ?? (t.self === 'lead' ? leadLevel?.() : undefined) ?? firstLevel(item);
    pi.setThinkingLevel(next);
    return record(t, `orchestrator: thinking ${next} for this session`, actor);
  }
  if (role === 'orchestrator' && 'team' in t.scope) throw leadElsewhere(t);
  setOverride(t.scope, role, { level: level ?? undefined });
  return record(t, `${role}: effort ${level ?? 'reset to the preset'}`, actor);
}
// Put one model in front of a role's candidates (null resets). In main mode the orchestrator is the main model.
export async function applyModel(pi: ExtensionAPI, ctx: ExtensionContext, t: RouteTarget, role: string, candidate: string | null, actor?: RouteActor) {
  const item = t.roles[role];
  if (item?.runtime === 'acp:agy') throw new Error(agyRouteError(role));
  if (role === 'orchestrator' && t.self) {
    const pick = candidates([candidate ?? item.models[0]], ctx.modelRegistry)[0];
    if (!pick) throw new Error(`${candidate ?? item.models[0]} is not available or not signed in here.`);
    if (!await pi.setModel(pick.model)) throw new Error(`Cannot switch to ${pick.key}.`);
    pi.setThinkingLevel(pick.level);
    return record(t, `orchestrator: ${t.self} model ${pick.key}:${pick.level}`, actor);
  }
  if (role === 'orchestrator' && 'team' in t.scope) throw leadElsewhere(t);
  setOverride(t.scope, role, { model: candidate ?? undefined });
  const warn = candidate && !candidates([candidate], ctx.modelRegistry).length ? ` (warning: ${candidate} is not signed in here; the router will skip it)` : '';
  return record(t, `${role}: model ${candidate ?? 'reset to the preset'}${warn}`, actor);
}
// Route a team's roles through another preset's candidate chains (null goes back to the team's own).
// The team keeps its preset, member names and role definitions (tools, skills, prompts); only where
// each role's requests go changes, from the next request, and model and effort overrides are cleared.
// Running members keep their current model until their next request.
export function applyPreset(ctx: ExtensionContext, t: RouteTarget, preset: string | null, actor?: RouteActor) {
  if (t.self === 'main') throw new Error('In main mode, switch presets with /team main <preset>.');
  const clear = { model: undefined, level: undefined, models: undefined, preset: undefined };
  const leadNote = 'The lead keeps its session model.';
  if (!preset) {
    for (const role of piRouteRoles(t.roles)) setOverride(t.scope, role, clear);
    return [leadNote, record(t, 'all roles: back to the team preset\'s models', actor)];
  }
  const catalog = presetCatalog(t.cwd);
  const source = catalog.presets[preset];
  if (!source) throw new Error(catalog.problems[preset] ? `Preset ${preset} is invalid: ${catalog.problems[preset]}` : `Unknown preset ${preset}. Presets: ${Object.keys(catalog.presets).join(', ')}.`);
  const notes = [...(catalog.warnings[preset] ?? [])];
  const kept: string[] = [];
  for (const role of piRouteRoles(t.roles)) {
    // The lead keeps its session model; it changes that with /model or team_route model orchestrator.
    if (role === 'orchestrator') continue;
    if (!source[role] || source[role].runtime === 'acp:agy') { kept.push(role); continue; }
    setOverride(t.scope, role, { ...clear, models: source[role].models, preset });
    if (!candidates(source[role].models, ctx.modelRegistry).length) notes.push(`${role}: no ${preset} candidate is signed in here; the role cannot run until one is`);
  }
  const extra = piRouteRoles(source).filter(r => !Object.hasOwn(t.roles, r));
  return [leadNote, record(t, `member roles: ${preset} models${kept.length ? ` (kept the team preset for ${kept.join(', ')})` : ''}`, actor), ...notes,
    ...(extra.length ? [`${preset} roles this team does not have (not added): ${extra.join(', ')}`] : [])];
}
export const piRouteRoles = (roles: Record<string, Role>) => Object.keys(roles).filter(r => roles[r].runtime !== 'acp:agy');
export const levelOf = (candidate: string) => candidate.split(':').pop() as ThinkingLevel;

// One row per role for the routes view: the chain the router would walk, what is live now.
export interface RouteRow {
  role: string; acp?: string; override?: RoleOverride; level?: ThinkingLevel;
  steps: { key: string; level: string; usable: boolean; cooling: boolean; chosen: boolean }[];
  running: string[];
}
export function routeRows(t: RouteTarget, registry: ExtensionContext['modelRegistry'], thinking?: ThinkingLevel, _leadLevel?: () => ThinkingLevel | undefined): RouteRow[] {
  const overrides = readOverrides(t.scope);
  const now = Date.now();
  const team = 'team' in t.scope ? t.scope.team : undefined;
  const live = team ? members(team).filter(m => isLive(m)) : [];
  return Object.entries(t.roles).map(([role, item]) => {
    const running = role === 'orchestrator' ? (t.current?.model ? [`${t.current.model}${t.current.level ? `:${t.current.level}` : ''}`] : [])
      : live.filter(m => m.role === role).map(m => `${m.model ?? '?'}${m.level ? `:${m.level}` : ''}`);
    if (item.runtime === 'acp:agy') return { role, acp: agyRoute(item), level: item.effort, steps: [], running };
    const o = overrides[role];
    const chain = effectiveModels(item, o);
    const ready = candidates(chain, registry);
    const pick = ready.find(c => c.until <= now) ?? ready[0];
    const steps = chain.map((c, i) => {
      const state = ready.find(r => r.index === i);
      return { key: c.replace(/:[a-z]+$/, ''), level: o?.level ?? levelOf(c), usable: !!state, cooling: !!state && state.until > now, chosen: !!state && state === pick };
    });
    // The orchestrator is a session model: this session's own level, or the level the lead last ran at.
    const selfLevel = role !== 'orchestrator' ? undefined : t.self ? thinking : t.current?.level;
    const level = (selfLevel ?? o?.level ?? (pick ? levelOf(chain[pick.index]) : levelOf(chain[0]))) as ThinkingLevel;
    return { role, override: o, level, steps, running };
  });
}

export async function routeCommand(pi: ExtensionAPI, ctx: ExtensionContext, verb: 'effort' | 'model' | 'routes' | 'preset', args: string, target: (team?: string) => RouteTarget, leadLevel?: () => ThinkingLevel | undefined, agyReason?: () => string | undefined) {
  const words = args.split(/\s+/).filter(Boolean);
  const at = words.indexOf('--team');
  const teamArg = at >= 0 ? words[at + 1] : undefined;
  if (at >= 0) { if (!teamArg) throw new Error('--team needs a team ID.'); words.splice(at, 2); }
  const t = target(teamArg);
  const table = (reason?: string) => [`Routes for ${t.label}:`, routeTable(t.roles, ctx.modelRegistry, readOverrides(t.scope),
    t.current ? { role: 'orchestrator', ...t.current } : undefined, reason),
    ...(reason ? [`Antigravity CLI: ${reason}`] : [])].join('\n');
  if (verb === 'routes') return table(Object.values(t.roles).some(role => role.runtime === 'acp:agy') ? agyReason?.() : undefined);
  if (verb === 'preset') {
    const [action, name] = words;
    if (!(action === 'use' && name && words.length === 2) && !(action === 'reset' && words.length === 1)) throw new Error('Usage: /team preset use <preset> | reset [--team <id>]');
    return [...applyPreset(ctx, t, action === 'use' ? name : null), cacheNote, '', table()].join('\n');
  }
  const [role, value] = words;
  const usage = `Usage: /team ${verb} <role|all> <${verb === 'effort' ? 'level' : 'provider/model[:level] or alias[:level]'}|reset> [--team <id>]`;
  if (!role || !value || words.length > 2) throw new Error(usage);
  const roles = role === 'all' ? piRouteRoles(t.roles) : [role];
  for (const r of roles) if (!Object.hasOwn(t.roles, r)) throw new Error(`Unknown role ${r}. Roles: ${Object.keys(t.roles).join(', ')}.`);
  if (t.roles[role]?.runtime === 'acp:agy') throw new Error(agyRouteError(role));
  const reset = value === 'reset';
  if (verb === 'effort' && !reset && !isLevel(value)) throw new Error(`Unknown level ${value}. Use off, minimal, low, medium, high, xhigh or max.`);
  const notes: string[] = [];
  for (const r of roles) {
    if (verb === 'effort') notes.push(applyEffort(pi, t, r, reset ? null : value as ThinkingLevel, leadLevel));
    else notes.push(await applyModel(pi, ctx, t, r, reset ? null : parseModel(value, t.cwd, firstLevel(t.roles[r]))));
  }
  return [...notes, cacheNote, '', table()].join('\n');
}
