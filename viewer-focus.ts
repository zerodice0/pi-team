// One member's conversation on the whole screen: the finished messages from its session file, the message
// and tool output being generated now from its live snapshot, a status line, and a line to write to it.
// Text typed here goes to a running member as the user's instruction (as member_steer does), or resumes a
// member that has ended (as member_resume does); an empty Enter interrupts the turn (as member_stop does).
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, isKeyRepeat, matchesKey, visibleWidth, type TUI } from '@earendil-works/pi-tui';
import { watch, type FSWatcher } from 'node:fs';
import { ago } from './disk.ts';
import { BG, BG_OFF, edge, elapsedText, fg, glyph, modelName, oneLine, paint, shortTokens, type Segment } from './frame.ts';
import { readLive, RUN_ID_PATTERN, SessionTail, type MemberActions, type RunView } from './runtime/index.ts';
import { money } from './viewer-hub.ts';
import { Transcript, type Kit } from './viewer-render.ts';
import { LeftTwice } from './viewer.ts';

const POLL_MS = 400;
const WATCH_DEBOUNCE_MS = 40;
/** The rows the view itself uses: the top edge, the rule above the input, the input and the hint line. */
const CHROME = 4;
const RESUMED = new RegExp(`\\brun (${RUN_ID_PATTERN.source.replace(/^\^|\$$/g, '')})\\b`);

/** What Enter does with the line: nothing typed interrupts a running member, text steers it, and text to an ended one resumes it. */
export async function submitText(run: RunView, text: string, actions: MemberActions, ctx: ExtensionContext): Promise<{ note: string; resumed?: string }> {
  const message = text.trim();
  if (!message) return { note: run.live ? actions.stop(run.runId, 'interrupt') : `${run.runId} is ${run.state}: type a message to resume it.` };
  if (run.live) return { note: actions.steer(run.runId, message, 'user') };
  const note = await actions.resume(run.runId, message, ctx);
  return { note, resumed: RESUMED.exec(note)?.[1] };
}

export interface FocusDeps {
  tui: Pick<TUI, 'requestRender'> & { terminal: { rows: number } };
  kit: Kit;
  /** The run as it is now, read from its folder. */
  run(): RunView | undefined;
  runDir(run: RunView): string;
  actions(): MemberActions | undefined;
  context(): ExtensionContext | undefined;
  /** The key for `app.tools.expand`, as the user has bound it. */
  isExpandKey(data: string): boolean;
  back(): void;
  /** A resumed run is a new run in the same session: follow it. */
  follow(runId: string): void;
  now?: () => number;
}
export class FocusView {
  private readonly deps: FocusDeps;
  private readonly transcript: Transcript;
  private readonly input = new Input({ prompt: '› ' });
  private readonly leftTwice = new LeftTwice();
  private tail?: SessionTail;
  private watchers: FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private watched = '';
  private run?: RunView;
  private fromBottom = 0;
  private total = 0;
  private note?: { text: string; tone: 'good' | 'crit' | 'label'; until: number };
  private sending = false;
  private disposed = false;
  private _focused = false;
  constructor(deps: FocusDeps) {
    this.deps = deps;
    this.transcript = new Transcript(deps.kit, deps.now);
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }
  get focused() { return this._focused; }
  set focused(value: boolean) { this._focused = value; this.input.focused = value; }
  private now() { return this.deps.now?.() ?? Date.now(); }
  dispose() { this.disposed = true; this.transcript.finish(); clearInterval(this.timer); clearTimeout(this.debounce); for (const w of this.watchers) w.close(); this.watchers = []; }
  private say(text: string, tone: 'good' | 'crit' | 'label' = 'label') { this.note = { text, tone, until: this.now() + 5000 }; }

  /** Reads what the run wrote since the last look. Called by the timer and by file changes. */
  poll() {
    const run = this.disposed ? undefined : this.deps.run();
    if (!run) return;
    this.run = run;
    if (run.sessionFile && this.tail?.file !== run.sessionFile) { this.tail = new SessionTail(run.sessionFile); }
    const { records, reset } = this.tail?.read() ?? { records: [], reset: false };
    this.transcript.apply(records, reset);
    this.transcript.applyLive(run.live ? readLive(this.deps.runDir(run)) : undefined, run.live);
    this.watch(run);
    this.deps.tui.requestRender();
  }
  private watch(run: RunView) {
    const key = `${this.deps.runDir(run)}|${run.sessionFile ?? ''}`;
    if (key === this.watched) return;
    this.watched = key;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    const changed = () => { clearTimeout(this.debounce); this.debounce = setTimeout(() => this.poll(), WATCH_DEBOUNCE_MS); this.debounce.unref(); };
    for (const path of [this.deps.runDir(run), run.sessionFile]) {
      if (!path) continue;
      try { this.watchers.push(watch(path, { persistent: false }, changed)); } catch { /* the timer still polls */ }
    }
  }

  private scroll(by: number, rows: number) {
    this.fromBottom = Math.max(0, Math.min(Math.max(0, this.total - rows), this.fromBottom + by));
  }
  handleInput(data: string) {
    const rows = Math.max(1, this.deps.tui.terminal.rows - CHROME);
    const empty = this.input.getValue() === '';
    if (matchesKey(data, 'escape')) { if (empty) return this.deps.back(); this.input.setValue(''); }
    else if (matchesKey(data, 'enter')) { void this.submit(); return; }
    else if (matchesKey(data, 'left') && !isKeyRepeat(data) && empty) { if (this.leftTwice.tap(this.now())) return this.deps.back(); }
    else if (this.deps.isExpandKey(data)) this.transcript.toggle();
    else if (matchesKey(data, 'up')) this.scroll(1, rows);
    else if (matchesKey(data, 'down')) this.scroll(-1, rows);
    else if (matchesKey(data, 'pageUp')) this.scroll(rows - 1, rows);
    else if (matchesKey(data, 'pageDown')) this.scroll(-(rows - 1), rows);
    else if (matchesKey(data, 'home') && empty) this.scroll(this.total, rows);
    else if (matchesKey(data, 'end') || (data === ' ' && empty)) this.fromBottom = 0;
    else this.input.handleInput(data);
    this.deps.tui.requestRender();
  }
  private async submit() {
    const run = this.run, actions = this.deps.actions(), ctx = this.deps.context();
    if (!run || this.sending) return;
    if (!actions || !ctx) return this.say('This session does not lead members, so it cannot send to them.', 'crit');
    const text = this.input.getValue();
    this.sending = true;
    try {
      const { note, resumed } = await submitText(run, text, actions, ctx);
      this.input.setValue('');
      this.fromBottom = 0;
      this.say(note, 'good');
      if (resumed && !this.disposed) this.deps.follow(resumed);
    } catch (e) { this.say(oneLine(e instanceof Error ? e.message : String(e)), 'crit'); }
    finally { this.sending = false; this.poll(); }
  }

  private statusLine(run: RunView): { left: string; right: string } {
    const now = this.now();
    const s = this.transcript.summary;
    const end = run.live ? now : run.endedAt ?? now;
    const [symbol, tone] = run.live ? glyph.working : run.state === 'done' ? glyph.done : run.state === 'failed' ? glyph.failed : glyph.stopped;
    const state = oneLine(run.live ? [run.state, run.step, run.quiet && `quiet ${ago(now - run.quiet.since)}`].filter(Boolean).join(' · ') : run.state);
    const right = [state, s.model && modelName(s.model), s.context ? `ctx ${shortTokens(s.context)}` : '', s.cost ? money(s.cost) : '',
      run.startedAt ? elapsedText(Math.max(0, Math.round((end - run.startedAt) / 1000))) : ''].filter(Boolean).join(' · ');
    return { left: ` ${fg(tone, symbol)} ${fg('title', oneLine(run.role), true)} ${fg('label', oneLine(run.label))} `, right: ` ${fg('label', right)} ` };
  }
  render(width: number): string[] {
    const rows = this.deps.tui.terminal.rows;
    const view = Math.max(1, rows - CHROME);
    const run = this.run;
    const all = this.transcript.render(width);
    // A reader who scrolled up keeps the lines they are looking at while new ones arrive below.
    if (this.fromBottom > 0 && all.length > this.total) this.fromBottom += all.length - this.total;
    this.total = all.length;
    this.fromBottom = Math.max(0, Math.min(this.fromBottom, Math.max(0, all.length - view)));
    const end = all.length - this.fromBottom;
    const body = all.slice(Math.max(0, end - view), end).map(line => visibleWidth(line) > width ? line : line + ' '.repeat(width - visibleWidth(line)));
    while (body.length < view) body.unshift(' '.repeat(width));
    const status = run ? this.statusLine(run) : { left: '', right: '' };
    const hidden = this.fromBottom ? ` ${fg('warn', `↓ ${this.fromBottom} lines below · End`)} ` : '';
    const now = this.now();
    if (this.note && this.note.until < now) this.note = undefined;
    const hint: Segment[] = this.note ? [[this.note.text, this.note.tone === 'crit' ? 'crit' : this.note.tone === 'good' ? 'good' : 'label']]
      : [[run?.live ? 'enter send · empty enter interrupt · ctrl+o expand · ↑↓ scroll · esc back' : 'enter resume with a message · ctrl+o expand · ↑↓ scroll · esc back', 'dim']];
    const inputLine = this.input.render(width)[0] ?? '';
    return [
      edge(width, ['╭', '╮'], status.left, status.right),
      ...body,
      edge(width, ['╰', '╯'], hidden),
      inputLine + ' '.repeat(Math.max(0, width - visibleWidth(inputLine))),
      ` ${paint(hint, width - 1).out}`,
    ].map(line => `${BG}${line}${BG_OFF}`);
  }
  invalidate() {}
}
