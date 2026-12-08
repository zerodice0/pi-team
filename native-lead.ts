// A worktree team's lead on the native member runtime: turns the team's preset roles into launch
// requests and attaches the member_* tools and result delivery. index.ts imports this file only when
// the host uses the native runtime and the session is a lead, and main.ts only when main mode turns on,
// so other sessions never load it.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { dirname } from 'node:path';
import { memberCacheRetention } from './lifecycle.ts';
import { childEntry, imageDisabled, modelsEntry, repositorySkillAssignments, roleAgent, type Presets } from './presets.ts';
import { getLead, type Team } from './registry.ts';
import { repoSkills, repoSkillsForRole, roleSkillCatalog } from './skills.ts';
import { loadNativeRuntime, MEMBER_CACHE_ENV, type MemberDefinition } from './runtime/index.ts';

export function memberDefinition(team: Team, presets: Presets, role: string, extraSkills: string[] = [], mode: 'team' | 'main' = 'team', entry = childEntry): MemberDefinition {
  const roles = presets[team.preset];
  if (!roles || role === 'orchestrator' || !Object.hasOwn(roles, role)) {
    throw new Error(`Unknown role ${role}. Use one of: ${Object.keys(roles ?? {}).filter(r => r !== 'orchestrator' && !(r === 'image' && imageDisabled())).join(', ')}.`);
  }
  if (role === 'image' && imageDisabled()) throw new Error(`Image role disabled: ${imageDisabled()}`);
  const catalog = roleSkillCatalog(team.worktree);
  const repo = repoSkillsForRole(repoSkills(team.worktree), repositorySkillAssignments(team.worktree, team.preset), role);
  const def = roleAgent(team.preset, role, roles[role], mode, repo, catalog, true);
  // The first skill of a name in catalog order wins: repository, then role skills, then host.
  const byName = new Map<string, string>();
  for (const skill of catalog()) if (!byName.has(skill.name)) byName.set(skill.name, dirname(skill.filePath));
  const missing = extraSkills.filter(name => !byName.has(name));
  if (missing.length) throw new Error(`Unknown skill${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. team_skills lists installed ones.`);
  const names = [...new Set([...def.skills, ...extraSkills])];
  return {
    model: def.model, systemPrompt: def.systemPrompt, tools: def.tools, excludeTools: def.excludeTools,
    extensions: [...new Set([entry, ...def.subagentOnlyExtensions])],
    skillDirs: [...new Set(names.flatMap(name => byName.get(name) ?? []))],
  };
}

export async function attachNativeLead(pi: ExtensionAPI, team: Team, presets: Presets, owner: { row(): { pid: number; startedAt?: number } | undefined }) {
  const { registerMemberTools, runDelivery } = await loadNativeRuntime();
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
    prepare(role: string, ctx: ExtensionContext, extraSkills?: string[]) {
      const retention = memberCacheRetention();
      return {
        team: team.id, role, preset: team.preset, cwd: team.worktree,
        definition: memberDefinition(team, presets, role, extraSkills),
        env: { PI_TEAM_ID: team.id, PI_CACHE_RETENTION: retention, [MEMBER_CACHE_ENV]: retention },
        projectTrusted: ctx.isProjectTrusted(),
        roleMax: presets[team.preset][role]?.max,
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
  /** The preset, its roles and the environment members of this main session need; throws when main mode is off. */
  roles(ctx: ExtensionContext): { preset: string; presets: Presets; available: Set<string>; env: Record<string, string> };
  cwd: string;
}
/** Main mode on the native runtime: the same member_* tools, for the main session's own team. */
export async function attachNativeMain(pi: ExtensionAPI, side: MainSide) {
  const { registerMemberTools, runDelivery } = await loadNativeRuntime();
  const delivery = runDelivery(pi, { team: side.team, isOwner: side.owns, ownerSession: () => { const id = side.team(); return id ? getLead(id)?.sessionId : undefined; } });
  registerMemberTools(pi, {
    team() {
      const id = side.team();
      if (!id) throw new Error('member_* tools work only in main mode (/team main <preset>).');
      return id;
    },
    delivery,
    prepare(role: string, ctx: ExtensionContext, extraSkills?: string[]) {
      const id = side.team();
      const { preset, presets, available, env } = side.roles(ctx);
      if (!id) throw new Error('member_* tools work only in main mode (/team main <preset>).');
      if (!available.has(role)) throw new Error(`Role ${role} is not available in preset ${preset}. Use one of: ${[...available].join(', ')}.`);
      const retention = memberCacheRetention();
      return {
        team: id, role, preset, cwd: ctx.cwd,
        definition: memberDefinition({ preset, worktree: side.cwd } as Team, presets, role, extraSkills, 'main', modelsEntry),
        env: { ...env, PI_CACHE_RETENTION: retention, [MEMBER_CACHE_ENV]: retention },
        projectTrusted: ctx.isProjectTrusted(),
        roleMax: presets[preset]?.[role]?.max,
      };
    },
  });
  return delivery;
}

