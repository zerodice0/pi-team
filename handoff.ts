import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

export const HANDOFF_STATUS = 'pi-team:handoff:status:v1';
const CLAIM = 'pi-handoff:lead:claim:v1';
export type HandoffAction = 'check' | 'freeze' | 'release';
export type HandoffStatus = { kind: 'ordinary' | 'lead' | 'main'; clear: boolean; noRun: boolean; switchReady?: boolean; teamId?: string; preset?: string; leadModel?: { model: string; level: string } };

export function handoffClaimed(pi: ExtensionAPI, ctx: ExtensionContext) {
  const claim = { version: 1, sessionId: ctx.sessionManager.getSessionId(), claimed: false };
  pi.events.emit(CLAIM, claim);
  return claim.claimed === true;
}

export function registerHandoffStatus(pi: ExtensionAPI, status: (ctx: ExtensionContext, action: HandoffAction) => HandoffStatus | undefined) {
  let context: ExtensionContext | undefined;
  pi.on('session_start', (_event, ctx) => { context = ctx; });
  const dispose = pi.events.on(HANDOFF_STATUS, value => {
    const request = value as { version?: number; sessionId?: string; action?: HandoffAction; status?: HandoffStatus } | undefined;
    if (!context || request?.version !== 1 || request.sessionId !== context.sessionManager.getSessionId()) return;
    const action = request.action ?? 'check';
    if (action !== 'check' && action !== 'freeze' && action !== 'release') return;
    try { request.status = status(context, action); } catch { request.status = undefined; }
  });
  pi.on('session_shutdown', () => { context = undefined; dispose(); });
}
