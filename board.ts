import { closeHint } from './team-closure.ts';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Editor, matchesKey, truncateToWidth, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { join } from 'node:path';
import { send, type Address } from './mailbox.ts';
import { findSummary, threads } from './lifecycle.ts';
import { activity, BG, BG_OFF, clip, decisionLines, diffShort, edge, fg, glyph, headline, live, mainRosterEmpty, modelName, noMembersLine, oneLine, pad, roleLabels, roleSkillsLine, roleText, row, routesLine, shortTokens, teamDetails, teamHeadingRight, teamTokens, wrap, type Info, type Line, type Segment, type Tone } from './frame.ts';
import { teamRoutes, type TeamRoutes } from './overrides.ts';
import { clipText, displayTeams, getLead, git, isLive, leadState, ledger, mailLabeler, members, ownTeam, participantProgress, readJson, takeLedgerWarnings, teamDir, teamIcon, teamTitle, type LedgerEntry, type Participant, type Snapshot, type Team } from './registry.ts';
import { openRuns, quotaPercent, runWorktree, type RunView } from './runtime/index.ts';
import { formatProgress, type TestProgress } from './progress.ts';
import { ago, diskUsage, offlineFor, STALE_MS, usageLine } from './disk.ts';
import { mainHistory, type MainExchange } from './main-board.ts';
import { mainLeadLive } from './main-team.ts';
import { focusTeamPane, herdrEnvironment, teamPaneClicks } from './herdr-focus.ts';
import { displayedTask, maskSecrets } from './step.ts';
import { pendingDecisionLink } from './decision.ts';
import { memberCounts, memberEntries, memberLines, type MemberEntry } from './member-widget.ts';

// The board shows stable IDs for addressing; main teams show the preset with the checkout details.
export const teamLabel = (t: Team) => `${teamIcon(t)} ${teamTitle(t)}`;
export const teamIds = (t: Team) => [t.id, t.kind !== 'main' && t.preset, t.alias && (t.aliasLabel ?? t.alias), t.description && oneLine(t.description)].filter(Boolean).join(' · ');

const branches = new Map<string, { name: string; until: number }>();
export function status(t: Team) {
  if (t.kind === 'main') {
    const now = Date.now();
    let branch = branches.get(t.worktree);
    if (!branch || branch.until <= now) {
      let name = '';
      try { name = git(t.worktree, ['branch', '--show-current']); } catch { /* No checkout to name. */ }
      branch = { name, until: now + 5000 };
      branches.set(t.worktree, branch);
    }
    t = { ...t, branch: branch.name };
  }
  const lead = getLead(t.id);
  const snapshot = readJson<Snapshot>(join(teamDir(t.id), 'members.json'));
  const direct = members(t.id);
  const merged = new Map(snapshot?.members.map(m => [m.key, m]) ?? []);
  for (const m of direct) if (m.at >= (merged.get(m.key)?.at ?? 0)) merged.set(m.key, m);
  const rows = [...merged.values()].map((m): Participant => ({ ...m, task: displayedTask(m.task, m.role),
    state: live.has(m.state) && !isLive(m) ? 'stopped' : m.state }));
  const events = ledger(t.id);
  const sent = events.filter(e => e.event === 'sent');
  // Runs the lead has not received yet: one still starting has no member row; a finished one waits for delivery.
  const runs = openRuns(t.id);
  const acpRuns = new Map(runs.flatMap(r => r.acp ? [[r.runId, r.acp] as const] : []));
  const byRun = new Map(rows.flatMap(m => m.runId ? [[m.runId, m] as const] : []));
  const openById = new Map(runs.map(r => [r.runId, r]));
  const memberBranches = new Map<string, string>();
  for (const id of new Set([...byRun.keys(), ...openById.keys()])) {
    const r = openById.get(id);
    const m = byRun.get(id);
    if (m && r?.quiet) m.quiet = r.quiet;
    const worktree = r?.worktree ?? runWorktree(t.id, id);
    if (worktree) {
      const branch = oneLine(worktree.branch);
      if (branch) memberBranches.set(id, branch);
    }
  }
  const pending = runs.filter(r => r.live && !byRun.has(r.runId));
  const undelivered = runs.filter(r => !r.live);
  const leadPhase = leadState(lead, t.createdAt);
  const state = lead?.state === 'done' && isLive(lead) && (pending.length || rows.some(p => live.has(p.state))) ? 'working' : leadPhase;
  // A stopped lead may miss its last write under contention although its Pi process stays open.
  const mainOnline = t.kind === 'main' && leadPhase !== 'stale' && mainLeadLive(lead, t.session);
  const mainOwner = t.mainOwner ?? t.session;
  const decision = t.kind === 'main' ? (mainOwner ? pendingDecisionLink(`main:${mainOwner}`) : undefined) : pendingDecisionLink(`lead:${t.id}`);
  const hint = closeHint(t);
  const closing = hint?.kind === 'merged-idle' && (pending.length || rows.some(m => live.has(m.state))) ? undefined : hint;
  return { ...(closing && { closing }), team: t, state, mainOnline, lead, rows, events, sent, diff: lead?.diff ?? 'not yet recorded', pending, undelivered, decision, branches: memberBranches, ...(acpRuns.size ? { acpRuns } : {}) };
}
const views = ['Teams', 'Team', 'Messages', 'Summary'] as const;
const home = process.env.HOME ?? '';
const tilde = (path: string) => home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const delivery: Record<LedgerEntry['event'], [string, Tone]> = {
  sent: ['queued', 'label'], delivered: ['delivered', 'good'], replied: ['replied', 'ok'], closed: ['closed', 'label'],
  undelivered: ['undelivered', 'crit'], fallback: ['fallback', 'warn'], route: ['route', 'ok'],
};
const blank: Line = { left: [] };
const noRuns: Line = { left: [['  '], ['No member runs yet.', 'label']] };
function mainMessages(history: MainExchange[], inner: number, lead: string): Line[] {
  if (!history.length) return [noRuns];
  const lines: Line[] = [];
  const body = (text: string, indent: string) => text.split('\n').filter(s => s.trim()).flatMap(s => wrap(oneLine(s), inner - indent.length, 2))
    .slice(0, 4).map((s): Line => ({ left: [[indent], [s, 'label']] }));
  for (const r of history) {
    if (lines.length) lines.push(blank);
    const role = oneLine(r.agent);
    lines.push({ left: [['  '], [`${lead} → ${role}`, 'name', true], ['  '], [oneLine(r.label), 'name']], right: [['brief', 'label'], [`  ${clock(r.at)}`, 'label']] },
      ...body(r.task ?? 'No brief recorded.', '    '));
    if (r.outcome) {
      const [, tone] = glyph[r.outcome];
      lines.push({ left: [['      '], [`${role} → ${lead}`, 'name', true]], right: [[r.outcome, tone], [`  ${r.endedAt ? clock(r.endedAt) : '—'}`, 'label']] },
        ...body(r.report ?? 'No report recorded.', '        '));
    }
  }
  return lines;
}
// Teams view: one card per team. The selected card carries the gold rail and the only bright goal,
// so the eye lands on it first; the others step back to label gray.
function card(d: Info, selected: boolean, inner: number, thisSession: boolean): Line[] {
  const rail: Segment = selected ? ['▌ ', 'title'] : ['  '];
  const { mark, tone, summary, summaryTone } = headline(d);
  const t = d.team;
  const details = teamDetails(t, inner - 4);
  const main = t.kind === 'main';
  const diff = main ? '' : diffShort(d.diff) || (d.diff === 'not yet recorded' ? '' : oneLine(d.diff));
  return [
    { left: [rail, [mark, tone], [' '], [teamLabel(t), 'name', true]], right: teamHeadingRight(thisSession, summary, summaryTone), keepRight: main || !!d.decision || !!d.closing },
    ...decisionLines(d.decision, inner - 2).map(line => ({ left: [rail, ...line.left] })),
    ...details.map(text => ({ left: [rail, ['  '], [text, selected ? 'name' : 'label']] as Segment[] })),
    { left: [rail, ['  '], [teamIds(t), 'label']] },
    { left: [rail, ['  '], [[count(d.rows.length + d.pending.length, 'member'), count(d.sent.length, 'message'), `${shortTokens(teamTokens(d))} tokens`, diff].filter(Boolean).join(' · '), 'label']] },
    { left: [rail, ['  '], [[tilde(t.worktree), !main && t.branch].filter(Boolean).join(' · '), 'label']] },
    ...disk(d, rail),
  ];
}
// Worktree size from a cache refreshed in the background (du is too slow for a redraw), with a hint
// when rebuildable outputs are large or the lead has been gone for a day.
function disk(d: Info, rail: Segment): Line[] {
  if (d.team.kind === 'main' || d.state === 'done') return [];
  const u = diskUsage(d.team);
  if (!u) return [{ left: [rail, ['  '], ['measuring disk use…', 'dim']] }];
  const away = offlineFor(d.team, d.lead);
  const heavy = u.rebuildableKb >= 1024 * 1024;
  const hint = away !== undefined && away >= STALE_MS ? `lead offline ${ago(away)}: /team resume or /team close ${d.team.id}` : heavy ? `/team clean ${d.team.id}` : '';
  return [{ left: [rail, ['  '], [usageLine(u), heavy ? 'warn' : 'label'], ...(hint ? [[' · ', 'dim'], [hint, 'label']] as Segment[] : [])] }];
}
// Team view: a roster whose columns size to their content; "now" takes whatever width is left.
function roster(d: Info, inner: number, label: ReturnType<typeof mailLabeler>): { lines: Line[]; runIds: (string | undefined)[] } {
  if (mainRosterEmpty(d) && !d.undelivered.length) return { lines: [noMembersLine()], runIds: [undefined] };
  const t = d.team;
  const mail = (key: string) => {
    const address = `${key}@${t.id}`;
    return `${d.events.filter(e => e.event === 'sent' && e.from === address).length}/${d.events.filter(e => e.event === 'delivered' && e.to === address).length}`;
  };
  type Row = { runId?: string; role: string; key: string; model: string; fallback?: boolean; state: string; now: string; mail: string; tokens: string };
  const tokens = (acp: RunView['acp'], fallback = '—') => acp ? acp.tokens?.toLocaleString('en-US') ?? '—' : fallback;
  const withQuota = (text: string, acp: RunView['acp']) => {
    const quota = quotaPercent(acp?.remainingFraction);
    return quota ? `${text} · quota ${quota}` : text;
  };
  const people: Row[] = [
    ...(d.lead ? [{ role: 'lead', key: 'lead', model: modelName(d.lead.model, d.lead.level), fallback: d.lead.fallback, state: d.state, now: activity(d.lead, d.state), mail: mail('lead'), tokens: d.lead.tokens.toLocaleString('en-US') }] : []),
    ...d.rows.map(p => {
      const acp = p.runId ? d.acpRuns?.get(p.runId) : undefined;
      return { runId: p.runId, role: p.role, key: p.key, model: modelName(p.model, p.level), fallback: p.fallback, state: p.state, now: withQuota(activity(p, p.state), acp), mail: mail(p.key), tokens: tokens(acp, p.tokens.toLocaleString('en-US')) };
    }),
    ...d.pending.map(r => ({ runId: r.runId, role: r.role, key: r.runId, model: '', state: 'starting', now: withQuota(r.label || 'starting', r.acp), mail: '0/0', tokens: tokens(r.acp) })),
  ];
  // A finished run whose result has not reached the lead yet; its member row may already say done.
  for (const r of d.undelivered) {
    const row = people.find(p => p.runId === r.runId);
    if (row) row.now = withQuota('result not delivered yet', r.acp);
    else people.push({ runId: r.runId, role: r.role, key: r.runId, model: '', state: r.state, now: withQuota('result not delivered yet', r.acp), mail: '0/0', tokens: tokens(r.acp) });
  }
  // "Now" repeats the state word when a member is not in a tool; show a dash instead.
  for (const r of people) if (r.now === r.state || (r.state === 'idle' && r.now === 'idle')) r.now = '—';
  const widest = (pick: (r: Row) => string, head: string, cap: number) => Math.min(cap, Math.max(head.length, ...people.map(r => visibleWidth(pick(r)))));
  // Members are named after their role unless a role runs twice; drop the column when it adds nothing.
  const keyed = people.some(r => r.key !== r.role);
  const branch = (r: Row) => (r.runId && d.branches.get(r.runId)) || '';
  const w = { role: widest(r => r.role, 'ROLE', 18), key: keyed ? widest(r => r.key, 'MEMBER', 16) : 0, model: widest(r => r.model, 'MODEL', 22), state: 10,
    branch: people.some(branch) ? widest(branch, 'BRANCH', 20) : 0, mail: widest(r => r.mail, 'MAIL', 7), tokens: widest(r => r.tokens, 'TOKENS', 9) };
  const fixed = () => 2 + Object.values(w).reduce((sum, n) => sum + (n ? n + 2 : 0), 0);
  // Keep the branch and a usable activity column before mail and model on narrow boards.
  if (w.branch) {
    if (fixed() + 8 > inner) w.mail = 0;
    if (fixed() + 8 > inner) w.model = 0;
    for (const [column, min] of [['branch', 12], ['key', 6], ['role', 4], ['branch', 6]] as const) {
      w[column] -= Math.min(Math.max(0, fixed() + 8 - inner), Math.max(0, w[column] - min));
    }
  }
  // Size "now" to its content so the table stays one compact block on wide terminals.
  const now = Math.max(8, Math.min(inner - fixed(), Math.max(24, widest(r => r.now, 'NOW', 60))));
  const cell = (text: string, width: number, tone: Tone, bold = false): Segment[] => width ? [[pad(text, width), tone, bold], ['  ']] : [];
  const lines: Line[] = [{ left: [['  '], ...cell('ROLE', w.role, 'dim'), ...cell('MEMBER', w.key, 'dim'), ...cell('STATE', w.state, 'dim'), ...cell('BRANCH', w.branch, 'dim'),
    ...cell('NOW', now, 'dim'), ...cell('MODEL', w.model, 'dim'), ...cell('MAIL', w.mail, 'dim'), ['TOKENS'.padStart(w.tokens), 'dim']] }];
  const runIds: (string | undefined)[] = [undefined];
  if (!d.lead) { lines.push({ left: [['  '], ['The lead has not registered yet.', 'label']] }); runIds.push(undefined); }
  for (const r of people) {
    const [mark, tone] = glyph[r.state] ?? ['?', 'label'];
    const busy = r.state === 'working' || r.state === 'waiting';
    lines.push({ left: [['  '], ...cell(r.role, w.role, 'name', true), ...cell(r.key, w.key, 'label'), [mark, tone], [` ${pad(r.state, w.state - 2)}`, tone], ['  '],
      ...cell(branch(r), w.branch, 'label'), ...cell(r.now, now, busy ? 'name' : 'label'), ...cell(r.model, w.model, r.fallback ? 'warn' : 'label'), ...cell(r.mail, w.mail, 'label'), [r.tokens.padStart(w.tokens), 'label']] });
    runIds.push(r.runId);
  }
  const recent = d.sent.slice(-5);
  if (recent.length) {
    lines.push(blank, { left: [['  '], ['RECENT MESSAGES', 'dim']] });
    for (const e of recent) lines.push({ left: [['  '], [`${label(e.from)} → ${label(e.to)}`, 'name'], ['  '], [oneLine(maskSecrets(e.subject ?? e.body ?? '')), 'label']], right: [[clock(e.at), 'label']] });
    runIds.push(...Array.from({ length: 2 + recent.length }, () => undefined));
  }
  return { lines, runIds };
}
// Messages view: each thread opens with its first message; replies sit indented beneath it.
function messages(d: Info, inner: number, label: ReturnType<typeof mailLabeler>): Line[] {
  const lines: Line[] = [];
  for (const group of threads(d.events)) {
    if (lines.length) lines.push(blank);
    for (const [i, { message: e, state }] of group.entries()) {
      const indent = i ? '      ' : '  ';
      const [word, tone] = delivery[state] ?? [state, 'label'];
      lines.push({ left: [[indent], [`${label(e.from)} → ${label(e.to)}`, 'name', true], ...(e.subject ? [['  '], [oneLine(maskSecrets(e.subject)), 'name']] as Segment[] : [])], right: [[word, tone], [`  ${clock(e.at)}`, 'label']] });
      for (const text of wrap(oneLine(maskSecrets(e.body ?? '')), inner - indent.length - 2, 3)) lines.push({ left: [[`${indent}  `], [text, 'label']] });
    }
  }
  return lines.length ? lines : [{ left: [['  '], ['No messages yet.', 'label']] }];
}
// Summary view: the lead's report, wrapped; markdown headings keep their weight.
function summary(d: Info, inner: number): Line[] {
  const text = findSummary(d.team.id);
  if (!text) return [{ left: [['  '], ['No summary yet. The lead writes one with team_report.', 'label']] }];
  return maskSecrets(text).replace(/\r/g, '').split('\n').flatMap(raw => {
    const line = raw.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ').replace(/\t/g, '  ');
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) return [{ left: [['  '], [heading[1], 'title', true]] }];
    if (!line.trim()) return [blank];
    const indent = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?/.exec(line)?.[0].length ?? 0;
    return wrap(line.trimEnd(), inner - 2 - indent).map((part, i) => ({ left: [['  '], [i ? `${' '.repeat(indent)}${part}` : part, 'name']] as Segment[] }));
  });
}
// Replies are written inside the board so the decisions it shows stay in view while the user answers.
// Where the reply goes depends on the session: a lead's own team gets it as the user's own message
// (`own`); any other team's lead gets it through the mailbox.
type BoardPosition = { team?: string; view: 1; runId?: string; all: boolean };
type BoardResult = { open: { team: string; runId: string; own: boolean }; all: boolean };
export async function board(ctx: ExtensionContext, initial?: string, sender?: Address, own?: (body: string) => void) {
  if (!ctx.hasUI) throw new Error('The team board requires interactive Pi.');
  let position: BoardPosition = { team: initial, view: 1, all: false };
  for (;;) {
    const result = await boardScreen(ctx, position, sender, own);
    if (!result) return;
    const { team, runId, own: writable } = result.open;
    const { showViewer } = await import('./viewer-screen.ts');
    await showViewer(ctx, team, () => ctx, { runId, readOnly: !writable });
    position = { team, view: 1, runId, all: result.all };
  }
}
async function boardScreen(ctx: ExtensionContext, position: BoardPosition, sender?: Address, own?: (body: string) => void) {
  const viewer = { session: ctx.sessionManager.getSessionId(), team: sender?.key === 'lead' ? sender.team : undefined };
  const thisSession = (d: Info) => ownTeam(d.team, viewer);
  const entryKey = (d?: Info) => d?.team.id;
  let leaf: string | null | undefined;
  let history: MainExchange[] | undefined;
  const loadHistory = () => {
    const nextLeaf = ctx.sessionManager.getLeafId();
    if (!history || nextLeaf !== leaf) {
      leaf = nextLeaf;
      history = mainHistory(ctx.sessionManager.getBranch());
    }
    return history;
  };
  // Teams of this session's repository (its main checkout or any of its worktrees); a toggles all.
  let all = position.all;
  let hidden = 0;
  let inRepo = true;
  let ownRoutes: TeamRoutes | undefined;
  const load = (): Info[] => {
    const scope = displayTeams(ctx.cwd, viewer);
    hidden = scope.elsewhere.length;
    inRepo = !!scope.repo;
    const listed = all ? [...scope.here, ...scope.elsewhere] : scope.here;
    const own = listed.find(t => ownTeam(t, viewer));
    ownRoutes = own ? teamRoutes(own) : undefined;
    return listed.map(status);
  };
  const initialKey = position.team;
  let data = load();
  if (initialKey && !data.some(d => entryKey(d) === initialKey) && hidden) { all = true; data = load(); }
  const index = initialKey ? data.findIndex(d => entryKey(d) === initialKey) : -1;
  let selected = Math.max(0, index);
  let view = index >= 0 ? position.view : 0;
  let selectedRun = position.runId;
  let followRun = true;
  let offset = 0;
  let room = 10;
  let timer: NodeJS.Timeout | undefined;
  let refreshError: string | undefined;
  // The team a reply is being written to, and the outcome of the last one.
  let composing: string | undefined;
  let note: [string, Tone] | undefined;
  const target = (id: string) => own && sender?.key === 'lead' && sender.team === id ? 'you' : sender && sender.key !== 'lead' && sender.team === id ? 'lead' : `lead@${id}`;
  const canReply = (d: Info) => d.team.kind !== 'main' || (!thisSession(d) && (!sender || sender.key === 'lead' || sender.team === d.team.id));
  const herdr = herdrEnvironment();
  const closing = new AbortController();
  return ctx.ui.custom<BoardResult | undefined>((tui, _theme, _keys, done) => {
    let rosterWidth = Math.max(1, tui.terminal.columns - 4);
    let rosterCache: { team: Info; width: number; result: ReturnType<typeof roster> } | undefined;
    const teamRoster = (d: Info) => {
      if (rosterCache?.team !== d || rosterCache.width !== rosterWidth) {
        rosterCache = { team: d, width: rosterWidth, result: roster(d, rosterWidth, mailLabeler(d.events, data.map(t => t.team))) };
      }
      return rosterCache.result;
    };
    const selectRun = (runIds: readonly (string | undefined)[]) => {
      if (!selectedRun || !runIds.includes(selectedRun)) {
        selectedRun = runIds.find(Boolean);
        followRun = true;
      }
      return selectedRun;
    };
    let focusing = false;
    let teamRows: (Team | undefined)[] = [];
    const jump = async (team: Team) => {
      if (!herdr || focusing) return;
      focusing = true;
      const found = await focusTeamPane(herdr, team, ownTeam(team, viewer), closing.signal);
      focusing = false;
      if (closing.signal.aborted) return;
      if (found) { done(undefined); return; }
      note = [`pi-team: no Herdr pane found for ${team.id}`, 'warn'];
      tui.requestRender();
    };
    const clicks = teamPaneClicks(team => void jump(team));
    const editor = new Editor(tui, {
      borderColor: text => fg('title', text),
      selectList: { selectedPrefix: t => fg('title', t), selectedText: t => fg('title', t), description: t => fg('label', t), scrollInfo: t => fg('label', t), noMatch: t => fg('warn', t) },
    }, { paddingX: 1 });
    let focused = false;
    const focus = () => { editor.focused = focused && !!composing; };
    editor.onSubmit = text => {
      const body = text.trim();
      const id = composing;
      if (!body || !id) return;
      const to = target(id);
      try {
        const dest = data.find(d => d.team.id === id);
        if (!dest || !canReply(dest)) throw new Error('This team is not available for a reply.');
        if (to === 'you') own!(body); else send(sender, { to, body });
        note = [`Sent to ${to === 'you' ? 'the lead (as your message)' : to}.`, 'good'];
        editor.addToHistory(body);
        editor.setText('');
        composing = undefined;
        focus();
      } catch (e) { note = [oneLine(e instanceof Error ? e.message : String(e)), 'crit']; }
      tui.requestRender();
    };
    const update = (next: Info[]) => {
      const id = entryKey(data[selected]);
      data = next;
      const index = data.findIndex(d => entryKey(d) === id);
      selected = index >= 0 ? index : Math.max(0, Math.min(selected, data.length - 1));
      if (id !== entryKey(data[selected])) { selectedRun = undefined; followRun = true; offset = 0; }
    };
    timer = setInterval(() => {
      try { update(load()); refreshError = undefined; } catch (e) { refreshError = String(e); }
      tui.requestRender();
    }, 1800).unref();
    return {
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; focus(); },
      render(width: number) {
        const inner = width - 4;
        const d = data[selected];
        // A fixed height keeps the frame still while switching views and teams.
        const height = Math.max(12, Math.min(tui.terminal.rows - 2, 40));
        const header: Line[] = d && view ? (() => {
          const { mark, tone, summary: state, summaryTone } = headline(d);
          const own = thisSession(d);
          const routes = view === 1 && own ? routesLine(ownRoutes, inner) : undefined;
          const leadOnline = d.team.kind === 'main' ? d.mainOnline : isLive(d.lead) && leadState(d.lead, d.team.createdAt) !== 'stale';
          const skills = view === 1 && leadOnline ? roleSkillsLine(d.team.loadedRoleSkills, inner) : undefined;
          return [{ left: [[mark, tone], [' '], [teamLabel(d.team), 'name', true], [`  ${teamIds(d.team)}`, 'label']], right: teamHeadingRight(own, state, summaryTone), keepRight: d.team.kind === 'main' || !!d.decision || !!d.closing },
            ...(view === 1 ? decisionLines(d.decision, inner) : []),
            ...(view === 1 ? teamDetails(d.team, inner - 2).map(text => ({ left: [['  '], [text, 'label']] as Segment[] })) : []),
            ...(routes ? [routes] : []), ...(skills ? [skills] : []), blank];
        })() : [];
        // The reply box takes the bottom of the frame; the view above keeps scrolling.
        const box = composing ? editor.render(inner).slice(-Math.max(3, Math.floor(height / 3))) : [];
        const compose = composing ? [
          row(blank, width),
          row({ left: [['Reply to ', 'label'], [target(composing) === 'you' ? 'the lead' : target(composing), 'title', true]], right: [[target(composing) === 'you' ? 'sent as your message' : 'sent through the mailbox', 'label']] }, width),
          ...box.map(line => `${BG}${fg('border', '│')} ${line}${' '.repeat(Math.max(0, inner - visibleWidth(line)))} ${fg('border', '│')}${BG_OFF}`),
        ] : note ? [row({ left: [note] }, width)] : [];
        room = Math.max(3, height - 4 - header.length - (refreshError ? 1 : 0) - compose.length);
        let body: Line[];
        let begin = 0;
        let hasRun = false;
        teamRows = [];
        const noTeams: Line = { left: [['  '], [!inRepo && !all ? 'This folder is not a Git repository' : hidden && !all ? 'No teams in this repository' : 'No teams yet', 'name', true]] };
        if (!d) body = [noTeams, { left: [['  '], [hidden && !all ? `a shows ${count(hidden, 'team')} in other repositories` : '/team start [preset or alias] -- <goal>', 'label']] }];
        else if (view === 0) {
          const cards = data.map((t, i) => card(t, i === selected, inner, thisSession(t)));
          body = cards.flatMap((c, i) => i ? [blank, ...c] : c);
          // Keep the whole selected card in view.
          const top = cards.slice(0, selected).reduce((n, c) => n + c.length + 1, 0);
          const bottom = top + cards[selected].length;
          begin = Math.max(0, Math.min(top, Math.max(bottom - room, Math.min(offset, top))));
          offset = begin;
          if (herdr && !composing) {
            const teams = cards.flatMap((lines, i) => [...(i ? [undefined] : []), ...lines.map(() => data[i].team)]);
            teamRows = [undefined, undefined, ...teams.slice(begin, begin + room)];
          }
        } else {
          if (view === 1) {
            rosterWidth = inner;
            const { lines, runIds } = teamRoster(d);
            const run = selectRun(runIds);
            const at = run ? runIds.indexOf(run) : -1;
            hasRun = at >= 0;
            body = lines;
            if (hasRun) {
              body = lines.slice();
              body[at] = { left: [['▌ ', 'title'], ...lines[at].left.slice(1)] };
              if (followRun) offset = Math.max(at - room + 1, Math.min(offset, at));
            }
          } else if (view === 2) {
            const label = mailLabeler(d.events, data.map(t => t.team));
            const history = d.team.kind === 'main' && thisSession(d) ? mainMessages(loadHistory(), inner, label(`lead@${d.team.id}`)) : [];
            const mail = d.sent.length || !history.length ? messages(d, inner, label) : [];
            body = [...history, ...(history.length && mail.length ? [blank] : []), ...mail];
          } else if (d.team.kind !== 'main') body = summary(d, inner);
          else body = [{ left: [['  '], ['A main team has no summary.', 'label']] }];
          offset = Math.max(0, Math.min(offset, body.length - room));
          begin = offset;
        }
        const shown = body.slice(begin, begin + room);
        const filler = Array.from({ length: room - shown.length }, () => blank);
        const tabs = ` ${views.map((v, i) => i === view ? fg('title', v, true) : fg('label', v)).join(fg('dim', ' · '))} `;
        const title = 'pi-team board';
        const scopeRoom = width - visibleWidth(tabs) - title.length - 7; // Two label spaces and at least five border cells.
        const scope = !hidden ? '' : all ? ' · all repositories' : inRepo ? ' · this repository' : ' · no repository';
        const scopeLabel = scope.length <= scopeRoom ? scope : clip(scope.replace(/repositor(?:ies|y)/, all ? 'repos' : 'repo'), scopeRoom);
        const scroll = body.length > room ? fg('label', ` ${begin + 1}–${Math.min(body.length, begin + room)} of ${body.length} `) : '';
        const key = (k: string, what: string) => `${fg('name', k)} ${fg('label', what)}`;
        const runKeys: Line = !composing && hasRun ? { left: [['  '], ['↑↓', 'name'], [' select · ', 'label'], ['enter', 'name'], [' open · ', 'label'], ['pgup/pgdn', 'name'], [' scroll', 'label']] } : blank;
        const keys = composing
          ? ` ${[key('enter', 'send'), key('shift+enter', 'new line'), key('pgup/pgdn', 'scroll'), key('esc', 'cancel')].join(fg('dim', '  '))} `
          : ` ${[...(hasRun ? [] : [key('↑↓', view === 0 ? 'select' : 'scroll')]), view === 0 ? key('enter', herdr ? 'focus pane' : 'open') : key('←→', 'team'), key('tab', 'view'), ...(d && canReply(d) ? [key('s', 'reply')] : []), ...(hidden ? [key('a', all ? 'this repo' : `all +${hidden}`)] : []), key('esc', 'close')].join(fg('dim', '  '))} `;
        return [
          edge(width, ['╭', '╮'], ` ${fg('title', title, true)}${fg('label', scopeLabel)} `, tabs),
          row(blank, width),
          ...[...header, ...shown, ...filler].map(line => row(line, width, 0.4)),
          ...(refreshError ? [row({ left: [[oneLine(refreshError), 'crit']] }, width)] : []),
          ...compose,
          row(runKeys, width),
          edge(width, ['╰', '╯'], keys, scroll),
        ];
      },
      handleMouse(event: TuiMouseEvent) {
        if (!herdr || view !== 0 || composing) return undefined;
        return clicks(event, event.x > 0 && event.x < event.width - 1 ? teamRows[event.y] : undefined);
      },
      handleInput(key: string) {
        if (composing) {
          if (matchesKey(key, 'escape')) { composing = undefined; editor.setText(''); focus(); }
          else if (matchesKey(key, 'pageUp')) { offset = Math.max(0, offset - room); followRun = false; }
          else if (matchesKey(key, 'pageDown')) { offset += room; followRun = false; }
          else editor.handleInput(key);
          tui.requestRender();
          return;
        }
        if (matchesKey(key, 'escape')) { closing.abort(); done(undefined); return; }
        if (focusing) return;
        const d = data[selected];
        if (key === 's') {
          if (d && canReply(d)) { composing = d.team.id; note = undefined; focus(); tui.requestRender(); }
          return;
        }
        const resetScroll = () => { offset = 0; followRun = true; };
        const move = (to: number) => {
          const next = Math.max(0, Math.min(data.length - 1, to));
          if (selected !== next) selectedRun = undefined;
          selected = next;
          // Teams rendering scrolls only as far as needed to keep the selected card visible.
          if (view !== 0) resetScroll();
        };
        if (key === 'a' && hidden) {
          const id = entryKey(d);
          all = !all; data = load();
          selected = Math.max(0, data.findIndex(x => entryKey(x) === id));
          if (id !== entryKey(data[selected])) selectedRun = undefined;
          resetScroll();
          tui.requestRender(); return;
        }
        if (matchesKey(key, 'tab')) { view = (view + 1) % views.length; resetScroll(); }
        else if (matchesKey(key, 'shift+tab')) { view = (view + views.length - 1) % views.length; resetScroll(); }
        else if (matchesKey(key, 'enter') && d) {
          if (view === 0) {
            if (herdr) { void jump(d.team); return; }
            view = 1; resetScroll();
          } else if (view === 1) {
            const runId = selectRun(teamRoster(d).runIds);
            if (runId) { done({ open: { team: d.team.id, runId, own: thisSession(d) }, all }); return; }
          }
        }
        else if (matchesKey(key, 'left') && view) move(selected - 1);
        else if (matchesKey(key, 'right') && view) move(selected + 1);
        else if (matchesKey(key, 'up') || matchesKey(key, 'down')) {
          const step = matchesKey(key, 'up') ? -1 : 1;
          const clamp = (i: number, length: number) => Math.max(0, Math.min(length - 1, i));
          if (view === 0) move(selected + step);
          else {
            const runs = view === 1 && d ? teamRoster(d).runIds.filter(id => id !== undefined) : [];
            if (runs.length) {
              const at = runs.indexOf(selectRun(runs)!);
              selectedRun = runs[clamp(at + step, runs.length)];
              followRun = true;
            } else offset = Math.max(0, offset + step);
          }
        }
        else if (matchesKey(key, 'pageUp')) { offset = Math.max(0, offset - room); followRun = false; }
        else if (matchesKey(key, 'pageDown')) { offset += room; followRun = false; }
        note = undefined;
        tui.requestRender();
      },
      invalidate() { editor.invalidate(); },
    };
  }, { overlay: true, overlayOptions: { width: '94%', minWidth: 60, anchor: 'center' } }).finally(() => {
    closing.abort();
    clearInterval(timer);
  });
}
// The lines above the editor: progress and the teams in view, then (unless the team panel shows
// them) a status board of what this session's own live members are doing. Clicking them (pi-tui passes mouse events
// only in fullscreen mode) runs onClick, which toggles the team panel.
export function widget(pi: ExtensionAPI, options: { team?: string; mainPreset?: () => string | undefined; test?: () => TestProgress | undefined; onClick?: (ctx: ExtensionContext) => void;
  panelShown?: (columns: number, rows: number) => boolean } = {}) {
  let ctx: ExtensionContext | undefined;
  let timer: NodeJS.Timeout | undefined;
  let before = '';
  /** The same text without the own team's state, for while the member board is drawn. */
  let bare = '';
  let memberRows: MemberEntry[] = [];
  let rerender: (() => void) | undefined;
  const refresh = () => {
    if (!ctx?.hasUI) return;
    const mainPreset = options.mainPreset?.();
    const viewer = { session: ctx.sessionManager.getSessionId(), team: options.team };
    const active = displayTeams(ctx.cwd, viewer).here.map(status);
    const ownTest = options.test?.();
    const teamTests = active.flatMap(d => {
      const testing = [...(d.lead ? [d.lead] : []), ...d.rows].flatMap(p => {
        const progress = p.sessionId !== viewer.session && participantProgress(p);
        return progress ? [{ p, progress }] : [];
      });
      if (d.team.kind !== 'main') return testing.map(({ p, progress }) => `${p.key} ${formatProgress(progress)}`);
      const tested = new Set(testing.map(({ p }) => p));
      // A runner keeps its roster number even if its same-role peers are not running tests.
      const roster = [...d.rows.filter(p => live.has(p.state) || tested.has(p)), ...d.pending.map(r => ({ ...r, key: r.runId }))];
      const roles = roleLabels(roster);
      const names = new Map(roster.map(({ key }, i) => [key, roles[i] ? roleText(roles[i], 16) : key]));
      return testing.map(({ p, progress }) => `${names.get(p.key) ?? p.key} ${formatProgress(progress)}`);
    });
    const widgetTitle = (t: Team) => clipText(teamTitle(t), t.kind === 'main' ? 48 : 24);
    const mainTitles = new Map<string, number>();
    for (const { team } of active) if (team.kind === 'main') {
      const title = widgetTitle(team);
      mainTitles.set(title, (mainTitles.get(title) ?? 0) + 1);
    }
    // The own team's state is the member board's job while the board is on screen, and its counts
    // (the board's own wording) while it is not, so the two never say the same thing twice.
    const teamText = (board: boolean) => active.map(d => {
      const t = d.team;
      const { working, finished, summary } = headline(d);
      const title = widgetTitle(t);
      const main = t.kind === 'main';
      const label = main && (mainTitles.get(title) ?? 0) > 1 ? `${clipText(title, 39)} (${t.id.slice(-6)})` : title;
      const preset = main && ownTeam(t, viewer) ? ` · ${oneLine(t.preset)}` : '';
      const entries = ownTeam(t, viewer) ? memberEntries(d) : [];
      // A decision request stays on the line (it asks the user to act), with the counts beside it once the board is hidden.
      if (entries.length && d.decision) return `${teamIcon(t)} ${label}${preset} ${summary}${board ? '' : ` · ${memberCounts(entries)}`}${d.sent.length ? ` ✉${d.sent.length}` : ''}`;
      if (d.closing) return `${teamIcon(t)} ${label}${preset} ${summary}${d.sent.length ? ` ✉${d.sent.length}` : ''}`;
      if (entries.length) {
        const state = board ? '' : ` ${memberCounts(entries)}`;
        return `${teamIcon(t)} ${label}${preset}${state}${d.sent.length ? ` ✉${d.sent.length}` : ''}`;
      }
      if (main || d.decision) return `${teamIcon(t)} ${label}${preset} ${summary}${d.sent.length ? ` ✉${d.sent.length}` : ''}`;
      return `${teamIcon(t)} ${label}${preset} ${d.state === 'done' ? `✓ done (${d.diff})` : `${d.state === 'stale' ? '!' : '▶'} ${working ? `${working} working · ` : ''}${finished}/${d.rows.length} ✉${d.sent.length}`}`;
    }).join(' · ');
    // Keep test counts on the left so a long list of teams does not clip them first.
    const compose = (board: boolean) => [
      [ownTest && `test: ${formatProgress(ownTest)}`, ...teamTests, teamText(board) && `teams: ${teamText(board)}`].filter(Boolean).join(' · '),
      ownDecision && `? needs you: ${ownDecision.url}`,
    ].filter(Boolean).join('\n');
    const ownDecision = active.find(d => ownTeam(d.team, viewer))?.decision;
    const next = compose(false);
    const nextBare = compose(true);
    const ownLive = active.filter(d => ownTeam(d.team, viewer)).flatMap(d => memberEntries(d));
    const members = JSON.stringify(ownLive);
    if (next !== before || nextBare !== bare || members !== JSON.stringify(memberRows)) {
      bare = nextBare;
      memberRows = ownLive;
      if (!next) { ctx.ui.setWidget('pi-team', undefined); rerender = undefined; memberRows = []; }
      else if (!before || !rerender) ctx.ui.setWidget('pi-team', tui => {
        rerender = () => tui.requestRender();
        return {
          render: (width: number) => {
            if (!before) return [];
            const room = Math.max(0, width - 1);
            const { columns, rows } = tui.terminal;
            const hidden = options.panelShown?.(columns, rows);
            const board = hidden ? [] : memberLines(memberRows, room, rows);
            return [...(board.length ? bare : before).split('\n').map(line => truncateToWidth(line, room)), ...board];
          },
          invalidate() {},
          handleMouse(event: TuiMouseEvent) {
            if (event.type !== 'press' || event.button !== 'left' || !ctx || !options.onClick) return undefined;
            options.onClick(ctx);
            return { handled: true, render: true };
          },
        };
      });
      else rerender();
    }
    before = next;
    // A member may register between refreshes, so poll while anything in the teams is live.
    const polling = !!mainPreset || teamTests.length > 0 ||
      active.some(d => d.decision || d.rows.some(isLive) || (d.team.kind !== 'main' && isLive(d.lead) && d.state !== 'done'));
    if (polling && !timer) timer = setInterval(safeRefresh, 2000).unref();
    if (!polling && timer) { clearInterval(timer); timer = undefined; }
  };
  const safeRefresh = () => {
    try { refresh(); } catch (e) { ctx?.ui.notify(String(e), 'warning'); }
    for (const warning of takeLedgerWarnings()) ctx?.ui.notify(warning, 'warning');
  };
  pi.on('session_start', (_e, c) => { ctx = c; safeRefresh(); });
  pi.on('agent_settled', safeRefresh);
  pi.on('session_shutdown', () => { clearInterval(timer); timer = undefined; ctx = undefined; before = ''; bare = ''; memberRows = []; rerender = undefined; });
  return safeRefresh;
}
