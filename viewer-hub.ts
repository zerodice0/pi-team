// The member hub: the runs of this session's team in one list, live ones first, then finished ones, each with
// what it is doing now, its model, how long it has run, and what it cost. Enter opens a run's conversation.
import { isKeyRepeat, matchesKey } from '@earendil-works/pi-tui';
import { ago } from './disk.ts';
import { BG, BG_OFF, edge, elapsedText, fg, glyph, modelName, oneLine, row, shortTokens, spin, type Line, type Segment, type Tone } from './frame.ts';
import { LeftTwice } from './viewer.ts';
import { SessionTail, summarize, type MemberActions, type RunView, type Summary } from './runtime/index.ts';

/** A finished run's file is read this much from its end, for the model name only. */
const MODEL_TAIL_BYTES = 64_000;
const BLANK: Line = { left: [] };

/** Finished runs shown in the list; older ones are counted in the header only. */
export const FINISHED_SHOWN = 20;
/** Live runs first (oldest first, so rows stay in place), then the latest finished runs, newest first. */
export const hubOrder = (runs: readonly RunView[]) => [...runs.filter(r => r.live).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)),
  ...runs.filter(r => !r.live).sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0)).slice(0, FINISHED_SHOWN)];
/** What a run cost: a finished run has its settled usage, a live one is read from its session so far. */
const usageOf = (run: RunView, summary?: Summary) => {
  const usage = run.live ? undefined : run.usage;
  return { cost: usage?.cost ?? summary?.cost ?? 0, tokens: usage ? usage.input + usage.output : summary ? summary.input + summary.output : 0 };
};

const mark = (run: RunView, now: number): [string, Tone] => run.live ? [spin(0, now), 'ok']
  : run.state === 'done' ? glyph.done : run.state === 'failed' ? glyph.failed : run.state === 'timed_out' || run.state === 'lost' ? glyph.stale : glyph.stopped;
export const money = (cost: number) => `$${cost < 10 ? cost.toFixed(2) : cost.toFixed(1)}`;

/** One row of the list: the run, and the usage read from its session. */
export function hubLine(run: RunView, summary: Summary | undefined, selected: boolean, now = Date.now()): Line {
  const [symbol, tone] = mark(run, now);
  const end = run.live ? now : run.endedAt ?? now;
  const seconds = run.startedAt ? Math.max(0, Math.round((end - run.startedAt) / 1000)) : undefined;
  const { cost, tokens } = usageOf(run, summary);
  const doing = run.live ? oneLine([run.step, run.quiet && `quiet ${ago(now - run.quiet.since)}`].filter(Boolean).join(' · ')) : run.state === 'failed' && run.error ? oneLine(run.error) : '';
  const right: Segment[] = [
    [oneLine(run.state), run.live ? 'ok' : run.state === 'done' ? 'good' : run.state === 'failed' || run.state === 'timed_out' ? 'crit' : 'label'],
    ...(summary?.model ? [[' · '], [modelName(summary.model), 'label']] as Segment[] : []),
    ...(doing ? [[' · '], [doing, run.quiet ? 'warn' : 'name']] as Segment[] : []),
    ...(seconds !== undefined ? [[' · '], [elapsedText(seconds), 'label']] as Segment[] : []),
    ...(cost ? [[' · '], [money(cost), 'label']] as Segment[] : []),
    ...(tokens ? [[' · '], [shortTokens(tokens), 'label']] as Segment[] : []),
  ];
  return { left: [[selected ? '❯ ' : '  ', 'title', true], [symbol, tone], [' '], [oneLine(run.role), selected ? 'title' : 'name', true], [`  ${oneLine(run.label)}`, 'label']], right, keepRight: false };
}

/** Usage per run, read from the session files as they grow: a live run is followed, a finished one is read once. */
class SummaryCache {
  private live = new Map<string, { tail: SessionTail; file: string; summary: Summary }>();
  private done = new Map<string, Summary>();
  get(run: RunView): Summary | undefined {
    if (!run.sessionFile) return undefined;
    if (!run.live) {
      let summary = this.done.get(run.runId);
      if (!summary) { summary = summarize(new SessionTail(run.sessionFile, MODEL_TAIL_BYTES).read().records); this.done.set(run.runId, summary); }
      return summary;
    }
    let entry = this.live.get(run.runId);
    if (!entry || entry.file !== run.sessionFile) { entry = { tail: new SessionTail(run.sessionFile), file: run.sessionFile, summary: { cost: 0, input: 0, output: 0, turns: 0, context: 0 } }; this.live.set(run.runId, entry); }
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
    else if (data === 'x') this.stop();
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
  render(width: number, height: number): string[] {
    const now = this.now();
    if (this.note && this.note.until < now) this.note = undefined;
    const live = this.runs.filter(r => r.live).length;
    const total = this.runs.reduce((sum, r) => sum + usageOf(r, this.summaries.get(r)).cost, 0);
    const room = Math.max(1, height - 5);
    const at = Math.max(0, this.runs.findIndex(r => r.runId === this.selected));
    const first = Math.max(0, Math.min(at - Math.floor(room / 2), this.runs.length - room));
    const shown = this.runs.slice(first, first + room);
    const body: Line[] = this.runs.length ? shown.map(r => hubLine(r, this.summaries.get(r), r.runId === this.selected, now))
      : [{ left: [['  '], ['No members yet: runs started with member_run show here.', 'label']] }];
    const hint = this.note ? [this.note.text, this.note.tone] as Segment : ['↑↓ select · enter open · x stop · esc close', 'dim'] as Segment;
    const lines = [
      edge(width, ['╭', '╮'], ` ${fg('title', 'Members', true)} ${fg('label', this.deps.title)} `, ` ${fg('label', `${live} live · ${this.runs.length - live} finished${this.older ? ` (+${this.older} older)` : ''}${total ? ` · listed cost ${money(total)}` : ''}`)} `),
      row(BLANK, width),
      ...body.map(line => row(line, width)),
    ];
    while (lines.length < height - 3) lines.push(row(BLANK, width));
    lines.push(row(BLANK, width), row({ left: [hint] }, width), edge(width, ['╰', '╯'], ''));
    return lines.slice(0, height).map(line => `${BG}${line}${BG_OFF}`);
  }
}
