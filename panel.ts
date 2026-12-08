import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { visibleWidth, type OverlayOptions, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { isAbsolute, join, relative, sep } from 'node:path';
import { status, teamLabel } from './board.ts';
import { focusTeamPane, herdrEnvironment, teamPaneClicks } from './herdr-focus.ts';
import { fromMainSession } from './mailbox.ts';
import { maskSecrets } from './step.ts';
import { activity, clip, decisionLines, divider, edge, fg, glyph, headline, live, mainQuestionLine, mainRosterEmpty, modelName, noMembersLine, oneLine, roleSkillsLine, row, routesLine, spin, SPIN_MS, teamDetails, teamHeadingRight, type Info, type Line, type Segment } from './frame.ts';

export { activity, diffShort, live, oneLine } from './frame.ts';
import { displayTeams, mailLabeler, ownTeam, participantProgress, readJson, root, stepSeconds, writeJson, type Participant, type Team } from './registry.ts';
import { teamRoutes, type TeamRoutes } from './overrides.ts';
import { visibleProgress } from './progress.ts';
import { hasParticipantRow, quietAsyncWidget, subagentFeed } from './runtime/index.ts';
import { subagentLines } from './members-view.ts';

// A non-capturing side panel, so the user can keep typing while teams work.
// By default it sits below quota-panel.ts (top-right, about ten rows) and shares that
// panel's titanium palette and frame, so the two read as one stack. In fullscreen mode
// the title row is a drag handle; the position is remembered in teams/panel.json.
const WIDTH = 60;
// pi-tui clamps an overlay to its margins after applying offsets, so a large top margin
// would pin the panel below it. Keep the margin minimal and express the default position
// (row 11, under quota-panel.ts) as an offset that dragging can change in both directions.
const MARGIN = 1;
const DEFAULT_Y = 10;
const RIGHT = 1;
const FRAME = 4; // title, two padding rows and the bottom border
const MIN_BODY = 3;
const RESERVE = 5; // bottom rows kept clear for the widget, editor and footer
const LIVE_ROWS = 5;
const REFRESH_MS = 2000;
const positionFile = join(root, 'panel.json');
const KEY = 10;
const MODEL = 17;
type PanelPerson = Pick<Participant, 'key' | 'model' | 'level' | 'fallback' | 'tool' | 'path' | 'error' | 'task' | 'step' | 'stepSince' | 'progress'>;
const modelCell = (p: PanelPerson): Segment[] => [[clip(modelName(p.model, p.level), MODEL), p.fallback ? 'warn' : 'label']];
const panelTest = (p: PanelPerson, state: string, now: number) => {
  const progress = visibleProgress(p.progress, now);
  return progress && (progress.finished || live.has(state));
};
function memberLine(p: PanelPerson, state: string, seed = 0, now = Date.now()): Line {
  const [still, tone] = glyph[state] ?? ['?', 'label'];
  const mark = state === 'working' ? spin(seed, now) : still;
  const busy = state === 'working' || state === 'waiting';
  const test = panelTest(p, state, now);
  const key = clip(p.key, KEY);
  return {
    left: [[test ? ' ' : '    '], [mark, tone], [' '], [test ? key : key.padEnd(KEY), 'name'], [' '], [activity(p, state, now), busy ? 'name' : 'label']],
    // Give the progress line room for counts and time by moving the model to the second line.
    right: test ? undefined : modelCell(p),
  };
}
function taskLine(p: PanelPerson, inner: number, now: number, test: boolean): Line | undefined {
  const seconds = test ? undefined : stepSeconds(p, now);
  const elapsed = seconds === undefined ? undefined : `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ` : ''}${seconds >= 60 ? `${Math.floor(seconds / 60) % 60}m ` : ''}${seconds % 60}s`;
  if (!p.task && !elapsed && !test) return undefined;
  const detail = elapsed ? p.task ? ` · ${elapsed}` : elapsed : '';
  const indent = '      ';
  const right = test ? modelCell(p) : undefined;
  const task = p.task ? clip(p.task, inner - indent.length - visibleWidth(detail) - (test ? MODEL + 1 : 0)) : '';
  return { left: [[indent], ...(task ? [[task, 'label']] as Segment[] : []), [detail, 'label']], right };
}
export function teamLines(d: Info, inner: number, now = Date.now(), mode: 'detail' | 'summary' = 'detail',
  listed: readonly Team[] = [d.team], routeSummary?: TeamRoutes, own = false): Line[] {
  const rows = [...d.rows].sort((a, b) => Number(live.has(b.state)) - Number(live.has(a.state)) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  const { state, mark, tone, summary, summaryTone, finished } = headline(d);
  const counts = `${rows.length - finished + d.pending.length} live · ${finished} finished`;
  const lines: Line[] = [{
    left: [[state === 'working' ? spin(0, now) : mark, tone], [' '], [teamLabel(d.team), 'name', true]],
    right: teamHeadingRight(own, mode === 'summary' && d.team.kind !== 'main' && !d.decision ? counts : summary, summaryTone),
    keepRight: d.team.kind === 'main' || !!d.decision,
  }, ...(d.decision ? decisionLines(d.decision, inner) : own && state === 'needs-you' ? mainQuestionLine(d.team, inner) : [])];
  const details = teamDetails(d.team, inner - 2, d.state === 'done' ? 1 : 2);
  lines.push(...details.map(text => ({ left: [['  '], [text, 'name']] as Segment[] })));
  const routes = routesLine(routeSummary, inner);
  if (routes) lines.push(routes);
  const skills = own ? roleSkillsLine(d.team.loadedRoleSkills, inner) : undefined;
  if (skills) lines.push(skills);
  const isFollowUp = (e: Info['sent'][number]) => e.to === `lead@${d.team.id}` && fromMainSession(e);
  const followUp = d.sent.findLast(isFollowUp);
  if (followUp?.body) lines.push({ left: [['  + ', 'dim'], [oneLine(maskSecrets(followUp.body)), 'label']] });
  if (d.state === 'done' || mode === 'summary') return lines;
  const empty = mainRosterEmpty(d);
  if (empty) lines.push(noMembersLine('    '));
  const lead = d.lead;
  const showLead = lead && (!empty || activity(lead, d.state, now) !== 'idle');
  const shownNow = (p: Participant) => live.has(p.state) || !!participantProgress(p, now)?.finished;
  const people: { p: Parameters<typeof memberLine>[0]; state: string }[] = [
    ...(showLead ? [{ p: { ...lead, key: 'lead' }, state: d.state }] : []),
    ...rows.filter(shownNow).map(p => ({ p, state: p.state })),
    ...d.pending.map(p => ({ p: { key: p.role, model: p.model }, state: 'starting' })),
  ];
  const done = rows.filter(p => !shownNow(p));
  const shown = people.slice(0, LIVE_ROWS);
  const tail: Line[] = [];
  if (people.length > shown.length) tail.push({ left: [['      '], [`+${people.length - shown.length} more live`, 'label']] });
  // With nothing live, finished members are the story; otherwise fold them into one line.
  if (done.length && people.length <= 1 && done.length <= LIVE_ROWS - shown.length) shown.push(...done.map(p => ({ p, state: p.state })));
  else if (done.length) tail.push({ left: [['    '], [glyph.done[0], 'good'], [' '], [`${done.length} finished: ${done.map(p => p.key).join(', ')}`, 'label']] });
  const members = [...shown.flatMap(({ p, state }, i) => {
    const line = memberLine(p, state, i + 1, now);
    const test = !!panelTest(p, state, now);
    const detail = live.has(state) || test ? taskLine(p, inner, now, test) : undefined;
    return detail ? [line, detail] : [line];
  }), ...tail];
  if (members.length) lines.push(...members);
  else if (!empty) lines.push({ left: [['    '], ['lead has not started yet', 'label']] });
  const mail = d.sent.findLast(e => !isFollowUp(e));
  if (mail) {
    const label = mailLabeler(d.events, listed);
    lines.push({ left: [['  ✉ ', 'dim'], [`${label(mail.from)} → ${label(mail.to)}`, 'label'], ['  '], [oneLine(maskSecrets(mail.subject ?? mail.body ?? '')), 'label']] });
  }
  return lines;
}

interface Position { v?: number; offsetX: number; offsetY: number }
export function teamPanel(pi: ExtensionAPI, current?: string) {
  let data: Info[] = [];
  let ownRoutes: TeamRoutes | undefined;
  // Teams of the session's repository only; the others are counted and live in /team board.
  let cwd = process.cwd();
  let elsewhere = 0;
  let inRepo = true;
  let loadError: string | undefined;
  let handle: { setHidden(hidden: boolean): void } | undefined;
  let close: (() => void) | undefined;
  let rerender: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let visible = false;
  let drag: { x: number; y: number; ox: number; oy: number } | undefined;
  let focusRequest: AbortController | undefined;
  const cancelFocus = () => { focusRequest?.abort(); focusRequest = undefined; };
  const saved = readJson<Position>(positionFile);
  // Version 1 stored offsetY relative to the old 11-row top margin.
  const savedY = saved ? saved.v === 2 ? saved.offsetY : saved.offsetY + DEFAULT_Y : DEFAULT_Y;
  const options: OverlayOptions = {
    anchor: 'top-right', width: WIDTH, margin: { top: MARGIN, right: RIGHT }, nonCapturing: true,
    // Saved values may come from v1, which allowed offsets that pi-tui then clamped away.
    offsetX: Math.min(0, saved?.offsetX ?? 0), offsetY: Math.max(0, savedY),
    visible: (w, h) => w >= WIDTH + 40 && h >= MARGIN + FRAME + MIN_BODY + RESERVE + 4,
  };
  const maxY = (rows: number) => Math.max(0, rows - RESERVE - FRAME - MIN_BODY - MARGIN);
  // Offsets pi-tui can draw: column 0 through the right margin, row 0 through maxY.
  const clampX = (x: number, cols: number) => Math.min(0, Math.max(-Math.max(0, cols - RIGHT - WIDTH), x));
  const clampY = (y: number, rows: number) => Math.min(maxY(rows), Math.max(0, y));
  const save = () => { try { writeJson(positionFile, { v: 2, offsetX: options.offsetX ?? 0, offsetY: options.offsetY ?? DEFAULT_Y }); } catch { /* position is a convenience */ } };
  let session: string | undefined;
  const mine = (d: Info) => ownTeam(d.team, { team: current, session });
  const local = (d: Info) => {
    if (mine(d)) return true;
    if (d.team.kind === 'main' || d.state === 'done') return false;
    const path = relative(d.team.worktree, cwd);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  const rank = (d: Info) => mine(d) ? -1 : local(d) ? 0 : d.state === 'done' ? 2 : 1;
  const teamBlock = (d: Info, inner: number, now: number) => {
    const own = mine(d);
    return teamLines(d, inner, now, local(d) ? 'detail' : 'summary', data.map(t => t.team), own ? ownRoutes : undefined, own);
  };
  // Heartbeats rewrite lead.json and members every two seconds without changing what the panel shows.
  // Ask for a frame only when the drawn content changes; pi still calls render() on every frame it draws.
  let terminalSize: { columns: number; rows: number } = { columns: 0, rows: 0 };
  let drawnWidth = WIDTH;
  let drawn = '';
  // This session's background subagents. A lead's members are already in its team block.
  const feed = subagentFeed(pi, agent => !!current && agent.endsWith(`.team-${current}`), () => load());
  const subsAt = (inner: number) => {
    const d = feed.data();
    const people = data.find(t => t.team.kind === 'main' && mine(t))?.rows ?? [];
    const rows = d.rows.filter(r => !hasParticipantRow(r, people));
    const tokens = d.fleet.filter(e => rows.some(r => r.agent === e.agent)).reduce((sum, e) => sum + (e.tokens?.total ?? 0), 0);
    return subagentLines({ rows, tokens }, inner);
  };
  const check = () => {
    const now = Date.now();
    const next = JSON.stringify([loadError, elsewhere, inRepo, data.map(d => teamBlock(d, drawnWidth - 4, now)), subsAt(drawnWidth - 4)]);
    if (next !== drawn) { drawn = next; rerender?.(); }
  };
  const load = () => {
    try {
      const viewer = { team: current, session };
      const scope = displayTeams(cwd, viewer);
      const own = scope.here.find(t => ownTeam(t, viewer));
      ownRoutes = own ? teamRoutes(own) : undefined;
      data = scope.here.map(status).sort((a, b) => rank(a) - rank(b) || b.team.createdAt - a.team.createdAt);
      elsewhere = scope.elsewhere.length;
      inRepo = !!scope.repo;
      loadError = undefined;
    }
    catch (e) { loadError = String(e); }
    check();
  };
  const show = (ctx: ExtensionContext) => {
    visible = true;
    cwd = ctx.cwd;
    session = ctx.sessionManager.getSessionId();
    load();
    feed.start();
    // While the panel is drawn (not when a small terminal hides it), pi-subagents' widget gives way.
    quietAsyncWidget(eventCtx ?? ctx, () => visible && !!handle && !!options.visible?.(terminalSize.columns, terminalSize.rows));
    if (handle) handle.setHidden(false);
    else void ctx.ui.custom<void>((tui, _theme, _keys, done) => {
      rerender = () => tui.requestRender();
      terminalSize = tui.terminal;
      close = () => done();
      const blank: Line = { left: [] };
      const herdr = herdrEnvironment();
      const teamRows = new Map<number, Team>();
      const jump = async (team: Team) => {
        if (!herdr || !visible || focusRequest) return;
        const request = focusRequest = new AbortController();
        try {
          const found = await focusTeamPane(herdr, team, ownTeam(team, { team: current, session }), request.signal);
          if (!found && !request.signal.aborted) ctx.ui.notify(`pi-team: no Herdr pane found for ${team.id}`, 'warning');
        } finally { if (focusRequest === request) focusRequest = undefined; }
      };
      const clicks = teamPaneClicks(team => void jump(team));
      return {
        render(width: number) {
          drawnWidth = width;
          const inner = width - 4;
          const active = data.filter(d => d.state !== 'done').length;
          const subs = subsAt(inner);
          const now = Date.now();
          const blocks: Line[][] = loadError ? [[{ left: [[oneLine(loadError), 'crit']] }]]
            : data.length ? data.map(d => teamBlock(d, inner, now))
            : subs.length ? []
            : [[{ left: [[!inRepo ? 'This folder is not a Git repository' : elsewhere ? 'No teams in this repository' : 'No teams running', 'name', true]] }, { left: [['/team start <preset> -- <goal>', 'label']] },
              { left: [['Drag this title to move · alt+t to hide', 'label']] }]];
          // Fit the stack between the panel's top row and the editor, keeping whole teams where possible.
          const top = MARGIN + Math.min(options.offsetY ?? DEFAULT_Y, maxY(tui.terminal.rows));
          const room = Math.max(MIN_BODY, tui.terminal.rows - top - FRAME - RESERVE);
          // Teams come first, but keep the subagents' rule and header line in view.
          const teamRoom = subs.length && blocks.length && room > MIN_BODY + 2 ? room - 2 : room;
          const body: (Line | 'rule')[] = [];
          teamRows.clear();
          const addBlock = (lines: Line[], i: number) => {
            const team = herdr && !loadError ? data[i]?.team : undefined;
            if (team) lines.forEach((_, j) => teamRows.set(body.length + j + 2, team));
            body.push(...lines);
          };
          for (const [i, block] of blocks.entries()) {
            const need = block.length + (i ? 1 : 0);
            if (body.length + need > teamRoom) {
              const left = blocks.length - i;
              // A first team taller than the room is cut rather than dropped.
              if (i === 0) addBlock(block.slice(0, teamRoom - 1), i);
              if (body.length < teamRoom) body.push({ left: [['  '], [i === 0 ? '… more in /team board' : `+${left} more team${left === 1 ? '' : 's'} · /team board`, 'label']] });
              break;
            }
            if (i) body.push('rule');
            addBlock(block, i);
          }
          if (subs.length) {
            const rule = body.length ? 1 : 0;
            const left = room - body.length - rule;
            if (left > 0 && rule) body.push('rule');
            if (subs.length <= left) body.push(...subs);
            else if (left > 1) body.push(...subs.slice(0, left - 1), { left: [['    '], ['… more in /subagents-fleet', 'label']] });
            else if (left === 1) body.push(subs[0]);
          }
          const dragging = !!drag;
          const title = ` ${fg(dragging ? 'ok' : 'title', 'pi-team', true)} `;
          const note = data.length ? fg('label', ` ${[active && `${active} active`, data.length - active && `${data.length - active} done`].filter(Boolean).join(' · ')} `) : '';
          const lines = [
            edge(width, ['╭', '╮'], title, note),
            row(blank, width),
            ...body.map(line => line === 'rule' ? divider(width) : row(line, width)),
            row(blank, width),
            edge(width, ['╰', '╯'], elsewhere ? ` ${fg('label', `+${elsewhere} in other repos · /team board`)} ` : ''),
          ];
          return lines;
        },
        // Fullscreen mode routes mouse input to overlays; drag the title row to move the panel.
        handleMouse(event: TuiMouseEvent) {
          if (event.type === 'press' && event.button === 'left' && event.y === 0) {
            // Start from where pi-tui actually drew the panel. A position saved in a larger terminal,
            // or kept across a resize, lies outside the current range and would leave a dead zone.
            drag = { x: event.screenX, y: event.screenY, ox: clampX(options.offsetX ?? 0, tui.terminal.columns), oy: clampY(options.offsetY ?? DEFAULT_Y, tui.terminal.rows) };
            return { capture: true };
          }
          if (!drag) return herdr ? clicks(event, event.x > 0 && event.x < event.width - 1 ? teamRows.get(event.y) : undefined) : undefined;
          if (event.type === 'drag' || event.type === 'move') {
            options.offsetX = clampX(drag.ox + event.screenX - drag.x, tui.terminal.columns);
            options.offsetY = clampY(drag.oy + event.screenY - drag.y, tui.terminal.rows);
            return { handled: true, capture: true, render: true };
          }
          if (event.type === 'release' || event.type === 'click') {
            drag = undefined;
            save();
            return { handled: true, render: true };
          }
          return { handled: true, capture: true };
        },
        invalidate() {},
      };
    }, { overlay: true, overlayOptions: options, onHandle: h => { handle = h; } })
      .finally(() => { handle = undefined; close = undefined; rerender = undefined; drag = undefined; });
    clearInterval(timer);
    // Spinners advance every second; team files are read every REFRESH_MS.
    let ticks = 0;
    timer = setInterval(() => { if (++ticks % (REFRESH_MS / SPIN_MS) === 0) load(); else check(); }, SPIN_MS).unref();
  };
  const hide = () => { visible = false; cancelFocus(); clearInterval(timer); timer = undefined; feed.stop(); handle?.setHidden(true); rerender?.(); };
  const toggle = (ctx: ExtensionContext) => visible ? hide() : show(ctx);
  // ctrl+shift+t needs a terminal that reports modified keys; alt+t works everywhere.
  for (const key of ['ctrl+shift+t', 'alt+t'] as const) {
    pi.registerShortcut(key, { description: 'Toggle the pi-team side panel', handler: async ctx => { if (ctx.hasUI) toggle(ctx); } });
  }
  // Contexts from event handlers share the ui object other extensions call; see quietAsyncWidget.
  let eventCtx: ExtensionContext | undefined;
  pi.on('session_start', (_e, ctx) => { eventCtx = ctx; });
  pi.on('session_shutdown', () => { eventCtx = undefined; clearInterval(timer); timer = undefined; visible = false; cancelFocus(); feed.stop(); close?.(); });
  return {
    toggle,
    command(args: string, ctx: ExtensionContext) {
      if (!ctx.hasUI) throw new Error('The team panel requires interactive Pi.');
      if (args === 'on') show(ctx);
      else if (args === 'off') hide();
      else if (args === 'reset') { options.offsetX = 0; options.offsetY = DEFAULT_Y; save(); show(ctx); rerender?.(); }
      else if (!args) toggle(ctx);
      else throw new Error('Usage: /team panel [on|off|reset]');
    },
  };
}
