// The conversation of one member, drawn the way the main conversation is: pi's own message and tool
// components do the drawing, so a read, an edit or a bash call looks as it does in the main session. Those
// components are internal to pi (index exports, no documented stability), so every piece is a pair: the pi
// component and a plain version that draws the same state as text. A piece falls back to the plain one for
// good when the pi component cannot be built or throws, so the view still opens after a pi update changes them.
// The drawn lines are kept per piece and per width and only recomputed when the piece or the width changes.
import type { TUI } from '@earendil-works/pi-tui';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { plainText } from './fence.ts';
import { fg, oneLine } from './frame.ts';
import { summarize, type LiveSnapshot, type SessionRecord, type Summary } from './runtime/index.ts';

export interface ToolResultState { content: { type: string; text?: string }[]; details?: unknown; isError: boolean }
export interface Piece { render(width: number): readonly string[] }
export interface AssistantPiece extends Piece { update(message: any, streaming: boolean): void; setHideThinking(hide: boolean): void }
export interface ToolPiece extends Piece {
  updateArgs(args: unknown): void; started(): void; argsDone(): void; result(result: ToolResultState, partial: boolean): void; setExpanded(expanded: boolean): void;
}
/** Where the pieces come from. */
export interface Kit { user(text: string): Piece; assistant(message: any, hide: boolean): AssistantPiece; tool(name: string, id: string, args: unknown): ToolPiece }

const lines = (text: string, width: number) => wrapTextWithAnsi(plainText(text), Math.max(1, width));
export const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n') : '';

// The plain versions: the same state, drawn as text with the panel's colors.
class PlainUser implements Piece {
  private readonly text: string;
  constructor(text: string) { this.text = text; }
  render(width: number) { return ['', ...lines(this.text, width - 2).map(l => `${fg('title', '▌')} ${l}`)]; }
}
class PlainAssistant implements AssistantPiece {
  private message: any = { content: [] };
  private hide = true;
  update(message: any) { this.message = message; }
  setHideThinking(hide: boolean) { this.hide = hide; }
  render(width: number) {
    const out: string[] = [];
    for (const part of this.message.content ?? []) {
      if (part?.type === 'text' && part.text?.trim()) out.push('', ...lines(part.text.trim(), width));
      else if (part?.type === 'thinking' && part.thinking?.trim()) out.push('', ...(this.hide ? [fg('dim', 'Thinking…')] : lines(part.thinking.trim(), width).map(l => fg('dim', l))));
    }
    if (this.message.stopReason === 'error' || this.message.stopReason === 'aborted') out.push(fg('crit', oneLine(this.message.errorMessage || this.message.stopReason)));
    return out;
  }
}
const PREVIEW_LINES = 8;
class PlainTool implements ToolPiece {
  private args: unknown; private expanded = false; private partial = false; private output?: ToolResultState;
  private readonly name: string;
  constructor(name: string, args: unknown) { this.name = oneLine(name); this.args = args; }
  updateArgs(args: unknown) { this.args = args; }
  started() {}
  argsDone() {}
  result(result: ToolResultState, partial: boolean) { this.output = result; this.partial = partial; }
  setExpanded(expanded: boolean) { this.expanded = expanded; }
  render(width: number) {
    const summary = oneLine(typeof this.args === 'string' ? this.args : JSON.stringify(this.args ?? {}));
    const state = !this.output ? ' …' : this.partial ? ' …' : '';
    const out = ['', `${fg(this.output?.isError ? 'crit' : 'ok', '⏺')} ${fg('name', this.name, true)} ${fg('label', summary)}${state}`.slice(0, 4000)];
    const body = textOf(this.output?.content).replace(/\s+$/, '');
    if (!body) return out;
    const all = lines(body, width - 2);
    const shown = this.expanded ? all : this.partial ? all.slice(-PREVIEW_LINES) : all.slice(0, PREVIEW_LINES);
    out.push(...shown.map(l => `  ${fg('label', l)}`));
    if (!this.expanded && all.length > PREVIEW_LINES) out.push(fg('dim', `  … ${all.length - PREVIEW_LINES} more lines (ctrl+o)`));
    return out;
  }
}

/** The pair: calls go to the plain piece (it keeps the state) and to the pi component while that works; render asks pi first. */
function dual<P extends Piece>(plain: P, make: () => P, dispose?: (piece: P) => void): P {
  let real: P | undefined;
  try { real = make(); } catch { real = undefined; }
  const discard = (piece: P) => {
    real = undefined;
    try { dispose?.(piece); } catch { /* keep the plain fallback even if cleanup fails */ }
  };
  return new Proxy(plain, {
    get(target, prop) {
      const own = (target as any)[prop];
      if (typeof own !== 'function') return own;
      return (...args: unknown[]) => {
        if (prop === 'render') {
          if (real) { try { return real.render(args[0] as number); } catch { discard(real); } }
          return own.apply(target, args);
        }
        const out = own.apply(target, args);
        if (real) { try { (real as any)[prop](...args); } catch { discard(real); } }
        return out;
      };
    },
  });
}

export const plainKit: Kit = {
  user: text => new PlainUser(text),
  assistant: (message, hide) => { const p = new PlainAssistant(); p.update(message); p.setHideThinking(hide); return p; },
  tool: (name, _id, args) => new PlainTool(name, args),
};

type PiModule = typeof import('@earendil-works/pi-coding-agent');
export type PiParts = Partial<PiModule> & Pick<PiModule, 'AssistantMessageComponent' | 'ToolExecutionComponent' | 'UserMessageComponent' | 'getMarkdownTheme'>;
/** The built-in tools by name. Their definitions carry the drawing of a call and its result, the same that pi's main screen uses. */
function toolDefinitions(mod: PiParts, cwd: string): Record<string, unknown> {
  const makers = { read: mod.createReadToolDefinition, bash: mod.createBashToolDefinition, edit: mod.createEditToolDefinition, write: mod.createWriteToolDefinition,
    find: mod.createFindToolDefinition, grep: mod.createGrepToolDefinition, ls: mod.createLsToolDefinition, powershell: mod.createPowerShellToolDefinition };
  const out: Record<string, unknown> = {};
  for (const [name, make] of Object.entries(makers)) { try { if (typeof make === 'function') out[name] = make(cwd); } catch { /* that tool is drawn as text */ } }
  return out;
}
/** Loads pi's components. Throws when pi does not offer them; the caller then uses `plainKit`. */
export async function loadPiParts(): Promise<PiParts> {
  const mod = await import('@earendil-works/pi-coding-agent');
  if (!mod.AssistantMessageComponent || !mod.ToolExecutionComponent || !mod.UserMessageComponent || !mod.getMarkdownTheme) throw new Error('pi does not export its message components');
  return mod as PiParts;
}
/** The kit made of pi's components; each piece still falls back to text if its component fails. */
export function piKit(mod: PiParts, ui: TUI, cwd: string): Kit {
  const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, getMarkdownTheme } = mod;
  const definitions = toolDefinitions(mod, cwd);
  const theme = () => getMarkdownTheme();
  const OUTPUT_PAD = 1;
  return {
    user: text => dual(plainKit.user(text), () => new UserMessageComponent(text, theme(), OUTPUT_PAD)),
    assistant: (message, hide) => dual(plainKit.assistant(message, hide) as AssistantPiece, () => {
      const c = new AssistantMessageComponent(message, hide, theme(), undefined, OUTPUT_PAD);
      return { render: w => c.render(w), update: (m, streaming) => c.updateContent(m, streaming), setHideThinking: h => c.setHideThinkingBlock(h) };
    }),
    // A final result lets pi stop its redraw timer before we fall back to the plain tool.
    tool: (name, id, args) => dual(plainKit.tool(name, id, args), () => {
      const c = new ToolExecutionComponent(name, id, args, { outputPad: OUTPUT_PAD }, definitions[name] as any, ui, cwd);
      return { render: w => c.render(w), updateArgs: a => c.updateArgs(a), started: () => c.markExecutionStarted(), argsDone: () => c.setArgsComplete(),
        result: (r, partial) => c.updateResult(r as any, partial), setExpanded: e => c.setExpanded(e) };
    }, piece => piece.result({ content: [], isError: false }, false)),
  };
}

/** A drawn piece with its lines kept for the width they were drawn at. */
class Block {
  private version = 0; private drawn = -1; private width = -1; private cached: readonly string[] = [];
  readonly piece: Piece;
  constructor(piece: Piece) { this.piece = piece; }
  touch() { this.version++; }
  lines(width: number) {
    if (width !== this.width || this.version !== this.drawn) { this.cached = this.piece.render(width); this.width = width; this.drawn = this.version; }
    return this.cached;
  }
}
const note = (text: string): Piece => ({ render: width => ['', fg('dim', text.length > width ? text.slice(0, width) : text)] });
const toolCalls = (message: any): any[] => (Array.isArray(message?.content) ? message.content : []).filter((p: any) => p?.type === 'toolCall' && typeof p.id === 'string');
/** How long a streaming message stays on screen after the snapshot stops carrying it, waiting for the session file to catch up. */
const STREAM_GRACE_MS = 3000;

/**
 * The conversation: finished messages from the session file, then the message being generated and the
 * tools running now from the live snapshot. A tool call is one piece from the moment it streams in until
 * its result arrives, whichever source shows it first.
 */
export class Transcript {
  private blocks: Block[] = [];
  // `open`: the tool is running now (from the live snapshot) and has no final result; `last` is its latest partial output.
  private tools = new Map<string, { block: Block; piece: ToolPiece; open: boolean; done: boolean; last?: ToolResultState }>();
  private liveAt = 0;
  private stream?: { ts: unknown; block: Block; piece: AssistantPiece; ids: string[]; seen: number };
  private lastDone = 0;
  private expanded = false;
  private version = 0; private flat: string[] = []; private flatWidth = -1; private flatVersion = -1;
  summary: Summary = { cost: 0, input: 0, output: 0, turns: 0, context: 0 };
  private readonly kit: Kit;
  private readonly now: () => number;
  constructor(kit: Kit, now: () => number = Date.now) { this.kit = kit; this.now = now; }

  private tool(call: { id: string; name: string; arguments?: unknown }) {
    let entry = this.tools.get(call.id);
    if (entry) { entry.piece.updateArgs(call.arguments); entry.block.touch(); return entry; }
    const piece = this.kit.tool(call.name, call.id, call.arguments ?? {});
    piece.setExpanded(this.expanded);
    entry = { block: new Block(piece), piece, open: false, done: false };
    this.tools.set(call.id, entry);
    return entry;
  }
  /** Adds the lines a session file grew by; `reset` starts over (the file was replaced or cut). */
  apply(records: readonly SessionRecord[], reset = false) {
    if (reset) { this.finish(); this.blocks = []; this.tools.clear(); this.stream = undefined; this.lastDone = 0; this.summary = { cost: 0, input: 0, output: 0, turns: 0, context: 0 }; }
    if (!records.length && !reset) return;
    summarize(records, this.summary);
    for (const r of records) {
      const m = r.message;
      if (r.type === 'compaction') { this.blocks.push(new Block(note('── earlier conversation was compacted ──'))); continue; }
      if (r.type !== 'message' || !m) continue;
      if (m.role === 'user') {
        const text = textOf(m.content);
        if (text.trim()) this.blocks.push(new Block(this.kit.user(text)));
      } else if (m.role === 'assistant') {
        const stream = this.stream && this.stream.ts === m.timestamp ? this.stream : undefined;
        let block: Block;
        if (stream) { stream.piece.setHideThinking(!this.expanded); stream.piece.update(m, false); block = stream.block; block.touch(); this.stream = undefined; }
        else { const piece = this.kit.assistant(m, !this.expanded); block = new Block(piece); }
        this.blocks.push(block);
        if (typeof m.timestamp === 'number') this.lastDone = Math.max(this.lastDone, m.timestamp);
        const failed = m.stopReason === 'error' || m.stopReason === 'aborted';
        for (const call of toolCalls(m)) {
          const entry = this.tool(call);
          entry.piece.argsDone();
          if (failed) entry.piece.result({ content: [{ type: 'text', text: m.errorMessage || (m.stopReason === 'aborted' ? 'Operation aborted' : 'Error') }], isError: true }, false);
          // A recorded call is not marked as started: its tool is not known to be running (the live snapshot says so), as in pi's main screen.
          entry.block.touch();
          this.blocks.push(entry.block);
        }
      } else if (m.role === 'toolResult') {
        const entry = this.tools.get(m.toolCallId);
        if (entry) { entry.piece.result({ content: m.content ?? [], details: m.details, isError: !!m.isError }, false); entry.open = false; entry.done = true; entry.block.touch(); }
      }
    }
    this.version++;
  }
  /** Shows the message and tool output being generated now; without a snapshot, drops a stale streaming message. */
  applyLive(live: LiveSnapshot | undefined, running: boolean) {
    const now = this.now();
    if (!running) { this.finish(); if (this.stream) { this.stream = undefined; this.version++; } return; }
    // The same snapshot as the last look has nothing new to draw; only the wait for the session file can run out.
    const fresh = !!live && live.at !== this.liveAt;
    if (live) this.liveAt = live.at;
    const message = fresh ? live?.message as any : undefined;
    let changed = false;
    if (!fresh) {
      if (this.stream && now - this.stream.seen > STREAM_GRACE_MS) { this.stream = undefined; this.version++; }
      return;
    }
    if (message && message.role === 'assistant' && !(typeof message.timestamp === 'number' && message.timestamp <= this.lastDone)) {
      if (!this.stream || this.stream.ts !== message.timestamp) {
        const piece = this.kit.assistant(message, !this.expanded);
        this.stream = { ts: message.timestamp, block: new Block(piece), piece, ids: [], seen: now };
      } else { this.stream.piece.update(message, true); this.stream.block.touch(); this.stream.seen = now; }
      this.stream.ids = toolCalls(message).map(call => { this.tool(call); return call.id as string; });
      changed = true;
    } else if (this.stream && now - this.stream.seen > STREAM_GRACE_MS) { this.stream = undefined; changed = true; }
    for (const [id, tool] of Object.entries(live?.tools ?? {})) {
      const entry = this.tools.get(id) ?? this.tool({ id, name: tool.name, arguments: tool.args });
      if (entry.done) continue;
      if (!entry.open) { entry.open = true; entry.piece.started(); }
      if (tool.text) { entry.last = { content: [{ type: 'text', text: tool.text }], isError: false }; entry.piece.result(entry.last, true); }
      entry.block.touch();
      changed = true;
    }
    if (changed) this.version++;
  }
  /**
   * Gives every tool still shown as running its final state. pi's bash drawing keeps a timer that redraws
   * the whole screen every second until its result is final, so a view that goes away (or a run that ended)
   * must not leave one running.
   */
  finish() {
    let changed = false;
    for (const entry of this.tools.values()) {
      if (!entry.open) continue;
      entry.open = false; entry.done = true;
      entry.piece.result(entry.last ?? { content: [], isError: false }, false);
      entry.block.touch();
      changed = true;
    }
    if (changed) this.version++;
  }
  /** `ctrl+o`: tool output and thinking open or closed together. */
  toggle() {
    this.expanded = !this.expanded;
    const hide = !this.expanded;
    for (const { block, piece } of this.tools.values()) { piece.setExpanded(this.expanded); block.touch(); }
    for (const block of [...this.blocks, ...(this.stream ? [this.stream.block] : [])]) {
      const piece = block.piece as Partial<AssistantPiece>;
      if (typeof piece.setHideThinking === 'function') { piece.setHideThinking(hide); block.touch(); }
    }
    this.version++;
  }
  /** All lines for `width`; the same width and content return the lines drawn before. */
  render(width: number): readonly string[] {
    if (width === this.flatWidth && this.version === this.flatVersion) return this.flat;
    const parts: Block[] = [...this.blocks];
    if (this.stream) parts.push(this.stream.block, ...this.stream.ids.flatMap(id => this.tools.get(id)?.block ?? []));
    this.flat = parts.flatMap(block => block.lines(width) as string[]);
    this.flatWidth = width; this.flatVersion = this.version;
    return this.flat;
  }
}
