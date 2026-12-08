import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { maskSecrets } from './step.ts';
import { clip, resultNotice } from './fence.ts';
import { RESULT_TYPE, RUN_ID_PATTERN } from './runtime/index.ts';

// The main session's delegations for its board: each member_run or member_resume call, paired by run
// id with the result message (or, for a foreground run, the tool result that carried it).
const HISTORY_LIMIT = 50;
const LAUNCHES = new Set(['member_run', 'member_resume']);
interface Launch { role?: string; task?: string; label?: string; run?: string; message?: string }
interface LaunchDetails { runId?: string; role?: string; label?: string; state?: string }
interface ResultDetails { runId?: string; role?: string; state?: string }
interface WaitDetails { results?: { runId: string; state: string; text: string }[] }
export interface MainExchange { agent: string; label: string; at: number; task?: string; report?: string; endedAt?: number; outcome?: 'done' | 'failed' | 'stopped' }

const preview = (text: unknown) => typeof text === 'string' ? maskSecrets(text).trimStart().slice(0, 1600).split(/\r?\n/, 4).join('\n').trimEnd() || undefined : undefined;
const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
const outcome = (state: unknown): MainExchange['outcome'] => state === 'done' ? 'done' : state === 'paused' || state === 'stopped' ? 'stopped' : 'failed';
// A result message is "Member <role> <state>: <label>", the report inside its fence, then a "Run …" line;
// keep the report.
const fenceLine = /^(?:----- (?:begin|end) result [0-9a-f]{16} -----$|\[cut\]$)/;
const report = (text: string) => preview(text.split(/\r?\n/).slice(2).filter(line => line !== resultNotice && !fenceLine.test(line) && !(line.startsWith('Run ') && RUN_ID_PATTERN.test(line.split(' ')[1]))).join('\n'));
const firstLine = (task: unknown) => typeof task === 'string' ? task.split(/\r?\n/).map(line => line.trim()).find(line => line && !/^#{1,6}(?:\s|$)/.test(line)) : undefined;

const finish = (exchange: MainExchange | undefined, state: unknown, endedAt: number, text: string) => {
  if (exchange) Object.assign(exchange, { outcome: outcome(state), endedAt, report: report(text) });
};

// The active branch is the session the user sees; alternate branches must not add duplicate work.
export function mainHistory(entries: ReturnType<ExtensionContext['sessionManager']['getBranch']>) {
  const calls = new Map<string, { at: number; input: Launch }>();
  const byRun = new Map<string, MainExchange>();
  const rows: MainExchange[] = [];
  for (const entry of entries) {
    if (entry.type === 'message') {
      const m = entry.message;
      if (m.role === 'assistant') {
        for (const c of m.content) if (c.type === 'toolCall' && LAUNCHES.has(c.name) && c.arguments) calls.set(c.id, { at: Date.parse(entry.timestamp) || m.timestamp, input: c.arguments as Launch });
      } else if (m.role === 'toolResult' && LAUNCHES.has(m.toolName)) {
        const call = calls.get(m.toolCallId);
        const d = m.details as LaunchDetails | undefined;
        if (!call || m.isError || !d?.runId) continue;
        const brief = call.input.task ?? call.input.message;
        const exchange: MainExchange = { agent: d.role ?? call.input.role ?? 'member', task: preview(brief), at: call.at,
          label: maskSecrets(d.label?.trim() || call.input.label?.trim() || clip(firstLine(brief) ?? '', 160, '') || d.role || 'member') };
        if (d.state) finish(exchange, d.state, m.timestamp, textOf(m.content));
        byRun.set(d.runId, exchange);
        rows.push(exchange);
      } else if (m.role === 'toolResult' && m.toolName === 'member_wait') {
        for (const r of (m.details as WaitDetails | undefined)?.results ?? []) finish(byRun.get(r.runId), r.state, m.timestamp, r.text);
      }
    } else if (entry.type === 'custom_message' && entry.customType === RESULT_TYPE) {
      const d = entry.details as ResultDetails | undefined;
      finish(d?.runId ? byRun.get(d.runId) : undefined, d?.state, Date.parse(entry.timestamp), textOf(entry.content));
    }
  }
  return rows.sort((a, b) => (b.endedAt ?? b.at) - (a.endedAt ?? a.at)).slice(0, HISTORY_LIMIT);
}
