import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { join } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { writeFd } from './print-output.ts';
import { aliasHints, defaultTarget, delegate, readTargets, resolveTarget, showAliases, startNamed, type TeamTargets } from './aliases.ts';
import { board, status, widget } from './board.ts';
import { cacheRetention, closeGuide, closeTeam, findSummary, goalProbe, memberCacheRetention, parseStart, refreshLeadPrompt, relaunchAsLead, report, resumeLead, retitle, setGoal, splitGoal, syncHerdrLabel } from './lifecycle.ts';
import { applyMainCache, cacheNotice, cacheReport, shellCache } from './cache.ts';
import { ago, cachedUsage, diskUsage, measure, removeRebuildable, size, staleTeams, usageLine } from './disk.ts';
import { mainMailTools, registerMailbox, send, type Address } from './mailbox.ts';
import { teamPanel } from './panel.ts';
import { memberViewer } from './viewer.ts';
import { herdrStatus, mainHerdrState } from './herdr-status.ts';
import { connectEmbedding } from './embedding-link.ts';
import { setupVerb } from './main-setup.ts';
import { searchSkills, type SkillVectors } from './skill-search.ts';
import type { SkillSearchRecord } from './skill-hits.ts';
import { decideTool, decisionActions, decisionUsage, registerDecisionSession } from './decision.ts';
import { oneLine } from './frame.ts';
import { maskSecrets } from './step.ts';
import { participant, type ParticipantRuntime } from './participant.ts';
import { agyNeeded, authGaps, candidates, removeGeneratedAgents, presetCatalog, presetView, readPresets, registerModels, repositorySkillAssignments, type Role } from './presets.ts';
import { fallbackOffer, mainMode } from './main.ts';
import { effectiveModels, readOverrides } from './overrides.ts';
import { registerLeadRoute } from './lead-route.ts';
import { leadCompaction } from './compact.ts';
import { handoffClaimed, registerHandoffStatus } from './handoff.ts';
import { registerAutoHandoff } from './handoff/auto.ts';
import { registerSelectionRestore } from './handoff/restore.ts';
import { asker, lostCloses } from './requests.ts';
import { goneNotice, mainCloseTool, registerCloseNotices } from './close-actions.ts';
import { goneTeams } from './team-closure.ts';
import { routeCommand, teamTarget, type RouteTarget } from './routing.ts';
import { routesView } from './routes-view.ts';
import { watchUpdates } from './updates.ts';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { listedRoleSkills, repoSkills, repoSkillsForRole, roleSkillCatalog, skillSize } from './skills.ts';
import { registerRoleSkills, roleSkillsTool, writeLoadedRoleSkills } from './role-skill-tool.ts';
import { agySupport, type AgySupport, isMemberProcess, loadNativeRuntime, MEMBER_CACHE_ENV, MEMBER_TOOLS } from './runtime/index.ts';
import { retroOptions, retroUsage, weeklyRetro } from './weekly-retro.ts';
import { opsUsage, registerTeamOps, runOps } from './repo-tools/ops.ts';
import { retroExport } from './retro-export.ts';
import { mergeRetros, readRetroHosts, remoteRetroWindow, saveRetroJson } from './retro-hosts.ts';
import { loadStats, recordMemberQuality, trackRun } from './stats.ts';
import { directWork, leadCheckMayRunLong } from './lead-bash.ts';
import { retroAsk, retroDraft, retroReport, roleSkills, statsReport, writeRetro } from './stats-report.ts';
import { backfillStats } from './stats-import.ts';
import { qualityInput } from './quality.ts';
import { clipText, errorCode, getLead, getTeam, git, hostPreset, isLive, members, requireWorktree, root, scopedTeams, teamDir, teams, teamTitle, text, writeJson, type Team } from './registry.ts';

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
      const found = query ? await searchSkills(catalog(), query, skillVectors, connectEmbedding(pi)) : undefined;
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
        'To add skills for one member, pass member_run skills: [extra skills...]; they are added to the role defaults. Every listed skill costs its description on each turn and its body once read, so add only what this task needs.',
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
// The main session in main mode pays the same way and gets the same count; without `active` the watcher
// always counts (a lead). With it, calls count only while it returns true, and `reset` (a mode or
// preset change) or a different session starts a fresh count, so work from before is never carried over.
function watchDirectWork(pi: ExtensionAPI, options: { active?: () => boolean } = {}) {
  const limit = Number(process.env.PI_TEAM_LEAD_DIRECT_WARN ?? 10);
  const noop = { reset() {} };
  if (!(limit > 0)) return noop;
  const window = 10 * 60_000;
  const quiet = 30 * 60_000;
  const main = !!options.active;
  let calls: { at: number; tool: string }[] = [];
  let warnedAt = 0;
  let session: string | undefined;
  const timed = new Map<string, unknown>();
  const reset = () => { calls = []; warnedAt = 0; timed.clear(); };
  // False when this call must not count: not in the watched mode, or the session changed since the last count.
  const counting = (ctx: ExtensionContext) => {
    const id = ctx.sessionManager.getSessionId();
    if (session !== id) { session = id; reset(); }
    if (options.active && !options.active()) { reset(); return false; }
    return true;
  };
  const count = (tool: string, ctx: ExtensionContext) => {
    const now = Date.now();
    calls = [...calls.filter(c => now - c.at < window), { at: now, tool }];
    if (calls.length < limit || now - warnedAt < quiet) return;
    warnedAt = now;
    const counts = calls.reduce<Record<string, number>>((m, c) => (m[c.tool] = (m[c.tool] ?? 0) + 1, m), {});
    const tokens = ctx.getContextUsage()?.tokens;
    const advice = main
      ? 'That is past small work: delegate it with member_run to the role whose field fits, with what you found so far (paths, findings, what failed), or resume the member that did the last round, and work from its summary. Builds, long-running tests, device runs and long logs always go to a member. Quick one-off questions and edits stay yours.'
      : 'That is past small work: brief the member whose field fits with what you found so far (paths, findings, what failed), or resume the member that did the last round, and work from its summary. Builds, long-running tests, device runs and long logs always go to a member.';
    pi.sendMessage({ customType: 'pi-team-lean', display: true, details: { counts },
      content: `pi-team: you ran ${calls.length} tool calls yourself in the last 10 minutes (${Object.entries(counts).map(([t, n]) => `${t} ${n}`).join(', ')})${tokens ? ` with a ${Math.round(tokens / 1000)}k-token context that every call re-reads` : ''}. ${advice}` },
    { deliverAs: 'steer' });
    calls = [];
  };
  pi.on('session_start', (_event, ctx) => { session = ctx.sessionManager.getSessionId(); reset(); });
  pi.on('tool_execution_start', (e, ctx) => {
    if (!counting(ctx)) return;
    if (directWork(e.toolName, e.args)) count(e.toolName, ctx);
    else if (leadCheckMayRunLong(e.toolName, e.args)) timed.set(e.toolCallId, e.args);
  });
  pi.on('tool_execution_end', (e, ctx) => {
    if (timed.has(e.toolCallId) && counting(ctx) && e.durationMs !== undefined && directWork(e.toolName, timed.get(e.toolCallId), e.durationMs)) count(e.toolName, ctx);
    timed.delete(e.toolCallId);
  });
  return { reset };
}
function teamStatus(ctx: ExtensionContext, select?: string) {
  const closing = ({ closing }: ReturnType<typeof status>) => closing && { close: closing.kind, closeReason: closing.reason };
  if (!select) {
    const scope = scopedTeams(ctx.cwd, { session: ctx.sessionManager.getSessionId() });
    return [...scope.here, ...scope.elsewhere].map(t => {
      const info = status(t);
      return { ...closing(info), id: t.id, preset: t.preset, state: info.decision ? 'needs-you' : info.state, decision: info.decision, worktree: t.worktree, branch: info.team.branch, workspace: t.workspace,
        diff: t.kind === 'main' ? undefined : info.diff, members: info.rows.length, messages: info.sent.length };
    });
  }
  const team = getTeam(select);
  const summary = team?.kind === 'main' ? undefined : findSummary(select);
  if (!team && !summary) throw new Error(`No team or summary found for ${select}.`);
  if (!team) return { summary };
  const info = status(team);
  return { ...closing(info), team: info.team, state: info.decision ? 'needs-you' : info.state, decision: info.decision, lead: info.lead, members: info.rows, diff: team.kind === 'main' ? undefined : info.diff, messages: info.sent.length, summary };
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
// New device presets can be saved after the session registers its commands and tools.
const liveTargets = (cwd: string) => readTargets(cwd, readPresets(cwd));
function registerMainLoader(pi: ExtensionAPI, refresh: () => void, targets: TeamTargets, cwd: string,
  enableMail: () => void, enableClose: () => void, sender: () => Address | undefined, agy: AgySupport) {
  const hints = aliasHints(targets);
  const activation = hints
    ? `Only call when the user expressly asks you to create or manage a Pi team or to delegate work to a named team, or when a team's lead asks you to close its own team. Configured team aliases: ${hints}. Use team_delegate for named-team delegation even if the team already exists.`
    : 'Only call when the user expressly asks you to create or manage a Pi team, or when a team\'s lead asks you to close its own team.';
  const toolNames = ['team_start', 'team_status', 'team_send', 'team_delegate', 'team_close'];
  // People tell teams apart by title; the name only becomes the branch and address.
  const title = Type.Optional(Type.String({ description: 'Short title of the work for the panel, board and Herdr, in the user\'s language, about 15-40 characters, e.g. "폴더블 시뮬레이터 동작 검증". Always give one for a new team.' }));
  const name = Type.Optional(Type.String({ description: 'Team ID for the branch and addresses: 2-4 English words, e.g. foldable-sim-check (lowercased and hyphenated, at most 32 characters). Always give one for a new team unless you name an alias.' }));
  let installed = false;
  pi.on('session_shutdown', () => { installed = false; });
  const mergeGoal = 'If the goal asks the lead to request merges from a coordinator, state who closes after the last merge: the session that merges calls team_close for user approval, or the user runs /team close <team>.';
  pi.registerTool({ name: 'team_enable', label: 'Enable team tools',
    description: `${activation} Enables ${toolNames.join(', ')} without changing model or member tools.`, parameters: Type.Object({}),
    async execute() {
      if (!installed) {
        pi.registerTool({ name: 'team_start', label: 'Start team', description: 'Create a new Pi team from a preset or alias and give the user its interactive lead. Only when explicitly requested.',
          parameters: Type.Object({ preset: Type.Optional(Type.String({ description: `Preset or alias. Omit it unless the user named one; the team then uses this host's default preset${hostPreset() ? ` (now ${hostPreset()})` : ''}.` })), title, name, base: Type.Optional(Type.String()), fromDirty: Type.Optional(Type.Boolean()), goal: Type.String({ description: mergeGoal }), icon: Type.Optional(Type.String({ description: 'One emoji that identifies the team, if the user asked for one.' })) }),
          async execute(_id, p, _signal, _update, ctx) {
            const current = liveTargets(cwd);
            const result = startNamed(ctx.cwd, current, { ...p, preset: p.preset ?? '', agy: agy.reason });
            refresh();
            return text(result + presetNotes(ctx, current, cwd, p.preset));
          } });
        pi.registerTool({ name: 'team_status', label: 'Team status', description: 'Read active team registry or the selected team summary.', parameters: Type.Object({ team: Type.Optional(Type.String()) }),
          async execute(_id, p, _signal, _update, ctx) { return text(JSON.stringify(teamStatus(ctx, p.team))); } });
        pi.registerTool({ name: 'team_delegate', label: 'Delegate to a team', description: 'Use this for every request to assign work to a named team, including follow-up assignments. Pass the alias key or natural-language name even if you know an existing team ID. This tool selects the current team or starts one. A bare preset starts a new team. Ask the user before using fromDirty. Relay any lead launch command to the user.',
          parameters: Type.Object({ team: Type.String(), task: Type.String({ description: mergeGoal }), title, name, fromDirty: Type.Optional(Type.Boolean({ default: false })) }),
          async execute(_id, p, _signal, _update, ctx) {
            const current = liveTargets(cwd);
            const result = delegate(ctx.cwd, current, p.team, p.task, p.fromDirty, { title: p.title, name: p.name }, sender(), agy.reason);
            refresh();
            return text(result + presetNotes(ctx, current, cwd, p.team));
          } });
        installed = true;
      }
      enableMail();
      enableClose();
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...toolNames])]);
      return text(`Enabled ${toolNames.join(', ')}.`);
    } });
}
function snapshots(pi: ExtensionAPI, team: Team) {
  let timer: NodeJS.Timeout | undefined;
  const publish = () => {
    if (!getTeam(team.id)) return;
    try { writeJson(join(teamDir(team.id), 'members.json'), { at: Date.now(), members: members(team.id) }, false); }
    catch (e) { if (errorCode(e) !== 'ENOENT' || getTeam(team.id)) throw e; }
  };
  pi.on('session_start', (_e, ctx) => {
    const safe = () => { try { publish(); } catch (e) { if (ctx.hasUI) ctx.ui.notify(String(e), 'warning'); else console.error(e); } };
    timer = setInterval(safe, 2000).unref();
    safe();
  });
  pi.on('session_shutdown', () => { clearInterval(timer); });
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
export function startNotes(ctx: Pick<ExtensionContext, 'cwd' | 'sessionManager'>, reason: string, close: string | undefined = reason === 'startup' ? goneNotice(ctx.cwd) : undefined): [string, 'warning' | 'info'][] {
  const notes: [string, 'warning' | 'info'][] = [];
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const cwd = real(ctx.cwd);
  const file = ctx.sessionManager.getSessionFile();
  const all = teams().filter(t => t.kind !== 'main');
  const own = all.find(t => real(t.worktree) === cwd || (file && getLead(t.id)?.sessionFile === file));
  if (own && existsSync(own.worktree)) notes.push([`pi-team: this session is in team ${own.id}'s ${real(own.worktree) === cwd ? 'worktree' : 'lead session'} but is not running as its lead, so team mail, the lead prompt and team records are off, and pi-team.<role> agents here do not belong to that worktree team. Exit, then run /team resume ${own.id} from the main session.`, 'warning']);
  if (reason !== 'startup' || (own && existsSync(own.worktree))) return notes;
  if (close) notes.push([close, 'warning']);
  const gone = new Set(goneTeams(all).map(({ team }) => team.id));
  const stale = staleTeams().filter(({ team }) => !gone.has(team.id));
  for (const { team } of stale) diskUsage(team); // refresh sizes in the background for the board
  if (stale.length) notes.push([`pi-team: ${stale.length} open team${stale.length === 1 ? ' has' : 's have'} had no lead for over a day:\n${stale.map(({ team, offline }) => {
    const u = cachedUsage(team.id);
    return `- ${team.id} (offline ${ago(offline)}${u ? `, ${usageLine(u)}` : ''})`;
  }).join('\n')}\nResume with /team resume <team>, free builds with /team clean <team>, or finish with /team close <team>.`, 'warning']);
  return notes;
}
const closeUsage = 'close <team> [--confirm-lead] [--confirm-unmerged] [--keep-worktree] | close --gone [--confirm-lead]';
const closeFlags = ['--confirm-lead', '--confirm-unmerged', '--keep-worktree'];
// Completions for /team: the subcommand, then team IDs, presets or fixed words where an argument takes one.
const leadVerbs = ['board', 'worktrees', 'panel', 'routes', 'effort', 'model', 'preset', 'stats', 'retro', 'decision', 'send', 'title', 'goal', 'done', 'clean', 'cache', 'setup', 'close'];
const mainVerbs = ['board', 'worktrees', 'panel', 'routes', 'effort', 'model', 'preset', 'stats', 'retro', 'decision', 'send', 'title', 'goal', 'clean', 'cache', 'setup', 'main', 'start', 'delegate', 'alias', 'collect', 'resume', 'close'];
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
      if (verb === 'close' && !lead) return pick(['--gone', ...ids()]);
      if (['resume', 'collect', 'clean', 'title', 'goal'].includes(verb) && !(lead && verb !== 'clean')) return pick(ids());
      if (verb === 'worktrees') return pick(['remove']);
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
    if (verb === 'close' && words.length >= 2) return pick((words[1] === '--gone' ? ['--confirm-lead'] : closeFlags).filter(f => !words.includes(f)));
    if (verb === 'preset' && words.length === 2 && ['show', 'use'].includes(words[1])) return pick(presetNames());
    if (verb === 'stats' && words.length === 2 && words[1] === 'retro') return pick(ids());
  } catch { /* completions are a convenience */ }
  return null;
}
export async function worktreesCommand(args: string, ctx: ExtensionContext) {
  const input = args.trim();
  const remove = /^remove\s+(\S+)$/.exec(input);
  if (input && !remove) throw new Error('Usage: /team worktrees [remove <branch>]');
  const { listRunWorktrees, cleanupRunWorktree } = await loadNativeRuntime();
  if (!remove) return (await listRunWorktrees(ctx.cwd)).join('\n') || 'No recorded member worktrees in this repository.';
  return cleanupRunWorktree(remove[1], ctx.cwd,
    async (branch, ignored) => ctx.hasUI && await ctx.ui.confirm(`Remove worktree ${branch}?`, `Git will also delete these ignored items: ${ignored}`),
    async (branch, commits) => {
      if (!ctx.hasUI) return false;
      const removeBranch = 'Delete branch permanently';
      return await ctx.ui.select(`Permanently delete unmerged branch ${branch}?\nMost recent commits on this branch but not in the current HEAD (up to 20):\n${commits}`,
        ['Keep branch', removeBranch]) === removeBranch;
    });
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
  return oneShotPrint(argv) && /^\/team\s+preset\s+show(?:\s|$)/.test(argv.at(-1) ?? '');
}
function presetShowArgs(input: string) {
  const [verb, ...args] = input.trim().split(/\s+/);
  const names = args.filter(arg => arg !== '--text');
  if (verb !== 'show' || names.length > 1 || names.some(arg => arg.startsWith('--'))) throw new Error('Usage: /team preset show [preset] [--text]');
  return { preset: names[0], text: args.includes('--text') };
}
const configRoot = (cwd: string) => { try { return git(cwd, ['rev-parse', '--show-toplevel']); } catch { return cwd; } };
function failPrintCommand(error: unknown): never {
  process.exitCode = 1;
  throw error;
}
async function printCommandOutput(ctx: Pick<ExtensionContext, 'hasUI' | 'ui'>, text: string) {
  if (ctx.hasUI) { ctx.ui.notify(text, 'info'); return; }
  // Pi redirects ordinary extension stdout to stderr in print mode. This is command output,
  // not an extension diagnostic; write it to the original descriptor and wait for it to flush.
  await writeFd(1, `${text}\n`).catch(failPrintCommand);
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
// What the registration steps below share. `main`, `mainMail` and `targets` exist only in a plain session.
interface Wiring { agy: AgySupport; team?: Team; configCwd: string; presets: ReturnType<typeof readPresets>; targets?: TeamTargets; main?: ReturnType<typeof mainMode>; mainMail?: ReturnType<typeof mainMailTools>; mainClose?: ReturnType<typeof mainCloseTool>;
  sender: () => Address | undefined; refresh: () => void; panel: ReturnType<typeof teamPanel> }
export default async function piTeam(pi: ExtensionAPI) {
  if (isMemberProcess()) return; // The required child extension owns member mode.
  // First, so an automatic handoff's model is back before any session_start handler below can start a reply.
  registerSelectionRestore(pi);
  const argv = process.argv.slice(2);
  if (standaloneRetro(argv)) {
    // A one-shot read-only export must not create a main team or prune records at startup.
    pi.registerCommand('team', { description: 'Read recorded team activity', handler(input, ctx) {
      const match = /^retro(?:\s+([\s\S]*))?$/.exec(input.trim());
      if (!match) throw new Error(`Usage: ${retroUsage}`);
      // Pi logs extension command errors but does not make print mode exit nonzero.
      return runRetroCommand(match[1] ?? '', ctx).catch(failPrintCommand);
    } });
    return;
  }
  const agy = agySupport(pi);
  const mode = process.env.PI_TEAM_ROLE;
  if (!mode && standalonePresetShow(argv)) {
    pi.registerCommand('team', { description: 'Inspect team presets', handler(input, ctx) {
      const { preset } = presetShowArgs(input.trim().replace(/^preset\s+/, ''));
      const catalog = presetCatalog(configRoot(ctx.cwd));
      return printCommandOutput(ctx, presetView(catalog.presets, ctx, preset, { ...catalog, agy: agy.reason }));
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
  // Set by wireLead, which runs after the widget that reads it was created.
  let lead: Awaited<ReturnType<typeof wireLead>> | undefined;
  const refresh = widget(pi, { team: team?.id, mainPreset: () => main?.preset(), test: () => lead?.state.progress() ?? main?.progress(), onClick: ctx => panel.toggle(ctx), panelShown: (columns, rows) => panel.shown(columns, rows) });
  watchUpdates(pi, 'pi-team');
  const panel = teamPanel(pi, team?.id);
  memberViewer(pi, { team: () => team?.id ?? main?.owner()?.team });
  const sender = () => main?.owner();
  // A plain session's main mode counts its own direct work like a lead does; `main` is read lazily, once events flow.
  const direct = team ? undefined : watchDirectWork(pi, { active: () => !!main?.preset() });
  const mainMail = targets ? mainMailTools(pi, sender) : undefined;
  const mainClose = targets ? mainCloseTool(pi, refresh) : undefined;
  const main: ReturnType<typeof mainMode> | undefined = mainMail && mainMode(pi, () => presetCatalog(configCwd), configCwd, on => { mainMail.mode(on); mainClose?.mode(on); direct?.reset(); }, refresh);
  const wiring: Wiring = { agy, team, configCwd, presets, targets, main, mainMail, mainClose, sender, refresh, panel };
  // Only one of these applies. Their session_start handlers run in registration order, after the widget's and main mode's above and before anything registered below.
  if (team) lead = await wireLead(pi, team, wiring); else wireMain(pi, wiring);
  registerAutoHandoff(pi, async () => {});
  registerTeamOps(pi);
  registerTeamCommand(pi, wiring, lead);
}
// A plain pi session: main mode, its mailbox and loader, and the start-up questions.
function wireMain(pi: ExtensionAPI, w: Wiring) {
  const { presets, configCwd, targets, main, mainMail, mainClose, sender, refresh } = w;
  // Members run only through a lead or main mode, which count their own runs; a plain session has none.
  registerHandoffStatus(pi, (ctx, action) => {
    const preset = main?.preset();
    return preset ? { kind: 'main', preset, teamId: main!.owner()?.team, switchReady: true, noRun: main!.handoffNoRun(), clear: main!.handoff(ctx, action) }
      : { kind: 'ordinary', noRun: true, clear: action === 'check' };
  });
  // Main mode restores its preset in its own session_start, which runs before this one.
  if (main) pi.on('session_start', () => refresh());
  if (targets && mainMail && mainClose) {
    registerModels(pi, presets, undefined, { skipOrchestrator: true });
    registerMainLoader(pi, refresh, targets, configCwd, mainMail.load, mainClose.load, sender, w.agy);
    try { removeGeneratedAgents(); } catch { /* leftover files only */ }
  }
  applyMainCache();
  const canClose = () => pi.getActiveTools().includes('team_close');
  registerCloseNotices(pi, canClose);
  registerPlainStartup(pi, canClose);
}
// What a plain session does at start: offer to restart as the lead of a restored team, then notes and open questions.
function registerPlainStartup(pi: ExtensionAPI, canClose: () => boolean) {
  pi.on('session_start', async (event, ctx) => {
    const restored = leadSessionOf(ctx.sessionManager.getSessionFile());
    if (restored && existsSync(restored.worktree)) {
      // pi-ai reads PI_CACHE_RETENTION on every request, so this keeps the lead's large context on the
      // 1-hour cache even if the user stays in this session.
      // The shell's values win; main.json's (main sessions only) must not apply to a lead's conversation.
      if (!shellCache.lead) process.env.PI_CACHE_RETENTION = cacheRetention();
      if (!shellCache.member) process.env[MEMBER_CACHE_ENV] = memberCacheRetention();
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
    const close = event.reason === 'startup' && (ctx.hasUI || canClose()) ? goneNotice(ctx.cwd) : undefined;
    if (ctx.hasUI) for (const [text, level] of startNotes(ctx, event.reason, close)) ctx.ui.notify(text, level);
    if (close && canClose()) pi.sendMessage({ customType: 'pi-team-close-hint', display: false,
      content: `${close} You can offer team_close with gone: true for this repository; the user approves in its dialog.` }, { deliverAs: 'nextTurn' });
    // A close request whose dialog was open when this session last ended never ran.
    for (const lost of lostCloses(ctx.sessionManager.getSessionId())) {
      const open = !!getTeam(lost.team);
      const when = new Date(lost.at).toLocaleString();
      const note = `pi-team: a request to close team ${lost.team}${lost.flags ? ` (${lost.flags})` : ''}, made at ${when}, did not finish. This session ended while its confirmation dialog was open, so nothing was closed. Team ${lost.team} is ${open ? 'still open' : 'no longer open (closed some other way since)'}.`;
      if (ctx.hasUI) ctx.ui.notify(note, 'warning');
      pi.sendMessage({ customType: 'pi-team-lost-request', display: true, details: lost,
        content: `${note}${open ? ` If the user still wants it closed, call team_close again (after team_enable if it is not among your tools) or ask them to run /team close ${lost.team}.` : ''}` }, { deliverAs: 'nextTurn' });
    }
    if (ctx.hasUI && !restored && event.reason === 'startup') { const note = cacheNotice(); if (note) ctx.ui.notify(note, 'info'); }
  });
}
// A lead's prompt file is read after extensions load, so refresh it first and say so at session start.
function announceLeadPrompt(pi: ExtensionAPI, team: Team, presets: Wiring['presets']) {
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
  const probeGoal = (latest: Team, ctx: ExtensionContext) => {
    try {
      const probe = goalProbe(latest);
      if (!probe) return;
      const last = ctx.sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === 'ctx-probe' && (e.data as { item?: string } | undefined)?.item === 'team-goal');
      const before = last?.type === 'custom' ? last.data as typeof probe : undefined;
      if (before && before.fullChars === probe.fullChars && before.injectedChars === probe.injectedChars && before.goalFile === probe.goalFile) return;
      pi.appendEntry('ctx-probe', probe);
    } catch { /* measurement only */ }
  };
  pi.on('session_start', (_e, ctx) => probeGoal(team, ctx));
}
// The lead runs on a fixed model chosen once; returns its current thinking level.
function chooseLeadModel(pi: ExtensionAPI, team: Team, orchestrator: Role, lead: ParticipantRuntime) {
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
  return () => leadLevel;
}
// Limit the lead to the tools its role allows, and block edits when the role is read-only.
function restrictLeadTools(pi: ExtensionAPI, orchestrator: Role) {
  if (orchestrator.tools || orchestrator.readOnly) pi.on('session_start', () => {
    const allowed = orchestrator.tools && new Set([...orchestrator.tools, ...MEMBER_TOOLS, 'team_peers', 'team_send', 'team_inbox', 'team_wait', 'team_report', 'team_skills', roleSkillsTool, 'team_route', decideTool]);
    const available = allowed ? pi.getAllTools().map(t => t.name).filter(t => allowed.has(t)) : pi.getActiveTools();
    pi.setActiveTools(available.filter(t => !orchestrator.readOnly || (t !== 'write' && t !== 'edit')));
  });
  if (orchestrator.readOnly) pi.on('tool_call', e => {
    if (e.toolName === 'write' || e.toolName === 'edit') return { block: true, reason: 'This orchestrator role is read-only.' };
  });
}
// A team lead: a pi started in the team's worktree with PI_TEAM_ROLE=lead. Registration order matters for session_start handlers.
async function wireLead(pi: ExtensionAPI, team: Team, w: Wiring) {
  const { presets, refresh } = w;
  if (realpathSync(process.cwd()) !== realpathSync(team.worktree)) throw new Error(`Launch the lead from its worktree: ${team.worktree}`);
  announceLeadPrompt(pi, team, presets);
  const orchestrator = presets[team.preset].orchestrator;
  const lead = participant(pi, team, () => 'orchestrator', true, undefined, refresh);
  const loadedSkills = registerRoleSkills(pi, team.worktree, () => ({ preset: team.preset, roles: presets[team.preset] }), roles => {
    const claim = lead.row();
    if (claim && writeLoadedRoleSkills(team.id, claim, roles)) refresh();
  }, true);
  pi.on('session_start', (_event, ctx) => loadedSkills.restore(ctx));
  trackRun(pi, team, lead.row, undefined, { role: () => orchestrator });
  const level = chooseLeadModel(pi, team, orchestrator, lead);
  registerLeadRoute(pi, team, level);
  registerModels(pi, presets, undefined, { skipOrchestrator: true });
  leadCompaction(pi, Number(process.env.PI_TEAM_LEAD_COMPACT_TOKENS ?? 400_000), ctx => handoffClaimed(pi, ctx));
  watchDirectWork(pi);
  const handoffMail = registerMailbox(pi, lead.owner, lead.update);
  snapshots(pi, team);
  const runs = await (await import('./native-lead.ts')).attachNativeLead(pi, team, presets, lead, w.agy);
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
  registerHandoffStatus(pi, (ctx, action) => {
    if (action === 'release') { handoffMail(action); return { kind: 'lead', clear: true, noRun: false }; }
    const row = getLead(team.id), claim = lead.row();
    const registered = !!claim && row?.pid === claim.pid && row?.startedAt === claim.startedAt &&
      row?.sessionId === ctx.sessionManager.getSessionId() && row?.sessionFile === ctx.sessionManager.getSessionFile();
    if (!registered) return undefined;
    const work = runs.blockers();
    const noRun = !members(team.id).some(isLive) && !work.activeRuns;
    const clear = noRun && !work.undeliveredResults && leadDecision.handoffClear(ctx) && handoffMail(action);
    // The level the lead actually runs on counts even when it never picked a model (no signed-in candidate at start).
    const leadLevel = ctx.thinkingLevel ?? level();
    const model = ctx.model && leadLevel ? { model: `${ctx.model.provider}/${ctx.model.id}`, level: leadLevel } : undefined;
    return { kind: 'lead', clear, noRun, leadModel: model };
  });
  pi.on('session_start', () => { try { syncHerdrLabel(getTeam(team.id) ?? team); } catch { /* display only */ } });
  restrictLeadTools(pi, orchestrator);
  registerTeamSkills(pi, presets[team.preset], team.worktree, team.preset);
  registerTeamReport(pi, team, () => lead.update('done'));
  return { state: lead, level, decision: leadDecision.command };
}
// The /team command; `lead` is what wireLead returned, in a lead.
function registerTeamCommand(pi: ExtensionAPI, w: Wiring, lead?: Awaited<ReturnType<typeof wireLead>>) {
  const { agy, team, configCwd, presets, targets, main, sender, refresh, panel } = w;
  const { state, level: leadLevelRef } = lead ?? {};
  const decisionCommand = lead?.decision ?? main?.decisionCommand;
  const routeTargets = (ctx: ExtensionContext, want?: string) => (): RouteTarget[] => {
    if (team) return [teamTarget(team.id, true)];
    const own = main?.target(configCwd);
    const ids = teams().filter(t => t.kind !== 'main').map(t => t.id).sort((a, b) => Number(b === want) - Number(a === want));
    const current = own && { ...own, current: main!.current(ctx) };
    return [...(current && !want ? [current] : []), ...ids.map(id => teamTarget(id)), ...(current && want ? [current] : [])];
  };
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
      if (verb === 'worktrees') return show(ctx, await worktreesCommand(args, ctx));
      if (verb === 'panel') return panel.command(args.trim(), ctx);
      if (verb === 'stats' && /^import(\s+--dry-run)?$/.test(args.trim())) return show(ctx, backfillStats(args.includes('--dry-run')));
      if (verb === 'stats' && /^retro\s+\S+$/.test(args.trim())) return show(ctx, retroReport(args.trim().split(/\s+/)[1]));
      if (verb === 'stats') return show(ctx, statsReport(loadStats(), args.trim() || undefined));
      if (verb === 'retro') return await runRetroCommand(args, ctx);
      if (verb === 'ops') return await printCommandOutput(ctx, await runOps(args, ctx.cwd));
      if (verb === 'setup') {
        const catalog = () => presetCatalog(configCwd).presets;
        const output = await setupVerb(ctx, { lead: !!team, presetNames: () => Object.keys(catalog()), decisionSetup: main?.decisionSetup,
          agyNeeded: preset => agyNeeded(catalog()[preset] ?? {}), agyReason: agy.reason });
        if (output) await printCommandOutput(ctx, output);
        return;
      }
      if (verb === 'decision') {
        if (!decisionCommand) return show(ctx, 'Decision page commands require a main session or team lead.');
        return decisionCommand(args, ctx);
      }
      if (verb === 'preset' && /^show(?:\s|$)/.test(args)) {
        const { preset, text } = presetShowArgs(args);
        if (ctx.hasUI && !text) return await routesView(pi, ctx, routeTargets(ctx), { cwd: configCwd, tab: 'device', preset, leadLevel: leadLevelRef, agy });
        const catalog = team ? { presets, descriptions: {}, problems: {} } : presetCatalog(configCwd);
        return printCommandOutput(ctx, presetView(catalog.presets, ctx, preset, { ...catalog, agy: agy.reason }));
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
          await routesView(pi, ctx, routeTargets(ctx, want), { cwd: configCwd, leadLevel: leadLevelRef, agy });
          return;
        }
        return show(ctx, await routeCommand(pi, ctx, verb, args.replace(/(?:^|\s)--text(?=\s|$)/, ' '), target, leadLevelRef, agy.reason));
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
        const current = liveTargets(configCwd);
        const output = startNamed(ctx.cwd, current, { ...parsed, agy: agy.reason }); refresh(); return show(ctx, output + presetNotes(ctx, current, configCwd, parsed.preset));
      }
      if (targets && verb === 'delegate') {
        const { target, goal } = splitGoal(args, 'Usage: /team delegate <alias or preset> -- <task>');
        const current = liveTargets(configCwd);
        const output = delegate(ctx.cwd, current, target, goal, false, undefined, sender(), agy.reason); refresh(); return show(ctx, output + presetNotes(ctx, current, configCwd, target));
      }
      if (targets && verb === 'alias' && args === 'show') return show(ctx, showAliases(targets));
      if (team && verb === 'close') {
        return show(ctx, `This is the lead pane of ${team.id}; a team is closed from the main session (a pi in the repository without this team): /team close ${team.id} [--confirm-lead] [--confirm-unmerged] [--keep-worktree]. Use --confirm-lead while this lead still runs. You can ask the main session to close it; the user approves in its confirmation dialog.`);
      }
      if (!team && verb === 'close') {
        const [name, ...flags] = args.split(/\s+/).filter(Boolean);
        if (name === '--gone' && w.mainClose && flags.every(f => f === '--confirm-lead')) return show(ctx, await w.mainClose.bulk(ctx, flags.includes('--confirm-lead')));
        if (!name || name.startsWith('--') || flags.some(f => !closeFlags.includes(f))) throw new Error(`Usage: /team ${closeUsage}`);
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
      show(ctx, `Usage: /team board | worktrees [remove <branch>] | panel [on|off|reset] | stats [role|import|retro <team>] | ${retroUsage.slice('/team '.length)} | ${opsUsage.slice('/team '.length)} | ${decisionUsage} | preset show [preset] [--text] | preset use <preset>|reset [--team <id>] | send <address> <body> | routes | effort <role|all> <level|reset> | model <role|all> <model|reset> [--team <id>] | clean [team] [--yes] | cache | setup${team ? ' | title <title> | goal <text> | done [summary]' : ' | title <team> <title> | goal <team> <text> | main [preset|off] [--default] | start [preset or alias] [options] -- <goal> | delegate <alias or preset> -- <task> | alias show | collect <team> | resume <team> | ' + closeUsage}`);
    } catch (e) { if (ctx.hasUI) ctx.ui.notify(e instanceof Error ? e.message : String(e), 'error'); else throw e; }
  } });
}
