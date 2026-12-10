import { visibleWidth } from '@earendil-works/pi-tui';
import { basename } from 'node:path';
import type { status } from './board.ts';
import { ago, offlineFor, STALE_MS } from './disk.ts';
import { formatProgress, visibleProgress, type TestProgress } from './progress.ts';
import { goalDetail, teamFolder, type Team } from './registry.ts';
import type { TeamRoutes } from './overrides.ts';
import { mainState, mainStateLabel, optionLetter, type MainState } from './main-state.ts';
import type { DecisionLink } from './decision.ts';
import { maskSecrets, memberStep } from './step.ts';

// Shared drawing for the side panel and the board: one titanium surface, a quiet border, gold for
// the product's name and the current choice, and color only where a state means something.
// Text uses name/label only (both pass 4.5:1 on the panel); dim and border carry rails and rules.
export const palette = {
  panel: '#151820', border: '#2a3038', title: '#d4c090', name: '#e8ecf4', label: '#9ca3b0', dim: '#6b7280',
  ok: '#00b4ff', good: '#00ff88', warn: '#ffb347', crit: '#ff4757',
} as const;
export type Tone = Exclude<keyof typeof palette, 'panel'>;
export type Segment = [text: string, tone?: Tone, bold?: boolean];
export type Line = { left: Segment[]; right?: Segment[]; keepRight?: boolean };
export type Info = ReturnType<typeof status>;
const rgb = (hex: string) => { const n = Number.parseInt(hex.slice(1), 16); return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`; };
export const fg = (tone: Tone, text: string, bold = false) => `${bold ? '\x1b[1m' : ''}\x1b[38;2;${rgb(palette[tone])}m${text}\x1b[39m${bold ? '\x1b[22m' : ''}`;
export const BG = `\x1b[48;2;${rgb(palette.panel)}m`;
export const BG_OFF = '\x1b[49m';

export const glyph: Record<string, [string, Tone]> = {
  working: ['▶', 'ok'], waiting: ['◆', 'warn'], idle: ['○', 'label'], done: ['✓', 'good'],
  failed: ['✗', 'crit'], stopped: ['■', 'label'], stale: ['!', 'warn'], starting: ['…', 'label'],
};
export const live = new Set(['working', 'waiting', 'idle', 'starting']);
/** Whether a member's test progress is on screen, in which case it replaces the step and its age. */
export const showsTest = (p: { progress?: TestProgress }, state: string, now: number) => {
  const progress = visibleProgress(p.progress, now);
  return progress && (progress.finished || live.has(state)) ? progress : undefined;
};
// What is working spins: a braille frame that advances once a
// second. `seed` offsets rows so they do not turn in lockstep. The board keeps the static ▶.
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const SPIN_MS = 1000;
export const spin = (seed: number, now = Date.now()) => SPIN[(Math.floor(now / SPIN_MS) + seed) % SPIN.length];
export const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim();
// Truncate plain text ourselves: truncateToWidth() inserts a full reset that would drop the panel background.
export function clip(text: string, width: number) {
  if (width <= 0) return '';
  if (visibleWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const w = visibleWidth(ch);
    if (used + w > width - 1) break;
    out += ch; used += w;
  }
  return `${out}…`;
}
export function wrap(text: string, width: number, lines = Infinity) {
  const out: string[] = [];
  let rest = text;
  while (rest && out.length < lines) {
    if (visibleWidth(rest) <= width || out.length === lines - 1) { out.push(clip(rest, width)); break; }
    let cut = 0;
    let used = 0;
    let space = -1;
    const chars = [...rest];
    for (let i = 0; i < chars.length; i++) {
      used += visibleWidth(chars[i]);
      if (used > width) break;
      if (chars[i] === ' ') space = i;
      cut = i + 1;
    }
    const at = space > width / 2 ? space : Math.max(1, cut);
    out.push(chars.slice(0, at).join('').trimEnd());
    rest = chars.slice(at).join('').trimStart();
  }
  return out;
}
export const pad = (text: string, width: number) => { const c = clip(text, width); return c + ' '.repeat(Math.max(0, width - visibleWidth(c))); };

export type RoleLabel = { role: string; ordinal?: number };
export type RoleMember = { role?: string; key: string; startedAt?: number; runId?: string };
/** Number duplicate roles by start time, regardless of the order in which their rows are drawn. */
export function roleLabels(members: readonly (RoleMember | undefined)[]): (RoleLabel | undefined)[] {
  const labels: (RoleLabel | undefined)[] = members.map(() => undefined);
  const groups = new Map<string, { member: RoleMember; index: number }[]>();
  members.forEach((member, index) => {
    if (!member?.role) return;
    const group = groups.get(member.role) ?? [];
    group.push({ member, index });
    groups.set(member.role, group);
  });
  for (const [role, group] of groups) {
    group.sort(({ member: a }, { member: b }) => (a.startedAt ?? 0) - (b.startedAt ?? 0) ||
      (a.runId ?? a.key).localeCompare(b.runId ?? b.key) || a.key.localeCompare(b.key));
    group.forEach(({ index }, i) => { labels[index] = group.length === 1 ? { role } : { role, ordinal: i + 1 }; });
  }
  return labels;
}
export function roleText({ role, ordinal }: RoleLabel, width: number) {
  const suffix = ordinal === undefined ? '' : ` ${ordinal}`;
  return width > suffix.length ? clip(oneLine(role), width - suffix.length) + suffix : clip(oneLine(role), width);
}

export const short = (address?: string) => address?.split('@')[0] ?? '?';
export const modelName = (model?: string, level?: string) => `${model?.split('/').pop()?.replace(/^claude-/, '') ?? '—'}${model && level ? `·${level}` : ''}`;
export function teamDetails(team: Team, width: number, lines = 2) {
  if (team.kind !== 'main') return wrap(goalDetail(team), width, lines);
  return [clip([teamFolder(team), oneLine(team.branch), oneLine(team.preset)].filter(Boolean).join(' · '), width)];
}
/** Tokens the lead and every member of a team have used so far. */
export const teamTokens = (d: Info) => (d.lead?.tokens ?? 0) + d.rows.reduce((sum, p) => sum + (p.tokens ?? 0), 0);
export const mainRosterEmpty = (d: Info) => d.team.kind === 'main' && !d.rows.length && !d.pending.length;
export const noMembersLine = (indent = '  '): Line => ({ left: [[indent], ['no members yet · delegated work shows here', 'dim']] });
export const teamHeadingRight = (own: boolean, summary: string, tone: Tone): Segment[] =>
  own ? [['this session', 'label'], [' · '], [summary, tone]] : [[summary, tone]];

export function mainQuestionLine(team: Team, width: number, indent = '  '): Line[] {
  const state = team.kind === 'main' && team.mainState;
  if (!state || state.phase !== 'needs-you' || state.question.url) return [];
  const { summary, options } = state.question;
  const suffix = options.length ? ` (${options.map((_, i) => optionLetter(i)).join('/')})` : '';
  const prefix = `${indent}? `;
  const available = width - prefix.length;
  const text = available > suffix.length ? clip(summary, available - suffix.length) + suffix : clip(summary + suffix, available);
  return [{ left: [[prefix + text, 'warn']] }];
}

export function decisionLines(decision: DecisionLink | undefined, width: number): Line[] {
  if (!decision || width < 4) return [];
  const summary = clip(`? ${oneLine(maskSecrets(decision.title))}`, width - 2);
  const url = decision.url.match(new RegExp(`.{1,${width - 2}}`, 'g')) ?? [];
  return [summary, ...url].map(text => ({ left: [['  '], [text, 'warn']] }));
}

export function routesLine(routes: TeamRoutes | undefined, width: number): Line | undefined {
  if (!routes) return;
  const entries = Object.entries(routes.overrides).flatMap(([role, override]) => {
    if (!routes.roles.has(role)) return [];
    const level = typeof override?.level === 'string' ? override.level : '';
    const model = typeof override?.model === 'string' && override.model ? modelName(override.model.split(':')[0]) : '';
    const detail = [level, model].filter(Boolean).join(' ');
    return detail ? [oneLine(`${role} ${detail}`)] : [];
  });
  return cardListLine('routes: ', entries, width);
}

export function roleSkillsLine(roles: Team['loadedRoleSkills'], width: number): Line | undefined {
  return cardListLine('skills: ', (roles ?? []).map(oneLine), width);
}

function cardListLine(prefix: string, entries: string[], width: number): Line | undefined {
  if (!entries.length) return;
  const indent = '  ';
  const inner = width - indent.length;
  const full = prefix + entries.join(' · ');
  if (visibleWidth(full) <= inner) return { left: [[indent], [full, 'dim']] };
  for (let kept = entries.length - 1; kept >= 0; kept--) {
    const more = `+${entries.length - kept}`;
    const text = prefix + [...entries.slice(0, kept), more].join(' · ');
    if (visibleWidth(text) <= inner) return { left: [[indent], [text, 'dim']] };
    if (!kept && more.length <= width) return { left: [[indent.slice(0, width - more.length)], [more, 'dim']] };
  }
}
const tools: Record<string, string> = { team_wait: 'waiting for mail', team_send: 'sending mail', team_inbox: 'reading mail', team_peers: 'checking team', member_run: 'delegating', member_resume: 'delegating', member_wait: 'waiting for members', team_report: 'reporting' };
const idleWords: Record<string, string> = { working: 'thinking', waiting: 'waiting for mail', idle: 'idle', done: 'done', failed: 'failed', stopped: 'stopped', starting: 'starting', stale: 'offline' };
/** A step's age as `1h 2m 3s`, leaving out the units that are still zero. */
export const elapsedText = (seconds: number) => `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ` : ''}${seconds >= 60 ? `${Math.floor(seconds / 60) % 60}m ` : ''}${seconds % 60}s`;
/** Token counts in a few columns: 950, 12.3k, 4.5M. */
export function shortTokens(n: number) {
  return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
}
// A tool that has shown no output for a while, as the run recorded it; shown here, never sent to the lead.
type Quiet = { tool: string; since: number };
const quietText = (q: Quiet | undefined, state: string, now: number) => q && live.has(state) ? ` · quiet ${ago(now - q.since)}` : '';
export function activity(p: { tool?: string; path?: string; step?: string; error?: string; progress?: TestProgress; quiet?: Quiet }, state: string, now = Date.now()) {
  const progress = visibleProgress(p.progress, now);
  if (progress && (progress.finished || live.has(state))) return formatProgress(progress, now);
  if (p.step) return p.step + quietText(p.quiet, state, now);
  if (p.tool) return (tools[p.tool] ?? `${p.tool}${p.path ? ` ${basename(p.path)}` : ''}`) + quietText(p.quiet, state, now);
  return state === 'failed' && p.error ? `failed: ${oneLine(p.error)}` : idleWords[state] ?? state;
}
/** Main-mode member displays share the same simple activity; only the panel shows test and quiet details. */
export function memberActivity(p: Parameters<typeof activity>[0], state: string, now: number, compact = false) {
  if (!live.has(state)) return activity(p, state, now);
  if (compact && (state === 'waiting' || state === 'idle')) return state;
  const progress = showsTest(p, state, now);
  if (progress) return compact ? progress.runner : formatProgress(progress, now);
  return memberStep(p, state) + (compact ? '' : quietText(p.quiet, state, now));
}
export function diffShort(diff: string) {
  const plus = /(\d+) insertion/.exec(diff)?.[1];
  const minus = /(\d+) deletion/.exec(diff)?.[1];
  return plus || minus ? `+${plus ?? 0} −${minus ?? 0}` : diff === 'clean' ? 'no changes' : '';
}
const mainGlyph: Record<MainState['phase'], [string, Tone]> = {
  working: glyph.working, waiting: ['⏳', 'ok'], 'needs-you': ['?', 'warn'], done: glyph.done,
};
export function headline(d: Info) {
  const working = d.rows.filter(p => live.has(p.state)).length + d.pending.length;
  const finished = d.rows.length - (working - d.pending.length);
  if (d.decision) return { state: 'needs-you', mark: '?', tone: 'warn' as const, summary: '? needs you', summaryTone: 'warn' as const, working, finished };
  if (d.team.kind === 'main') {
    // An offline lead cannot update its last phase as outstanding members finish.
    const main = (d.mainOnline ? d.team.mainState : undefined) ?? mainState(d.mainOnline && d.state === 'working', working);
    const [mark, tone] = mainGlyph[main.phase];
    return { state: main.phase, mark, tone, summary: mainStateLabel(main), summaryTone: tone, working, finished };
  }
  if (d.closing?.kind === 'gone') return { state: 'to-close', mark: '!', tone: 'warn' as const, summary: `to close · ${d.closing.reason}`, summaryTone: 'warn' as const, working, finished };
  const state = working && (d.state === 'idle' || d.state === 'working') ? 'working' : d.state;
  const [mark, tone] = glyph[state] ?? ['?', 'label'];
  const summary = d.state === 'done' ? ['done', diffShort(d.diff)].filter(Boolean).join(' · ')
    : d.state === 'stale' || (d.state === 'stopped' && !working) ? `lead offline ${ago(offlineFor(d.team, d.lead) ?? 0)}`
    : d.state === 'starting' ? 'starting'
    : [working && `${working} working`, finished && `${finished} done`].filter(Boolean).join(' · ') || d.state;
  // A lead gone for a day is how teams end up forgotten with gigabytes of builds: make it stand out.
  const away = d.state === 'stale' || d.state === 'stopped' ? offlineFor(d.team, d.lead) ?? 0 : 0;
  const summaryTone: Tone = d.state === 'done' ? 'good' : away >= STALE_MS ? 'crit' : d.state === 'stale' ? 'warn' : 'label';
  const hint = d.closing?.kind === 'merged-idle' ? ' · merged' : d.closing?.kind === 'branch-missing' ? ' · recorded branch missing' : '';
  return { state, mark, tone, summary: summary + hint, summaryTone, working, finished };
}

// Paint segments into at most `width` columns; returns the text and the columns it used.
export function paint(segments: Segment[], width: number) {
  let used = 0;
  let out = '';
  for (const [text, tone, bold] of segments) {
    const part = clip(text, width - used);
    if (!part) break;
    used += visibleWidth(part);
    out += tone ? fg(tone, part, bold) : part;
    if (part !== text) break;
  }
  return { out, used };
}
// A framed row: │ left … right │ on the panel surface, one space of padding inside each border.
export function row(line: Line, width: number, rightShare = 0.5) {
  const inner = width - 4;
  const right = line.right ? paint(line.right, Math.max(0, line.keepRight ? inner : Math.floor(inner * rightShare))) : { out: '', used: 0 };
  const left = paint(line.left, inner - right.used - (right.used ? 1 : 0));
  const gap = ' '.repeat(Math.max(0, inner - left.used - right.used));
  return `${BG}${fg('border', '│')} ${left.out}${gap}${right.out} ${fg('border', '│')}${BG_OFF}`;
}
// Divide blocks with plain rules: ├ and ┤ fall back to other fonts in some terminals and render broken.
export const divider = (width: number) => `${BG}${fg('border', '│')} ${fg('border', '─'.repeat(Math.max(0, width - 4)))} ${fg('border', '│')}${BG_OFF}`;
// A top or bottom border with painted labels set into it: ╭─ left ───── right ─╮
export function edge(width: number, [l, r]: [string, string], left: string, right = '', tone: Tone = 'border') {
  const lw = visibleWidth(left);
  const rw = visibleWidth(right);
  const fill = Math.max(1, width - 4 - lw - rw);
  return `${BG}${fg(tone, `${l}─`)}${left}${fg(tone, '─'.repeat(fill))}${right}${fg(tone, `─${r}`)}${BG_OFF}`;
}
