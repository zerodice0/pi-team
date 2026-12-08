import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// A synthetic model for the RPC check: it answers "call <tool> <json arguments>" with that tool call,
// and ends the turn once a tool result came back. No network and no cost.
export default function fixture(pi: ExtensionAPI) {
  pi.registerProvider('repo-tools-fixture', {
    baseUrl: 'https://example.invalid', apiKey: 'synthetic', api: 'repo-tools-fixture-api',
    models: [{ id: 'mock', name: 'Repo tools fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const text = last?.role === 'user' ? (typeof last.content === 'string' ? last.content : last.content.map(part => ('text' in part ? part.text : '')).join('')) : '';
      const call = /^call (\w+) (\{.*\})$/s.exec(text.trim());
      const content = call
        ? [{ type: 'toolCall' as const, id: 'call-1', name: call[1], arguments: JSON.parse(call[2]) }]
        : [{ type: 'text' as const, text: 'Synthetic done.' }];
      const message: AssistantMessage = { role: 'assistant', api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), content,
        stopReason: call ? 'toolUse' : 'stop', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message }); stream.end(); });
      return stream;
    },
  });
}
