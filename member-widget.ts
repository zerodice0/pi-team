import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { activity, clip, elapsedText, glyph, live, oneLine, spin, type Info } from './frame.ts';
import { stepSeconds } from './registry.ts';
import { maskSecrets } from './step.ts';

// The lines under the widget summary: how many members of this session's own team are alive and
// what each is doing, so the team panel need not be open. The panel draws the same members in more
// detail, so these lines disappear while it is on screen (the caller decides that).
export const MEMBER_LINES = 3;
const MIN_TASK = 6;

export interface MemberEntry {
  key: string; state: string; task?: string; activity: string;
  /** How long the current step has run, when the member reported one. */
  seconds?: number;
}

/** Live members of one team in the order the panel lists them, plus runs that have not produced a member row yet. */
export function memberEntries(d: Info, now = Date.now()): MemberEntry[] {
  const rows = d.rows.filter(p => live.has(p.state)).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return [
    ...rows.map(p => ({ key: p.key, state: p.state, task: p.task, activity: activity(p, p.state, now), seconds: stepSeconds(p, now) })),
    ...d.pending.map(r => ({ key: r.role, state: 'starting', task: r.label || undefined, activity: 'starting' })),
  ];
}

const plain = (text: string) => oneLine(maskSecrets(text));

/** The header and member lines for `width` columns; none when nobody is alive. */
export function memberLines(entries: readonly MemberEntry[], width: number, now = Date.now()): string[] {
  if (!entries.length) return [];
  const shown = entries.slice(0, MEMBER_LINES);
  const lines = [`members: ${entries.length} working`, ...shown.map((e, i) => {
    const mark = e.state === 'working' ? spin(i + 1, now) : (glyph[e.state] ?? glyph.working)[0];
    const head = `  ${mark} ${plain(e.key)}`;
    const tail = ` · ${plain(e.activity)}${e.seconds === undefined ? '' : ` ${elapsedText(e.seconds)}`}`;
    const task = e.task ? plain(e.task) : '';
    // The step and its age matter more than the label, which gives way first.
    const room = width - visibleWidth(head) - visibleWidth(tail) - 3;
    return room >= MIN_TASK && task ? `${head} · ${clip(task, room)}${tail}` : `${head}${tail}`;
  })];
  if (entries.length > shown.length) lines.push(`  +${entries.length - shown.length} more`);
  return lines.map(line => truncateToWidth(line, Math.max(0, width)));
}
