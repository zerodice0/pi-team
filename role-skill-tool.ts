import type { ExtensionAPI, ExtensionContext, Skill } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { Role } from './presets.ts';
import { getLead, getTeam, locked, root, teamDir, text, writeJson, type Participant } from './registry.ts';
import { coreSkills, skillCatalog } from './skills.ts';

export const roleSkillsTool = 'team_role_skills';
const entryType = 'pi-team-role-skills';
type Scope = { preset: string; roles: Record<string, Role> };
type Bundle = { body: string; bytes: number; skills: Skill[]; missing: string[] };

function resolveBundle(item: Role, cwd: string): Bundle {
  const core = coreSkills([...new Set(item.core)], cwd);
  const inlined = new Set(core.found.map(s => s.name));
  const names = new Set([...(item.skills ?? []), ...core.missing].filter(name => !inlined.has(name)));
  const skills = names.size ? skillCatalog(cwd).filter(s => !s.disableModelInvocation && names.delete(s.name)) : [];
  return {
    body: core.found.map(s => `Core skill ${s.name} (resolve relative paths against ${s.dir}):\n\n${s.body}`).join('\n\n'),
    bytes: core.found.reduce((bytes, s) => bytes + Buffer.byteLength(s.body), 0),
    skills, missing: [...names],
  };
}
const size = (bytes: number, count: number) => `${bytes} bytes of core skill text, ${count} catalog ${count === 1 ? 'skill' : 'skills'}`;

// The session entry is authoritative; the team record mirrors just the names for the panel and board.
export function writeLoadedRoleSkills(id: string, claim: Pick<Participant, 'pid' | 'sessionId' | 'startedAt'>, roles: string[]) {
  return locked(join(root, `.participants-${id}.lock`), () => {
    const team = getTeam(id);
    const lead = getLead(id);
    if (!team || !lead || lead.pid !== claim.pid || lead.sessionId !== claim.sessionId || lead.startedAt !== claim.startedAt ||
        (team.kind === 'main' && team.session !== claim.sessionId)) return false;
    if (JSON.stringify(team.loadedRoleSkills ?? []) !== JSON.stringify(roles)) {
      writeJson(join(teamDir(id), 'team.json'), { ...team, loadedRoleSkills: roles.length ? roles : undefined }, false);
    }
    return true;
  }, 3);
}

export function registerRoleSkills(pi: ExtensionAPI, cwd: string, scope: () => Scope | undefined,
  publish: (roles: string[]) => void, defaultActive: boolean) {
  const loaded = new Map<string, Bundle>();
  let baseCatalog: Skill[] = [];
  const save = (preset: string, roles: string[]) => pi.appendEntry(entryType, { preset, roles });
  const mutate = (catalog: Skill[], skills: Skill[]) => {
    let count = 0;
    for (const skill of skills) {
      const index = catalog.findIndex(s => s.name === skill.name && !s.disableModelInvocation);
      if (index === -1) catalog.push(skill);
      else if (catalog[index].filePath !== skill.filePath) catalog[index] = skill;
      else continue;
      count++;
    }
    return count;
  };
  const valid = (active: Scope, role: string) => role !== 'orchestrator' && Object.hasOwn(active.roles, role);

  pi.on('session_shutdown', () => { loaded.clear(); baseCatalog = []; });
  pi.on('before_agent_start', event => {
    const { sections, skills } = event.systemPromptOptions;
    baseCatalog = [...skills];
    // Pi starts from the base options on every run and diffs sections against the transcript.
    for (const [role, bundle] of loaded) {
      if (bundle.body) sections[`pi-team-role-skills-${role}`] = `Skill reference for the ${role} role. Delegate that role's actual work to a member.\n\n${bundle.body}`;
      mutate(skills, bundle.skills);
    }
  });
  pi.registerTool({
    name: roleSkillsTool, label: 'Role skills', defaultActive,
    description: 'Temporarily load or unload a member role’s skills (not its tools) for your own session, or list loaded roles and sizes. Load only when useful for your own work; delegate the role’s actual work to a member.',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('load'), Type.Literal('unload'), Type.Literal('list')]),
      role: Type.Optional(Type.String({ description: 'Member role from the active preset. Required for load or unload.' })),
    }),
    async execute(_id, { action, role }) {
      const active = scope();
      if (!active) throw new Error('team_role_skills is only available to a team lead or in main mode.');
      if (action === 'list') return text(loaded.size ? [...loaded].map(([name, bundle]) => `- ${name}: ${size(bundle.bytes, bundle.skills.length)}`).join('\n') : 'No role skills loaded.');
      if (!role || !valid(active, role)) {
        const roles = Object.keys(active.roles).filter(name => valid(active, name));
        throw new Error(`${role ? `Unknown role ${role}.` : 'Provide a member role.'} Valid roles: ${roles.join(', ') || 'none'}.`);
      }
      if (action === 'unload') {
        if (!loaded.has(role)) return text(`${role} skills are not loaded.`);
        const roles = [...loaded.keys()].filter(name => name !== role);
        publish(roles);
        save(active.preset, roles);
        loaded.delete(role);
        return text(`Unloaded ${role} skills for the next turn. Skill text already read stays in context until the next compaction.`);
      }
      if (loaded.has(role)) return text(`${role} skills are already loaded.`);
      const bundle = resolveBundle(active.roles[role], cwd);
      if (!bundle.bytes && !bundle.skills.length) return text(`${role} has no ${bundle.missing.length ? 'available' : 'configured'} skills.${bundle.missing.length ? ` Unavailable: ${bundle.missing.join(', ')}.` : ''}`);
      const catalog = [...baseCatalog];
      for (const prior of loaded.values()) mutate(catalog, prior.skills);
      const count = mutate(catalog, bundle.skills);
      const roles = [...loaded.keys(), role];
      publish(roles);
      save(active.preset, roles);
      loaded.set(role, bundle);
      return text(`Loaded ${role} skills for the next turn: ${size(bundle.bytes, count)} added to the prompt.${bundle.missing.length ? ` Unavailable: ${bundle.missing.join(', ')}.` : ''} Role tools are not included; delegate the role's actual work to a member.`);
    },
  });
  return {
    restore(ctx: ExtensionContext) {
      loaded.clear();
      const active = scope();
      if (!active) return;
      const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'custom' && e.customType === entryType);
      const saved = entry?.type === 'custom' ? entry.data as { preset?: string; roles?: unknown } | undefined : undefined;
      if (saved?.preset === active.preset && Array.isArray(saved.roles)) {
        for (const role of new Set(saved.roles)) {
          if (typeof role !== 'string' || !valid(active, role)) continue;
          const bundle = resolveBundle(active.roles[role], cwd);
          if (bundle.bytes || bundle.skills.length) loaded.set(role, bundle);
        }
      }
      publish([...loaded.keys()]);
    },
    clear(preset: string) {
      save(preset, []);
      loaded.clear();
    },
  };
}
