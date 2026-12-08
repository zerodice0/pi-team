// The member viewer: one screen over the conversation with a list of this session's members (the hub) and
// each member's conversation (the focus view). It opens with the left arrow twice on an empty prompt, as in
// omp, or with alt+a. This file stays small, because every session loads it; the screens are loaded when
// first opened.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey } from '@earendil-works/pi-tui';

/** The two taps of the left arrow that open the viewer: the second 40 to 500 ms after the first. Closer than 40 ms is the burst of arrow keys a mouse click makes in some terminals. */
export const TAP_MIN_MS = 40;
export const TAP_MAX_MS = 500;
export class LeftTwice {
  private last = 0;
  /** True on the second tap. A tap that comes too soon is ignored; one that comes too late starts over. */
  tap(now: number) {
    const gap = now - this.last;
    if (this.last && gap < TAP_MIN_MS) return false;
    if (this.last && gap <= TAP_MAX_MS) { this.last = 0; return true; }
    this.last = now;
    return false;
  }
  reset() { this.last = 0; }
}

export const VIEWER_KEY = 'alt+a';
export interface ViewerOptions {
  /** The team this session leads or, in main mode, owns; undefined when it has none. */
  team(): string | undefined;
}
export function memberViewer(pi: ExtensionAPI, options: ViewerOptions) {
  let open = false;
  let context: ExtensionContext | undefined;
  const taps = new LeftTwice();
  const show = async (ctx: ExtensionContext) => {
    if (open || !ctx.hasUI) return;
    const team = options.team();
    if (!team) { ctx.ui.notify('pi-team: this session has no team members to show.', 'info'); return; }
    open = true;
    try { await (await import('./viewer-screen.ts')).showViewer(ctx, team, () => context ?? ctx); }
    catch (e) { ctx.ui.notify(`pi-team: cannot open the member viewer: ${e instanceof Error ? e.message : String(e)}`, 'warning'); }
    finally { open = false; }
  };
  let off: (() => void) | undefined;
  pi.on('session_start', (_e, ctx) => {
    context = ctx;
    off?.(); off = undefined;
    if (!ctx.hasUI) return;
    off = ctx.ui.onTerminalInput(data => {
      if (open || !matchesKey(data, 'left')) return undefined;
      if (ctx.ui.getEditorText() !== '' || !options.team()) { taps.reset(); return undefined; }
      if (!taps.tap(Date.now())) return undefined;
      void show(ctx);
      return { consume: true };
    });
  });
  pi.on('session_shutdown', () => { off?.(); off = undefined; });
  pi.registerShortcut(VIEWER_KEY, { description: 'Show this session\'s team members', handler: ctx => { context = ctx; void show(ctx); } });
}
