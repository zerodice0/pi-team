import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { activity, clip, elapsedText, fg, glyph, live, oneLine, spin, type Info, type Tone } from './frame.ts';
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
/** Under this width the cells hold only a symbol, the key and the label, so that more of them fit. */
const NARROW = 60;
const MIN_CELL = 28;
const MIN_NARROW_CELL = 16;
const MAX_CELL = 44;
/** A cell this wide also has room for the step and its age. */
const STEP_CELL = 28;
const KEY_MAX = 14;
const KEY_NARROW = 10;
const LABEL_MIN = 3;

export interface MemberEntry {
  key: string; state: string; task?: string;
  /** The tool or phase in one word (`grep`, `thinking`, `waiting`), never its arguments. */
  step: string;
  /** How long the current step has run, when the member reported one. */
  seconds?: number;
  acp?: RunView['acp'];
}

const firstWord = (text: string) => oneLine(text).split(' ')[0].replace(/:$/, '');
const atRest = (state: string) => state === 'waiting' || state === 'idle';

/**
 * Live members of one team, those at work first, then waiting, then idle, each by start time. A run that has
 * no member row yet comes last among the working; its member key is not known until the member registers
 * (the member picks the next free `role-N` itself), so it shows `role-?`.
 */
export function memberEntries(d: Info, now = Date.now()): MemberEntry[] {
  const order = (state: string) => state === 'idle' ? 2 : state === 'waiting' ? 1 : 0;
  const rows = d.rows.filter(p => live.has(p.state)).sort((a, b) => order(a.state) - order(b.state) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return [
    ...rows.map(p => ({ ...(atRest(p.state) ? { key: p.key, state: p.state, task: p.task, step: p.state }
      : { key: p.key, state: p.state, task: p.task, step: firstWord(activity(p, p.state, now)), seconds: stepSeconds(p, now) }),
      ...(p.runId && d.acpRuns?.has(p.runId) ? { acp: d.acpRuns.get(p.runId) } : {}) })),
    ...d.pending.map(r => ({ key: `${r.role}-?`, state: 'starting', task: r.label || undefined, step: 'starting', ...(r.acp ? { acp: r.acp } : {}) })),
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

/** One cell, at most `width` columns, colored with the panel's palette; `pad` fills it up to `width`. */
function cell(e: MemberEntry, width: number, now: number, pad: boolean, more = 0): string {
  const [symbol, tone] = mark(e.state, now);
  const key = plain(e.key);
  const task = e.task ? plain(e.task) : '';
  const usage = [e.acp?.tokens !== undefined ? `${e.acp.tokens.toLocaleString('en-US')} tok` : undefined, quotaPercent(e.acp?.remainingFraction)].filter(Boolean).join(' ');
  const suffix = more ? ` +${more}` : '';
  const stats = usage && width >= MIN_NARROW_CELL ? ` ${fit(usage, width - suffix.length - 6)}` : '';
  const room = width - suffix.length - visibleWidth(stats);
  const parts: [string, Tone][] = [[symbol, tone], [' ', 'dim']];
  if ((stats ? room : width) >= STEP_CELL) {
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
  const cellW = Math.max(0, Math.min(MAX_CELL, Math.floor(avail / perRow) - SEP.length));
  const shown = Math.min(entries.length, capacity);
  const hidden = entries.length - shown;
  const lines: string[] = [];
  for (let at = 0; at < shown; at += perRow) {
    const row = entries.slice(at, Math.min(at + perRow, shown));
    const left = at === 0 ? fg('name', head) : ' '.repeat(prefix);
    lines.push(left + row.map((e, i) => {
      const last = at + i === shown - 1;
      return fg('dim', SEP) + cell(e, cellW, now, i < row.length - 1, last ? hidden : 0);
    }).join(''));
  }
  return lines.map(line => truncateToWidth(line, Math.max(0, width)));
}

/** The own team's state for the `teams:` line while the board is not drawn: the board's counts in words. */
export const memberCounts = (entries: readonly MemberEntry[], now = Date.now()) => counts(entries, true, now);
