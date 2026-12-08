// The member side of the live view: what the member is generating this moment, the assistant message
// still streaming and the partial output of tools still running, is kept in one small file of the run
// folder (live.json) that a viewer reads. Finished messages are in the session file, so this file is
// overwritten, never appended to: it holds at most one message and a few tool tails, and it is emptied
// as each of them ends. Writes are at most one per throttle interval.
import { join } from 'node:path';
import { writeJson } from '../../registry.ts';
import { LIVE_FILE } from '../config.ts';

/** A text or thinking part longer than this keeps its last characters; the file stays a few hundred KB at most. */
export const LIVE_TEXT_MAX = 48_000;
/** A running tool's partial output keeps this many last characters. */
export const LIVE_TOOL_MAX = 16_000;
/** A string argument of a streaming tool call (the content of a write, say) keeps this many last characters. */
const LIVE_ARG_MAX = 8_000;
export const LIVE_THROTTLE_MS = 150;

export interface LiveTool { name: string; args: unknown; text: string; startedAt: number; truncated?: boolean }
export interface LiveSnapshot {
  v: 1; at: number;
  /** The assistant message so far, as pi hands it out, with long parts shortened. */
  message?: Record<string, unknown>;
  tools: Record<string, LiveTool>;
}
const tail = (text: string, max: number) => text.length > max ? `…${text.slice(text.length - max + 1)}` : text;

/** The arguments of a tool call with long string values cut to their last characters. */
export const liveArgs = (args: unknown) => args && typeof args === 'object' && !Array.isArray(args)
  ? Object.fromEntries(Object.entries(args as object).map(([key, value]) => [key, typeof value === 'string' ? tail(value, LIVE_ARG_MAX) : value])) : args;

/** The message without what a viewer never draws (signatures, raw partial JSON) and with long parts cut. */
export function liveMessage(message: Record<string, any>) {
  const content = Array.isArray(message.content) ? message.content.map((part: any) => {
    if (part?.type === 'text') return { type: 'text', text: tail(String(part.text ?? ''), LIVE_TEXT_MAX) };
    if (part?.type === 'thinking') return { type: 'thinking', thinking: tail(String(part.thinking ?? ''), LIVE_TEXT_MAX) };
    if (part?.type === 'toolCall') {
      return { type: 'toolCall', id: part.id, name: part.name, arguments: liveArgs(part.arguments) };
    }
    return { type: String(part?.type ?? 'unknown') };
  }) : [];
  const { role, api, provider, model, stopReason, timestamp } = message;
  return { role, api, provider, model, stopReason, timestamp, content, usage: message.usage };
}
const partialText = (result: any) => (Array.isArray(result?.content) ? result.content : [])
  .filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\n');

export function liveSnapshot(dir: string, options: { throttleMs?: number; now?: () => number } = {}) {
  const path = join(dir, LIVE_FILE);
  const throttleMs = options.throttleMs ?? LIVE_THROTTLE_MS;
  const now = options.now ?? Date.now;
  // Kept as pi hands it out and converted when a write happens, so a burst of token updates costs one conversion.
  let message: Record<string, any> | undefined;
  const tools = new Map<string, LiveTool>();
  let lastWrite = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  const write = () => {
    clearTimeout(timer); timer = undefined;
    lastWrite = now();
    try { writeJson(path, { v: 1, at: lastWrite, ...(message ? { message: liveMessage(message) } : {}), tools: Object.fromEntries(tools) } satisfies LiveSnapshot, false); }
    catch { /* the viewer is a convenience; a write that fails never disturbs the run */ }
  };
  const later = () => {
    if (timer) return;
    const wait = lastWrite + throttleMs - now();
    if (wait <= 0) write(); else { timer = setTimeout(write, wait); timer.unref(); }
  };
  return {
    message(value: Record<string, any> | undefined) { if (value?.role === 'assistant') { message = value; later(); } },
    /** The message ended: its final form is in the session file, so the snapshot drops it at once. */
    messageEnd() { if (message) { message = undefined; write(); } },
    toolStart(id: string, name: string, args: unknown) { tools.set(id, { name, args: liveArgs(args), text: '', startedAt: now() }); later(); },
    toolUpdate(id: string, partialResult: unknown) {
      const tool = tools.get(id);
      if (!tool) return;
      const text = partialText(partialResult);
      tool.text = tail(text, LIVE_TOOL_MAX);
      if (text.length > LIVE_TOOL_MAX) tool.truncated = true;
      later();
    },
    toolEnd(id: string) { if (tools.delete(id)) write(); },
    /** Writes the empty state, for the end of the run. */
    close() { message = undefined; tools.clear(); write(); },
  };
}
