import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWriteStream, realpathSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { aliasHints, defaultTarget, delegate, readTargets, resolveTarget, showAliases, startNamed, type TeamTargets } from './aliases.ts';
import { board, status, widget } from './board.ts';
import { cacheRetention, closeGuide, closePlan, closeTeam, findSummary, goalProbe, memberCacheRetention, parseStart, refreshLeadPrompt, relaunchAsLead, report, resumeLead, retitle, setGoal, roleList, splitGoal, syncHerdrLabel } from './lifecycle.ts';
import { applyMainCache, cacheNotice, cacheReport, shellCache } from './cache.ts';
import { ago, cachedUsage, diskUsage, measure, removeRebuildable, size, staleTeams, usageLine } from './disk.ts';
import { mainMailTools, registerMailbox, send, type Address } from './mailbox.ts';
import { teamPanel } from './panel.ts';
import { herdrStatus, mainHerdrState } from './herdr-status.ts';
import { ensureEmbeddingChoice, registerEmbeddingPrompter } from './embedding.ts';
import { setupVerb } from './main-setup.ts';
import { searchSkills, type SkillVectors } from './skill-search.ts';
import type { SkillSearchRecord } from './skill-hits.ts';
import { decideTool, decisionActions, decisionUsage, registerDecisionSession } from './decision.ts';
import { oneLine } from './frame.ts';
import { maskSecrets } from './step.ts';
import { participant, type ParticipantRuntime } from './participant.ts';
import { authGaps, candidates, childEntry, generateAgents, imageDisabled, presetCatalog, presetView, readPresets, registerModels, repositorySkillAssignments, roleAgent, type Presets, type Role } from './presets.ts';
import { fallbackOffer, mainMode } from './main.ts';
import { effectiveModels, readOverrides } from './overrides.ts';
import { registerLeadRoute } from './lead-route.ts';
import { leadCompaction } from './compact.ts';
import { handoffClaimed, registerHandoffStatus } from './handoff.ts';
import { registerAutoHandoff } from './handoff/auto.ts';
import { trackHandoffWork } from './handoff/work.ts';
import { asker, holdClose, lostCloses, releaseClose } from './requests.ts';
import { routeCommand, teamTarget, type RouteTarget } from './routing.ts';
import { routesView } from './routes-view.ts';
import { watchUpdates } from './updates.ts';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { listedRoleSkills, repoSkills, repoSkillsForRole, roleSkillCatalog, skillSize } from './skills.ts';
import { registerRoleSkills, roleSkillsTool, writeLoadedRoleSkills } from './role-skill-tool.ts';
import { directMemberCall, hasWorkflow, resolveLaunchOutput, teamRunHint, type Launch } from './subagents.ts';
import { retroOptions, retroUsage, weeklyRetro } from './weekly-retro.ts';
import { opsUsage, registerTeamOps, runOps } from './repo-tools/ops.ts';
import { retroExport } from './retro-export.ts';
import { mergeRetros, readRetroHosts, remoteRetroWindow, saveRetroJson } from './retro-hosts.ts';
import { backfillStats, directWork, leadCheckMayRunLong, loadStats, recordMemberQuality, retroAsk, retroDraft, retroReport, roleSkills, statsReport, trackRun, writeRetro } from './stats.ts';
import { qualityInput } from './quality.ts';
import { clipText, errorCode, getLead, getTeam, git, hostPreset, isLive, members, requireWorktree, root, scopedTeams, teamDir, teams, teamTitle, text, writeJson, type FleetEntry, type Team } from './registry.ts';

interface Registration { dispose(): void }
interface RequiredExtensionAPI {
  registerRequiredChildExtensions(input: { sessionId: string; extensions: { id: string; path: string }[]; requireForAllRunners: boolean }): Registration;
}
async function requiredExtensions(): Promise<RequiredExtensionAPI> {
  const resolver = createRequire(join(getAgentDir(), 'npm', 'package.json'));
  const entry = resolver.resolve('pi-subagents/required-child-extensions');
  return import(pathToFileURL(entry).href);
}
// Keep canonical generated files discoverable while pinning live launches to the
// team's captured definition, even if another checkout regenerates that preset.
const scopedAgent = (team: Team, role: string) => `pi-team.${team.preset}-${role}.team-${team.id}`;
function registerRoleAgents(pi: ExtensionAPI, team: Team, presets: Presets) {
  const active = new Map<string, Registration>();
  const dispose = () => { for (const registration of active.values()) registration.dispose(); active.clear(); };
  pi.on('session_start', () => {
    // Read at each start, so skills the repository adds while the team runs reach members after /reload.
    const repo = repoSkills(team.worktree);
    const catalog = roleSkillCatalog(team.worktree);
    const roles = presets[team.preset];
    const assignments = repositorySkillAssignments(team.worktree, team.preset);
    try {
      for (const [role, item] of Object.entries(roles)) {
        if (role === 'orchestrator' || (role === 'image' && imageDisabled())) continue;
        const definition = roleAgent(team.preset, role, item, 'team', repoSkillsForRole(repo, assignments, role), catalog);
        const request: { version: 1; name: string; definition: object; result?: { ok: true; registration: Registration } | { ok: false; error: Error } } = {
          version: 1, name: scopedAgent(team, role), definition,
        };
        pi.events.emit('pi-subagents:runtime-agent-register:v1', request);
        if (!request.result) throw new Error('pi-team requires the pi-subagents 0.90 runtime agent API.');
        if (!request.result.ok) throw request.result.error;
        active.set(role, request.result.registration);
      }
    } catch (e) { dispose(); throw e; }
  });
  pi.on('session_shutdown', dispose);
  return active;
}
// Installed skills only: no network and no installs while a team runs.
export function registerTeamSkills(pi: ExtensionAPI, roles: Record<string, Role>, cwd: string, preset?: string) {
  const skillVectors: SkillVectors = new Map();
  pi.registerTool({ name: 'team_skills', label: 'Team skills',
    description: 'Search installed skills to give a member extra ones. Shows each match with its size and how often members of a role read it. Pass role to see that role\'s default skills.',
    parameters: Type.Object({ query: Type.Optional(Type.String()), role: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })) }),
    async execute(_id, p) {
      if (p.role && (!Object.hasOwn(roles, p.role) || p.role === 'orchestrator')) throw new Error(`Unknown role ${p.role}. Use one of: ${Object.keys(roles).filter(r => r !== 'orchestrator').join(', ')}.`);
      const stats = loadStats();
      const usage = p.role ? new Map(roleSkills(stats, p.role).uses.map(u => [u.name, u])) : undefined;
      const catalog = roleSkillCatalog(cwd);
      const query = (p.query ?? '').trim();
      // With a query, meaning decides the order when an embedding server answers; otherwise the keyword filter runs.
      const found = query ? await searchSkills(catalog(), query, skillVectors) : undefined;
      const matches = found?.skills ?? catalog();
      const limit = p.limit ?? 15;
      const shown = matches.slice(0, limit);
      const lines = shown.map(s => {
        const u = usage?.get(s.name);
        return `- ${s.name} (${Math.round(skillSize(s) / 1000)}k chars${u ? `; ${p.role} read it in ${u.read} of ${Math.max(u.listed, u.read)} runs` : ''}): ${s.description.replace(/\s+/g, ' ').slice(0, 220)}`;
      });
      const item = p.role ? roles[p.role] : undefined;
      const repo = p.role && item ? repoSkillsForRole(repoSkills(cwd), preset ? repositorySkillAssignments(cwd, preset) : undefined, p.role) : undefined;
      const allowed = (name: string) => !repo?.excluded?.includes(name);
      const core = (item?.core ?? []).filter(allowed);
      const defaults = item ? listedRoleSkills([...(item.skills ?? []), ...(repo?.names ?? []), ...(repo?.hostNames ?? [])], item.optionalSkills ?? [], catalog)
        .filter(name => allowed(name) && !core.includes(name)) : undefined;
      const reply = text([
        ...(defaults ? [`${p.role} default skills: ${defaults.length ? defaults.join(', ') : 'none'}${core.length ? `; core skills already in its prompt (do not list them): ${core.join(', ')}` : ''}`] : []),
        ...(found ? [`Search method: ${found.method}.`] : []),
        `${matches.length} installed skills ${found && found.method.startsWith('semantic') ? 'ranked' : 'match'}${matches.length > lines.length ? ` (showing ${lines.length})` : ''}.`, ...lines,
        'To add skills for one member, pass subagent skill: [default skills..., extra skills...]; the list replaces the role defaults. Every listed skill costs its description on each turn and its body once read, so add only what this task needs.',
      ].join('\n'));
      // The order is kept in the lead's run record so the retro can compare it with what members then use.
      const skillSearch: Omit<SkillSearchRecord, 'at'> = { method: !found ? 'no-query' : found.semantic ? 'semantic' : 'fallback', limit, shown: shown.map(s => s.name),
        ...(query ? { query: maskSecrets(query).slice(0, 200) } : {}), ...(p.role ? { role: p.role } : {}), ...(found?.reason ? { reason: maskSecrets(found.reason).slice(0, 300) } : {}) };
      return { ...reply, details: { skillSearch } };
    } });
}
// A lead that reads, builds or checks by itself pays for its whole context on every call: on
// 2026-11-26 a lead with a 250k context ran bash 247 times, 78% of its cost. Small work is the lead's
// own, but a burst of calls means a job has outgrown it; say so once in a while. Shown to the user too.
function watchDirectWork(pi: ExtensionAPI) {
  const limit = Number(process.env.PI_TEAM_LEAD_DIRECT_WARN ?? 10);
  if (!(limit > 0)) return;
  const window = 10 * 60_000;
  const quiet = 30 * 60_000;
  let calls: { at: number; tool: string }[] = [];
  let warnedAt = 0;
  const timed = new Map<string, unknown>();
  const count = (tool: string, ctx: ExtensionContext) => {
    const now = Date.now();
    calls = [...calls.filter(c => now - c.at < window), { at: now, tool }];
    if (calls.length < limit || now - warnedAt < quiet) return;
    warnedAt = now;
    const counts = calls.reduce<Record<string, number>>((m, c) => (m[c.tool] = (m[c.tool] ?? 0) + 1, m), {});
    const tokens = ctx.getContextUsage()?.tokens;
    pi.sendMessage({ customType: 'pi-team-lean', display: true, details: { counts },
      content: `pi-team: you ran ${calls.length} tool calls yourself in the last 10 minutes (${Object.entries(counts).map(([t, n]) => `${t} ${n}`).join(', ')})${tokens ? ` with a ${Math.round(tokens / 1000)}k-token context that every call re-reads` : ''}. That is past small work: brief the member whose field fits with what you found so far (paths, findings, what failed), or resume the member that did the last round, and work from its summary. Builds, long-running tests, device runs and long logs always go to a member.` },
    { deliverAs: 'steer' });
    calls = [];
  };
  pi.on('tool_execution_start', (e, ctx) => {
    if (directWork(e.toolName, e.args)) count(e.toolName, ctx);
    else if (leadCheckMayRunLong(e.toolName, e.args)) timed.set(e.toolCallId, e.args);
  });
  pi.on('tool_execution_end', (e, ctx) => {
    if (timed.has(e.toolCallId) && e.durationMs !== undefined && directWork(e.toolName, timed.get(e.toolCallId), e.durationMs)) count(e.toolName, ctx);
    timed.delete(e.toolCallId);
  });
}
function teamStatus(ctx: ExtensionContext, select?: string) {
  if (!select) {
    const scope = scopedTeams(ctx.cwd, { session: ctx.sessionManager.getSessionId() });
    return [...scope.here, ...scope.elsewhere].map(t => {
      const info = status(t);
      return { id: t.id, preset: t.preset, state: info.decision ? 'needs-you' : info.state, decision: info.decision, worktree: t.worktree, branch: info.team.branch, workspace: t.workspace,
        diff: t.kind === 'main' ? undefined : info.diff, members: info.rows.length, messages: info.sent.length };
    });
  }
  const team = getTeam(select);
  const summary = team?.kind === 'main' ? undefined : findSummary(select);
  if (!team && !summary) throw new Error(`No team or summary found for ${select}.`);
  if (!team) return { summary };
  const info = status(team);
  return { team: info.team, state: info.decision ? 'needs-you' : info.state, decision: info.decision, lead: info.lead, members: info.rows, diff: team.kind === 'main' ? undefined : info.diff, messages: info.sent.length, summary };
}
function presetNotes(ctx: ExtensionContext, targets: TeamTargets, cwd: string, input?: string) {
  try {
    const { preset } = resolveTarget(targets, defaultTarget(input));
    const { presets, warnings } = presetCatalog(cwd);
    const gaps = authGaps(presets[preset] ?? {}, ctx.modelRegistry);
    return [...(warnings[preset] ?? []), ...(gaps.length ? [
      `Note: on this host ${preset} is not on its first choice for ${gaps.join(', ')}. A preset for the signed-in accounts (for example claude or codex) avoids that.`,
    ] : [])].map(note => `\n${note}`).join('');
  } catch { return ''; }
}
function registerMainLoader(pi: ExtensionAPI, refresh: () => void, targets: TeamTargets, cwd: string,
  enableMail: () => void, sender: () => Address | undefined) {
  const hints = aliasHints(targets);
  const activation = hints
    ? `Only call when the user expressly asks you to create or manage a Pi team or to delegate work to a named team. Configured team aliases: ${hints}. Use team_delegate for named-team delegation even if the team already exists.`
    : 'Only call when the user expressly asks you to create or manage a Pi team.';
  const toolNames = ['team_start', 'team_status', 'team_send', 'team_delegate', 'team_close'];
  // People tell teams apart by title; the name only becomes the branch and address.
  const title = Type.Optional(Type.String({ description: 'Short title of the work for the panel, board and Herdr, in the user\'s language, about 15-40 characters, e.g. "폴더블 시뮬레이터 동작 검증". Always give one for a new team.' }));
  const name = Type.Optional(Type.String({ description: 'Team ID for the branch and addresses: 2-4 English words, e.g. foldable-sim-check (lowercased and hyphenated, at most 32 characters). Always give one for a new team unless you name an alias.' }));
  let installed = false;
  // Set while the session shuts down, so a dialog cut off by it is not taken for the user's answer.
  let ending = false;
  pi.on('session_shutdown', () => { installed = false; ending = true; });
  pi.on('session_start', () => { ending = false; });
  pi.registerTool({ name: 'team_enable', label: 'Enable team tools',
    description: `${activation} Enables ${toolNames.join(', ')} without changing model or subagent tools.`, parameters: Type.Object({}),
    async execute() {
      if (!installed) {
        pi.registerTool({ name: 'team_start', label: 'Start team', description: 'Create a new Pi team from a preset or alias and give the user its interactive lead. Only when explicitly requested.',
          parameters: Type.Object({ preset: Type.Optional(Type.String({ description: `Preset or alias. Omit it unless the user named one; the team then uses this host's default preset${hostPreset() ? ` (now ${hostPreset()})` : ''}.` })), title, name, base: Type.Optional(Type.String()), fromDirty: Type.Optional(Type.Boolean()), goal: Type.String(), icon: Type.Optional(Type.String({ description: 'One emoji that identifies the team, if the user asked for one.' })) }),
          async execute(_id, p, _signal, _update, ctx) { const result = startNamed(ctx.cwd, targets, { ...p, preset: p.preset ?? '' }); refresh(); return text(result + presetNotes(ctx, targets, cwd, p.preset)); } });
        pi.registerTool({ name: 'team_status', label: 'Team status', description: 'Read active team registry or the selected team summary.', parameters: Type.Object({ team: Type.Optional(Type.String()) }),
          async execute(_id, p, _signal, _update, ctx) { return text(JSON.stringify(teamStatus(ctx, p.team))); } });
        pi.registerTool({ name: 'team_delegate', label: 'Delegate to a team', description: 'Use this for every request to assign work to a named team, including follow-up assignments. Pass the alias key or natural-language name even if you know an existing team ID. This tool selects the current team or starts one. A bare preset starts a new team. Ask the user before using fromDirty. Relay any lead launch command to the user.',
          parameters: Type.Object({ team: Type.String(), task: Type.String(), title, name, fromDirty: Type.Optional(Type.Boolean({ default: false })) }),
          async execute(_id, p, _signal, _update, ctx) {
            const result = delegate(ctx.cwd, targets, p.team, p.task, p.fromDirty, { title: p.title, name: p.name }, sender());
            refresh();
            return text(result + presetNotes(ctx, targets, cwd, p.team));
          } });
        // Closing removes a worktree and maybe a branch, so the user confirms every call in a dialog.
        pi.registerTool({ name: 'team_close', label: 'Close team',
          description: 'Close a team the user asked you to close: archive its record and artifacts/, remove its worktree and delete its branch if merged. The user confirms in a dialog. confirmLead closes while the lead still runs, confirmUnmerged removes the worktree of an unmerged branch (the branch stays), keepWorktree archives the team but keeps the worktree and branch for the repository\'s own cleanup. Only when the user expressly asks; never to tidy up on your own.',
          parameters: Type.Object({ team: Type.String(), confirmLead: Type.Optional(Type.Boolean()), confirmUnmerged: Type.Optional(Type.Boolean()), keepWorktree: Type.Optional(Type.Boolean()) }),
          async execute(_id, p, _signal, _update, ctx) {
            const target = getTeam(p.team);
            if (target) requireWorktree(target, 'close');
            if (!ctx.hasUI) throw new Error(`Closing needs the user's confirmation in interactive pi. Ask the user to run /team close ${p.team}.`);
            const flags = [p.confirmLead && '--confirm-lead', p.confirmUnmerged && '--confirm-unmerged', p.keepWorktree && '--keep-worktree'].filter(Boolean).join(' ');
            const who = asker(ctx.cwd);
            const sessionId = ctx.sessionManager.getSessionId();
            holdClose({ team: p.team, flags, at: Date.now(), sessionId, who });
            let ok = false;
            try { ok = await ctx.ui.confirm(`${who} Close team ${p.team}${flags ? ` (${flags})` : ''}?`, closePlan(p.team, !!p.keepWorktree)); }
            // A session that is ending did not get the user's answer: keep the record for its next start.
            finally { if (!ending) releaseClose(sessionId, p.team); }
            if (!ok) return text(`The user declined; team ${p.team} is still open.`);
            const result = closeTeam(p.team, !!p.confirmLead, !!p.confirmUnmerged, !!p.keepWorktree);
            refresh();
            return text(result);
          } });
        installed = true;
      }
      enableMail();
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...toolNames])]);
      return text(`Enabled ${toolNames.join(', ')}.`);
    } });
}
function snapshots(pi: ExtensionAPI, team: Team) {
  let timer: NodeJS.Timeout | undefined;
  let cancelReply: (() => void) | undefined;
  let fleet: FleetEntry[] = [];
  let lastTick = 0;
  const publish = () => {
    if (!getTeam(team.id)) return;
    try { writeJson(join(teamDir(team.id), 'members.json'), { at: Date.now(), members: members(team.id), fleet }, false); }
    catch (e) { if (errorCode(e) !== 'ENOENT' || getTeam(team.id)) throw e; }
  };
  const tick = () => {
    const seq = ++lastTick;
    cancelReply?.();
    const requestId = randomUUID();
    cancelReply = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, value => {
      if (seq !== lastTick) return;
      const r = value as { success?: boolean; data?: { fleet?: { entries?: FleetEntry[] } } };
      if (r.success && Array.isArray(r.data?.fleet?.entries)) { fleet = r.data.fleet.entries; publish(); }
      cancelReply?.(); cancelReply = undefined;
    });
    pi.events.emit('subagents:rpc:v1:request', { version: 1, requestId, method: 'status', params: {} });
    publish();
  };
  pi.on('session_start', (_e, ctx) => {
    const safe = () => { try { tick(); } catch (e) { if (ctx.hasUI) ctx.ui.notify(String(e), 'warning'); else console.error(e); } };
    timer = setInterval(safe, 2000).unref();
    safe();
  });
  pi.on('session_shutdown', () => { clearInterval(timer); cancelReply?.(); });
}
export function guardDelegation(pi: ExtensionAPI, team: Team, presets: Presets, active: Map<string, Registration>, reopened: () => void) {
  const pending = new Map<string, string | undefined>();
  const prefix = `pi-team.${team.preset}-`;
  const suffix = `.team-${team.id}`;
  const roleOf = (agent: unknown) => {
    const name = typeof agent === 'string' && agent.startsWith(prefix) ? agent.slice(prefix.length) : '';
    return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  };
  const isMemberLaunch = (payload: unknown) => {
    const agent = (payload as { agent?: unknown } | undefined)?.agent;
    return typeof agent === 'string' && agent.startsWith(`pi-team.${team.preset}-`) && agent.endsWith(`.team-${team.id}`);
  };
  const offAsync = pi.events.on('subagent:async-started', event => { if (isMemberLaunch(event)) reopened(); });
  const offForeground = pi.events.on('task:subagent:lifecycle', event => {
    if ((event as { status?: unknown } | undefined)?.status === 'started' && isMemberLaunch(event)) reopened();
  });
  pi.on('session_shutdown', () => { offAsync(); offForeground(); });
  pi.on('tool_call', (e, ctx) => {
    if (e.toolName !== 'subagent') return;
    const input = e.input as Launch & Record<string, unknown>;
    const block = (reason: string) => ({ block: true, reason });
    const options = input.options && typeof input.options === 'object' ? input.options : {};
    if (hasWorkflow(input)) {
      const role = roleOf(input.agent);
      const example = active.has(role) ? role : [...active.keys()][0];
      return block(directMemberCall(`${prefix}${example ?? '<role>'}`));
    }
    if (Object.hasOwn(input, 'model') || Object.hasOwn(options, 'model')) return block('Let the team role virtual model choose the physical model; do not pass model.');
    if (typeof input.action === 'string' && input.agent === undefined && ['guide', 'status', 'children.list', 'steer', 'interrupt', 'stop'].includes(input.action)) return;
    // A resumed child keeps its team agent, model, tools and worktree; the member extension checks them again.
    if (input.action === 'resume' && input.agent === undefined) {
      if (['agent', 'model', 'cwd', 'worktree', 'runner', 'profile', 'machine', 'tasks', 'chain', 'script', 'extensions', 'subagentOnlyExtensions'].some(k => Object.hasOwn(input, k) || Object.hasOwn(options, k))) return block('Resume a team member with only its run id and a message.');
      pending.set(e.toolCallId, undefined);
      return;
    }
    const role = roleOf(input.agent);
    if (!role || role === 'orchestrator' || !Object.hasOwn(presets[team.preset], role)) return block(`Unknown team agent ${String(input.agent)}. Use one of: ${roleList(presets, team.preset).join(', ')}.`);
    if (role === 'image' && imageDisabled()) return block(`Image role disabled: ${imageDisabled()}`);
    if (input.action || ['args', 'cwd', 'worktree', 'runner', 'profile', 'machine', 'gate', 'tasks', 'chain', 'script', 'isolation', 'agentScope', 'extensions', 'subagentOnlyExtensions'].some(k => Object.hasOwn(input, k) || Object.hasOwn(options, k))) {
      return block('Run a direct team role in this worktree without alternate launch options.');
    }
    if (!active.has(role)) return block(`Team role ${role} is not registered in this session.`);
    const max = presets[team.preset][role].max;
    if (max && members(team.id).filter(m => m.role === role && isLive(m)).length + [...pending.values()].filter(r => r === role).length >= max) return block(`${role}: maximum ${max} concurrent members.`);
    resolveLaunchOutput(input, ctx.cwd);
    pending.set(e.toolCallId, role);
    input.agent = scopedAgent(team, role);
  });
  pi.on('tool_result', e => {
    if (e.toolName === 'subagent' && pending.delete(e.toolCallId) && !e.isError) reopened();
    return teamRunHint(pi, e);
  });
  pi.on('agent_settled', () => pending.clear());
}
// Notes for a session that is not a lead.
// - A plain `pi` in a team's worktree, or one that resumed the lead's session file, looks like the
//   lead but runs as a main session: no lead.json, mail, lead prompt or team stats, and its
//   pi-team.<role> agents do not belong to that worktree team. That is how a restarted lead went unnoticed.
// - On startup, open teams whose lead has been gone for a day, the ones that fill disks unnoticed.
// The team whose lead session file this is, when that lead is not running.
export function leadSessionOf(file?: string) {
  if (!file) return undefined;
  return teams().filter(t => t.kind !== 'main').find(t => { const lead = getLead(t.id); return lead?.sessionFile === file && !(isLive(lead) && lead.state !== 'stopped'); });
}
export function startNotes(ctx: Pick<ExtensionContext, 'cwd' | 'sessionManager'>, reason: string): [string, 'warning' | 'info'][] {
  const notes: [string, 'warning' | 'info'][] = [];
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const cwd = real(ctx.cwd);
  const file = ctx.sessionManager.getSessionFile();
  const all = teams().filter(t => t.kind !== 'main');
  const own = all.find(t => real(t.worktree) === cwd || (file && getLead(t.id)?.sessionFile === file));
  if (own) notes.push([`pi-team: this session is in team ${own.id}'s ${real(own.worktree) === cwd ? 'worktree' : 'lead session'} but is not running as its lead, so team mail, the lead prompt and team records are off, and pi-team.<role> agents here do not belong to that worktree team. Exit, then run /team resume ${own.id} from the main session.`, 'warning']);
  if (reason !== 'startup' || own) return notes;
  const stale = staleTeams();
  for (const { team } of stale) diskUsage(team); // refresh sizes in the background for the board
  if (stale.length) notes.push([`pi-team: ${stale.length} open team${stale.length === 1 ? ' has' : 's have'} had no lead for over a day:\n${stale.map(({ team, offline }) => {
    const u = cachedUsage(team.id);
    return `- ${team.id} (offline ${ago(offline)}${u ? `, ${usageLine(u)}` : ''})`;
  }).join('\n')}\nResume with /team resume <team>, free builds with /team clean <team>, or finish with /team close <team>.`, 'warning']);
  return notes;
}
const closeFlags = ['--confirm-lead', '--confirm-unmerged', '--keep-worktree'];
// Completions for /team: the subcommand, then team IDs, presets or fixed words where an argument takes one.
const leadVerbs = ['board', 'panel', 'routes', 'effort', 'model', 'preset', 'stats', 'retro', 'decision', 'send', 'title', 'goal', 'done', 'clean', 'cache', 'setup', 'close'];
const mainVerbs = ['board', 'panel', 'routes', 'effort', 'model', 'preset', 'stats', 'retro', 'decision', 'send', 'title', 'goal', 'clean', 'cache', 'setup', 'main', 'start', 'delegate', 'alias', 'collect', 'resume', 'close'];
export function teamCompletions(prefix: string, lead: boolean, cwd: string): AutocompleteItem[] | null {
  const words = prefix.split(/\s+/);
  const last = words.pop() ?? '';
  const done = words.join(' ');
  const pick = (values: string[]) => {
    const items = [...new Set(values)].filter(v => v.startsWith(last)).map(v => ({ value: done ? `${done} ${v}` : v, label: v }));
    return items.length ? items : null;
  };
  try {
    if (!words.length) return pick(lead ? leadVerbs : mainVerbs);
    const [verb] = words;
    const ids = () => teams().filter(t => verb === 'stats' || t.kind !== 'main').map(t => t.id);
    const presetNames = () => Object.keys(presetCatalog(cwd).presets);
    if (words.length === 1) {
      if (['close', 'resume', 'collect', 'clean', 'title', 'goal'].includes(verb) && !(lead && verb !== 'clean')) return pick(ids());
      if (verb === 'panel') return pick(['on', 'off', 'reset']);
      if (verb === 'decision') return pick(decisionActions);
      if (verb === 'preset') return pick(['show', 'use', 'reset']);
      if (verb === 'main') return pick([...presetNames(), 'off']);
      if (verb === 'start' || verb === 'delegate') return pick(presetNames());
      if (verb === 'stats') return pick(['import', 'retro']);
      if (verb === 'alias') return pick(['show']);
    }
    if (verb === 'retro' && words.at(-1) !== '--since') return pick(['--since', '--all', '--json', '--hosts'].filter(flag =>
      !words.includes(flag) && (!['--json', '--hosts'].includes(flag) || !words.some(word => word === '--json' || word === '--hosts'))));
    if (verb === 'close' && words.length >= 2) return pick(closeFlags.filter(f => !words.includes(f)));
    if (verb === 'preset' && words.length === 2 && ['show', 'use'].includes(words[1])) return pick(presetNames());
    if (verb === 'stats' && words.length === 2 && words[1] === 'retro') return pick(ids());
  } catch { /* completions are a convenience */ }
  return null;
}
export function registerTeamReport(pi: ExtensionAPI, team: Team, markDone: () => void) {
  pi.registerTool({ name: 'team_report', label: 'Team report', description: 'Save the team summary and gathered outcomes to summary.md. Use status done on completion.',
    parameters: Type.Object({ summary: Type.String(), status: Type.String(), quality: Type.Optional(qualityInput) }),
    async execute(_id, p) {
      let note: string | undefined;
      if (p.quality) {
        try { note = recordMemberQuality(team.id, p.quality, 'team_report'); }
        catch (error) { note = `Quality recording did not complete: ${error instanceof Error ? error.message : String(error)}`; }
      }
      const path = report(team, p.summary, p.status);
      const outcome = note ? `${path}\n${note}` : path;
      if (p.status !== 'done') return text(outcome);
      markDone();
      const retro = retroDraft(team.id);
      const retroPath = writeRetro(team.id, retro.text);
      const close = `- ${closeGuide(team.id)}`;
      if (retro.hasSignals) return text([outcome, '', retro.text, '', retroAsk, close].join('\n'));
      const saved = retroPath ? `Retrospective saved to ${retroPath}: no signals.` : 'Retrospective could not be saved: no signals.';
      return text([outcome, '', saved, close].join('\n'));
    } });
}
const oneShotPrint = (argv: string[]) => argv.includes('--no-session') && (argv.includes('-p') || argv.includes('--print'));
export function standaloneRetro(argv: string[]) {
  return oneShotPrint(argv) && /^\/team\s+retro(?:\s|$)/.test(argv.at(-1) ?? '');
}
export function standalonePresetShow(argv: string[]) {
  return oneShotPrint(argv) && /^\/team\s+preset\s+show(?:\s+\S+)?$/.test(argv.at(-1) ?? '');
}
const configRoot = (cwd: string) => { try { return git(cwd, ['rev-parse', '--show-toplevel']); } catch { return cwd; } };
async function printCommandOutput(ctx: Pick<ExtensionContext, 'hasUI' | 'ui'>, text: string) {
  if (ctx.hasUI) { ctx.ui.notify(text, 'info'); return; }
  // Pi redirects ordinary extension stdout to stderr in print mode. This is command output,
  // not an extension diagnostic; write it to the original descriptor and wait for it to flush.
  const out = createWriteStream('', { fd: 1, autoClose: false });
  const flushed = finished(out, { cleanup: true });
  out.end(`${text}\n`);
  await flushed;
}
async function runRetroCommand(args: string, ctx: Pick<ExtensionContext, 'hasUI' | 'ui'>) {
  const now = new Date();
  const options = retroOptions(args, now);
  const output = (text: string) => printCommandOutput(ctx, text);
  if (options.mode === 'text') return output(weeklyRetro(args, root, now));
  if (options.mode === 'json') {
    const window = remoteRetroWindow() ?? { since: options.since, now };
    const report = await retroExport(window.since, options.all, root, window.now);
    return output(ctx.hasUI ? `Retro JSON: ${saveRetroJson(report)}` : JSON.stringify(report));
  }
  const destinations = readRetroHosts();
  const local = await retroExport(options.since, options.all, root, now);
  const merged = await mergeRetros(local, destinations, options.all);
  const path = saveRetroJson(merged);
  const failed = merged.hosts.filter(item => 'error' in item);
  return output([`Retro JSON: ${path}`, ...failed.map(item => `${item.destination}: ${item.error}`)].join('\n'));
}
const EMBEDDING_PROMPTER = 'pi-team';
export default async function piTeam(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === '1') return; // The required child extension owns member mode.
  // pi-autolearn registers the same question at 100: it asks when it is installed, and this extension asks only when it is not.
  registerEmbeddingPrompter(EMBEDDING_PROMPTER, 50);
  const argv = process.argv.slice(2);
  if (standaloneRetro(argv)) {
    // A one-shot read-only export must not create a main team or prune records at startup.
    pi.registerCommand('team', { description: 'Read recorded team activity', handler(input, ctx) {
      const match = /^retro(?:\s+([\s\S]*))?$/.exec(input.trim());
      if (!match) throw new Error(`Usage: ${retroUsage}`);
      return runRetroCommand(match[1] ?? '', ctx);
    } });
    return;
  }
  const mode = process.env.PI_TEAM_ROLE;
  if (!mode && standalonePresetShow(argv)) {
    pi.registerCommand('team', { description: 'Inspect team presets', handler(input, ctx) {
      const match = /^preset\s+show(?:\s+(\S+))?$/.exec(input.trim());
      if (!match) throw new Error('Usage: /team preset show [preset]');
      const catalog = presetCatalog(configRoot(ctx.cwd));
      return printCommandOutput(ctx, presetView(catalog.presets, ctx, match[1], catalog));
    } });
    return;
  }
  if (mode && mode !== 'lead') throw new Error(`Unsupported PI_TEAM_ROLE: ${mode}`);
  const id = mode ? process.env.PI_TEAM_ID : undefined;
  const team = id ? getTeam(id) : undefined;
  if (team) requireWorktree(team, 'launch a worktree lead for');
  if (mode && !team) throw new Error(`No registered team for PI_TEAM_ID=${id ?? ''}.`);
  const cwd = team?.worktree ?? process.cwd();
  const configCwd = team ? cwd : configRoot(cwd);
  const presets = readPresets(configCwd, team?.id);
  const targets = team ? undefined : readTargets(configCwd, presets);
  let state: ParticipantRuntime | undefined;
  const refresh = widget(pi, { team: team?.id, mainPreset: () => main?.preset(), test: () => state?.progress() ?? main?.progress(), onClick: ctx => panel.toggle(ctx) });
  watchUpdates(pi, 'pi-team');
  const panel = teamPanel(pi, team?.id);
  const sender = () => main?.owner();
  const mainMail = targets ? mainMailTools(pi, sender) : undefined;
  const main: ReturnType<typeof mainMode> | undefined = mainMail && mainMode(pi, () => presetCatalog(configCwd), configCwd, mainMail.mode, refresh);
  const handoffWork = trackHandoffWork(pi);
  if (!team) registerHandoffStatus(pi, (ctx, action) => {
    const preset = main?.preset();
    const noRun = handoffWork.noRun();
    return preset ? { kind: 'main', preset, teamId: main!.owner()?.team, switchReady: true, noRun: noRun && main!.handoffNoRun(),
      clear: action === 'release' ? main!.handoff(ctx, action) : handoffWork.clear(ctx) && main!.handoff(ctx, action) }
      : { kind: 'ordinary', noRun, clear: action === 'check' && handoffWork.clear(ctx) };
  });
  // Main mode restores its preset in its own session_start, which runs before this one.
  if (main) {
    pi.on('session_start', () => refresh());
    herdrStatus(pi, () => main.owner()?.team, main.state);
  }
  if (targets && mainMail) {
    registerModels(pi, presets, undefined, { skipOrchestrator: true });
    registerMainLoader(pi, refresh, targets, configCwd, mainMail.load, sender);
    generateAgents(presets);
  }
  if (!team) applyMainCache();
  if (!team) pi.on('session_start', async (event, ctx) => {
    const restored = leadSessionOf(ctx.sessionManager.getSessionFile());
    if (restored) {
      // pi-ai reads PI_CACHE_RETENTION on every request, so this keeps the lead's large context on the
      // 1-hour cache even if the user stays in this session.
      // The shell's values win; main.json's (main sessions only) must not apply to a lead's conversation.
      if (!shellCache.lead) process.env.PI_CACHE_RETENTION = cacheRetention();
      if (!shellCache.member) process.env.PI_SUBAGENT_CACHE_RETENTION = memberCacheRetention();
      const pane = process.env.HERDR_PANE_ID;
      if (ctx.hasUI && pane && process.env.HERDR_ENV === '1') {
        const ok = await ctx.ui.confirm(`${asker(ctx.cwd, 'session')} Restart as the lead of ${restored.id}?`,
          `This is the lead session of team ${restored.id} ("${teamTitle(restored)}"), opened without the team settings, as Herdr does when it restores panes. It runs as a plain session: no team mail or lead prompt, no lead compaction, and members do not belong to the team.\nYes: pi exits and the lead starts again on this session in this pane with the team settings.`);
        if (ok) {
          try { relaunchAsLead(restored.id, pane); ctx.ui.notify(`pi-team: restarting as the lead of ${restored.id}...`, 'info'); ctx.shutdown(); return; }
          catch (e) { ctx.ui.notify(`pi-team: could not restart as the lead: ${e instanceof Error ? e.message : String(e)}`, 'error'); }
        }
      }
    }
    if (ctx.hasUI) for (const [text, level] of startNotes(ctx, event.reason)) ctx.ui.notify(text, level);
    // A close request whose dialog was open when this session last ended never ran.
    for (const lost of lostCloses(ctx.sessionManager.getSessionId())) {
      const open = !!getTeam(lost.team);
      const when = new Date(lost.at).toLocaleString();
      const note = `pi-team: a request to close team ${lost.team}${lost.flags ? ` (${lost.flags})` : ''}, made at ${when}, did not finish. This session ended while its confirmation dialog was open, so nothing was closed. Team ${lost.team} is ${open ? 'still open' : 'no longer open (closed some other way since)'}.`;
      if (ctx.hasUI) ctx.ui.notify(note, 'warning');
      pi.sendMessage({ customType: 'pi-team-lost-request', display: true, details: lost,
        content: `${note}${open ? ` If the user still wants it closed, call team_close again (after team_enable) or ask them to run /team close ${lost.team}.` : ''}` }, { deliverAs: 'nextTurn' });
    }
    if (ctx.hasUI && !restored && event.reason === 'startup') { const note = cacheNotice(); if (note) ctx.ui.notify(note, 'info'); }
    // Last, after the dialogs above. Not awaited: the question must not hold up the other startup handlers.
    void ensureEmbeddingChoice(ctx, EMBEDDING_PROMPTER);
  });
  let leadLevelRef: (() => ThinkingLevel | undefined) | undefined;
  let probeGoal: ((latest: Team, ctx: ExtensionContext) => void) | undefined;
  let decisionCommand = main?.decisionCommand;
  if (team) {
    if (realpathSync(process.cwd()) !== realpathSync(team.worktree)) throw new Error(`Launch the lead from its worktree: ${team.worktree}`);
    // pi reads the --append-system-prompt file after extensions load, so a team made by older code
    // gets the current lead guidance on this very launch.
    let promptNote = '';
    try { if (refreshLeadPrompt(team, presets)) promptNote = 'pi-team: updated this team\'s lead prompt to the current guidance.'; }
    catch (e) { promptNote = `pi-team: could not update the lead prompt: ${e instanceof Error ? e.message : String(e)}`; }
    if (promptNote) pi.on('session_start', (_e, ctx) => { if (ctx.hasUI) ctx.ui.notify(promptNote, promptNote.includes('could not') ? 'warning' : 'info'); });
    // ctx-probe record of the goal this lead's prompt carries. Written at session start only: pi reads the
    // prompt file at launch and on /reload, so a /team goal typed in this lead changes the prompt (and the
    // record) at its next launch or reload, not at once. A record equal to the session's latest one is
    // skipped, so a reload that changes nothing does not repeat it.
    probeGoal = (latest: Team, ctx: ExtensionContext) => {
      try {
        const probe = goalProbe(latest);
        if (!probe) return;
        const last = ctx.sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === 'ctx-probe' && (e.data as { item?: string } | undefined)?.item === 'team-goal');
        const before = last?.type === 'custom' ? last.data as typeof probe : undefined;
        if (before && before.fullChars === probe.fullChars && before.injectedChars === probe.injectedChars && before.goalFile === probe.goalFile) return;
        pi.appendEntry('ctx-probe', probe);
      } catch { /* measurement only */ }
    };
    pi.on('session_start', (_e, ctx) => probeGoal?.(team, ctx));
    const required = await requiredExtensions();
    let registration: Registration | undefined;
    const orchestrator = presets[team.preset].orchestrator;
    pi.on('session_start', (_e, ctx) => {
      registration = required.registerRequiredChildExtensions({ sessionId: ctx.sessionManager.getSessionId(), extensions: [{ id: 'pi-team-member', path: childEntry }], requireForAllRunners: true });
    });
    pi.on('session_shutdown', () => { registration?.dispose(); registration = undefined; });
    state = participant(pi, team, () => 'orchestrator', true, undefined, refresh);
    const lead = state;
    const loadedSkills = registerRoleSkills(pi, cwd, () => ({ preset: team.preset, roles: presets[team.preset] }), roles => {
      const claim = lead.row();
      if (claim && writeLoadedRoleSkills(team.id, claim, roles)) refresh();
    }, true);
    pi.on('session_start', (_event, ctx) => loadedSkills.restore(ctx));
    trackRun(pi, team, lead.row, undefined, { role: () => orchestrator });
    // The lead runs like main mode: on a fixed physical model, so pi's thinking level, idle cache
    // warming and prompt cache work as usual (a team/<preset>.orchestrator virtual model had none of
    // that). It picks the first signed-in orchestrator candidate that is not cooling down once, and
    // keeps the pick as a session entry: a resumed session restores its own model, including one the
    // user chose later with /model. A failed model is not swapped on its own; fallbackOffer asks.
    let leadLevel: ThinkingLevel | undefined;
    const leadModels = () => effectiveModels(orchestrator, readOverrides({ team: team.id })['orchestrator']);
    pi.on('session_start', async (_event, ctx) => {
      const saved = (ctx.sessionManager.getBranch() as { type: string; customType?: string; data?: { model?: string; level?: ThinkingLevel } }[])
        .findLast(e => e.type === 'custom' && e.customType === 'pi-team-lead-model')?.data;
      if (saved?.level) { leadLevel = saved.level; return; }
      // A new lead, or one started by older code on the virtual model (its session cannot restore that).
      const ready = candidates(leadModels(), ctx.modelRegistry);
      const pick = ready.find(c => c.until <= Date.now()) ?? ready[0];
      const warn = (message: string) => { if (ctx.hasUI) ctx.ui.notify(message, 'warning'); else process.stderr.write(`${message}\n`); };
      if (!pick) return warn(`pi-team: no signed-in orchestrator candidate for ${team.preset} (${leadModels().join(', ')}); the lead stays on ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'pi\'s default model'}.`);
      if (!await pi.setModel(pick.model)) return warn(`pi-team: cannot switch the lead to ${pick.key}: no credentials.`);
      pi.setThinkingLevel(pick.level);
      leadLevel = pick.level;
      pi.appendEntry('pi-team-lead-model', { model: pick.key, level: pick.level });
      lead.routed(pick.key, pick.index !== 0, pick.level);
    });
    const offerFallback = fallbackOffer(pi, () => leadModels(), 'lead model');
    pi.on('agent_settled', (_event, ctx) => {
      if (ctx.hasUI) void offerFallback(ctx).catch(e => ctx.ui.notify(`pi-team: ${String(e)}`, 'warning'));
    });
    leadLevelRef = () => leadLevel;
    registerLeadRoute(pi, team, () => leadLevel);
    registerModels(pi, presets, undefined, { skipOrchestrator: true });
    leadCompaction(pi, Number(process.env.PI_TEAM_LEAD_COMPACT_TOKENS ?? 400_000), ctx => handoffClaimed(pi, ctx));
    watchDirectWork(pi);
    const handoffMail = registerMailbox(pi, lead.owner, lead.update);
    snapshots(pi, team);
    herdrStatus(pi, team);
    const decisionHerdr = mainHerdrState(pi);
    const leadDecision = registerDecisionSession(pi, {
      defaultActive: true,
      owner() {
        const claim = lead.row(), registered = getLead(team.id);
        if (claim && registered?.pid === claim.pid && registered?.startedAt === claim.startedAt) return `lead:${team.id}`;
      },
      changed(link, restoring) {
        decisionHerdr(link && { phase: 'needs-you', question: { summary: clipText(oneLine(maskSecrets(link.title)), 160), options: [], url: link.url } }, !!link && !restoring);
        refresh();
      },
    });
    decisionCommand = leadDecision.command;
    registerHandoffStatus(pi, (ctx, action) => {
      if (action === 'release') { handoffMail(action); return { kind: 'lead', clear: true, noRun: false }; }
      const row = getLead(team.id), claim = lead.row();
      const registered = !!claim && row?.pid === claim.pid && row?.startedAt === claim.startedAt &&
        row?.sessionId === ctx.sessionManager.getSessionId() && row?.sessionFile === ctx.sessionManager.getSessionFile();
      if (!registered) return undefined;
      const noRun = !members(team.id).some(isLive) && handoffWork.noRun();
      const clear = noRun && handoffWork.clear(ctx) && leadDecision.handoffClear(ctx) && handoffMail(action);
      const model = ctx.model && leadLevel ? { model: `${ctx.model.provider}/${ctx.model.id}`, level: ctx.thinkingLevel ?? leadLevel } : undefined;
      return { kind: 'lead', clear, noRun, leadModel: model };
    });
    pi.on('session_start', () => { try { syncHerdrLabel(getTeam(team.id) ?? team); } catch { /* display only */ } });
    guardDelegation(pi, team, presets, registerRoleAgents(pi, team, presets), lead.reopened);
    if (orchestrator.tools || orchestrator.readOnly) pi.on('session_start', () => {
      const allowed = orchestrator.tools && new Set([...orchestrator.tools, 'subagents_enable', 'subagent', 'team_peers', 'team_send', 'team_inbox', 'team_wait', 'team_report', 'team_skills', roleSkillsTool, 'team_route', decideTool]);
      const available = allowed ? pi.getAllTools().map(t => t.name).filter(t => allowed.has(t)) : pi.getActiveTools();
      pi.setActiveTools(available.filter(t => !orchestrator.readOnly || (t !== 'write' && t !== 'edit')));
    });
    if (orchestrator.readOnly) pi.on('tool_call', e => {
      if (e.toolName === 'write' || e.toolName === 'edit') return { block: true, reason: 'This orchestrator role is read-only.' };
    });
    registerTeamSkills(pi, presets[team.preset], team.worktree, team.preset);
    registerTeamReport(pi, team, () => lead.update('done'));
  }
  registerAutoHandoff(pi, handoffWork.refresh);
  registerTeamOps(pi);
  const show = (ctx: ExtensionContext, output: string) => { if (ctx.hasUI) ctx.ui.notify(output, 'info'); else process.stdout.write(`${output}\n`); };
  pi.registerCommand('team', { description: 'Start, inspect, message or close a Pi team',
    getArgumentCompletions: prefix => teamCompletions(prefix, !!team, configCwd),
    async handler(input, ctx) {
    try {
      const [, verb = '', args = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input.trim()) ?? [];
      if (verb === 'board') {
        // In a lead, a reply to its own team is the user's next message to it: steer a running turn.
        const own = team ? (body: string) => { if (ctx.isIdle()) pi.sendUserMessage(body); else pi.sendUserMessage(body, { deliverAs: 'steer' }); } : undefined;
        const from = state?.owner() ?? sender();
        try { await board(ctx, team?.id, from, own); } finally { refresh(); }
        return;
      }
      if (verb === 'panel') return panel.command(args.trim(), ctx);
      if (verb === 'stats' && /^import(\s+--dry-run)?$/.test(args.trim())) return show(ctx, backfillStats(args.includes('--dry-run')));
      if (verb === 'stats' && /^retro\s+\S+$/.test(args.trim())) return show(ctx, retroReport(args.trim().split(/\s+/)[1]));
      if (verb === 'stats') return show(ctx, statsReport(loadStats(), args.trim() || undefined));
      if (verb === 'retro') return await runRetroCommand(args, ctx);
      if (verb === 'ops') return await printCommandOutput(ctx, await runOps(args, ctx.cwd));
      if (verb === 'setup') {
        const output = await setupVerb(ctx, { lead: !!team, presetNames: () => Object.keys(presetCatalog(configCwd).presets), decisionSetup: main?.decisionSetup });
        if (output) await printCommandOutput(ctx, output);
        return;
      }
      if (verb === 'decision') {
        if (!decisionCommand) return show(ctx, 'Decision page commands require a main session or team lead.');
        return decisionCommand(args, ctx);
      }
      if (verb === 'preset' && /^show(?:\s+\S+)?$/.test(args)) {
        const catalog = team ? { presets, descriptions: {}, problems: {} } : presetCatalog(configCwd);
        return show(ctx, presetView(catalog.presets, ctx, args.split(/\s+/)[1], catalog));
      }
      if (main && verb === 'main') { const output = await main.command(args, ctx); refresh(); return show(ctx, output); }
      if (verb === 'effort' || verb === 'model' || verb === 'routes' || (verb === 'preset' && /^(?:use|reset)\b/.test(args))) {
        const target = (id?: string) => {
          if (team && (!id || id === team.id)) return teamTarget(team.id, true);
          if (id) return teamTarget(id);
          const t = main?.target(configCwd);
          if (!t) throw new Error('Name a team with --team <id>, or turn on main mode with /team main <preset>.');
          return { ...t, current: main!.current(ctx) };
        };
        // Interactive /team routes opens the overlay; --text (or print mode) prints the table.
        if (verb === 'routes' && ctx.hasUI && !/(?:^|\s)--text(?:\s|$)/.test(args)) {
          const want = /--team\s+(\S+)/.exec(args)?.[1];
          const list = (): RouteTarget[] => {
            if (team) return [teamTarget(team.id, true)];
            const own = main?.target(configCwd);
            const ids = teams().filter(t => t.kind !== 'main').map(t => t.id).sort((a, b) => Number(b === want) - Number(a === want));
            return [...(own && !want ? [{ ...own, current: main!.current(ctx) }] : []), ...ids.map(id => teamTarget(id)), ...(own && want ? [{ ...own, current: main!.current(ctx) }] : [])];
          };
          await routesView(pi, ctx, list, leadLevelRef);
          return;
        }
        return show(ctx, await routeCommand(pi, ctx, verb, args.replace(/(?:^|\s)--text(?=\s|$)/, ' '), target, leadLevelRef));
      }
      if (verb === 'title' || verb === 'goal') {
        // A lead edits its own team; the main session names the team first.
        const m = team ? /^([\s\S]+)$/.exec(args.trim()) : /^(\S+)\s+([\s\S]+)$/.exec(args.trim());
        if (!m) throw new Error(`Usage: /team ${verb} ${team ? '' : '<team> '}<${verb === 'title' ? 'title' : 'text'}>`);
        const change = verb === 'title' ? retitle : setGoal;
        const output = team ? change(team.id, m[1]) : change(m[1], m[2]);
        refresh(); return show(ctx, output);
      }
      if (verb === 'send') {
        const m = /^(\S+)\s+(?:--\s+)?([\s\S]+)$/.exec(args);
        if (!m) throw new Error('Usage: /team send <address> [--] <message>');
        if (team && !state?.owner()) throw new Error('Team lead is not registered.');
        return show(ctx, JSON.stringify(send(state?.owner() ?? sender(), { to: m[1], body: m[2] })));
      }
      if (verb === 'done' && team && state) {
        const summary = args || state.row()?.result || 'The lead marked this team done.';
        const path = report(team, summary, 'done'); state.update('done'); return show(ctx, path);
      }
      if (targets && verb === 'start') {
        const parsed = parseStart(args);
        const output = startNamed(ctx.cwd, targets, parsed); refresh(); return show(ctx, output + presetNotes(ctx, targets, configCwd, parsed.preset));
      }
      if (targets && verb === 'delegate') {
        const { target, goal } = splitGoal(args, 'Usage: /team delegate <alias or preset> -- <task>');
        const output = delegate(ctx.cwd, targets, target, goal, false, undefined, sender()); refresh(); return show(ctx, output + presetNotes(ctx, targets, configCwd, target));
      }
      if (targets && verb === 'alias' && args === 'show') return show(ctx, showAliases(targets));
      if (team && verb === 'close') {
        return show(ctx, `This is the lead pane of ${team.id}; a team is closed from the main session (a pi in the repository without this team): /team close ${team.id} [--confirm-lead] [--confirm-unmerged] [--keep-worktree]. Use --confirm-lead while this lead still runs.`);
      }
      if (!team && verb === 'close') {
        const [name, ...flags] = args.split(/\s+/).filter(Boolean);
        if (!name || flags.some(f => !closeFlags.includes(f))) throw new Error('Usage: /team close <team> [--confirm-lead] [--confirm-unmerged] [--keep-worktree]');
        const output = closeTeam(name, flags.includes('--confirm-lead'), flags.includes('--confirm-unmerged'), flags.includes('--keep-worktree'));
        refresh(); return show(ctx, output);
      }
      if (!team && verb === 'resume') {
        const id = args.trim();
        if (!id || /\s/.test(id)) throw new Error('Usage: /team resume <team>');
        const output = resumeLead(id); refresh(); return show(ctx, output);
      }
      if (verb === 'cache' && !args.trim()) return show(ctx, cacheReport(ctx.sessionManager.getSessionFile(), team ? [team] : scopedTeams(ctx.cwd, { session: ctx.sessionManager.getSessionId() }).here));
      if (verb === 'clean') {
        const words = args.split(/\s+/).filter(Boolean);
        const yes = words.includes('--yes');
        const id = words.find(w => w !== '--yes') ?? team?.id;
        if (!id || words.filter(w => w !== '--yes').length > 1) throw new Error('Usage: /team clean <team> [--yes]');
        const target = getTeam(id);
        if (!target) throw new Error(`Unknown team: ${id}`);
        requireWorktree(target, 'clean');
        // A running member may be in the middle of a build that writes to these folders.
        const busy = members(id).filter(m => isLive(m) && m.state === 'working');
        if (busy.length) throw new Error(`Members are working (${busy.map(m => m.key).join(', ')}); clean after they finish.`);
        const before = measure(target);
        if (!before.dirs.length) return show(ctx, `${id}: ${usageLine(before)}; no rebuildable folders to remove.`);
        const list = before.dirs.map(d => `- ${d.path}  ${size(d.kb)}`).join('\n');
        const lead = getLead(id);
        const warn = isLive(lead) && lead!.state === 'working' ? '\nThe lead is working; a build it started may fail.' : '';
        const ok = yes || (ctx.hasUI && await ctx.ui.confirm(`${asker(ctx.cwd, 'session')} Remove ${size(before.rebuildableKb)} of rebuildable folders from ${id}?`, `${list}${warn}\nThey are recreated by the next build. Source, config and artifacts/ stay.`));
        if (!ok) return show(ctx, `${id}: ${usageLine(before)}. Rebuildable folders:\n${list}\nNothing removed${ctx.hasUI ? '' : '; add --yes to remove them'}.`);
        const after = removeRebuildable(target, before.dirs);
        return show(ctx, `${id}: removed ${before.dirs.length} folder${before.dirs.length === 1 ? '' : 's'}, freed ${size(Math.max(0, before.totalKb - after.totalKb))}; ${usageLine(after)}.`);
      }
      if (!team && verb === 'collect') {
        const summary = findSummary(args);
        if (!summary) throw new Error(`No report for ${args}.`);
        pi.sendMessage({ customType: 'pi-team-summary', content: summary, display: true, details: { team: args } }, { deliverAs: 'nextTurn' });
        return show(ctx, `Queued ${args} summary for the next user turn (no model request).`);
      }
      show(ctx, `Usage: /team board | panel [on|off|reset] | stats [role|import|retro <team>] | ${retroUsage.slice('/team '.length)} | ${opsUsage.slice('/team '.length)} | ${decisionUsage} | preset show [preset] | preset use <preset>|reset [--team <id>] | send <address> <body> | routes | effort <role|all> <level|reset> | model <role|all> <model|reset> [--team <id>] | clean [team] [--yes] | cache | setup${team ? ' | title <title> | goal <text> | done [summary]' : ' | title <team> <title> | goal <team> <text> | main [preset|off] [--default] | start [preset or alias] [options] -- <goal> | delegate <alias or preset> -- <task> | alias show | collect <team> | resume <team> | close <team> [--confirm-lead] [--confirm-unmerged] [--keep-worktree]'}`);
    } catch (e) { if (ctx.hasUI) ctx.ui.notify(e instanceof Error ? e.message : String(e), 'error'); else throw e; }
  } });
}
