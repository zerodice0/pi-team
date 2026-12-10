// The member viewer: one screen over the conversation with a list of this session's members (the hub) and
// each member's conversation (the focus view). It opens with the left arrow twice on an empty prompt, as in
// omp, or with alt+a. This file stays small, because every session loads it; the screens are loaded when
// first opened.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, isKeyRepeat, matchesKey, type TUI } from '@earendil-works/pi-tui';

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
const PROBE = 'pi-team-viewer-probe';
export interface ViewerOptions {
  /** The team this session leads or, in main mode, owns; undefined when it has none. */
  team(): string | undefined;
}
export function memberViewer(pi: ExtensionAPI, options: ViewerOptions) {
  let open = false;
  let screen: typeof import('./viewer-screen.ts') | undefined;
  const isOpen = () => open || screen?.viewerOpened();
  let context: ExtensionContext | undefined;
  const taps = new LeftTwice();
  const show = async (ctx: ExtensionContext) => {
    if (isOpen() || !ctx.hasUI) return;
    open = true;
    try {
      screen ??= await import('./viewer-screen.ts');
      if (screen.viewerOpened()) return;
      const team = options.team();
      if (!team) { ctx.ui.notify('pi-team: this session has no team members to show.', 'info'); return; }
      await screen.showViewer(ctx, team, () => context ?? ctx);
    }
    catch (e) { ctx.ui.notify(`pi-team: cannot open the member viewer: ${e instanceof Error ? e.message : String(e)}`, 'warning'); }
    finally { open = false; }
  };
  let off: (() => void) | undefined;
  // The screen's TUI, which no other public call hands out: a widget with no lines draws nothing and receives it.
  let tui: (TUI & { getFocusedComponent?(): unknown }) | undefined;
  // Input goes to the prompt when the focused component is the editor (pi 1.8 and later report the focus). Another
  // selector or overlay has the focus otherwise, and a left arrow pressed there is not meant for the viewer.
  const promptFocused = () => {
    const focused = tui?.getFocusedComponent?.();
    return !focused || typeof (focused as { getText?: unknown }).getText === 'function';
  };
  pi.on('session_start', (_e, ctx) => {
    context = ctx;
    off?.(); off = undefined; tui = undefined;
    if (!ctx.hasUI) return;
    ctx.ui.setWidget(PROBE, t => { tui = t; return { render: () => [], invalidate() {} }; }, { placement: 'belowEditor' });
    off = ctx.ui.onTerminalInput(data => {
      // A terminal with the kitty keyboard protocol also reports the release and the repeat of a key; only the press counts.
      if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;
      if (isOpen() || !matchesKey(data, 'left')) return undefined;
      if (ctx.ui.getEditorText() !== '' || !options.team() || !promptFocused()) { taps.reset(); return undefined; }
      if (!taps.tap(Date.now())) return undefined;
      void show(ctx);
      return { consume: true };
    });
  });
  pi.on('session_shutdown', () => { off?.(); off = undefined; tui = undefined; });
  pi.registerShortcut(VIEWER_KEY, { description: 'Show this session\'s team members', handler: ctx => { context = ctx; void show(ctx); } });
}
