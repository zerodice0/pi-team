// The viewer's overlay: the hub and the focus view share one full-screen overlay, so going from the list to a
// member and back does not redraw the main screen in between.
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Component, Focusable, TUI } from '@earendil-works/pi-tui';
import { getTeam } from './registry.ts';
import { memberActions, runFolder, teamRun, teamRunsReader } from './runtime/index.ts';
import { FocusView } from './viewer-focus.ts';
import { HubView, viewerSessionFile } from './viewer-hub.ts';
import { WorktreeGit } from './viewer-git.ts';
import { loadPiParts, piKit, plainKit, type Kit, type PiParts } from './viewer-render.ts';

const HUB_REFRESH_MS = 1000;
const EXPAND_KEY = 'app.tools.expand';
const teamRepo = (team: string) => { try { return getTeam(team)?.repo; } catch { return undefined; } };

let opened = false;
export const viewerOpened = () => opened;

export async function showViewer(ctx: ExtensionContext, team: string, current: () => ExtensionContext, options?: { runId?: string; readOnly?: boolean }) {
  if (opened) return;
  opened = true;
  try {
    let parts: PiParts | undefined;
    try { parts = await loadPiParts(); } catch { parts = undefined; }
    // A screen that covers the conversation has no use for the working indicator drawn behind it.
    ctx.ui.setWorkingVisible(false);
    try {
      await ctx.ui.custom<void>((tui, _theme, keys, done) => {
        const readOnly = options?.readOnly;
        const actions = readOnly ? () => undefined : memberActions;
        const context = readOnly ? () => undefined : current;
        const sessionFile = (file: string) => viewerSessionFile(team, file);
        const kit = (cwd: string): Kit => { try { return parts ? piKit(parts, tui as TUI, cwd) : plainKit; } catch { return plainKit; } };
        let focus: FocusView | undefined;
        let focused = false;
        const openRun = (runId: string) => {
          focus?.dispose();
          const first = teamRun(team, runId);
          focus = new FocusView({
            tui, kit: kit(first?.cwd ?? ctx.cwd),
            run: () => teamRun(team, runId), runDir: run => runFolder(team, run.runId),
            actions, context, sessionFile, readOnly, git: first?.worktree && new WorktreeGit(first.worktree, teamRepo(team)),
            isExpandKey: data => keys.matches(data, EXPAND_KEY as never),
            back: () => { focus?.dispose(); focus = undefined; hub.refresh(); tui.requestRender(); },
            follow: openRun,
          });
          focus.focused = focused;
          tui.requestRender();
        };
        const hub = new HubView({ runs: teamRunsReader(team), actions, sessionFile, readOnly, open: run => openRun(run.runId), close: () => done(), render: () => tui.requestRender(), title: team });
        if (options?.runId) openRun(options.runId);
        const timer = setInterval(() => { if (!focus) { hub.refresh(); tui.requestRender(); } }, HUB_REFRESH_MS);
        timer.unref();
        const view: Component & Focusable & { dispose(): void } = {
          get focused() { return focused; },
          set focused(value: boolean) { focused = value; if (focus) focus.focused = value; },
          render: width => focus ? focus.render(width) : hub.render(width, tui.terminal.rows),
          handleInput: data => { if (focus) focus.handleInput(data); else hub.handleInput(data); },
          invalidate() {},
          dispose() { clearInterval(timer); focus?.dispose(); },
        };
        return view;
      }, { overlay: true, overlayOptions: { anchor: 'top-left', width: '100%', maxHeight: '100%', margin: 0 } });
    } finally { ctx.ui.setWorkingVisible(true); }
  } finally { opened = false; }
}
