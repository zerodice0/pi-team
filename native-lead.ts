// A worktree team's lead on the member runtime: turns the team's preset roles into launch
// requests and attaches the member_* tools and result delivery. index.ts imports this file only in a
// lead, and main.ts only when main mode turns on, so other sessions never load it.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { dirname } from 'node:path';
import { memberCacheRetention, routingGuide } from './lifecycle.ts';
import { childEntry, imageDisabled, modelsEntry, repositorySkillAssignments, roleAgent, type Presets } from './presets.ts';
import { getLead, type Team } from './registry.ts';
import { repoSkills, repoSkillsForRole, roleSkillCatalog } from './skills.ts';
import { agySupport, loadNativeRuntime, type AgySupport, MEMBER_CACHE_ENV, type MemberDefinition } from './runtime/index.ts';

export function memberDefinition(team: Team, presets: Presets, role: string, extraSkills: string[] = [], mode: 'team' | 'main' = 'team', entry = childEntry, agy?: AgySupport): MemberDefinition {
  const roles = presets[team.preset];
  if (!roles || role === 'orchestrator' || !Object.hasOwn(roles, role)) {
    throw new Error(`Unknown role ${role}. Use one of: ${Object.keys(roles ?? {}).filter(r => r !== 'orchestrator' && !(r === 'image' && imageDisabled()) && !(roles?.[r].runtime === 'acp:agy' && agy?.reason(false))).join(', ')}.`);
  }
  if (role === 'image' && imageDisabled()) throw new Error(`Image role disabled: ${imageDisabled()}`);
  const catalog = roleSkillCatalog(team.worktree);
  const repo = repoSkillsForRole(repoSkills(team.worktree), repositorySkillAssignments(team.worktree, team.preset), role);
  return launchDefinition(roleAgent(team.preset, role, roles[role], mode, repo, catalog), catalog, extraSkills, entry);
}
type RoleDefinition = ReturnType<typeof roleAgent>;
/** What the launcher needs from a role definition: skill names become folders, the member extension comes first, and an extra skill not installed is named in `skipped`. */
export function launchDefinition(def: RoleDefinition, catalog: ReturnType<typeof roleSkillCatalog>, extraSkills: string[] = [], entry = childEntry): MemberDefinition {
  // The first skill of a name in catalog order wins: repository, then role skills, then host.
  const byName = new Map<string, string>();
  for (const skill of catalog()) if (!byName.has(skill.name)) byName.set(skill.name, skill.filePath);
  const missing = extraSkills.filter(name => !byName.has(name));
  const names = [...new Set([...def.skills, ...extraSkills])];
  return {
    model: def.model, systemPrompt: def.systemPrompt, tools: def.tools, excludeTools: def.excludeTools,
    extensions: [...new Set([entry, ...def.memberExtensions])],
    skillDirs: [...new Set(names.flatMap(name => byName.has(name) ? [dirname(byName.get(name)!)] : []))],
    skipped: missing,
    ...(def.acp ? { acp: { ...def.acp, skills: names.flatMap(name => byName.has(name) ? [{ name, path: byName.get(name)! }] : []) } } : {}),
  };
}

export async function attachNativeLead(pi: ExtensionAPI, team: Team, presets: Presets, owner: { row(): { pid: number; startedAt?: number } | undefined; reopened?(): void }, agy = agySupport(pi)) {
  const { registerMemberTools, runDelivery } = await loadNativeRuntime();
  let warned = false;
  pi.on('session_start', () => { warned = false; });
  pi.on('before_agent_start', (event, ctx) => {
    const roles = presets[team.preset];
    const prompt = agy.prompt(roles);
    if (prompt) {
      const acp = Object.fromEntries(Object.entries(roles).filter(([, role]) => role.runtime === 'acp:agy'));
      event.systemPromptOptions.sections['pi-team-agy'] = [prompt, routingGuide({ [team.preset]: acp }, team.preset)].filter(Boolean).join('\n\n');
    }
    const notice = agy.notice(roles);
    if (notice && !warned) {
      warned = true;
      if (ctx.hasUI) ctx.ui.notify(notice, 'warning'); else process.stderr.write(`${notice}\n`);
    }
  });
  const delivery = runDelivery(pi, {
    team: () => team.id,
    isOwner() {
      const claim = owner.row(), registered = getLead(team.id);
      return !!claim && registered?.pid === claim.pid && registered?.startedAt === claim.startedAt;
    },
    ownerSession: () => getLead(team.id)?.sessionId,
  });
  registerMemberTools(pi, {
    team: () => team.id,
    delivery,
    // A team that reported done is working again once a member starts.
    launched: () => owner.reopened?.(),
    prepare(role: string, ctx: ExtensionContext, extraSkills?: string[]) {
      const item = presets[team.preset][role];
      const agyHost = item?.runtime === 'acp:agy' ? agy.host() : undefined;
      const retention = memberCacheRetention();
      return {
        ...(agyHost ? { agyHost } : {}),
        team: team.id, role, preset: team.preset, cwd: team.worktree,
        definition: memberDefinition(team, presets, role, extraSkills, 'team', childEntry, agy),
        env: { PI_TEAM_ID: team.id, PI_CACHE_RETENTION: retention, [MEMBER_CACHE_ENV]: retention },
        projectTrusted: ctx.isProjectTrusted(),
        roleMax: item?.max,
      };
    },
  });
  return delivery;
}

export interface MainSide {
  /** The main team while main mode is on. */
  team(): string | undefined;
  /** True while this session still owns that team's registration. */
  owns(): boolean;
  /** The preset, the definition of each role member_run can start now, why a role the preset dropped is gone, and
   * the environment members of this main session need; throws when main mode is off. */
  roles(ctx: ExtensionContext): { preset: string; presets: Presets; definitions: Map<string, RoleDefinition>; dropped?: Record<string, string>; env: Record<string, string> };
  cwd: string;
}
/** Main mode: the same member_* tools, for the main session's own team. */
export async function attachNativeMain(pi: ExtensionAPI, side: MainSide, agy = agySupport(pi)) {
  const { registerMemberTools, runDelivery } = await loadNativeRuntime();
  const delivery = runDelivery(pi, { team: side.team, isOwner: side.owns, ownerSession: () => { const id = side.team(); return id ? getLead(id)?.sessionId : undefined; } });
  registerMemberTools(pi, {
    worktrees: true,
    team() {
      const id = side.team();
      if (!id) throw new Error('member_* tools work only in main mode (/team main <preset>).');
      return id;
    },
    delivery,
    prepare(role: string, ctx: ExtensionContext, extraSkills?: string[]) {
      const id = side.team();
      const { preset, presets, definitions, dropped, env } = side.roles(ctx);
      if (!id) throw new Error('member_* tools work only in main mode (/team main <preset>).');
      const def = definitions.get(role);
      if (!def) throw new Error(dropped?.[role] ?? `Role ${role} is not available in preset ${preset}. Use one of: ${[...definitions].filter(([, item]) => !(item.acp && agy.reason(false))).map(([name]) => name).join(', ')}.`);
      const agyHost = def.acp ? agy.host() : undefined;
      // main.json's member setting reaches this process's environment (cache.ts), not the shell value.
      const retention = process.env[MEMBER_CACHE_ENV] || memberCacheRetention();
      return {
        team: id, role, preset, cwd: ctx.cwd,
        ...(agyHost ? { agyHost } : {}),
        definition: launchDefinition(def, roleSkillCatalog(side.cwd), extraSkills, agyHost ? childEntry : modelsEntry),
        env: { ...env, ...(agyHost ? { PI_TEAM_ID: id } : {}), PI_CACHE_RETENTION: retention, [MEMBER_CACHE_ENV]: retention },
        projectTrusted: ctx.isProjectTrusted(),
        roleMax: presets[preset]?.[role]?.max,
      };
    },
  });
  return { delivery };
}

