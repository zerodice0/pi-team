// The member hub: the runs of this session's team in one list, live ones first, then finished ones, each with
// what it is doing now, its model, how long it has run, and what it cost. Enter opens a run's conversation.
import { isKeyRepeat, matchesKey, visibleWidth } from '@earendil-works/pi-tui';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { ago } from './disk.ts';
import { BG, BG_OFF, clip, edge, elapsedText, glyph, modelName, oneLine, paint, row, shortTokens, spin, type Line, type Segment, type Tone } from './frame.ts';
import { LeftTwice } from './viewer.ts';
import { root, teamDir } from './registry.ts';
import { maskSecrets } from './step.ts';
import { SessionTail, summarize, type MemberActions, type RunView, type Summary } from './runtime/index.ts';

/** A finished run's file is read this much from its end, for the model name only. */
const MODEL_TAIL_BYTES = 64_000;
const RIGHT_SHARE = 0.42;
const BLANK: Line = { left: [] };

/** Finished runs shown in the list; older ones are counted in the header only. */
export const FINISHED_SHOWN = 20;
/** Live runs first (oldest first, so rows stay in place), then the latest finished runs, newest first. */
export const hubOrder = (runs: readonly RunView[]) => [...runs.filter(r => r.live).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)),
  ...runs.filter(r => !r.live).sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0)).slice(0, FINISHED_SHOWN)];
/** What a run cost: a finished run has its settled usage, a live one is read from its session so far. */
const usageOf = (run: RunView, summary?: Summary) => {
  const usage = run.live ? undefined : run.usage;
  const cost = usage?.cost ?? summary?.cost ?? 0;
  const tokens = usage ? usage.input + usage.output : summary ? summary.input + summary.output : 0;
  return { cost: Number.isFinite(cost) ? cost : 0, tokens: Number.isFinite(tokens) ? tokens : 0 };
};

const mark = (run: RunView, now: number): [string, Tone] => run.live ? [spin(0, now), 'ok']
  : run.state === 'done' ? glyph.done : run.state === 'failed' ? glyph.failed : run.state === 'timed_out' || run.state === 'lost' ? glyph.stale : glyph.stopped;
export const money = (cost: number) => `$${Number.isFinite(cost) ? cost.toFixed(cost < 10 ? 2 : 1) : '0.00'}`;

/** Revalidate immediately before opening a tail: a previously safe file may now be a link. */
export function viewerSessionFile(team: string, file: string): string | undefined {
  try {
    const folder = join(realpathSync(root), relative(root, teamDir(team)), 'sessions');
    if (realpathSync(folder) !== folder || !isAbsolute(file)) return undefined;
    const target = realpathSync(file);
    const rel = relative(folder, target);
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && statSync(target).isFile()) return target;
  } catch { /* missing or unreadable */ }
}

/** Reserve room for a recorded branch before truncating the run's label. */
export function runLabels(run: RunView, width: number): [role: string, label: string, branch: string] {
  const branch = clip(oneLine(maskSecrets(run.worktree?.branch ?? '')), Math.min(18, width - 10));
  const room = width - (branch ? visibleWidth(branch) + 4 : 0);
  const role = clip(oneLine(run.role), branch ? Math.floor(room * 0.6) : room);
  const label = clip(oneLine(run.label), room - visibleWidth(role) - 2);
  return [role, label, branch];
}

/** One row of the list: the run, and the usage read from its session. */
export function hubLine(run: RunView, summary: Summary | undefined, selected: boolean, now = Date.now(), width = Infinity): Line {
  const [symbol, tone] = mark(run, now);
  const end = run.live ? now : run.endedAt ?? now;
  const seconds = run.startedAt ? Math.max(0, Math.round((end - run.startedAt) / 1000)) : undefined;
  const { cost, tokens } = usageOf(run, summary);
  const doing = run.live ? oneLine([run.step, run.quiet && `quiet ${ago(now - run.quiet.since)}`].filter(Boolean).join(' · ')) : run.state === 'failed' && run.error ? oneLine(run.error) : '';
  const right: Segment[] = [
    [oneLine(run.state), run.live ? 'ok' : run.state === 'done' ? 'good' : run.state === 'failed' || run.state === 'timed_out' ? 'crit' : 'label'],
    ...(summary?.model ? [[' · '], [oneLine(modelName(summary.model)), 'label']] as Segment[] : []),
    ...(doing ? [[' · '], [doing, run.quiet ? 'warn' : 'name']] as Segment[] : []),
    ...(seconds !== undefined ? [[' · '], [elapsedText(seconds), 'label']] as Segment[] : []),
    ...(cost ? [[' · '], [money(cost), 'label']] as Segment[] : []),
    ...(tokens ? [[' · '], [shortTokens(tokens), 'label']] as Segment[] : []),
  ];
  const inner = width - 4;
  const rightUsed = paint(right, Math.max(0, Math.floor(inner * RIGHT_SHARE))).used;
  const [role, label, branch] = runLabels(run, inner - rightUsed - (rightUsed ? 1 : 0) - 4);
  return { left: [[selected ? '❯ ' : '  ', 'title', true], [symbol, tone], [' '], [role, selected ? 'title' : 'name', true], [`  ${label}`, 'label'], ...(branch ? [[`  ⎇ ${branch}`, 'label']] as Segment[] : [])], right, keepRight: false };
}

/** Usage per run, read from the session files as they grow: a live run is followed, a finished one is read once. */
class SummaryCache {
  private live = new Map<string, { tail: SessionTail; file: string; summary: Summary }>();
  private done = new Map<string, Summary>();
  get(run: RunView, sessionFile = run.sessionFile): Summary | undefined {
    if (!sessionFile) return undefined;
    if (!run.live) {
      let summary = this.done.get(run.runId);
      if (!summary) { summary = summarize(new SessionTail(sessionFile, MODEL_TAIL_BYTES).read().records); this.done.set(run.runId, summary); }
      return summary;
    }
    let entry = this.live.get(run.runId);
    if (!entry || entry.file !== sessionFile) { entry = { tail: new SessionTail(sessionFile), file: sessionFile, summary: { cost: 0, input: 0, output: 0, turns: 0, context: 0 } }; this.live.set(run.runId, entry); }
    const { records, reset } = entry.tail.read();
    if (reset) entry.summary = { cost: 0, input: 0, output: 0, turns: 0, context: 0 };
    summarize(records, entry.summary);
    return entry.summary;
  }
}

export interface HubDeps {
  runs(): RunView[];
  actions(): MemberActions | undefined;
  open(run: RunView): void;
  close(): void;
  render(): void;
  title: string;
  readOnly?: boolean;
  sessionFile?(file: string): string | undefined;
  now?: () => number;
}
export class HubView {
  private runs: RunView[] = [];
  private older = 0;
  private selected?: string;
  private note?: { text: string; tone: Tone; until: number };
  private confirm?: { run: string; until: number };
  private readonly summaries = new SummaryCache();
  private readonly leftTwice = new LeftTwice();
  private readonly deps: HubDeps;
  constructor(deps: HubDeps) { this.deps = deps; this.refresh(); }
  private now() { return this.deps.now?.() ?? Date.now(); }
  refresh() {
    const all = this.deps.runs();
    this.runs = hubOrder(all);
    this.older = all.length - this.runs.length;
    if (!this.runs.some(r => r.runId === this.selected)) this.selected = this.runs[0]?.runId;
  }
  get current() { return this.runs.find(r => r.runId === this.selected); }
  private say(text: string, tone: Tone = 'label') { this.note = { text, tone, until: this.now() + 4000 }; }
  private move(by: number) {
    const at = Math.max(0, this.runs.findIndex(r => r.runId === this.selected));
    this.selected = this.runs[Math.max(0, Math.min(this.runs.length - 1, at + by))]?.runId;
  }
  handleInput(data: string) {
    if (matchesKey(data, 'escape') || data === 'q') return this.deps.close();
    if (matchesKey(data, 'left')) { if (!isKeyRepeat(data) && this.leftTwice.tap(this.now())) return this.deps.close(); return; }
    if (matchesKey(data, 'up') || data === 'k') this.move(-1);
    else if (matchesKey(data, 'down') || data === 'j') this.move(1);
    else if (matchesKey(data, 'home')) this.move(-this.runs.length);
    else if (matchesKey(data, 'end')) this.move(this.runs.length);
    else if (matchesKey(data, 'enter')) { const run = this.current; if (run) return this.deps.open(run); }
    else if (data === 'x' && !this.deps.readOnly) this.stop();
    else return;
    this.deps.render();
  }
  /** `x` ends the selected live run (as member_stop with mode stop does); asked twice, so a stray key does not. */
  private stop() {
    const run = this.current;
    if (!run?.live) return this.say(run ? `${run.runId} is already ${run.state}.` : 'No run selected.');
    const now = this.now();
    if (this.confirm?.run !== run.runId || this.confirm.until < now) {
      this.confirm = { run: run.runId, until: now + 4000 };
      return this.say(`Press x again to stop ${run.role} ${run.runId}.`, 'warn');
    }
    this.confirm = undefined;
    try { this.say(this.deps.actions()?.stop(run.runId, 'stop') ?? 'This session cannot stop members.', 'good'); }
    catch (e) { this.say(oneLine(e instanceof Error ? e.message : String(e)), 'crit'); }
  }
  private summary(run: RunView): Summary | undefined {
    const path = run.sessionFile;
    const file = path && this.deps.sessionFile ? this.deps.sessionFile(path) : path;
    if (file) return this.summaries.get(run, file);
  }
  render(width: number, height: number): string[] {
    const now = this.now();
    if (this.note && this.note.until < now) this.note = undefined;
    const live = this.runs.filter(r => r.live).length;
    const summaries = new Map(this.runs.map(r => [r.runId, this.summary(r)]));
    const total = this.runs.reduce((sum, r) => sum + usageOf(r, summaries.get(r.runId)).cost, 0);
    const room = Math.max(1, height - 5);
    const at = Math.max(0, this.runs.findIndex(r => r.runId === this.selected));
    const first = Math.max(0, Math.min(at - Math.floor(room / 2), this.runs.length - room));
    const shown = this.runs.slice(first, first + room);
    const body: Line[] = this.runs.length ? shown.map(r => hubLine(r, summaries.get(r.runId), r.runId === this.selected, now, width))
      : [{ left: [['  '], ['No members yet: runs started with member_run show here.', 'label']] }];
    const hint: Segment = this.note ? [this.note.text, this.note.tone]
      : [this.deps.readOnly ? '↑↓ select · enter open · esc close · read-only' : '↑↓ select · enter open · x stop · esc close', 'dim'];
    const budget = Math.max(0, width - 5);
    const title = oneLine(this.deps.title);
    const titleRoom = Math.min(10 + visibleWidth(title), Math.floor(budget / 2));
    const right = paint([[` ${live} live · ${this.runs.length - live} finished${this.older ? ` (+${this.older} older)` : ''}${total ? ` · listed cost ${money(total)}` : ''} `, 'label']], budget - titleRoom);
    const left = paint([[' Members ', 'title', true], [`${title} `, 'label']], budget - right.used);
    const lines = [
      edge(width, ['╭', '╮'], left.out, right.out),
      row(BLANK, width),
      ...body.map(line => row(line, width, RIGHT_SHARE)),
    ];
    while (lines.length < height - 3) lines.push(row(BLANK, width));
    lines.push(row(BLANK, width), row({ left: [hint] }, width), edge(width, ['╰', '╯'], ''));
    return lines.slice(0, height).map(line => `${BG}${line}${BG_OFF}`);
  }
}
