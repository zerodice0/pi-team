import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export default function fixture(pi: ExtensionAPI) {
  const scenario = process.env.HANDOFF_RPC_CASE;
  const trace = (message: string) => process.stderr.write(`fixture: ${message}\n`);
  let toolRan = false;
  let users = 0;
  let lesson = false;
  if (scenario === 'autolearn') pi.events.on('compaction:gate', raw => {
    const gate = raw as { source: string; phase: string; defer: boolean };
    if (lesson || gate.source !== 'handoff' || gate.phase !== 'settled') return;
    lesson = true;
    gate.defer = true;
    pi.sendMessage({ customType: 'fixture-lesson', content: 'Synthetic lesson', display: false }, { triggerTurn: true });
  });
  if (scenario === 'duplicate') pi.registerCommand('handoff', { async handler() {} });
  if (scenario === 'main') pi.on('session_start', () => { pi.appendEntry('pi-team-main', { preset: 'claude' }); });
  pi.events.on('pi-subagents:runtime-agent-register:v1', raw => {
    (raw as { result?: unknown }).result = { ok: true, registration: { dispose() {} } };
  });
  pi.on('before_agent_start', (e, ctx) => {
    if (e.messageType !== 'user') return;
    if (++users !== 2) return;
    if (scenario === 'running') pi.events.emit('subagent:async-started', { id: 'fixture-run', sessionId: ctx.sessionManager.getSessionId() });
    if (scenario === 'supervisor') pi.sendMessage({ customType: 'subagent_supervisor_request', content: 'Synthetic question', display: false, details: { requestId: 'fixture-question' } });
    if (scenario === 'notice') pi.events.emit('subagent:async-complete', { runId: 'fixture-run', sessionId: ctx.sessionManager.getSessionId() });
  });
  pi.on('session_before_switch', () => {
    trace('before_switch');
    if (scenario === 'veto') return { cancel: true };
  });
  pi.on('turn_end', (e, ctx) => { if (e.toolResults.length) trace(`tool_turn idle=${ctx.isIdle()}`); });
  pi.registerTool({ name: 'handoff_fixture', label: 'Fixture', description: 'A synthetic tool.', parameters: Type.Object({}), async execute() {
    toolRan = true;
    return { content: [{ type: 'text', text: 'Synthetic result' + (scenario === 'fallback' ? ' result'.repeat(2_000) : '') }], details: {} };
  } });
  pi.registerProvider('handoff-fixture', {
    baseUrl: 'https://example.invalid', apiKey: 'synthetic', api: 'handoff-fixture-api',
    models: [{ id: 'mock', name: 'Handoff fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const prompt = JSON.stringify(context.messages.at(-1));
      const doc = prompt.includes('Write a Markdown handoff record');
      const tool = !toolRan && prompt.includes('use-fixture-tool');
      if (doc) trace('document');
      const content = tool ? [{ type: 'toolCall' as const, id: 'fixture-tool', name: 'handoff_fixture', arguments: {} }] : [{
        type: 'text' as const,
        text: doc ? ['Goal and user constraints', 'User decisions', 'State and verification', 'Open items and next step', 'Finished subagent runs', 'Worktrees, branches, files and artifacts']
          .map(h => `## ${h}\n\nSynthetic blue-sparrow.`).join('\n\n') : 'Synthetic blue-sparrow.',
      }];
      const input = 10_000;
      const message: AssistantMessage = { role: 'assistant', api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), content,
        stopReason: tool ? 'toolUse' : 'stop', usage: { input, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: input + 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message }); stream.end(); });
      return stream;
    },
  });
}
