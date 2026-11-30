import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { subagentFeed, type SubRow } from './subagents.ts';

type State = SubRow['state'];
const isMember = (agent: unknown): agent is string => typeof agent === 'string' && agent.startsWith('pi-team.');
export const isLive = (r: MainRun) => r.state === 'running' || r.state === 'queued';
const recentAt = (r: MainRun) => Math.max(r.at, r.endedAt ?? 0);
const HISTORY_LIMIT = 50;

interface Brief { agent?: string; task?: string; label?: string }
interface Call extends Brief { async?: boolean; workflow?: string; args?: { tasks?: Brief[] }; tasks?: Brief[] }
interface ChildResult {
  index?: number; workflowKey?: string; runId?: string; sessionFile?: string; finalOutput?: string;
  exitCode?: number; stopped?: boolean; interrupted?: boolean; detached?: boolean; error?: string;
  usage?: Usage;
  messages?: { role: string; content: unknown }[];
}
interface Progress {
  index: number; status?: string; model?: string; thinking?: string; currentTool?: string; tokens?: number;
}
interface WorkflowChild {
  childId: string; state: string; model?: string; thinking?: string; activity?: { currentTool?: string; tokens?: number };
}
interface Result {
  runId?: string; asyncId?: string; results?: ChildResult[]; progress?: Progress[]; stopped?: boolean;
  workflowChildren?: { children?: WorkflowChild[] };
}
interface NoticeChild { runId?: string; workflowKey?: string; agent?: string; status?: string }
interface Notice extends NoticeChild { childRuns?: NoticeChild[]; source?: string; sessionLabel?: string; sessionValue?: string }
interface Completion { run: Notice; text: string; at: number }
interface Usage { input?: number; output?: number }
interface MemberStats { model?: string; level?: string; tokens?: number }
export interface MainRun extends MemberStats {
  agent: string; label: string; state: State; at: number; endedAt?: number;
  task?: string; report?: string; tool?: string;
  key: string; sessionFile?: string;
}

const briefs = (call: Call) => {
  const tasks = call.workflow === 'parallel' ? call.args?.tasks : call.tasks;
  return Array.isArray(tasks) ? tasks : [call];
};
const preview = (text: unknown) => typeof text === 'string' ? text.trimStart().slice(0, 1600).split(/\r?\n/, 4).join('\n').trimEnd() || undefined : undefined;
// Structured parallel tasks use numbered keys; their child-local result indices can all be zero.
const taskKey = (index: number) => `task-${index + 1}`;
const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
const childOutput = (r: ChildResult) => r.finalOutput || r.messages?.findLast(m => m.role === 'assistant' && textOf(m.content))?.content;
const completed = (status?: string): State => status === 'completed' ? 'done' : status === 'paused' || status === 'stopped' ? 'stopped' : 'failed';
// Match the fleet's input+output definition, not Pi's cache-inclusive usage.totalTokens.
const tokenTotal = (usage?: Usage) => usage && (usage.input != null || usage.output != null)
  ? (usage.input ?? 0) + (usage.output ?? 0) : undefined;
const physicalModel = (model?: string) => model && !model.startsWith('team/') ? model : undefined;
const roleOf = (agent: string) => agent.slice('pi-team.'.length);
const localSession = (path?: string) => path && isAbsolute(path) && path.endsWith('.jsonl') ? path : undefined;

function makeRun(brief: Brief, at: number, state: State, key: string, inherited?: string): MainRun | undefined {
  if (!isMember(brief.agent)) return;
  const task = preview(brief.task);
  const label = typeof brief.label === 'string' ? brief.label.trim() : '';
  const firstLine = typeof brief.task === 'string' ? brief.task.split(/\r?\n/).map(line => line.trim()).find(line => line && !/^#{1,6}(?:\s|$)/.test(line)) : undefined;
  return { agent: brief.agent, label: label || inherited || firstLine?.slice(0, 160) || roleOf(brief.agent), task, at, state, key };
}

type RecordedCall = { at: number; input: Call; result?: { details?: Result; content: unknown; isError: boolean; at: number } };

// The active branch is the session the user sees; alternate branches must not add duplicate work.
function readHistory(entries: ReturnType<ExtensionContext['sessionManager']['getBranch']>) {
  const calls = new Map<string, RecordedCall>();
  const notices = new Map<string, Completion>();
  for (const entry of entries) {
    if (entry.type === 'message') {
      const m = entry.message;
      if (m.role === 'assistant') {
        for (const c of m.content) if (c.type === 'toolCall' && c.name === 'subagent' && c.arguments && briefs(c.arguments as Call).some(b => isMember(b?.agent))) {
          calls.set(c.id, { at: Date.parse(entry.timestamp) || m.timestamp, input: c.arguments as Call });
        }
      } else if (m.role === 'toolResult' && m.toolName === 'subagent') {
        const call = calls.get(m.toolCallId);
        if (call) call.result = { details: m.details as Result | undefined, content: m.content, isError: m.isError, at: m.timestamp };
      }
    } else if (entry.type === 'custom_message' && entry.customType === 'subagent-notify') {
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
  return { calls, notices };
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

async function childStats(path: string): Promise<MemberStats> {
  // Only local Pi session logs supply authoritative model/effort and per-attempt usage.
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > 16 * 1024 * 1024) return {};
    const result: MemberStats = {};
    let level: string | undefined;
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      let e: { type?: string; thinkingLevel?: string; message?: { role?: string; provider?: string; model?: string; thinkingLevel?: string; usage?: Usage } };
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.type === 'thinking_level_change') level = e.thinkingLevel;
      const m = e?.type === 'message' ? e.message : undefined;
      if (m?.role !== 'assistant') continue;
      const model = m.provider && m.model && physicalModel(`${m.provider}/${m.model}`);
      if (model) { result.model = model; result.level = m.thinkingLevel ?? level; }
      const tokens = tokenTotal(m.usage);
      if (tokens != null) result.tokens = (result.tokens ?? 0) + tokens;
    }
    return result;
  } catch { return {}; }
}

type Active = RecordedCall & { details?: Result };
export function mainBoard(pi: ExtensionAPI, preset: () => string | undefined) {
  // Foreground tool names are delivered as Pi tool updates; the fleet DTO has no activity field.
  const active = new Map<string, Active>();
  const starts = new Map<string, number>();
  const observed = new Map<string, MemberStats>();
  let files = new Map<string, MemberStats>();
  let fileReads = Promise.resolve();
  let changed: (() => void) | undefined;
  const remember = (key: string, model?: string, level?: string, tokens?: number) => {
    const old = observed.get(key);
    model = physicalModel(model);
    if (!model && tokens == null) return;
    observed.set(key, { model: model ?? old?.model, level: model ? level ?? (model === old?.model ? old.level : undefined) : old?.level, tokens: tokens ?? old?.tokens });
  };
  const readChild = (path: string) => {
    const cache = files;
    if (!cache.has(path)) {
      cache.set(path, {});
      fileReads = fileReads.then(async () => {
        if (files !== cache) return;
        cache.set(path, await childStats(path));
        if (files === cache) changed?.();
      });
    }
    return cache.get(path);
  };
  pi.on('session_start', () => { active.clear(); starts.clear(); observed.clear(); files = new Map(); });
  pi.on('agent_settled', (_event, ctx) => {
    if (![...active.values()].some(call => call.result)) return;
    for (const { message } of ctx.sessionManager.getBranch().filter(entry => entry.type === 'message')) {
      if (message.role === 'toolResult' && active.get(message.toolCallId)?.result) active.delete(message.toolCallId);
    }
  });
  pi.on('tool_execution_start', event => {
    if (event.toolName !== 'subagent' || event.parentToolCallId) return;
    const input = event.args as Call | undefined;
    if (!input || !briefs(input).some(b => isMember(b?.agent))) return;
    const at = Date.now();
    starts.set(event.toolCallId, at);
    active.set(event.toolCallId, { input, at });
    changed?.();
  });
  pi.on('tool_execution_update', event => {
    const call = active.get(event.toolCallId);
    const details = event.partialResult?.details as Result | undefined;
    if (!call || !details) return;
    call.details = details;
    for (const p of details.progress ?? []) remember(`call:${event.toolCallId}:${taskKey(p.index)}`, p.model, p.thinking, p.tokens);
    for (const child of details.workflowChildren?.children ?? []) remember(`call:${event.toolCallId}:${child.childId}`, child.model, child.thinking, child.activity?.tokens);
    changed?.();
  });
  pi.on('tool_execution_end', event => {
    const call = active.get(event.toolCallId);
    if (!call) return;
    // Pi persists parallel tool results in source order, after execution can already have finished.
    const value = event.result as { details?: Result; content?: unknown } | undefined;
    call.result = { details: value?.details, content: value?.content, isError: event.isError, at: Date.now() };
    call.details = undefined;
    changed?.();
  });

  return {
    open(ctx: ExtensionContext, refresh: () => void) {
      changed = refresh;
      const feed = subagentFeed(pi, agent => !isMember(agent), refresh, { workflowSteps: true });
      const fleetKeys = new Map<string, string>();
      let leaf: string | null | undefined;
      let history: ReturnType<typeof readHistory>;
      return {
        start: feed.start,
        stop() { changed = undefined; feed.stop(); },
        data() {
          const nextLeaf = ctx.sessionManager.getLeafId();
          if (!history || leaf !== nextLeaf) {
            leaf = nextLeaf;
            history = readHistory(ctx.sessionManager.getBranch());
            for (const [id, call] of history.calls) if (call.result && active.get(id)?.result) active.delete(id);
          }
          const data = feed.data();
          const snapshots = new Set(data.rows);
          const unmatchedNotices = new Set(history.notices.values());
          const noticesById = new Map<string, Completion[]>();
          for (const notice of unmatchedNotices) {
            const id = notice.run.runId!;
            const others = noticesById.get(id);
            if (others) others.push(notice); else noticesById.set(id, [notice]);
          }
          const rows: MainRun[] = [];
          for (const [id, call] of new Map<string, RecordedCall>([...active, ...history.calls])) {
            const now = active.get(id);
            const result = call.result ?? now?.result;
            const details = result?.details;
            const asyncId = details?.asyncId;
            if (result?.isError && !asyncId && !details?.runId && !details?.results?.length && !details?.workflowChildren?.children?.length) continue;
            const notice = asyncId ? noticesById.get(asyncId)?.[0] : undefined;
            const children = new Set(notice?.run.childRuns ?? []);
            if (notice) unmatchedNotices.delete(notice);
            const inputs = briefs(call.input);
            const parentLabel = inputs[0] !== call.input && typeof call.input.label === 'string' ? call.input.label.trim() : '';
            for (const [index, input] of inputs.entries()) {
              if (!isMember(input?.agent)) continue;
              const key = taskKey(index);
              const inherited = parentLabel && inputs.length > 1
                ? `${parentLabel} · ${roleOf(input.agent)}${inputs.filter(b => b?.agent === input.agent).length > 1 ? ` #${index + 1}` : ''}` : parentLabel;
              const row = makeRun(input, starts.get(id) ?? call.at, now ? (call.input.async || inputs.length > 1 ? 'queued' : 'running') : asyncId ? 'queued' : 'stopped', `call:${id}:${key}`, inherited);
              if (!row) continue;
              if (asyncId) {
                const sameRun = [...snapshots].filter(r => r.runId === asyncId && r.agent === row.agent);
                const snapshot = sameRun.find(r => r.childId === key) ?? sameRun[0];
                if (snapshot) {
                  snapshots.delete(snapshot);
                  applySnapshot(row, snapshot);
                }
                if (notice) {
                  const child = [...children].find(c => c.workflowKey === key || (snapshot?.childId && c.runId === snapshot.childId))
                    ?? [...children].find(c => c.agent === row.agent);
                  if (child) children.delete(child);
                  applyNotice(row, notice, child);
                }
              } else if (result) {
                const child = details?.results?.find(r => r.workflowKey === key)
                  ?? details?.results?.find((r, i) => !r.workflowKey && (r.index ?? i) === index);
                const workflowState = details?.workflowChildren?.children?.find(c => c.childId === key)?.state;
                row.state = child?.stopped || child?.interrupted || child?.detached || (details?.stopped && child?.exitCode !== 0) ? 'stopped'
                  : child ? child.exitCode === 0 ? 'done' : 'failed'
                  : workflowState ? completed(workflowState) : result.isError ? 'failed' : 'done';
                row.report = preview(child && (textOf(childOutput(child)) || child.error) || (inputs.length === 1 || result.isError ? textOf(result.content) : ''));
                row.endedAt = result.at;
                row.sessionFile = localSession(child?.sessionFile);
                if (!child?.detached) row.tokens = tokenTotal(child?.usage);
                if (child?.detached || workflowState === 'detached') {
                  const candidates = [child?.runId, details?.runId].flatMap(key => key ? noticesById.get(key) ?? [] : [])
                    .filter(n => unmatchedNotices.has(n) && n.run.source === 'foreground' && n.run.agent === row.agent);
                  const finish = candidates.find(n => row.sessionFile && n.run.sessionValue === row.sessionFile) ?? candidates[0];
                  if (finish) {
                    unmatchedNotices.delete(finish);
                    applyNotice(row, finish);
                  } else row.sessionFile = undefined; // Detached children may still be writing the log.
                }
              } else {
                const p = now?.details?.progress?.find(r => r.index === index);
                const w = now?.details?.workflowChildren?.children?.find(c => c.childId === key);
                const state = w?.state ?? p?.status;
                if (state) row.state = state === 'running' ? 'running' : state === 'pending' ? 'queued' : state === 'detached' ? 'stopped' : completed(state);
                row.tool = w?.activity?.currentTool ?? p?.currentTool;
                const workflowModel = physicalModel(w?.model);
                const progressModel = physicalModel(p?.model);
                row.model = workflowModel ?? progressModel;
                row.level = workflowModel ? w?.thinking : progressModel ? p?.thinking : undefined;
                row.tokens = w?.activity?.tokens ?? p?.tokens;
              }
              rows.push(row);
            }
          }
          for (const notice of unmatchedNotices) {
            const { run, at } = notice;
            for (const child of run.childRuns?.length && !isMember(run.agent) ? run.childRuns : [run]) {
              const snapshot = [...snapshots].find(r => r.runId === run.runId && (r.agent === child.agent || (r.childId && (r.childId === child.workflowKey || r.childId === child.runId))));
              const row = makeRun(child, snapshot?.startedAt ?? at, completed(child.status ?? run.status),
                snapshot ? snapshotKey(snapshot) : `notice:${run.runId}:${child.runId}:${run.sessionValue ?? child.agent}`);
              if (!row) continue;
              if (snapshot) { snapshots.delete(snapshot); applySnapshot(row, snapshot); }
              applyNotice(row, notice, child);
              rows.push(row);
            }
          }
          for (const r of snapshots) {
            const row = makeRun(r, r.startedAt ?? r.endedAt ?? Date.now(), r.state, snapshotKey(r));
            if (row) { applySnapshot(row, r); rows.push(row); }
          }
          // Reuse an opaque fleet binding after matching by start time. A just-finished child can
          // still be in the last fleet reply, but needs no second row while that reply catches up.
          const live = new Set(rows.filter(isLive));
          const fleetIds = new Set(data.fleet.map(f => f.key));
          for (const key of fleetKeys.keys()) if (!fleetIds.has(key)) fleetKeys.delete(key);
          for (const f of data.fleet) {
            if (!isMember(f.agent)) continue;
            const bound = rows.find(r => r.key === fleetKeys.get(f.key));
            if (bound && !live.has(bound)) continue;
            const row = bound ?? [...live].filter(r => r.agent === f.agent)
              .sort((a, b) => Math.abs(a.at - f.startedAt) - Math.abs(b.at - f.startedAt))[0];
            if (row) {
              fleetKeys.set(f.key, row.key);
              live.delete(row);
              const model = physicalModel(f.model);
              row.model ??= model;
              if (model && row.model === model) row.level ??= f.effort;
              row.tokens ??= f.tokens?.total ?? tokenTotal(f.tokens);
            } else if (!rows.some(r => r.agent === f.agent && !isLive(r) && r.at <= f.startedAt && f.startedAt <= (r.endedAt ?? 0))) {
              const seen = makeRun({ agent: f.agent, label: f.role, task: f.goal }, f.startedAt, 'running', `fleet:${f.key}`);
              const model = physicalModel(f.model);
              if (seen) rows.push({ ...seen, model, level: model ? f.effort : undefined, tokens: f.tokens?.total ?? tokenTotal(f.tokens) });
            }
          }
          const current = preset();
          if (!current && !rows.length) return;
          rows.sort((a, b) => recentAt(b) - recentAt(a));
          const ongoing = rows.filter(isLive);
          const past = rows.filter(r => !isLive(r));
          const limited = [...ongoing, ...past.slice(0, HISTORY_LIMIT)];
          for (const row of limited) {
            if (isLive(row)) remember(row.key, row.model, row.level, row.tokens);
            const seen = observed.get(row.key);
            const file = row.sessionFile && !isLive(row) ? readChild(row.sessionFile) : undefined;
            const currentModel = row.model;
            row.model = seen?.model ?? currentModel ?? file?.model;
            row.level = (row.model === seen?.model ? seen?.level : undefined) ?? (row.model === currentModel ? row.level : undefined)
              ?? (row.model === file?.model ? file?.level : undefined);
            row.tokens ??= file?.tokens ?? seen?.tokens;
          }
          const running = ongoing.filter(r => r.state === 'running').length;
          return {
            kind: 'main' as const, preset: current ?? 'off', cwd: ctx.cwd, rows: limited,
            running, queued: ongoing.length - running,
            finished: past.filter(r => r.state === 'done').length, failed: past.filter(r => r.state === 'failed').length,
            stopped: past.filter(r => r.state === 'stopped').length,
          };
        },
      };
    },
  };
}

const snapshotKey = (r: SubRow) => `snapshot:${r.runId}:${r.childId ?? r.agent}`;
function applySnapshot(row: MainRun, r: SubRow) {
  row.state = r.state;
  row.tool = r.tool;
  row.model = physicalModel(r.model);
  row.level = row.model ? r.level : undefined;
  row.endedAt = r.endedAt;
}
function applyNotice(row: MainRun, notice: Completion, child?: NoticeChild) {
  row.state = completed(child?.status ?? notice.run.status);
  row.endedAt = notice.at;
  row.report = noticePreview(notice, child);
  const { agent, sessionLabel, sessionValue } = notice.run;
  if (agent === row.agent && (!sessionLabel || sessionLabel === 'Session file')) row.sessionFile ??= localSession(sessionValue);
}

export type MainBoard = ReturnType<typeof mainBoard>;
export type MainInfo = NonNullable<ReturnType<ReturnType<MainBoard['open']>['data']>>;
