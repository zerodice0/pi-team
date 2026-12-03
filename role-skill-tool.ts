import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { join, resolve } from 'node:path';
import { Type } from 'typebox';
import type { Role } from './presets.ts';
import { getLead, getTeam, locked, RegistryLockBusy, root, teamDir, text, writeJson, type Participant } from './registry.ts';
import { coreSkills, skillCatalog } from './skills.ts';

export const roleSkillsTool = 'team_role_skills';
const entryType = 'pi-team-role-skills';
type Scope = { preset: string; roles: Record<string, Role> };
type SavedLoad = { role: string; callId?: string; bytes?: number; count?: number };
type Bundle = { reference: string; bytes: number; count: number };
type Loaded = Bundle & Pick<SavedLoad, 'callId'>;
const size = ({ bytes, count }: Bundle) => `${bytes} bytes of core skill text, ${count} catalog ${count === 1 ? 'skill' : 'skills'}`;

function resolveBundle(role: string, item: Role, cwd: string): Bundle {
  const wanted = new Set([...(item.core ?? []), ...(item.skills ?? [])]);
  const catalog = wanted.size ? skillCatalog(cwd) : [];
  const hidden = new Set(catalog.filter(s => s.disableModelInvocation && wanted.has(s.name)).map(s => s.name));
  const core = coreSkills([...new Set(item.core)].filter(name => !hidden.has(name)), cwd);
  const inlined = new Set(core.found.map(s => s.name));
  const names = new Set([...(item.skills ?? []), ...core.missing].filter(name => !inlined.has(name) && !hidden.has(name)));
  const skills = catalog.filter(s => names.delete(s.name));
  const bytes = core.found.reduce((sum, s) => sum + Buffer.byteLength(s.body), 0);
  const count = skills.length;
  const caveats = [names.size ? `Unavailable: ${[...names].join(', ')}.` : '',
    hidden.size ? `Hidden from model invocation (not loaded): ${[...hidden].join(', ')}.` : ''].filter(Boolean).join(' ');
  const bundle = { bytes, count, reference: '' };
  bundle.reference = bytes || count ? [
    `Loaded ${role} skills: ${size(bundle)}.`,
    ...core.found.map(s => `Core skill ${s.name} (resolve relative paths against ${s.dir}):\n\n${s.body}`),
    ...(skills.length ? [`Catalog skills (read when needed):\n${skills.map(s => `- ${s.name}: ${s.description}\n  Path: ${resolve(cwd, s.filePath)}`).join('\n')}`] : []),
    `${caveats ? `${caveats} ` : ''}Role tools are not included; delegate the role's actual work to a member.`,
  ].join('\n\n') : `${role} has no ${wanted.size ? 'loadable' : 'configured'} skills.${caveats ? ` ${caveats}` : ''}`;
  return bundle;
}

function savedLoad(value: unknown): SavedLoad | undefined {
  // Older sessions saved only the role names, with no matching load result to reuse.
  if (typeof value === 'string') return { role: value };
  if (!value || typeof value !== 'object' || !('role' in value) || typeof value.role !== 'string') return;
  return { role: value.role,
    callId: 'callId' in value && typeof value.callId === 'string' ? value.callId : undefined,
    bytes: 'bytes' in value && typeof value.bytes === 'number' ? value.bytes : undefined,
    count: 'count' in value && typeof value.count === 'number' ? value.count : undefined };
}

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
  const loaded = new Map<string, Loaded>();
  const save = (preset: string, roles: SavedLoad[]) => pi.appendEntry(entryType, { preset, roles });
  const snapshot = () => [...loaded].map(([role, { callId, bytes, count }]) => ({ role, callId, bytes, count }));
  const mirror = () => {
    try { publish([...loaded.keys()]); }
    catch (error) { if (!(error instanceof RegistryLockBusy)) throw error; }
  };
  const valid = (active: Scope, role: string) => role !== 'orchestrator' && Object.hasOwn(active.roles, role);

  const restore = (ctx: ExtensionContext) => {
    loaded.clear();
    const active = scope();
    if (!active) return;
    const branch = ctx.sessionManager.getBranch();
    const entry = branch.findLast(e => e.type === 'custom' && e.customType === entryType);
    const saved = entry?.type === 'custom' ? entry.data as { preset?: string; roles?: unknown } | undefined : undefined;
    if (saved?.preset === active.preset && Array.isArray(saved.roles)) {
      for (const value of saved.roles) {
        const load = savedLoad(value);
        if (!load || !valid(active, load.role) || loaded.has(load.role)) continue;
        // The unfiltered branch retains the original load result even after compaction.
        const result = load.callId && branch.findLast(e => e.type === 'message' && e.message.role === 'toolResult' &&
          e.message.toolName === roleSkillsTool && e.message.toolCallId === load.callId);
        if (result && result.type === 'message' && result.message.role === 'toolResult' && !result.message.isError) {
          const reference = result.message.content[0];
          if (reference?.type === 'text' && load.bytes !== undefined && load.count !== undefined) {
            loaded.set(load.role, { reference: reference.text, bytes: load.bytes, count: load.count, callId: load.callId });
            continue;
          }
        }
        const bundle = resolveBundle(load.role, active.roles[load.role], cwd);
        if (bundle.bytes || bundle.count) loaded.set(load.role, { ...bundle, callId: load.callId });
      }
    }
    mirror();
  };
  pi.on('session_tree', (_event, ctx) => restore(ctx));
  pi.on('session_shutdown', () => loaded.clear());
  pi.on('before_agent_start', (event, ctx) => {
    if (!loaded.size || !scope()) return;
    // Use the projected context: compaction can keep a load result, so its presence matters, not the compaction itself.
    const results = new Map(ctx.sessionManager.buildSessionProjection().messages.flatMap(message =>
      message.role === 'toolResult' && message.toolName === roleSkillsTool && !message.isError ? [[message.toolCallId, message.content[0]]] : []));
    for (const [role, bundle] of loaded) {
      const result = bundle.callId ? results.get(bundle.callId) : undefined;
      if (result?.type !== 'text' || result.text !== bundle.reference) event.systemPromptOptions.sections[`pi-team-role-skills-${role}`] = bundle.reference;
    }
  });
  pi.registerTool({
    name: roleSkillsTool, label: 'Role skills', defaultActive,
    description: 'Temporarily load or unload a member role’s skills (not its tools) for your own session, or list loaded roles and sizes. Load only when useful for your own work; delegate the role’s actual work to a member.',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('load'), Type.Literal('unload'), Type.Literal('list')]),
      role: Type.Optional(Type.String({ description: 'Member role from the active preset. Required for load or unload.' })),
    }),
    async execute(callId, { action, role }) {
      const active = scope();
      if (!active) throw new Error('team_role_skills is only available to a team lead or in main mode.');
      if (action === 'list') return text(loaded.size ? [...loaded].map(([name, bundle]) => `- ${name}: ${size(bundle)}`).join('\n') : 'No role skills loaded.');
      if (!role || !valid(active, role)) {
        const roles = Object.keys(active.roles).filter(name => valid(active, name));
        throw new Error(`${role ? `Unknown role ${role}.` : 'Provide a member role.'} Valid roles: ${roles.join(', ') || 'none'}.`);
      }
      if (action === 'unload') {
        if (!loaded.has(role)) return text(`${role} skills are not loaded.`);
        save(active.preset, snapshot().filter(load => load.role !== role));
        loaded.delete(role);
        mirror();
        return text(`Unloaded ${role} skills. The role's skills are no longer in effect. Skill text already in context stays until the next compaction and will not be re-added.`);
      }
      if (loaded.has(role)) return text(`${role} skills are already loaded.`);
      const bundle = resolveBundle(role, active.roles[role], cwd);
      if (!bundle.bytes && !bundle.count) return text(bundle.reference);
      save(active.preset, [...snapshot(), { role, callId, bytes: bundle.bytes, count: bundle.count }]);
      loaded.set(role, { ...bundle, callId });
      mirror();
      return text(bundle.reference);
    },
  });
  return {
    restore,
    clear(preset: string) {
      save(preset, []);
      loaded.clear();
    },
  };
}
