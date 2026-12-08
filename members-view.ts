import { ago } from './disk.ts';
import { clip, glyph, modelName, oneLine, spin, type Line } from './frame.ts';
import type { SubData, SubRow } from './runtime/index.ts';

// The panel's section for this session's background members that no team row shows.
const short = (agent: string) => agent.replace(/^pi-team\./, '');
const tokens = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
const NAME = 10;
const since = (ms: number) => ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : ago(ms);
const STATS = 22;
function doing(r: SubRow, now: number) {
  if (r.state === 'queued') return 'queued';
  if (!r.tool) return 'thinking';
  const secs = r.toolSince ? Math.floor((now - r.toolSince) / 1000) : 0;
  return secs >= 5 ? `${r.tool} ${since(secs * 1000)}` : r.tool;
}
// Two lines per live child (what it is doing and its model; its label, turns and age), then the
// finished ones folded into a line per outcome. Empty when nothing ran.
export function subagentLines(d: SubData, inner: number, now = Date.now()): Line[] {
  if (!d.rows.length) return [];
  const live = d.rows.filter(r => r.state === 'running' || r.state === 'queued');
  const running = live.filter(r => r.state === 'running').length;
  const lines: Line[] = [{
    left: [[running ? spin(0, now) : '⋮', running ? 'ok' : 'label'], [' '], ['subagents', 'name', true]],
    right: [[[running && `${running} running`, live.length - running && `${live.length - running} queued`, d.tokens && `${tokens(d.tokens)} tok`].filter(Boolean).join(' · '), 'label']],
  }];
  for (const [i, r] of live.entries()) {
    const [mark, tone] = r.state === 'running' ? [spin(i + 1, now), glyph.working[1]] : glyph.starting;
    lines.push({
      left: [['    '], [mark, tone], [' '], [clip(short(r.agent), NAME).padEnd(NAME), 'name'], [' '], [doing(r, now), 'name']],
      right: [[modelName(r.model, r.level), 'label']],
    });
    const stats = [r.turns != null && `${r.turns} turns`, r.startedAt && since(now - r.startedAt)].filter(Boolean).join(' · ');
    const label = r.label !== r.agent ? oneLine(r.label) : '';
    if (label || stats) lines.push({ left: [['      '], [clip(label, inner - 6 - STATS - 1), 'label']], right: [[stats, 'label']] });
  }
  for (const [state, title] of [['done', 'finished'], ['failed', 'failed'], ['stopped', 'stopped']] as const) {
    const ended = d.rows.filter(r => r.state === state);
    if (!ended.length) continue;
    const [mark, tone] = glyph[state];
    lines.push({ left: [['    '], [mark, tone], [' '], [`${ended.length} ${title}: ${ended.map(r => r.label !== r.agent ? oneLine(r.label) : short(r.agent)).join(', ')}`, 'label']] });
  }
  return lines;
}
