import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { activity, clip, elapsedText, fg, glyph, oneLine, showsTest, spin, live, type Info, type Tone } from './frame.ts';
import { stepSeconds } from './registry.ts';
import { maskSecrets } from './step.ts';

// A small status board under the widget summary: what this session's own live members are doing, in
// at most two rows of equal-width cells, so the team panel need not be open. The panel draws the same
// members in more detail, so the board disappears while it is on screen (the caller decides that).
export const BOARD_ROWS = 2;
/** Below this terminal height (a phone's SSH screen) the board is a single row. */
export const TALL = 30;
const MIN_CELL = 34;
const MAX_CELL = 44;
const KEY_MAX = 14;
const LABEL_MIN = 8;
const STEP_MIN = 10;
const SEP = ' │ ';

export interface MemberEntry {
  key: string; state: string; task?: string; activity: string;
  /** How long the current step has run, when the member reported one and no test progress replaces it. */
  seconds?: number;
}

/** Live members of one team, those at work first and then by start time; runs without a member row yet come last as starting. */
export function memberEntries(d: Info, now = Date.now()): MemberEntry[] {
  const rest = (state: string) => state === 'waiting' || state === 'idle' ? 1 : 0;
  const rows = d.rows.filter(p => live.has(p.state)).sort((a, b) => rest(a.state) - rest(b.state) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return [
    ...rows.map(p => ({ key: p.key, state: p.state, task: p.task, activity: activity(p, p.state, now),
      // With test progress on screen its own clock already shows the age, as in the panel.
      seconds: showsTest(p, p.state, now) ? undefined : stepSeconds(p, now) })),
    ...d.pending.map(r => ({ key: r.role, state: 'starting', task: r.label || undefined, activity: 'starting' })),
  ].sort((a, b) => rest(a.state) - rest(b.state));
}

const plain = (text: string) => oneLine(maskSecrets(text));
/** Starting and working members are at work; waiting and idle ones are not. */
const atWork = (e: MemberEntry) => e.state === 'working' || e.state === 'starting';
const compactAge = (seconds: number) => elapsedText(seconds).replaceAll(' ', '');

function counts(entries: readonly MemberEntry[], compact: boolean) {
  const working = entries.filter(atWork).length;
  const waiting = entries.length - working;
  return (compact
    ? [working && `${working}${glyph.working[0]}`, waiting && `${waiting}${glyph.waiting[0]}`]
    : [working && `${working} working`, waiting && `${waiting} waiting`]
  ).filter(Boolean).join(compact ? ' ' : ' · ');
}

/** One cell exactly `width` columns wide (padding included), colored with the panel's palette. */
function cell(e: MemberEntry, width: number, seed: number, now: number, pad: boolean): string {
  const [still, tone] = glyph[e.state] ?? glyph.working;
  const mark = e.state === 'working' ? spin(seed, now) : still;
  const key = plain(e.key);
  const act = plain(e.activity);
  const age = e.seconds === undefined ? '' : compactAge(e.seconds);
  // Key first, then the step and its age; the label takes what the step does not need but keeps a few
  // columns, and in a cell too narrow for that it gives way entirely.
  const ageW = age ? age.length + 1 : 0;
  const markW = visibleWidth(mark) + 1;
  const stepWanted = visibleWidth(act) + ageW;
  const keyText = clip(key, Math.max(3, Math.min(visibleWidth(key), KEY_MAX, width - markW - 3 - Math.min(stepWanted, Math.max(8, Math.floor(width / 2))))));
  const rest = width - markW - visibleWidth(keyText);
  const task = e.task ? plain(e.task) : '';
  const avail = rest - 4;
  let labelW = task ? Math.min(visibleWidth(task), Math.max(LABEL_MIN, avail - stepWanted)) : 0;
  if (avail - labelW < STEP_MIN) labelW = 0;
  const stepW = labelW ? Math.min(stepWanted, avail - labelW) : Math.min(stepWanted, rest - 3);
  const actText = clip(act, Math.max(1, stepW - ageW));
  const parts: [string, Tone][] = [[mark, tone], [' ', 'dim'], [keyText, 'name']];
  if (labelW) parts.push([' ', 'dim'], [clip(task, labelW), 'label']);
  parts.push([' · ', 'dim'], [actText, atWork(e) ? 'name' : 'label']);
  if (age) parts.push([` ${age}`, 'label']);
  const used = parts.reduce((sum, [text]) => sum + visibleWidth(text), 0);
  return parts.map(([text, t]) => fg(t, text)).join('') + (pad ? ' '.repeat(Math.max(0, width - used)) : '');
}

/**
 * The board for `width` columns on a terminal `rows` high: a count at the left, then equal cells whose
 * borders line up from row to row. One row when the terminal is short or everyone fits in it, never more than
 * two; the last cell turns into `+N more` when members do not fit. Nothing when nobody is alive.
 */
export function memberLines(entries: readonly MemberEntry[], width: number, rows = Infinity, now = Date.now()): string[] {
  if (!entries.length) return [];
  const maxRows = rows < TALL ? 1 : BOARD_ROWS;
  const slots = (head: string) => Math.floor((width - visibleWidth(head)) / (MIN_CELL + SEP.length));
  // Words for the counts when the cells keep their room; otherwise the short `2▶ 1◆`.
  const wanted = Math.min(entries.length, Math.ceil(entries.length / maxRows));
  const words = counts(entries, false);
  const head = slots(words) >= wanted ? words : counts(entries, true);
  const prefix = visibleWidth(head);
  const avail = width - prefix;
  const fit = slots(head);
  const perRow = Math.max(1, Math.min(fit, maxRows === 1 || entries.length <= fit ? entries.length : Math.ceil(entries.length / maxRows)));
  const capacity = perRow * maxRows;
  const cellW = Math.max(0, Math.min(MAX_CELL, Math.floor(avail / perRow) - SEP.length));
  const shown = entries.length > capacity ? capacity - 1 : entries.length;
  const cells = [
    ...entries.slice(0, shown).map((e, i) => (pad: boolean) => cell(e, cellW, i + 1, now, pad)),
    ...(entries.length > shown ? [(pad: boolean) => fg('label', `+${entries.length - shown} more`) + (pad ? ' '.repeat(Math.max(0, cellW - `+${entries.length - shown} more`.length)) : '')] : []),
  ];
  const lines: string[] = [];
  for (let at = 0; at < cells.length; at += perRow) {
    const row = cells.slice(at, at + perRow);
    const left = at === 0 ? fg('name', head) : ' '.repeat(prefix);
    lines.push(left + row.map((draw, i) => fg('dim', SEP) + draw(i < row.length - 1)).join(''));
  }
  return lines.map(line => truncateToWidth(line, Math.max(0, width)));
}
