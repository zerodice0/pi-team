// A worktree team's lead on the native member runtime: turns the team's preset roles into launch
// requests and attaches the member_* tools and result delivery. index.ts imports this file only when
// the host uses the native runtime and the session is a lead, so other sessions never load it.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { dirname } from 'node:path';
import { memberCacheRetention } from './lifecycle.ts';
import { childEntry, imageDisabled, repositorySkillAssignments, roleAgent, type Presets } from './presets.ts';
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
    extensions: [entry, ...def.subagentOnlyExtensions],
    skillDirs: [...new Set(names.flatMap(name => byName.get(name) ?? []))],
  };
}

export async function attachNativeLead(pi: ExtensionAPI, team: Team, presets: Presets, owner: { row(): { pid: number; startedAt?: number } | undefined }) {
  const { registerMemberTools, runDelivery } = await loadNativeRuntime();
  const delivery = runDelivery(pi, {
    team: team.id,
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
