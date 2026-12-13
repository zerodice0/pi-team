import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { closeNeedsLeadConfirmation, closePlan, closeTeam } from './lifecycle.ts';
import { getTeam, isLive, getLead, requireWorktree, scopedTeams, text, type Team } from './registry.ts';
import { asker, holdClose, releaseClose } from './requests.ts';
import { turnDialogs } from './turn-dialogs.ts';
import { closeFacts, closeSnapshot, goneTeams, type CloseFacts } from './team-closure.ts';

export function goneNotice(cwd: string, all?: Team[]) {
  const { here, elsewhere } = scopedTeams(cwd, {}, all);
  const local = goneTeams(here), other = goneTeams(elsewhere);
  if (!local.length && !other.length) return;
  const line = ({ team, facts }: { team: Team; facts: CloseFacts }) => `- ${team.id}: worktree removed; ${facts.branch.state === 'missing' ? 'branch missing' : facts.merged ? 'branch merged' : 'branch retained unless verified as merged'}; lead ${isLive(getLead(team.id)) ? 'live' : closeNeedsLeadConfirmation(team) ? 'starting' : 'not running'}${team.workspace ? `; workspace ${team.workspace}` : ''}`;
  return [`pi-team: teams to close (worktrees removed outside pi-team):`, ...local.map(line),
    ...(local.length ? ['Archive them and close their workspaces with /team close --gone.'] : []),
    ...other.map(item => `${line(item)} (${item.team.repo}; use /team close ${item.team.id})`)].join('\n');
}

// The loader and main mode share a tool definition. A notice only adds conversation text, not tools.
export function mainCloseTool(pi: ExtensionAPI, refresh: () => void) {
  let registered = false, mode = false, loader = false, generation = 0;
  const dialogs = turnDialogs(pi);
  pi.on('session_shutdown', () => { loader = false; mode = false; generation++; dialogs.release(); });
  // inTurn: the tool is waiting for the answer, so Herdr should show the pane as blocked. The slash command is not.
  async function confirm(ctx: ExtensionContext, ids: string[], flags: string, title: string, plan: string, inTurn: boolean) {
    const who = asker(ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    const at = Date.now(), started = generation;
    for (const team of ids) holdClose({ team, flags, at, sessionId, who });
    try {
      const ask = () => ctx.ui.confirm(`${who} ${title}`, plan);
      const ok = await (inTurn ? dialogs.wait(`${who} ${title}`, ask) : ask());
      return started === generation && ok;
    } finally {
      // If the session ends with the dialog open, its next start reports the lost request.
      if (started === generation) for (const team of ids) releaseClose(sessionId, team);
    }
  }
  async function bulk(ctx: ExtensionContext, confirmLead = false, inTurn = false) {
    const { here, elsewhere } = scopedTeams(ctx.cwd);
    const local = goneTeams(here);
    const others = goneTeams(elsewhere).map(({ team }) => `${team.id}: another repository (${team.repo}); use /team close ${team.id}.`);
    const skipped: string[] = [];
    const candidates: { id: string; plan: string }[] = [];
    for (const { team } of local) {
      if (!confirmLead && closeNeedsLeadConfirmation(team)) { skipped.push(`${team.id}: skipped (lead is live or starting; use --confirm-lead).`); continue; }
      try { candidates.push({ id: team.id, plan: closePlan(team.id, false, confirmLead) }); }
      catch (error) { skipped.push(`${team.id}: cannot plan the close: ${String(error)}`); }
    }
    const notes = [...skipped, ...others];
    const result = (lines: string[]) => [...lines, ...notes].join('\n');
    if (!candidates.length) return result(['No teams eligible for bulk close in this repository.']);
    const plan = [...candidates.map(c => c.plan), ...notes].join('\n\n');
    if (!ctx.hasUI) return `${plan}\n\nNothing closed: run /team close --gone in interactive Pi to confirm.`;
    const flags = ['--gone', confirmLead && '--confirm-lead'].filter(Boolean).join(' ');
    if (!await confirm(ctx, candidates.map(c => c.id), flags, `Close ${candidates.length} gone team${candidates.length === 1 ? '' : 's'} (${flags})?`, plan, inTurn)) {
      return result(['Not approved; nothing closed.']);
    }
    const outcomes = candidates.map(({ id }) => {
      try { return closeTeam(id, confirmLead, false, false, true); }
      catch (error) { return `${id}: close failed: ${String(error)}`; }
    });
    refresh();
    return result(outcomes);
  }
  function register() {
    pi.registerTool({ name: 'team_close', label: 'Close team',
      description: 'With user confirmation, archive a finished team and its artifacts/, close its workspace, and remove its worktree and merged branch if still present. Use when the user asks or the lead says this is the last merge or requests its own close. gone: true offers one dialog for teams whose worktrees were removed in this repository. confirmLead allows closing with a live lead, confirmUnmerged retains an unmerged branch, keepWorktree skips Git cleanup. Never close a team to tidy up on your own.',
      parameters: Type.Object({ team: Type.Optional(Type.String()), gone: Type.Optional(Type.Boolean()), confirmLead: Type.Optional(Type.Boolean()), confirmUnmerged: Type.Optional(Type.Boolean()), keepWorktree: Type.Optional(Type.Boolean()) }),
      async execute(_id, p, _signal, _update, ctx) {
        if (Boolean(p.team) === (p.gone === true)) throw new Error('Specify exactly one of team or gone: true.');
        if (!p.team) {
          if (p.confirmUnmerged || p.keepWorktree) throw new Error('With gone: true, only confirmLead is supported.');
          return text(await bulk(ctx, p.confirmLead, true));
        }
        const team = getTeam(p.team);
        if (team) requireWorktree(team, 'close');
        if (!ctx.hasUI) throw new Error(`Closing needs the user's confirmation in interactive pi. Ask the user to run /team close ${p.team}.`);
        const flags = [p.confirmLead && '--confirm-lead', p.confirmUnmerged && '--confirm-unmerged', p.keepWorktree && '--keep-worktree'].filter(Boolean).join(' ');
        const plan = closePlan(p.team, p.keepWorktree, p.confirmLead);
        if (!await confirm(ctx, [p.team], flags, `Close team ${p.team}${flags ? ` (${flags})` : ''}?`, plan, true)) return text(`Not approved; team ${p.team} is still open.`);
        const result = closeTeam(p.team, !!p.confirmLead, !!p.confirmUnmerged, !!p.keepWorktree);
        refresh();
        return text(result);
      } });
  }
  function sync() {
    const enabled = mode || loader;
    if (enabled && !registered) { register(); registered = true; }
    const active = pi.getActiveTools();
    if (enabled !== active.includes('team_close')) pi.setActiveTools(enabled ? [...active, 'team_close'] : active.filter(name => name !== 'team_close'));
  }
  pi.on('session_start', sync);
  return { bulk, mode(enabled: boolean) { mode = enabled; sync(); }, load() { loader = true; sync(); } };
}

const mayChangeCheckout = (command: unknown) => typeof command === 'string' && /\b(?:git|herdr)\b/.test(command);

export function registerCloseNotices(pi: ExtensionAPI, canClose: () => boolean) {
  let snapshot: string | undefined;
  let states = new Map<string, string>();
  const announced = new Map<string, Set<string>>();
  function sample(cwd: string, tell: boolean) {
    const { repo, here } = scopedTeams(cwd);
    const work = here.filter(team => team.kind !== 'main');
    if (!repo || !work.length) return [];
    const current = closeSnapshot(repo);
    if (!current) return [];
    const next = JSON.stringify([repo, current, work.map(t => [t.id, t.worktree, t.branch, t.baseBranch])]);
    if (next === snapshot) return [];
    snapshot = next;
    const previous = states;
    states = new Map();
    const notices: string[] = [];
    for (const team of work) {
      const facts = closeFacts(team, current.worktrees);
      const state = facts.gone ? 'gone' : facts.merged && facts.worktree === 'present' && !facts.otherCheckout &&
        facts.branch.state === 'found' && facts.branch.tip !== team.baseCommit ? facts.branch.tip : '';
      if (!state) continue;
      states.set(team.id, state);
      if (!tell || state === previous.get(team.id) || announced.get(team.id)?.has(state)) continue;
      const seen = announced.get(team.id) ?? new Set();
      seen.add(state); announced.set(team.id, seen);
      notices.push(state === 'gone'
        ? `Team ${team.id}: its worktree was removed outside pi-team; the team is still open. Offer to close it with team_close (gone: true offers bulk close in this repository).`
        : `Team ${team.id}: ${team.branch} is now merged into ${team.baseBranch ?? team.baseCommit}. If the lead said this was its last merge, call team_close for user confirmation. If the team is continuing, leave it open. If you don't know, ask the user whether to close it.`);
    }
    return notices;
  }
  pi.on('session_start', (_event, ctx) => {
    snapshot = undefined; states.clear(); announced.clear();
    if (canClose()) sample(ctx.cwd, false);
  });
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName === 'bash' && mayChangeCheckout(event.input.command) && canClose() && !snapshot) sample(ctx.cwd, false);
  });
  pi.on('tool_result', (event, ctx) => {
    if (event.toolName !== 'bash' || !mayChangeCheckout(event.input.command) || !canClose()) return;
    // The Git operation can succeed even if a later command in the same bash call fails.
    const notices = sample(ctx.cwd, !!snapshot);
    if (notices.length) return { content: [...event.content, { type: 'text' as const, text: `\n[pi-team] ${notices.join('\n')}` }] };
  });
}
