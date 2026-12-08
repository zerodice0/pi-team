import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { maskSecrets } from './step.ts';
import { LAUNCH_TOOL, RESULT_MESSAGE } from './runtime/index.ts';

const isMember = (agent: unknown): agent is string => typeof agent === 'string' && agent.startsWith('pi-team.');
const HISTORY_LIMIT = 50;
interface Brief { agent?: string; task?: string; label?: string }
interface Call extends Brief { workflow?: string; args?: { tasks?: Brief[] }; tasks?: Brief[] }
interface ChildResult {
  index?: number; workflowKey?: string; runId?: string; sessionFile?: string; finalOutput?: string;
  exitCode?: number; stopped?: boolean; interrupted?: boolean; detached?: boolean; error?: string;
  messages?: { role: string; content: unknown }[];
}
interface Result { runId?: string; asyncId?: string; results?: ChildResult[]; stopped?: boolean }
interface NoticeChild { runId?: string; workflowKey?: string; agent?: string; status?: string }
interface Notice extends NoticeChild { childRuns?: NoticeChild[]; source?: string; sessionValue?: string }
interface Completion { run: Notice; text: string; at: number }
type RecordedCall = { at: number; input: Call; result?: { details?: Result; content: unknown; isError: boolean; at: number } };
export interface MainExchange { agent: string; label: string; at: number; task?: string; report?: string; endedAt?: number; outcome?: 'done' | 'failed' | 'stopped' }

const briefs = (call: Call) => {
  const tasks = call.workflow === 'parallel' ? call.args?.tasks : call.tasks;
  return Array.isArray(tasks) ? tasks : [call];
};
const preview = (text: unknown) => typeof text === 'string' ? maskSecrets(text).trimStart().slice(0, 1600).split(/\r?\n/, 4).join('\n').trimEnd() || undefined : undefined;
// Structured parallel tasks use numbered keys; their child-local result indices can all be zero.
const taskKey = (index: number) => `task-${index + 1}`;
const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
const childOutput = (r: ChildResult) => r.finalOutput || r.messages?.findLast(m => m.role === 'assistant' && textOf(m.content))?.content;
const roleOf = (agent: string) => agent.slice('pi-team.'.length);
function makeExchange(brief: Brief, at: number, inherited?: string): MainExchange | undefined {
  if (!isMember(brief.agent)) return;
  const task = preview(brief.task);
  const label = typeof brief.label === 'string' ? brief.label.trim() : '';
  const firstLine = typeof brief.task === 'string' ? brief.task.split(/\r?\n/).map(line => line.trim()).find(line => line && !/^#{1,6}(?:\s|$)/.test(line)) : undefined;
  return { agent: brief.agent, label: maskSecrets(label || inherited || firstLine?.slice(0, 160) || roleOf(brief.agent)), task, at };
}

// The active branch is the session the user sees; alternate branches must not add duplicate work.
export function mainHistory(entries: ReturnType<ExtensionContext['sessionManager']['getBranch']>) {
  const calls = new Map<string, RecordedCall>();
  const notices = new Map<string, Completion>();
  for (const entry of entries) {
    if (entry.type === 'message') {
      const m = entry.message;
      if (m.role === 'assistant') {
        for (const c of m.content) if (c.type === 'toolCall' && c.name === LAUNCH_TOOL && c.arguments && briefs(c.arguments as Call).some(b => isMember(b?.agent))) {
          calls.set(c.id, { at: Date.parse(entry.timestamp) || m.timestamp, input: c.arguments as Call });
        }
      } else if (m.role === 'toolResult' && m.toolName === LAUNCH_TOOL) {
        const call = calls.get(m.toolCallId);
        if (call) call.result = { details: m.details as Result | undefined, content: m.content, isError: m.isError, at: m.timestamp };
      }
    } else if (entry.type === 'custom_message' && entry.customType === RESULT_MESSAGE) {
      const runs = (entry.details as { runs?: Notice[] } | undefined)?.runs ?? [];
      const content = textOf(entry.content);
      const lines = content.split(/\r?\n/);
      // Numbered headings use details.runs order; ordinary numbered lists in reports are not headings.
      const headings = runs.length > 1 ? runs.map((run, i) => lines.findIndex(line => line.startsWith(`${i + 1}. ${run.agent}`))) : [];
      for (const [i, run] of runs.entries()) if (run.runId) {
        const pos = headings[i];
        const next = headings.slice(i + 1).find(n => n > pos);
        const text = pos >= 0 ? lines.slice(pos + 1, next).join('\n') : content;
        notices.set(JSON.stringify([run.runId, run.sessionValue, run.agent]), { run, text, at: Date.parse(entry.timestamp) });
      }
    }
  }
  return exchanges(calls, [...notices.values()]);
}

function noticePreview({ run, text }: Completion, child?: NoticeChild) {
  // Preview text is separate from the structured completion IDs, including in grouped notices.
  const childOutputs = child?.workflowKey ? text.split('\nChild outputs:\n')[1] : undefined;
  const block = childOutputs?.split(/^- key=/m).find(s => s.startsWith(`${child?.workflowKey} run=`));
  const output = block?.split('\n').filter(s => s.startsWith('    | ')).map(s => s.slice(6)).join('\n');
  if (output) return preview(output);
  const lines = text.trimStart().split(/\r?\n/);
  if (/^(?:Background task|Detached foreground task) (?:completed|failed|paused|stopped): /.test(lines[0])) lines.shift();
  while (lines[0] !== undefined && (!lines[0].trim() || /^(?:Workflow receipt:|Scheduled run from )/.test(lines[0]))) lines.shift();
  const agentLine = lines.findIndex(line => line.trim() === `${child?.agent ?? run.agent}:`);
  const footer = lines.findIndex((line, i) => i > agentLine && /^(?:Retention-managed async directory:|Session file:|Parent action:)/.test(line));
  return preview(lines.slice(agentLine + 1, footer < 0 ? undefined : footer).join('\n'));
}

function applyNotice(exchange: MainExchange, notice: Completion, child?: NoticeChild) {
  const state = child?.status ?? notice.run.status;
  exchange.outcome = state === 'completed' ? 'done' : state === 'paused' || state === 'stopped' ? 'stopped' : 'failed';
  exchange.endedAt = notice.at;
  exchange.report = noticePreview(notice, child);
}

// Only briefs and reports come from session entries; the roster is built from participant rows.
function exchanges(calls: Map<string, RecordedCall>, notices: Completion[]) {
  const unused = new Set(notices);
  const byId = new Map<string, Completion[]>();
  for (const n of notices) {
    const id = n.run.runId!;
    const group = byId.get(id);
    if (group) group.push(n); else byId.set(id, [n]);
  }
  const rows: MainExchange[] = [];
  for (const call of calls.values()) {
    const { result } = call;
    const details = result?.details;
    if (result?.isError && !details?.asyncId && !details?.runId && !details?.results?.length) continue;
    const notice = details?.asyncId ? byId.get(details.asyncId)?.[0] : undefined;
    if (notice) unused.delete(notice);
    const children = new Set(notice?.run.childRuns ?? []);
    const inputs = briefs(call.input);
    const parentLabel = inputs[0] !== call.input && typeof call.input.label === 'string' ? call.input.label.trim() : undefined;
    for (const [index, input] of inputs.entries()) {
      if (!isMember(input?.agent)) continue;
      const inherited = parentLabel && inputs.length > 1
        ? `${parentLabel} · ${roleOf(input.agent)}${inputs.filter(b => b?.agent === input.agent).length > 1 ? ` #${index + 1}` : ''}` : parentLabel;
      const exchange = makeExchange(input, call.at, inherited)!;
      const key = taskKey(index);
      if (notice) {
        const child = [...children].find(c => c.workflowKey === key) ?? [...children].find(c => c.agent === exchange.agent);
        if (child) children.delete(child);
        applyNotice(exchange, notice, child);
      } else if (result && !details?.asyncId) {
        const child = details?.results?.find(r => r.workflowKey === key)
          ?? details?.results?.find((r, i) => !r.workflowKey && (r.index ?? i) === index);
        if (child?.detached) {
          const matches = [...new Set([child.runId, details?.runId])].flatMap(id => id ? byId.get(id) ?? [] : [])
            .filter(n => unused.has(n) && n.run.source === 'foreground' && n.run.agent === exchange.agent);
          const finish = matches.find(n => n.run.sessionValue === child.sessionFile) ?? matches[0];
          if (finish) { unused.delete(finish); applyNotice(exchange, finish); }
        } else {
          exchange.endedAt = result.at;
          exchange.outcome = child?.stopped || child?.interrupted || (details?.stopped && child?.exitCode !== 0) ? 'stopped'
            : child ? child.exitCode === 0 ? 'done' : 'failed' : result.isError ? 'failed' : 'done';
          exchange.report = preview(child && (textOf(childOutput(child)) || child.error) || (inputs.length === 1 || result.isError ? textOf(result.content) : ''));
        }
      }
      rows.push(exchange);
    }
  }
  for (const notice of unused) {
    const { run, at } = notice;
    for (const child of run.childRuns?.length && !isMember(run.agent) ? run.childRuns : [run]) {
      const exchange = makeExchange(child, at);
      if (exchange) { applyNotice(exchange, notice, child); rows.push(exchange); }
    }
  }
  return rows.sort((a, b) => (b.endedAt ?? b.at) - (a.endedAt ?? a.at)).slice(0, HISTORY_LIMIT);
}
