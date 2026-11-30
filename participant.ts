import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { diffStat, errorCode, getLead, getTeam, isLive, locked, members, mkdir, root, teamDir, writeJson, type Participant, type Team } from './registry.ts';
import { recordFailure } from './presets.ts';
import { childTaskText, maskSecrets, pathPreview, sessionTaskLabel, summarizeStep, taskLabel } from './step.ts';

// Intercom can replace the display name with a routing ID. Recover an explicit label from the
// launch call in Pi's linked parent session, but never guess between same-role, same-brief calls.
function parentTaskLabel(parent: string | undefined, child: string | undefined, agent: string, scopedAgent: string, brief: string) {
  if (!parent || parent === child) return undefined;
  type Call = { id: string; type: string; name: string; arguments?: { agent?: string; task?: string; label?: string; options?: { label?: string } } };
  type Entry = { type?: string; message?: { role: string; content?: Call[]; toolCallId?: string; toolName?: string; details?: { runId?: string; asyncId?: string } } };
  try {
    const fd = openSync(parent, 'r');
    let lines: string[];
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 1_048_576));
      const offset = size - buffer.length;
      lines = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, offset)).toString('utf8').split('\n');
      if (offset) lines.shift();
    } finally { closeSync(fd); }
    const runId = child ? basename(dirname(dirname(child))) : undefined;
    const candidates = new Map<string, string | undefined>();
    let launchId: string | undefined;
    const prompt = childTaskText(brief);
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      let entry: Entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = entry.type === 'message' && entry.message;
      if (!message) continue;
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const c of message.content) {
          const args = c.arguments;
          if (c.type !== 'toolCall' || c.name !== 'subagent' || !args || (args.agent !== agent && args.agent !== scopedAgent) || args.task?.trim() !== prompt) continue;
          const label = args.label ?? args.options?.label;
          candidates.set(c.id, typeof label === 'string' ? label.trim() || undefined : undefined);
        }
      } else if (message.role === 'toolResult' && message.toolName === 'subagent' && runId &&
          (message.details?.runId === runId || message.details?.asyncId === runId)) launchId = message.toolCallId;
    }
    if (launchId && candidates.has(launchId)) return candidates.get(launchId);
    const labels = new Set(candidates.values());
    if (labels.size === 1) return labels.values().next().value;
  } catch { /* Missing or inaccessible parent history does not prevent brief fallback. */ }
  return undefined;
}

export interface ParticipantRuntime {
  row(): Participant | undefined;
  owner(): { team: string; key: string } | undefined;
  update(state: Participant['state']): void;
  routed(model: string, didFallback: boolean, level?: string): void;
}

export function participant(pi: ExtensionAPI, team: Team, role: () => string | undefined, lead = false, maxForRole?: (role: string) => number | undefined): ParticipantRuntime {
  let row: Participant | undefined;
  let path: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let terminal: AssistantMessage | undefined;
  let failure: AssistantMessage | undefined;
  let lastModel: string | undefined;
  let lastLevel: string | undefined;
  let fallback: boolean | undefined;
  let stopped = false;
  let finished = false;
  let initialBrief: string | undefined;
  let taskResolved = lead;
  type ActiveTool = Pick<Participant, 'tool' | 'path' | 'step' | 'stepSince'>;
  const activeTools = new Map<string, ActiveTool>();
  const showTool = (active?: ActiveTool) => {
    if (!row) return;
    row.tool = active?.tool;
    row.path = active?.path;
    row.step = active?.step;
    row.stepSince = active?.stepSince;
  };
  const persist = () => {
    if (!row || !path) return;
    row.at = Date.now();
    try { writeJson(path, row, false); } catch (e) { if (errorCode(e) !== 'ENOENT' || getTeam(team.id)) throw e; }
  };
  const update = (state: Participant['state']) => {
    if (!row || stopped) return;
    if (state === 'done' && lead) finished = true;
    if (state === 'waiting') row.waitSince ??= Date.now(); else row.waitSince = undefined;
    row.state = state;
    persist();
  };
  const routed = (model: string, didFallback: boolean, level?: string) => {
    lastModel = model; lastLevel = level; fallback = didFallback;
    if (row) { row.model = model; row.level = level; row.fallback = didFallback; row.routedAt = Date.now(); persist(); }
  };
  const diff = () => {
    if (!row || !lead) return;
    try { row.diff = diffStat(team.worktree, team.baseCommit); }
    catch (e) { row.diff = `unavailable: ${String(e)}`; }
  };
  pi.on('session_start', (_event, ctx) => {
    const partRole = role();
    if (!partRole) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    stopped = false;
    locked(join(root, `.participants-${team.id}.lock`), () => {
      if (!getTeam(team.id)) throw new Error(`Team ${team.id} is closed.`);
      let key = 'lead';
      let previous: Participant | undefined;
      if (lead) {
        const existing = getLead(team.id);
        if (isLive(existing)) throw new Error(`Team ${team.id} already has a live lead (PID ${existing!.pid}).`);
        path = join(teamDir(team.id), 'lead.json');
      } else {
        const rows = members(team.id);
        previous = rows.find(m => m.sessionId === sessionId);
        if (isLive(previous)) throw new Error(`This member session is already running: ${previous!.key}`);
        const max = maxForRole?.(partRole);
        if (max && rows.filter(m => m.role === partRole && isLive(m)).length >= max) throw new Error(`${partRole}: maximum ${max} concurrent members.`);
        if (previous) key = previous.key;
        else {
          const n = rows.filter(m => m.role === partRole).reduce((max, m) => Math.max(max, Number(m.key.slice(partRole.length + 1))), 0);
          key = `${partRole}-${n + 1}`;
        }
        mkdir(join(teamDir(team.id), 'members'));
        path = join(teamDir(team.id), 'members', `${key}.json`);
      }
      const now = Date.now();
      finished = false;
      initialBrief = undefined;
      taskResolved = lead || !!previous?.task;
      row = { key, role: partRole, sessionId, sessionFile, pid: process.pid, at: now, startedAt: now, state: 'idle', tokens: previous?.tokens ?? 0,
        model: lastModel, level: lastLevel, fallback, task: previous?.task, sideEffects: previous?.sideEffects ?? false, changedPaths: previous?.changedPaths };
      diff(); persist();
    });
    if (lead) timer = setInterval(() => { diff(); persist(); }, 2_000).unref();
  });
  pi.on('before_agent_start', e => {
    if (!taskResolved && row && e.messageType === 'user') initialBrief ??= e.prompt;
  });
  pi.on('agent_start', (_e, ctx) => {
    // pi-subagents sets the child session name during before_agent_start, not at session_start.
    if (!taskResolved && row && initialBrief !== undefined) {
      const manager = ctx.sessionManager;
      const agent = `pi-team.${team.preset}-${row.role}`;
      row.task = sessionTaskLabel(manager.getSessionName(), initialBrief) ?? taskLabel(parentTaskLabel(manager.getHeader()?.parentSession,
        row.sessionFile, agent, `${agent}.team-${team.id}`, initialBrief), initialBrief);
      taskResolved = true;
      initialBrief = undefined;
    }
    terminal = undefined;
    update('working');
  });
  pi.on('turn_end', event => {
    if (!row || event.message.role !== 'assistant') return;
    const m = event.message as AssistantMessage;
    terminal = m;
    row.tokens += m.usage?.totalTokens ?? 0;
    row.model = m.provider !== 'team' ? `${m.provider}/${m.model}` : lastModel;
    // The level the provider actually ran at (pi clamps to the model), falling back to the routed one.
    const ran = (m as { thinkingLevel?: string }).thinkingLevel;
    row.level = ran ?? lastLevel;
    persist();
  });
  pi.on('tool_execution_start', e => {
    if (!row) return;
    const stepSince = Date.now();
    const target = e.args?.path ?? e.args?.filePath ?? e.args?.saveDir;
    const active = { tool: maskSecrets(e.toolName), path: typeof target === 'string' ? pathPreview(target).slice(0, 240) : undefined,
      step: summarizeStep(e.toolName, e.args, team.worktree, process.env.HOME), stepSince };
    activeTools.set(e.toolCallId, active);
    showTool(active);
    if (['write', 'edit', 'bash'].includes(e.toolName)) row.sideEffects = true;
    if ((e.toolName === 'write' || e.toolName === 'edit') && typeof target === 'string') {
      const file = pathPreview(relative(team.worktree, resolve(team.worktree, target)) || '.');
      const files = row.changedPaths ??= [];
      if (!files.includes(file)) files.push(file);
    }
    persist();
  });
  pi.on('tool_execution_end', e => {
    if (!activeTools.delete(e.toolCallId)) return;
    showTool([...activeTools.values()].at(-1));
    persist();
  });
  pi.on('agent_end', e => {
    if (!row) return;
    for (let i = e.messages.length - 1; i >= 0; i--) {
      if (e.messages[i].role === 'assistant') { terminal = e.messages[i] as AssistantMessage; break; }
    }
  });
  pi.on('agent_settled', e => {
    if (!row) return;
    activeTools.clear();
    showTool();
    if (e.aborted) { update(lead ? 'idle' : 'stopped'); return; }
    if (terminal?.stopReason === 'error') {
      row.error = maskSecrets(terminal.errorMessage ?? 'Provider request failed.');
      if (!lead && row.model && terminal !== failure) {
        recordFailure(team.id, row.key, row.model, row.error, row.sideEffects);
        failure = terminal;
      }
      update(lead ? 'idle' : 'failed');
    } else {
      row.error = undefined;
      if (terminal) row.result = maskSecrets(terminal.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n')).slice(0, 16_384);
      diff(); update(lead ? finished ? 'done' : 'idle' : 'done');
    }
  });
  pi.on('session_shutdown', () => {
    clearInterval(timer);
    if (!row) return;
    activeTools.clear();
    showTool();
    if (row.state === 'done' || row.state === 'failed') { row.pid = 0; persist(); }
    else update('stopped');
    stopped = true;
  });
  return { row: () => row, owner: () => row ? { team: team.id, key: row.key } : undefined, update, routed };
}
