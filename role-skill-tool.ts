import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { Type } from 'typebox';
import type { Role } from './presets.ts';
import { getLead, getTeam, locked, RegistryLockBusy, root, text, writeTeam, type Participant } from './registry.ts';
import { coreSkills, listedRoleSkills, roleSkillCatalog } from './skills.ts';

export const roleSkillsTool = 'team_role_skills';
const entryType = 'pi-team-role-skills';
type Scope = { preset: string; roles: Record<string, Role> };
type LoadIdentity = { role: string; callId?: string; loadId?: string };
type Bundle = { reference: string; bytes: number; count: number };
type SavedLoad = LoadIdentity & Partial<Pick<Bundle, 'bytes' | 'count'>>;
type Loaded = LoadIdentity & Bundle;
type LoadDetails = { role?: string; loadId?: string };
const size = ({ bytes, count }: Pick<Bundle, 'bytes' | 'count'>) => `${bytes} bytes of core skill text, ${count} catalog ${count === 1 ? 'skill' : 'skills'}`;

function resolveBundle(role: string, item: Role, cwd: string): Bundle {
  const required = new Set([...(item.core ?? []), ...(item.skills ?? [])]);
  const optional = item.optionalSkills ?? [];
  const configured = required.size > 0 || optional.length > 0;
  const catalog = roleSkillCatalog(cwd);
  const installed = configured ? catalog() : [];
  const hidden = new Set(installed.filter(s => s.disableModelInvocation && required.has(s.name)).map(s => s.name));
  const core = coreSkills([...new Set(item.core)].filter(name => !hidden.has(name)), cwd, catalog);
  const inlined = new Set(core.found.map(s => s.name));
  const names = new Set(listedRoleSkills([...(item.skills ?? []), ...core.missing], optional, catalog)
    .filter(name => !inlined.has(name) && !hidden.has(name)));
  const skills = installed.filter(s => names.delete(s.name));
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
  ].join('\n\n') : `${role} has no ${configured ? 'loadable' : 'configured'} skills.${caveats ? ` ${caveats}` : ''}`;
  return bundle;
}

function savedLoad(value: unknown): SavedLoad | undefined {
  // Older sessions saved only the role names, with no matching load result to reuse.
  if (typeof value === 'string') return { role: value };
  if (!value || typeof value !== 'object' || !('role' in value) || typeof value.role !== 'string') return;
  return { role: value.role,
    callId: 'callId' in value && typeof value.callId === 'string' ? value.callId : undefined,
    loadId: 'loadId' in value && typeof value.loadId === 'string' ? value.loadId : undefined,
    bytes: 'bytes' in value && typeof value.bytes === 'number' ? value.bytes : undefined,
    count: 'count' in value && typeof value.count === 'number' ? value.count : undefined };
}

function loadReference(message: AgentMessage, load: SavedLoad): string | undefined {
  if (message.role !== 'toolResult' || message.toolName !== roleSkillsTool || message.isError || message.toolCallId !== load.callId) return;
  const content = message.content[0];
  if (content?.type !== 'text') return;
  const details = message.details;
  if (details && typeof details === 'object' && 'loadId' in details) {
    if (load.loadId && details.loadId === load.loadId && 'role' in details && details.role === load.role) return content.text;
    return;
  }
  // Before load IDs were stored, only successful loads used this heading. Do not treat a list or unload as a reference.
  if (!load.loadId && load.bytes !== undefined && load.count !== undefined &&
      content.text.startsWith(`Loaded ${load.role} skills: ${size({ bytes: load.bytes, count: load.count })}.\n\n`)) return content.text;
}

// The session entry is authoritative; the team record mirrors just the names for the panel and board.
export function writeLoadedRoleSkills(id: string, claim: Pick<Participant, 'pid' | 'sessionId' | 'startedAt'>, roles: string[]) {
  return locked(join(root, `.participants-${id}.lock`), () => {
    const team = getTeam(id);
    const lead = getLead(id);
    if (!team || !lead || lead.pid !== claim.pid || lead.sessionId !== claim.sessionId || lead.startedAt !== claim.startedAt ||
        (team.kind === 'main' && team.session !== claim.sessionId)) return false;
    if (JSON.stringify(team.loadedRoleSkills ?? []) !== JSON.stringify(roles)) {
      writeTeam({ ...team, loadedRoleSkills: roles.length ? roles : undefined }, false);
    }
    return true;
  }, 3);
}

export function registerRoleSkills(pi: ExtensionAPI, cwd: string, scope: () => Scope | undefined,
  publish: (roles: string[]) => void, defaultActive: boolean) {
  const loaded = new Map<string, Loaded>();
  const runSections = new Map<string, string>();
  const save = (preset: string, roles: SavedLoad[]) => pi.appendEntry(entryType, { preset, roles });
  const snapshot = () => [...loaded.values()].map(({ role, callId, loadId, bytes, count }) => ({ role, callId, loadId, bytes, count }));
  const hasLoadResult = (messages: AgentMessage[], load: Loaded) => messages.some(message => loadReference(message, load) === load.reference);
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
        const result = load.callId && branch.findLast(e => e.type === 'message' && loadReference(e.message, load) !== undefined);
        const reference = result && result.type === 'message' ? loadReference(result.message, load) : undefined;
        if (reference !== undefined && load.bytes !== undefined && load.count !== undefined) {
          loaded.set(load.role, { ...load, reference, bytes: load.bytes, count: load.count });
          continue;
        }
        const bundle = resolveBundle(load.role, active.roles[load.role], cwd);
        if (bundle.bytes || bundle.count) loaded.set(load.role, { ...load, ...bundle });
      }
    }
    mirror();
  };
  pi.on('session_tree', (_event, ctx) => restore(ctx));
  pi.on('session_shutdown', () => { loaded.clear(); runSections.clear(); });
  pi.on('before_agent_start', (event, ctx) => {
    runSections.clear();
    if (!loaded.size || !scope()) return;
    // Compaction can keep a load result. Only add a section if its content is no longer visible.
    const { messages } = ctx.sessionManager.buildSessionProjection();
    for (const [role, bundle] of loaded) {
      if (hasLoadResult(messages, bundle)) continue;
      event.systemPromptOptions.sections[`pi-team-role-skills-${role}`] = bundle.reference;
      runSections.set(role, bundle.reference);
    }
  });
  const parameters = Type.Object({
    action: Type.Union([Type.Literal('load'), Type.Literal('unload'), Type.Literal('list')]),
    role: Type.Optional(Type.String({ description: 'Member role from the active preset. Required for load or unload.' })),
  });
  pi.registerTool<typeof parameters, LoadDetails>({
    name: roleSkillsTool, label: 'Role skills', defaultActive,
    // A second load must see the first call's finalized result before deciding whether to replay it.
    executionMode: 'sequential',
    description: 'Temporarily load or unload a member role’s skills (not its tools) for your own session, or list loaded roles and sizes. Load only when useful for your own work; delegate the role’s actual work to a member.',
    parameters,
    async execute(callId, { action, role }, _signal, _update, ctx) {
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
      const prior = loaded.get(role);
      // Compaction can remove the result mid-run, without another chance to add a section.
      if (prior && (runSections.get(role) === prior.reference || hasLoadResult(ctx.sessionManager.buildSessionProjection().messages, prior))) {
        return text(`${role} skills are already loaded.`);
      }
      const bundle = prior ?? resolveBundle(role, active.roles[role], cwd);
      if (!bundle.bytes && !bundle.count) return text(bundle.reference);
      const load = { role, callId, loadId: randomUUID(), bytes: bundle.bytes, count: bundle.count };
      const roles = snapshot();
      save(active.preset, prior ? roles.map(saved => saved.role === role ? load : saved) : [...roles, load]);
      loaded.set(role, { ...bundle, ...load });
      mirror();
      return { ...text(bundle.reference), details: { role, loadId: load.loadId } };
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
