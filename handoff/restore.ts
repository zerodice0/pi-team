import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type ThinkingLevel = ReturnType<ExtensionAPI['getThinkingLevel']>;

// Pi builds a replacement session on its default model and thinking level, runs the handoff setup callback, and only then
// starts the new session's extensions (session_start), which may begin replying at once (mail, decisions). The old extension
// instance cannot change the new session's model, so the setup callback leaves the wanted selection here, keyed by the new
// session id, and the new instance applies it in its first session_start handler, before any reply can start.
const PLANNED = Symbol.for('pi-team.handoff-selection');
type Plan = { provider: string; modelId: string; thinking?: string; problem?: string; applied: boolean };
const plans = (): Map<string, Plan> => ((globalThis as { [PLANNED]?: Map<string, Plan> })[PLANNED] ??= new Map<string, Plan>());

export function planSelection(sessionId: string, provider: string, modelId: string, thinking?: string) {
  plans().set(sessionId, { provider, modelId, thinking, applied: false });
}

/** Reads and forgets what happened to a planned selection: a reason when it did not hold, nothing when it did. */
export function takeSelectionProblem(sessionId: string) {
  const plan = plans().get(sessionId);
  plans().delete(sessionId);
  return plan?.applied ? plan.problem : (plan?.problem ?? 'the new session did not apply it');
}

/** Register this before every other session_start handler of the extension. */
export function registerSelectionRestore(pi: ExtensionAPI) {
  pi.on('session_start', async (event, ctx) => {
    if (event.reason !== 'new') return;
    const plan = plans().get(ctx.sessionManager.getSessionId());
    if (!plan) return;
    try {
      if (ctx.model?.provider !== plan.provider || ctx.model?.id !== plan.modelId) {
        const model = ctx.modelRegistry.find(plan.provider, plan.modelId);
        if (!model) plan.problem = `model ${plan.provider}/${plan.modelId} is not available`;
        else if (!await pi.setModel(model)) plan.problem = `no credentials for ${plan.provider}/${plan.modelId}`;
      }
      // After the model: pi clamps the level to what the model supports.
      if (!plan.problem && plan.thinking && pi.getThinkingLevel() !== plan.thinking) pi.setThinkingLevel(plan.thinking as ThinkingLevel);
    } catch (error) { plan.problem = String(error); }
    plan.applied = true;
  });
}
