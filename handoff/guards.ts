import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { HANDOFF_STATUS, type HandoffAction, type HandoffStatus } from '../handoff.ts';

export const LEAD_EVENT = 'pi-handoff:lead:claim:v1';
export type TeamStatus = HandoffStatus;
export type LeadClaim = { version: 1; sessionId: string; claimed?: boolean };

export function registerGuards(pi: ExtensionAPI) {
  let prompts = 0;
  pi.on('ui_prompt_start', () => { prompts++; });
  pi.on('ui_prompt_end', () => { prompts = Math.max(0, prompts - 1); });
  const team = (ctx: ExtensionContext, action: HandoffAction = 'check'): TeamStatus | undefined => {
    const probe: { version: 1; sessionId: string; action: HandoffAction; status?: TeamStatus } = {
      version: 1, sessionId: ctx.sessionManager.getSessionId(), action,
    };
    pi.events.emit(HANDOFF_STATUS, probe);
    const value = probe.status;
    if (!value || !['ordinary', 'lead', 'main'].includes(value.kind) || typeof value.clear !== 'boolean' ||
      (process.env.PI_TEAM_ROLE === 'lead' && value.kind !== 'lead')) return;
    return value;
  };
  const editorClear = (ctx: ExtensionContext) => prompts === 0 && (ctx.mode !== 'tui' || ctx.ui.getEditorText() === '');
  const potential = (ctx: ExtensionContext, mainSwitch = false): TeamStatus | undefined => {
    try {
      if ((ctx.mode !== 'rpc' && ctx.mode !== 'tui') || ctx.hasPendingMessages() || !editorClear(ctx)) return;
      const status = team(ctx);
      if (!status?.clear || (status.kind === 'main' && (!mainSwitch || status.switchReady !== true))) return;
      return status;
    } catch { return undefined; }
  };
  const clear = (ctx: ExtensionContext, mainSwitch = false) =>
    ctx.isIdle() && !ctx.signal ? potential(ctx, mainSwitch) : undefined;
  const noRun = (ctx: ExtensionContext) => {
    try { return team(ctx)?.noRun === true; } catch { return false; }
  };
  return { team, potential, clear, noRun, editorClear };
}
