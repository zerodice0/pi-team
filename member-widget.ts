import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { activity, clip, elapsedText, fg, glyph, live, memberActivity, oneLine, roleLabels, roleText, spin, type Info, type RoleLabel, type Tone } from './frame.ts';
import { stepSeconds } from './registry.ts';
import { quotaPercent, type RunView } from './runtime/index.ts';
import { maskSecrets } from './step.ts';

// A small status board under the widget summary: what this session's own live members are doing, in
// at most two rows of equal-width cells, so the team panel need not be open. The panel draws the same
// members in more detail, so the board disappears while it is on screen (the caller decides that).
export const BOARD_ROWS = 2;
/** Below this terminal height (a phone's SSH screen) the board is a single row. */
export const TALL = 30;
const SEP = ' │ ';
/** Under this terminal width, more members fit by allowing narrower cells. */
const NARROW = 60;
const MIN_CELL = 28;
const MIN_NARROW_CELL = 16;
const MAX_CELL = 44;
const MAX_MAIN_CELL = 52;
/** A cell this wide also has room for the step and its age. */
const STEP_CELL = 28;
const KEY_MAX = 14;
const KEY_NARROW = 10;
const LABEL_MIN = 3;

export interface MemberEntry {
  key: string; role?: string; state: string; task?: string;
  /** A compact action (possibly with a filename) or the current phase. */
  step: string;
  /** How long the current step has run, when the member reported one. */
  seconds?: number;
  acp?: RunView['acp'];
}

const firstWord = (text: string) => oneLine(text).split(' ')[0].replace(/:$/, '');
const atRest = (state: string) => state === 'waiting' || state === 'idle';

/**
 * Live members of one team, those at work first, then waiting, then idle, each by start time. Runs that
 * have not registered yet come last among those working and do not have a member key of their own.
 */
export function memberEntries(d: Info, now = Date.now()): MemberEntry[] {
  const main = d.team.kind === 'main';
  const order = (state: string) => state === 'idle' ? 2 : state === 'waiting' ? 1 : 0;
  const rows = d.rows.filter(p => live.has(p.state)).sort((a, b) => order(a.state) - order(b.state) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return [
    ...rows.map(p => ({ key: p.key, ...(main ? { role: p.role } : {}), state: p.state, task: p.task,
      step: atRest(p.state) ? p.state : main ? memberActivity(p, p.state, now, true) : firstWord(activity(p, p.state, now)),
      seconds: atRest(p.state) ? undefined : stepSeconds(p, now),
      ...(p.runId && d.acpRuns?.has(p.runId) ? { acp: d.acpRuns.get(p.runId) } : {}) })),
    ...d.pending.map(r => ({ key: `${r.role}-?`, ...(main ? { role: r.role } : {}), state: 'starting', task: r.label || undefined,
      step: 'starting', ...(r.acp ? { acp: r.acp } : {}) })),
  ].sort((a, b) => order(a.state) - order(b.state));
}

const plain = (text: string) => oneLine(maskSecrets(text));
// A clipped label must not leave a space before its ellipsis.
const fit = (text: string, width: number) => clip(text, width).replace(/\s+…$/u, '…');
const compactAge = (seconds: number) => elapsedText(seconds).replaceAll(' ', '');
/** Starting runs are at work. Every working cell shows the same spinner frame. */
const kind = (e: MemberEntry) => e.state === 'working' || e.state === 'starting' ? 'working' : e.state;
const mark = (state: string, now: number): [string, Tone] => state === 'working' || state === 'starting' ? [spin(0, now), glyph.working[1]] : glyph[state] ?? glyph.working;

/** `3 working · 1 waiting · 1 idle`, or `3⠙ 1◆ 1○` (the cells' own symbols) when there is no room for words. */
function counts(entries: readonly MemberEntry[], words: boolean, now: number) {
  const n = (state: string) => entries.filter(e => kind(e) === state).length;
  const shown = (['working', 'waiting', 'idle'] as const).map(state => [state, n(state)] as const).filter(([, c]) => c);
  return shown.map(([state, c]) => words ? `${c} ${state}` : `${c}${mark(state, now)[0]}`).join(words ? ' · ' : ' ');
}

// Spend up to half the space after the role on a step. Drop its filename first, then its age;
// omit the step entirely if even the verb would crowd out the label.
function fitStep(step: string, age: string, width: number) {
  if (visibleWidth(step + age) <= width) return step + age;
  const [verb] = step.split(' ', 1);
  const spare = width - visibleWidth(verb + age);
  if (spare >= 3) return fit(step, width - visibleWidth(age)) + age;
  if (spare >= 0) return verb + age;
  return visibleWidth(verb) <= width ? verb : '';
}

function mainParts(e: MemberEntry, role: RoleLabel, task: string, room: number): [string, Tone][] {
  const sep = room >= 23 ? ' · ' : ' ';
  const name = roleText(role, Math.max(1, Math.min(room >= STEP_CELL ? KEY_MAX : KEY_NARROW, room - 2 - (task ? visibleWidth(sep) + LABEL_MIN : 0))));
  const free = room - 2 - visibleWidth(name);
  const taskW = free - (task ? visibleWidth(sep) : 0);
  const stepW = taskW - 3;
  const budget = Math.min(18, stepW - (task ? Math.min(visibleWidth(task), Math.ceil(stepW / 2)) : 0));
  const age = e.seconds === undefined ? '' : ` ${compactAge(e.seconds)}`;
  const step = room >= STEP_CELL && budget > 0 ? fitStep(plain(e.step), age, budget) : '';
  const label = fit(task, taskW - (step ? visibleWidth(step) + 3 : 0));
  const parts: [string, Tone][] = [[name, 'name']];
  if (label) parts.push([sep, 'dim'], [label, 'label']);
  if (step) parts.push([' · ', 'dim'], [step, atRest(e.state) ? 'label' : 'name']);
  return parts;
}

/** One cell, at most `width` columns, colored with the panel's palette; `pad` fills it up to `width`. */
function cell(e: MemberEntry, width: number, now: number, pad: boolean, more = 0, role?: RoleLabel): string {
  const [symbol, tone] = mark(e.state, now);
  const key = plain(e.key);
  const task = e.task ? plain(e.task) : '';
  const usage = [e.acp?.tokens !== undefined ? `${e.acp.tokens.toLocaleString('en-US')} tok` : undefined, quotaPercent(e.acp?.remainingFraction)].filter(Boolean).join(' ');
  const suffix = more ? ` +${more}` : '';
  const statsW = width - suffix.length;
  const stats = usage && width >= MIN_NARROW_CELL ? ` ${fit(usage, role && task ? Math.floor(statsW / 3) : statsW - 6)}` : '';
  const room = width - suffix.length - visibleWidth(stats);
  const parts: [string, Tone][] = [[symbol, tone], [' ', 'dim']];
  if (role) parts.push(...mainParts(e, role, task, room));
  else if ((stats ? room : width) >= STEP_CELL) {
    const age = e.seconds === undefined ? '' : ` ${compactAge(e.seconds)}`;
    const step = fit(plain(e.step), Math.max(4, room - 2 - 3 - KEY_MAX)) + age;
    // The step is short now (a tool name), so the label gets everything the key and step leave.
    const keyText = fit(key, Math.max(3, Math.min(visibleWidth(key), KEY_MAX, room - 2 - 3 - visibleWidth(step))));
    const labelW = room - 2 - visibleWidth(keyText) - 1 - 3 - visibleWidth(step);
    parts.push([keyText, 'name']);
    if (task && labelW >= LABEL_MIN) parts.push([' ', 'dim'], [fit(task, labelW), 'label']);
    parts.push([' · ', 'dim'], [fit(plain(e.step), visibleWidth(step) - age.length), atRest(e.state) ? 'label' : 'name']);
    if (age) parts.push([age, 'label']);
  } else {
    const keyText = fit(key, Math.max(3, Math.min(visibleWidth(key), KEY_NARROW, room - 2 - 1 - LABEL_MIN)));
    parts.push([keyText, 'name']);
    const labelW = room - 2 - visibleWidth(keyText) - 1;
    if (task && labelW >= LABEL_MIN) parts.push([' ', 'dim'], [fit(task, labelW), 'label']);
  }
  const used = parts.reduce((sum, [text]) => sum + visibleWidth(text), 0);
  return parts.map(([text, t]) => fg(t, text)).join('') + (pad || more ? ' '.repeat(Math.max(0, room - used)) : '') + (stats ? fg('label', stats) : '') + (more ? fg('label', suffix) : '');
}

/**
 * The board for `width` columns on a terminal `rows` high: the counts at the left, then equal cells whose
 * borders line up from row to row. One row when the terminal is short or everyone fits in it, never more than
 * two; when members do not fit, the last cell ends in `+N`. Nothing when nobody is alive.
 */
export function memberLines(entries: readonly MemberEntry[], width: number, rows = Infinity, now = Date.now()): string[] {
  if (!entries.length) return [];
  const narrow = width < NARROW;
  const minCell = narrow ? MIN_NARROW_CELL : MIN_CELL;
  const maxRows = rows < TALL ? 1 : BOARD_ROWS;
  const slots = (head: string) => Math.floor((width - visibleWidth(head)) / (minCell + SEP.length));
  // Words for the counts whenever the cells the members need still fit; otherwise the cells' symbols.
  const wanted = Math.min(entries.length, Math.ceil(entries.length / maxRows));
  const words = counts(entries, true, now);
  const head = !narrow && slots(words) >= wanted ? words : counts(entries, false, now);
  const prefix = visibleWidth(head);
  const avail = width - prefix;
  const perRow = Math.max(1, Math.min(slots(head), maxRows === 1 || entries.length <= slots(head) ? entries.length : Math.ceil(entries.length / maxRows)));
  const capacity = perRow * maxRows;
  const shown = Math.min(entries.length, capacity);
  const visible = entries.slice(0, shown);
  const roles = roleLabels(visible.map(e => e.role));
  const maxCell = roles.some(Boolean) ? MAX_MAIN_CELL : MAX_CELL;
  const cellW = Math.max(0, Math.min(maxCell, Math.floor(avail / perRow) - SEP.length));
  const hidden = entries.length - shown;
  const lines: string[] = [];
  for (let at = 0; at < shown; at += perRow) {
    const row = visible.slice(at, at + perRow);
    const left = at === 0 ? fg('name', head) : ' '.repeat(prefix);
    lines.push(left + row.map((e, i) => {
      const last = at + i === shown - 1;
      return fg('dim', SEP) + cell(e, cellW, now, i < row.length - 1, last ? hidden : 0, roles[at + i]);
    }).join(''));
  }
  return lines.map(line => truncateToWidth(line, Math.max(0, width)));
}

/** The own team's state for the `teams:` line while the board is not drawn: the board's counts in words. */
export const memberCounts = (entries: readonly MemberEntry[], now = Date.now()) => counts(entries, true, now);
