import { VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  getCacheWarmingDelayMs, getCacheWarmingRequestOptions, getPromptCacheTtlMs, PI_ATTRIBUTION,
  type Model, type Usage,
} from '@earendil-works/pi-ai';
import { IDLE_LIMIT, planIdle } from './policy.ts';

type AnthropicModel = Model<'anthropic-messages'>;
type Body = Record<string, unknown> & { model: string; messages: unknown[]; stream: true; max_tokens: number };
type Retention = 'long' | 'short';
type Capture = { body: Body; model: AnthropicModel; retention: Retention; cacheAt: number };
type Active = Capture & {
  ctx: ExtensionContext;
  ttl: number;
  delay: number;
  idleUntil: number;
  sessionId: string;
  leaf: string | null;
  signal: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};

function isDirectAnthropic(model: ExtensionContext['model']): model is AnthropicModel {
  if (model?.provider !== 'anthropic' || model.api !== 'anthropic-messages') return false;
  try { return new URL(model.baseUrl).origin === 'https://api.anthropic.com'; }
  catch { return false; }
}

const isObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);

// Check the retention of the serialized breakpoints, not the current environment preference.
function inferRetention(body: Body): Retention | undefined {
  const tiers = new Set<string>();
  for (const group of [body, body.system, body.tools, ...body.messages]) {
    const blocks = Array.isArray(group) ? group : [group];
    for (const block of blocks.flatMap(b => isObject(b) && Array.isArray(b.content) ? [b, ...b.content] : [b])) {
      if (!isObject(block) || !('cache_control' in block)) continue;
      const cc = block.cache_control;
      if (!isObject(cc) || cc.type !== 'ephemeral') return;
      if (cc.ttl === '1h') tiers.add('long');
      else if (cc.ttl === undefined || cc.ttl === '5m') tiers.add('short');
      else return;
    }
  }
  return tiers.size === 1 ? (tiers.has('long') ? 'long' : 'short') : undefined;
}

function bodyIsReplayable(body: unknown, model: AnthropicModel): body is Body {
  if (!isObject(body) || body.model !== model.id || body.stream !== true || !Array.isArray(body.messages) ||
      body.messages.length === 0 || 'thread' in body || !Number.isInteger(body.max_tokens) ||
      (body.max_tokens as number) < 1) return false;
  // Changing max_tokens is invalid with a non-adaptive thinking budget. A forced tool also
  // cannot be fulfilled with a one-token cap. This prototype deliberately skips both.
  if (body.thinking !== undefined && (!isObject(body.thinking) || !['disabled', 'adaptive'].includes(String(body.thinking.type)))) return false;
  if (body.tool_choice !== undefined && (!isObject(body.tool_choice) || body.tool_choice.type !== 'auto')) return false;
  return true;
}

export function registerWarmer(pi: ExtensionAPI, options: {
  enabled: (ctx: ExtensionContext) => boolean;
  noRun: (ctx: ExtensionContext) => boolean;
  refreshWork?: (ctx: ExtensionContext) => Promise<void>;
  editorClear: (ctx: ExtensionContext) => boolean;
  activity: () => number | undefined;
  handoff: (ctx: ExtensionContext, validUntil: number) => void;
}, policy: { retention: Retention; delay?: number } = { retention: 'long' }) {
  // Older pi releases cannot record provider usage from extension-initiated requests.
  const appendUsage = (pi as ExtensionAPI & { appendUsage?: (entry: {
    kind: string; provider: string; model: string; usage: Usage; note: string;
  }) => void }).appendUsage;
  let capture: Capture | undefined;
  let active: Active | undefined;
  let stoppedAt: number | undefined;
  let replaying = false;
  let closed = false;

  function cancel() {
    capture = undefined;
    const prior = active;
    active = undefined;
    if (!prior) return;
    clearTimeout(prior.timer);
    prior.signal.abort();
  }
  function current(run: Active) {
    return active === run && options.enabled(run.ctx) && options.noRun(run.ctx) &&
      run.ctx.isIdle() && !run.ctx.signal && !run.ctx.hasPendingMessages() &&
      isDirectAnthropic(run.ctx.model) && run.ctx.model.id === run.model.id &&
      run.ctx.sessionManager.getSessionId() === run.sessionId && run.ctx.sessionManager.getLeafId() === run.leaf;
  }
  function notify(ctx: ExtensionContext, text: string, severity: 'info' | 'warning') {
    try { ctx.ui.notify(text, severity); } catch { /* Session already closed. */ }
  }
  function schedule(run: Active) {
    const plan = planIdle(run.cacheAt, run.idleUntil, run.ttl, run.delay);
    run.timer = setTimeout(() => void wake(run, plan), Math.min(2_147_483_647, Math.max(0, plan.due - Date.now())));
    run.timer.unref?.();
  }
  async function wake(run: Active, plan: ReturnType<typeof planIdle>) {
    try {
      if (options.refreshWork) await options.refreshWork(run.ctx);
      if (!current(run)) {
        if (active === run) cancel();
        return;
      }
      const now = Date.now();
      if (now < plan.due) return schedule(run);
      if (now > plan.latest) {
        stopWarming();
        notify(run.ctx, 'Idle cache warming stopped: timer missed the pre-expiry window.', 'warning');
        return;
      }
      if (plan.action === 'handoff') {
        stopWarming();
        options.handoff(run.ctx, plan.latest);
        return;
      }
      if (!options.editorClear(run.ctx)) {
        // Give an in-progress draft or prompt a chance to clear without extending the cache deadline.
        if (now < plan.latest) {
          run.timer = setTimeout(() => void wake(run, plan), Math.min(5_000, plan.latest - now));
          run.timer.unref?.();
        } else stopWarming();
        return;
      }
      const sentAt = Date.now();
      replaying = true;
      const reply = await run.ctx.modelRegistry.streamSimple(run.model, { messages: [] }, getCacheWarmingRequestOptions({
        cacheRetention: run.retention,
        sessionId: run.sessionId,
        timeoutMs: Math.max(1, Math.min(run.cacheAt + run.ttl, run.idleUntil) - sentAt),
        identity: { userAgent: 'detailed', version: VERSION, attribution: PI_ATTRIBUTION },
        onPayload: () => ({ ...structuredClone(run.body), max_tokens: 1 }),
      }, run.signal.signal)).result();
      if (reply.usage.totalTokens > 0 && !closed && run.ctx.sessionManager.getSessionId() === run.sessionId) {
        const beforeUsage = run.ctx.sessionManager.getLeafId();
        appendUsage?.call(pi, { kind: 'cache_warm_ext', provider: reply.provider, model: reply.responseModel ?? reply.model, usage: reply.usage,
          note: `${run.retention} Anthropic replay` });
        if (beforeUsage === run.leaf) run.leaf = run.ctx.sessionManager.getLeafId();
      }
      if (active !== run) return;
      if (!current(run) || (reply.stopReason !== 'stop' && reply.stopReason !== 'length') ||
          !(reply.usage.cacheRead > 0) || reply.usage.cacheWrite !== 0) {
        stopWarming();
        notify(run.ctx, 'Idle cache warming stopped: replay failed or was not a pure cache hit.', 'warning');
        return;
      }
      run.cacheAt = sentAt;
      schedule(run);
    } catch {
      if (active !== run) return;
      stopWarming();
      notify(run.ctx, 'Idle cache warming stopped: replay or accounting failed.', 'warning');
    } finally { replaying = false; }
  }
  function stopWarming() {
    stoppedAt = options.activity();
    cancel();
  }

  pi.on('input', cancel);
  pi.on('before_agent_start', cancel);
  pi.on('agent_start', cancel);
  pi.on('turn_start', cancel);
  pi.on('model_select', stopWarming);
  pi.on('thinking_level_select', stopWarming);
  // Drop the old payload, but allow the next model turn to establish a new prefix.
  pi.on('session_before_compact', cancel);
  pi.on('session_compact', cancel);
  pi.on('session_tree', stopWarming);
  pi.on('session_before_switch', cancel);
  pi.on('session_before_fork', cancel);
  pi.on('session_shutdown', () => { closed = true; cancel(); });
  // Leave pi's short-tier warmer untouched. Only claim a verified long-tier replay.
  pi.on('cache_warming_decision', (_event, ctx) => options.enabled(ctx) && active ? { action: 'stop' } : undefined);
  pi.on('before_provider_request', (event, ctx) => {
    capture = undefined;
    if (!appendUsage || !options.enabled(ctx) || ctx.isIdle() || !isDirectAnthropic(ctx.model) || !bodyIsReplayable(event.payload, ctx.model)) return;
    const retention = inferRetention(event.payload);
    if (retention === policy.retention) capture = { model: ctx.model, body: structuredClone(event.payload), retention, cacheAt: Date.now() };
  });
  pi.on('agent_settled', async (event, ctx) => {
    const last = capture;
    cancel();
    if (!last || event.aborted || !options.enabled(ctx)) return;
    const leaf = ctx.sessionManager.getLeafId();
    if (options.refreshWork) await options.refreshWork(ctx);
    if (closed || leaf !== ctx.sessionManager.getLeafId() || !options.enabled(ctx) || !options.noRun(ctx) || !ctx.isIdle() || ctx.signal || ctx.hasPendingMessages() ||
        !isDirectAnthropic(ctx.model) || ctx.model.id !== last.model.id) return;
    const branch = ctx.sessionManager.getBranch();
    const final = branch.findLast(entry => entry.type === 'message' && entry.message.role === 'assistant');
    if (final?.type !== 'message' || final.message.role !== 'assistant') return;
    const msg = final.message;
    if (msg.provider !== last.model.provider || msg.model !== last.model.id ||
        (msg.responseModel !== undefined && msg.responseModel !== last.model.id) ||
        (msg.stopReason !== 'stop' && msg.stopReason !== 'length') || msg.usage.cacheRead + msg.usage.cacheWrite === 0) return;
    const ttl = getPromptCacheTtlMs(last.model, { cacheRetention: last.retention });
    const delay = ttl === undefined ? undefined : (policy.delay ?? getCacheWarmingDelayMs(ttl));
    const now = Date.now();
    const activity = options.activity();
    if (activity === undefined || activity === stoppedAt) return;
    const idleUntil = activity + IDLE_LIMIT;
    if (ttl === undefined || delay === undefined || now >= last.cacheAt + ttl || now >= idleUntil || !Number.isSafeInteger(idleUntil)) return;
    active = { ...last, ctx, ttl, delay, idleUntil,
      sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), signal: new AbortController() };
    schedule(active);
  });
  return { cancel, typing: () => { if (replaying) stopWarming(); } };
}
