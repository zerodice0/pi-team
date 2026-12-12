// One member's conversation on the whole screen: the finished messages from its session file, the message
// and tool output being generated now from its live snapshot, a status line, and a line to write to it.
// Text typed here goes to a running member as the user's instruction (as member_steer does), or resumes a
// member that has ended (as member_resume does); an empty Enter pressed twice interrupts the turn (as member_stop does).
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth, type TUI } from '@earendil-works/pi-tui';
import { watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { ago } from './disk.ts';
import { plainText } from './fence.ts';
import { BG, BG_OFF, edge, elapsedText, fg, glyph, modelName, oneLine, paint, shortTokens, type Segment } from './frame.ts';
import { readLive, RUN_ID_PATTERN, SessionTail, type LiveSnapshot, type MemberActions, type RunView, type SessionRecord } from './runtime/index.ts';
import { money, runLabels } from './viewer-hub.ts';
import { maskSecrets } from './step.ts';
import { GIT_REFRESH_MS, type WorktreeGit } from './viewer-git.ts';
import { Transcript, type Kit } from './viewer-render.ts';
import { LeftTwice } from './viewer.ts';

const POLL_MS = 400;
const WATCH_DEBOUNCE_MS = 40;
const MESSAGE_MAX = 48_000;
const TOOL_TEXT_MAX = 16_000;
const TOOL_ARGS_MAX = 8_000;
const MAX_PARTS = 64;
/** The rows the view itself uses: the top edge, the rule above the input, the input and the hint line. */
const CHROME = 4;
/** How long a first empty Enter waits for the second one that confirms an interrupt. */
const INTERRUPT_CONFIRM_MS = 4000;
/** Enters closer together than this are one held key, not two presses; a held key never confirms. */
const ENTER_REPEAT_MS = 120;
const RESUMED = new RegExp(`\\brun (${RUN_ID_PATTERN.source.replace(/^\^|\$$/g, '')})\\b`);

/** What a submitted line does: nothing typed interrupts a running member (the view asks twice first), text steers it, and text to an ended one resumes it. */
export async function submitText(run: RunView, text: string, actions: MemberActions, ctx: ExtensionContext): Promise<{ note: string; resumed?: string }> {
  const message = text.trim();
  if (!message) return { note: run.live ? actions.stop(run.runId, 'interrupt') : `${run.runId} is ${run.state}: type a message to resume it.` };
  if (run.live) return { note: actions.steer(run.runId, message, 'user') };
  const note = await actions.resume(run.runId, message, ctx);
  return { note, resumed: RESUMED.exec(note)?.[1] };
}

/** Both the session file and the live snapshot are data from another process. Bound what reaches pi's renderers. */
function boundedText(value: unknown, max: number): string {
  if (typeof value !== 'string' || max <= 0) return '';
  const text = value.length <= max ? value : max === 1 ? '…' : `…${value.slice(1 - max)}`;
  return plainText(text).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '�');
}
function boundedArgs(input: unknown): unknown {
  let budget = TOOL_ARGS_MAX;
  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 8 || budget <= 0) return '…';
    if (typeof value === 'string') {
      const text = boundedText(value, budget);
      budget -= text.length;
      return text;
    }
    if (!value || typeof value !== 'object') return value;
    const array = Array.isArray(value);
    const entries: [string, unknown][] = [];
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (budget <= 0 || entries.length >= MAX_PARTS) break;
      const label = boundedText(key, Math.min(256, budget));
      budget -= label.length + 4;
      entries.push([label, clean((value as Record<string, unknown>)[key], depth + 1)]);
    }
    return array ? entries.map(([, item]) => item) : Object.fromEntries(entries);
  };
  return clean(input, 0);
}
function safeContent(content: unknown, max: number, calls: boolean) {
  if (!Array.isArray(content)) return [];
  const parts: Record<string, unknown>[] = [];
  for (const part of content.slice(-MAX_PARTS)) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'thinking') {
      const key = part.type === 'text' ? 'text' : 'thinking';
      const text = boundedText(part[key], max);
      max -= text.length;
      parts.push({ type: part.type, [key]: text });
    } else if (calls && part.type === 'toolCall' && typeof part.id === 'string') {
      parts.push({ type: 'toolCall', id: boundedText(part.id, 256), name: boundedText(part.name, 128), arguments: boundedArgs(part.arguments) });
    }
  }
  return parts;
}
function safeMessage(message: any) {
  if (!message || typeof message !== 'object') return undefined;
  const { role, timestamp, model, usage, stopReason } = message;
  if (role === 'user') return { role, content: typeof message.content === 'string'
    ? boundedText(message.content, MESSAGE_MAX) : safeContent(message.content, MESSAGE_MAX, false) };
  if (role === 'assistant') return { role, timestamp, model: boundedText(model, 128), usage, stopReason,
    errorMessage: boundedText(message.errorMessage, TOOL_TEXT_MAX), content: safeContent(message.content, MESSAGE_MAX, true) };
  if (role === 'toolResult') return { role, toolCallId: boundedText(message.toolCallId, 256), isError: !!message.isError,
    content: safeContent(message.content, TOOL_TEXT_MAX, false), details: boundedArgs(message.details) };
}
const safeRecord = (record: SessionRecord): SessionRecord => ({ type: record.type, message: safeMessage(record.message) });
function safeLive(live: LiveSnapshot): LiveSnapshot {
  const tools = Object.fromEntries(Object.entries(live.tools).slice(-MAX_PARTS).flatMap(([id, tool]) => !tool ? [] : [[boundedText(id, 256), {
    name: boundedText(tool.name, 128), args: boundedArgs(tool.args), text: boundedText(tool.text, TOOL_TEXT_MAX), startedAt: tool.startedAt,
  }]]));
  return { v: 1, at: live.at, message: safeMessage(live.message), tools };
}

export interface FocusDeps {
  tui: Pick<TUI, 'requestRender'> & { terminal: { rows: number } };
  kit: Kit;
  /** The run as it is now, read from its folder. */
  run(): RunView | undefined;
  runDir(run: RunView): string;
  readOnly?: boolean;
  git?: WorktreeGit;
  sessionFile?(file: string): string | undefined;
  actions(): MemberActions | undefined;
  context(): ExtensionContext | undefined;
  /** The key for `app.tools.expand`, as the user has bound it. */
  isExpandKey(data: string): boolean;
  back(): void;
  /** A resumed run is a new run in the same session: follow it. */
  follow(runId: string): void;
  now?: () => number;
  /** Enters nearer than this count as a held key (default 120). */
  repeatMs?: number;
}
export class FocusView {
  private readonly deps: FocusDeps;
  private readonly transcript: Transcript;
  private readonly input?: Input;
  private readonly leftTwice = new LeftTwice();
  private tail?: SessionTail;
  private watchers: FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private gitTimer?: NodeJS.Timeout;
  private liveAt?: number;
  private live?: LiveSnapshot;
  private debounce?: NodeJS.Timeout;
  private watched = '';
  private run?: RunView;
  private fromBottom = 0;
  private total = 0;
  private note?: { text: string; tone: 'good' | 'crit' | 'label'; until: number };
  private sending = false;
  /** The run a first empty Enter asked to interrupt, until the second Enter or the deadline. */
  private armed?: { run: string; until: number };
  private lastEnter = 0;
  private confirming?: NodeJS.Timeout;
  private disposed = false;
  private _focused = false;
  constructor(deps: FocusDeps) {
    this.deps = deps;
    if (!deps.readOnly) this.input = new Input({ prompt: '› ' });
    this.transcript = new Transcript(deps.kit, deps.now);
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
    if (deps.git) {
      const git = deps.git;
      const refresh = async () => { await git.refresh(); if (!this.disposed) deps.tui.requestRender(); };
      void refresh();
      this.gitTimer = setInterval(() => { void refresh(); }, GIT_REFRESH_MS);
      this.gitTimer.unref();
    }
  }
  get focused() { return this._focused; }
  set focused(value: boolean) { this._focused = value; if (this.input) this.input.focused = value; }
  private now() { return this.deps.now?.() ?? Date.now(); }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer); clearInterval(this.gitTimer); clearTimeout(this.debounce);
    this.disarm();
    this.deps.git?.dispose();
    for (const w of this.watchers) w.close();
    this.watchers = [];
    this.transcript.finish();
  }
  private say(text: string, tone: 'good' | 'crit' | 'label' = 'label') { this.note = { text, tone, until: this.now() + 5000 }; }

  /** Reads what the run wrote since the last look. Called by the timer and by file changes. */
  poll() {
    const run = this.disposed ? undefined : this.deps.run();
    if (!run) return;
    if (this.armed && (run.runId !== this.armed.run || !run.live)) this.disarm();
    this.run = run;
    const file = run.sessionFile && this.deps.sessionFile ? this.deps.sessionFile(run.sessionFile) : run.sessionFile;
    const replaced = this.tail?.file !== file;
    if (replaced) this.tail = file ? new SessionTail(file) : undefined;
    const { records, reset } = this.tail?.read() ?? { records: [], reset: false };
    if (reset || replaced) this.liveAt = undefined;
    this.transcript.apply(records.map(safeRecord), reset || replaced);
    const live = run.live ? readLive(this.deps.runDir(run)) : undefined;
    if (live?.at !== this.liveAt || (live && !this.live)) { this.liveAt = live?.at; this.live = live && safeLive(live); }
    this.transcript.applyLive(this.live, run.live);
    this.watch(run, file);
    this.deps.tui.requestRender();
  }
  private watch(run: RunView, file?: string) {
    const key = `${this.deps.runDir(run)}|${file ?? ''}`;
    if (key === this.watched) return;
    this.watched = key;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    const changed = () => { clearTimeout(this.debounce); this.debounce = setTimeout(() => this.poll(), WATCH_DEBOUNCE_MS); this.debounce.unref(); };
    for (const path of [this.deps.runDir(run), file]) {
      if (!path) continue;
      try { this.watchers.push(watch(path, { persistent: false }, changed)); } catch { /* the timer still polls */ }
    }
  }

  private scroll(by: number, rows: number) {
    this.fromBottom = Math.max(0, Math.min(Math.max(0, this.total - rows), this.fromBottom + by));
  }
  handleInput(data: string) {
    const rows = this.bodyRows(this.deps.tui.terminal.rows);
    const empty = !this.input?.getValue();
    if (!matchesKey(data, 'enter')) this.disarm();
    if (matchesKey(data, 'escape')) { if (empty) return this.deps.back(); this.input?.setValue(''); }
    else if (matchesKey(data, 'enter')) { if (this.input && !isKeyRelease(data)) this.enter(data); return; }
    else if (matchesKey(data, 'left') && !isKeyRepeat(data) && empty) { if (this.leftTwice.tap(this.now())) return this.deps.back(); }
    else if (this.deps.isExpandKey(data)) this.transcript.toggle();
    else if (matchesKey(data, 'up')) this.scroll(1, rows);
    else if (matchesKey(data, 'down')) this.scroll(-1, rows);
    else if (matchesKey(data, 'pageUp')) this.scroll(Math.max(1, rows - 1), rows);
    else if (matchesKey(data, 'pageDown')) this.scroll(-Math.max(1, rows - 1), rows);
    else if (matchesKey(data, 'home') && empty) this.scroll(this.total, rows);
    else if (matchesKey(data, 'end') || (data === ' ' && empty)) this.fromBottom = 0;
    else if (this.input) this.input.handleInput(data);
    else return;
    this.deps.tui.requestRender();
  }
  private disarm() { this.armed = undefined; clearTimeout(this.confirming); this.confirming = undefined; }
  /**
   * Enter sends the line. With nothing typed it would interrupt a running member, so the first one only asks and the
   * second, within a few seconds, does it. A held key (a repeat flag, or Enters too close together) cancels the ask
   * instead of answering it; the answer waits one repeat interval so the first repeat of a held key cannot slip through.
   */
  private enter(data: string) {
    const now = this.now(), run = this.run;
    const held = isKeyRepeat(data) || now - this.lastEnter < (this.deps.repeatMs ?? ENTER_REPEAT_MS);
    this.lastEnter = now;
    if (this.input?.getValue().trim() || !run?.live) { this.disarm(); void this.submit(); return; }
    if (held) return this.disarm();
    if (!this.armed || this.armed.run !== run.runId || this.armed.until < now) {
      this.disarm();
      this.armed = { run: run.runId, until: now + INTERRUPT_CONFIRM_MS };
      return;
    }
    const id = run.runId;
    clearTimeout(this.confirming);
    this.confirming = setTimeout(() => {
      this.confirming = undefined;
      const current = this.run;
      if (this.disposed || !this.armed || current?.runId !== id || !current.live || this.input?.getValue().trim()) return;
      this.disarm();
      void this.submit();
    }, this.deps.repeatMs ?? ENTER_REPEAT_MS);
    this.confirming.unref();
  }
  private async submit() {
    if (!this.input) return;
    const run = this.run, actions = this.deps.actions(), ctx = this.deps.context();
    if (!run || this.sending) return;
    if (!actions || !ctx) return this.say('This session does not lead members, so it cannot send to them.', 'crit');
    const text = this.input.getValue();
    this.disarm();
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

  private statusLine(run: RunView, width: number): { left: string; right: string } {
    const now = this.now();
    const s = this.transcript.summary;
    const end = run.live ? now : run.endedAt ?? now;
    const [symbol, tone] = run.live ? glyph.working : run.state === 'done' ? glyph.done : run.state === 'failed' ? glyph.failed : glyph.stopped;
    const state = oneLine(run.live ? [run.state, run.step, run.quiet && `quiet ${ago(now - run.quiet.since)}`].filter(Boolean).join(' · ') : run.state);
    const status = [state, s.model && oneLine(modelName(s.model)), s.context ? `ctx ${shortTokens(s.context)}` : '', s.cost ? money(s.cost) : '',
      run.startedAt ? elapsedText(Math.max(0, Math.round((end - run.startedAt) / 1000))) : ''].filter(Boolean).join(' · ');
    const budget = Math.max(0, width - 5);
    const right = paint([[` ${status} `, 'label']], Math.floor(budget * 0.42));
    const [role, label, branch] = runLabels(run, budget - right.used - 4);
    const left: Segment[] = [[' '], [symbol, tone], [' '], [role, 'title', true], [` ${label}`, 'label']];
    if (branch) left.push([`  ⎇ ${branch}`, 'label']);
    left.push([' ']);
    return { left: paint(left, budget - right.used).out, right: right.out };
  }
  private gitLines(rows: number): Segment[] {
    const git = this.deps.git?.snapshot;
    if (!git) return [];
    if ('note' in git) return [[`  git · ${git.note}`, 'dim']];
    const top: Segment = [`  git · ${git.branch} · ${git.changed} changed file${git.changed === 1 ? '' : 's'}`, 'label'];
    const commits: Segment[] = git.commits.map(line => [`    ${line}`, 'label']);
    if (rows < 30) return [top, ...commits.slice(0, 1)];
    const files: Segment[] = git.files.map(line => [`    ${line}`, 'warn']);
    if (git.changed > files.length) files.push([`    +${git.changed - files.length} more`, 'dim']);
    return [top, ...files, ...commits];
  }
  private chromeRows() { return CHROME - (this.input ? 0 : 1); }
  private metadata(): Segment[] {
    if (!this.run) return [];
    const lines: Segment[] = [[`  run · ${this.run.runId}`, 'dim']];
    const path = this.run.worktree?.path;
    if (path) {
      const home = homedir();
      const child = isAbsolute(path) ? relative(home, path) : '..';
      const underHome = child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
      const short = underHome ? child ? `~${sep}${child}` : '~' : path;
      const label = maskSecrets(boundedText(short, 8192)).replace(/[\r\n\t]/g, ' ');
      lines.push([`  worktree · ${label}`, 'dim']);
    }
    return lines;
  }
  private visibleSummary(rows: number) { return [...this.metadata(), ...this.gitLines(rows)].slice(0, Math.max(0, rows - this.chromeRows() - 1)); }
  private bodyRows(rows: number) { return Math.max(0, rows - this.chromeRows() - this.visibleSummary(rows).length); }
  render(width: number): string[] {
    const rows = this.deps.tui.terminal.rows;
    const summary = this.visibleSummary(rows);
    const view = Math.max(0, rows - this.chromeRows() - summary.length);
    const run = this.run;
    const all = this.transcript.render(width);
    // A reader who scrolled up keeps the lines they are looking at while new ones arrive below.
    if (this.fromBottom > 0 && all.length > this.total) this.fromBottom += all.length - this.total;
    this.total = all.length;
    this.fromBottom = Math.max(0, Math.min(this.fromBottom, Math.max(0, all.length - view)));
    const end = all.length - this.fromBottom;
    const body = all.slice(Math.max(0, end - view), end).map(line => {
      const text = truncateToWidth(line, width, '');
      return text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
    });
    while (body.length < view) body.unshift(' '.repeat(width));
    const status = run ? this.statusLine(run, width) : { left: '', right: '' };
    const hidden = this.fromBottom ? ` ${fg('warn', `↓ ${this.fromBottom} lines below · End`)} ` : '';
    const now = this.now();
    if (this.note && this.note.until < now) this.note = undefined;
    const hint: Segment[] = this.armed && this.armed.until >= now ? [['Press Enter again to interrupt this member; any other key cancels.', 'warn']]
      : this.note ? [[this.note.text, this.note.tone]]
      : [[!this.input ? 'read-only · ctrl+o expand · ↑↓ scroll · esc back'
        : run?.live ? 'enter send · empty enter twice interrupt · ctrl+o expand · ↑↓ scroll · esc back'
          : 'enter resume with a message · ctrl+o expand · ↑↓ scroll · esc back', 'dim']];
    const inputLine = this.input?.render(width)[0] ?? '';
    return [
      edge(width, ['╭', '╮'], status.left, status.right),
      ...summary.map(line => paint([line], width).out),
      ...body,
      edge(width, ['╰', '╯'], hidden),
      ...(this.input ? [inputLine + ' '.repeat(Math.max(0, width - visibleWidth(inputLine)))] : []),
      ` ${paint(hint, width - 1).out}`,
    ].slice(0, rows).map(line => `${BG}${line}${BG_OFF}`);
  }
  invalidate() {}
}
