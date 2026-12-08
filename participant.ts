import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { diffStatAsync, errorCode, getLead, getTeam, isLive, locked, members, mkdir, RegistryLockBusy, root, teamDir, writeJson, type Participant, type Team } from './registry.ts';
import { recordFailure } from './presets.ts';
import { mainLeadLive, processIdentity } from './main-team.ts';
import { childTaskText, isRevivalNotice, maskSecrets, pathPreview, resumedTaskLabel, revivalFollowUp, sessionTaskLabel, summarizeStep, taskLabel } from './step.ts';
import type { TestProgress } from './progress.ts';
import { trackTestProgress } from './test-progress.ts';
import { LAUNCH_TOOL } from './runtime/index.ts';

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
          if (c.type !== 'toolCall' || c.name !== LAUNCH_TOOL || !args || (args.agent !== agent && args.agent !== scopedAgent) || args.task?.trim() !== prompt) continue;
          const label = args.label ?? args.options?.label;
          candidates.set(c.id, typeof label === 'string' ? label.trim() || undefined : undefined);
        }
      } else if (message.role === 'toolResult' && message.toolName === LAUNCH_TOOL && runId &&
          (message.details?.runId === runId || message.details?.asyncId === runId)) launchId = message.toolCallId;
    }
    if (launchId && candidates.has(launchId)) return candidates.get(launchId);
    const labels = new Set(candidates.values());
    if (labels.size === 1) return labels.values().next().value;
  } catch { /* Missing or inaccessible parent history does not prevent brief fallback. */ }
  return undefined;
}

export interface ParticipantRuntime {
  start(ctx: ExtensionContext, team: Team, prepare?: () => void): void;
  stop(): void;
  row(): Participant | undefined;
  owner(): { team: string; key: string } | undefined;
  update(state: Participant['state']): void;
  reopened(): void;
  routed(model: string, didFallback: boolean, level?: string): void;
  progress(): TestProgress | undefined;
}

export function participant(pi: ExtensionAPI, initialTeam: Team | undefined, role: () => string | undefined, lead = false,
  maxForRole?: (role: string) => number | undefined, onProgress?: () => void): ParticipantRuntime {
  let team: Team | undefined;
  let cwd = '';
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
  let oldSessionName: string | undefined;
  let oldBrief: string | undefined;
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
  let leadContext: ExtensionContext | undefined;
  let reportedWriteError = false;
  const warnWrite = (e: unknown) => {
    if (reportedWriteError || !leadContext) return;
    reportedWriteError = true;
    warn(leadContext, `pi-team: could not write lead status: ${String(e)}`);
  };
  const ownsLead = (current?: Participant) => !!row && current?.pid === row.pid && current.startedAt === row.startedAt;
  const persist = (inLock = false) => {
    if (!row || !path || !team) return;
    const point = row, file = path, id = team.id;
    point.at = Date.now();
    const write = () => {
      try { writeJson(file, point, false); } catch (e) { if (errorCode(e) !== 'ENOENT' || getTeam(id)) throw e; }
    };
    if (inLock || !lead) { write(); return; }
    try {
      // The last process to claim the main lead row wins. On contention, the next write carries the state.
      if (team.kind === 'main') locked(join(root, `.participants-${id}.lock`), () => { if (ownsLead(getLead(id))) write(); }, 0);
      else write();
    } catch (e) { if (!(e instanceof RegistryLockBusy)) warnWrite(e); }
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
  // `git diff` and `git ls-files` can take seconds in a large worktree, so they run off the event loop,
  // never overlap, and at most once per interval. The heartbeat writes whatever result is cached.
  const diffInterval = 10_000;
  let diffRunning = false;
  let diffAgain = false;
  let diffAt = 0;
  // `publish` writes the row once the result is in, for the end-of-turn refresh that nothing else follows.
  const diff = (publish = false) => {
    if (!row || !team || !lead || team.kind === 'main') return;
    if (diffRunning) { diffAgain ||= publish; return; }
    if (!publish && Date.now() - diffAt < diffInterval) return;
    const point = row, { worktree, baseCommit } = team;
    diffRunning = true;
    diffStatAsync(worktree, baseCommit).then(value => value, e => `unavailable: ${String(e)}`).then(value => {
      diffRunning = false;
      diffAt = Date.now();
      point.diff = value;
      const again = diffAgain;
      diffAgain = false;
      if (row !== point || stopped) return;
      if (again) diff(true);
      else if (publish) { try { persist(); } catch (e) { warnWrite(e); } }
    });
  };
  let reportedTakeover = false;
  const warn = (ctx: ExtensionContext, message: string) => {
    try { if (ctx.hasUI) ctx.ui.notify(message, 'warning'); else process.stderr.write(`${message}\n`); }
    catch { /* A diagnostic must not break the lead's timer. */ }
  };
  const start = (ctx: ExtensionContext, next: Team, prepare?: () => void) => {
    const partRole = role();
    if (!partRole) return;
    if (lead) leadContext = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    locked(join(root, `.participants-${next.id}.lock`), () => {
      prepare?.();
      if (!getTeam(next.id)) throw new Error(`Team ${next.id} is closed.`);
      let existing: Participant | undefined;
      if (lead) {
        try { existing = getLead(next.id); }
        catch (e) { if (next.kind !== 'main' || !(e instanceof SyntaxError)) throw e; }
      }
      if (row?.sessionId === sessionId && team?.id === next.id && !stopped &&
          (!lead || next.kind !== 'main' || ownsLead(existing))) return;
      let key = 'lead';
      let previous: Participant | undefined;
      if (lead) {
        if (next.kind !== 'main' && isLive(existing)) throw new Error(`Team ${next.id} already has a live lead (PID ${existing!.pid}).`);
        if (next.kind === 'main' && existing?.sessionId === sessionId) {
          previous = existing;
          if (!reportedTakeover && existing.pid !== process.pid && mainLeadLive(existing, sessionId)) {
            reportedTakeover = true;
            warn(ctx, `pi-team: taking over ${next.id} from another Pi process (PID ${existing.pid}) for this session.`);
          }
        }
        path = join(teamDir(next.id), 'lead.json');
      } else {
        const rows = members(next.id);
        previous = rows.find(m => m.sessionId === sessionId) ?? (sessionFile ? rows.find(m => m.sessionFile === sessionFile) : undefined);
        if (isLive(previous)) throw new Error(`This member session is already running: ${previous!.key}`);
        const max = maxForRole?.(partRole);
        if (max && rows.filter(m => m.role === partRole && isLive(m)).length >= max) throw new Error(`${partRole}: maximum ${max} concurrent members.`);
        if (previous) key = previous.key;
        else {
          const n = rows.filter(m => m.role === partRole).reduce((max, m) => Math.max(max, Number(m.key.slice(partRole.length + 1))), 0);
          key = `${partRole}-${n + 1}`;
        }
        mkdir(join(teamDir(next.id), 'members'));
        path = join(teamDir(next.id), 'members', `${key}.json`);
      }
      team = next;
      cwd = ctx.cwd;
      stopped = false;
      const now = Date.now();
      finished = false;
      initialBrief = undefined;
      taskResolved = lead || (!!previous?.task?.trim() && !isRevivalNotice(previous.task));
      oldSessionName = !taskResolved ? ctx.sessionManager.getSessionName() : undefined;
      oldBrief = !taskResolved ? ctx.sessionManager.getBranch().flatMap(e => e.type === 'message' && e.message.role === 'user'
        ? [typeof e.message.content === 'string' ? e.message.content : e.message.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n')] : [])
        .find(text => text.trim() && !isRevivalNotice(text)) : undefined;
      const task = taskResolved ? previous?.task : previous ? resumedTaskLabel(partRole, previous.task, oldSessionName, oldBrief) : undefined;
      row = { key, role: partRole, sessionId, sessionFile, pid: process.pid, at: now, startedAt: now,
        processIdentity: lead ? processIdentity(process.pid) : undefined, state: 'idle', tokens: previous?.tokens ?? 0,
        model: lastModel ?? (ctx.model && `${ctx.model.provider}/${ctx.model.id}`), level: lastLevel ?? pi.getThinkingLevel(), fallback,
        task, progress: progress(), sideEffects: previous?.sideEffects ?? false, changedPaths: previous?.changedPaths };
      diff(); persist(true);
    });
    if (lead && !timer) timer = setInterval(() => {
      try { if (row) row.level = pi.getThinkingLevel(); diff(); persist(); }
      catch (e) { warnWrite(e); }
    }, 2_000).unref();
  };
  // Register before the row's tool hooks so they can include the start/end snapshot in their
  // normal write. Only timer ticks need an extra write for members (leads already heartbeat).
  const progress = trackTestProgress(pi, event => {
    if (row) {
      row.progress = progress();
      if (event === 'timer' && !lead) {
        try { persist(); } catch { /* Progress ticks are best-effort, unlike tool lifecycle writes. */ }
      }
    }
    onProgress?.();
  });
  if (initialTeam) pi.on('session_start', (_event, ctx) => start(ctx, initialTeam));
  pi.on('model_select', event => {
    if (!lead || !row) return;
    row.model = `${event.model.provider}/${event.model.id}`;
    row.level = pi.getThinkingLevel();
    persist();
  });
  pi.on('before_agent_start', e => {
    if (!taskResolved && row && e.messageType === 'user') initialBrief ??= e.prompt;
  });
  pi.on('agent_start', (_e, ctx) => {
    // pi-subagents sets the child session name during before_agent_start, not at session_start.
    if (!taskResolved && row && team && initialBrief !== undefined) {
      const manager = ctx.sessionManager;
      const { role, sessionFile } = row;
      const agent = team.kind === 'main' ? `pi-team.${role}` : `pi-team.${team.preset}-${role}`;
      const parent = manager.getHeader()?.parentSession ?? (team.kind === 'main' ? getLead(team.id)?.sessionFile : undefined);
      const scopedAgent = `${agent}.team-${team.id}`;
      const fromLaunch = (brief: string) => parentTaskLabel(parent, sessionFile, agent, scopedAgent, brief);
      if (isRevivalNotice(initialBrief)) {
        const label = oldBrief ? fromLaunch(oldBrief) : undefined;
        row.task = resumedTaskLabel(row.role, label ? taskLabel(label, '') : undefined, oldSessionName, oldBrief, manager.getSessionName(), revivalFollowUp(initialBrief));
      } else {
        row.task = sessionTaskLabel(manager.getSessionName(), initialBrief) ?? taskLabel(fromLaunch(initialBrief), initialBrief);
      }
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
      step: summarizeStep(e.toolName, e.args, cwd, process.env.HOME), stepSince };
    activeTools.set(e.toolCallId, active);
    showTool(active);
    if (['write', 'edit', 'bash'].includes(e.toolName)) row.sideEffects = true;
    if ((e.toolName === 'write' || e.toolName === 'edit') && typeof target === 'string') {
      const file = pathPreview(relative(cwd, resolve(cwd, target)) || '.');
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
    if (!row || !team) return;
    activeTools.clear();
    showTool();
    if (e.aborted) { update(lead ? 'idle' : 'stopped'); return; }
    if (terminal?.stopReason === 'error') {
      row.error = maskSecrets(terminal.errorMessage ?? 'Provider request failed.');
      if (!lead && row.model && terminal !== failure && getTeam(team.id)) {
        recordFailure(team.id, row.key, row.model, row.error, row.sideEffects);
        failure = terminal;
      }
      update(lead ? 'idle' : 'failed');
    } else {
      row.error = undefined;
      if (terminal) row.result = maskSecrets(terminal.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n')).slice(0, 16_384);
      diff(true); update(lead ? finished ? 'done' : 'idle' : 'done');
    }
  });
  const stop = () => {
    clearInterval(timer); timer = undefined;
    if (!row) return;
    activeTools.clear();
    showTool();
    if (!row.progress?.finished) row.progress = undefined;
    try {
      if (row.state === 'done' || row.state === 'failed') { row.pid = 0; persist(); }
      else update('stopped');
    } finally {
      stopped = true;
      if (!initialTeam) { row = undefined; team = undefined; }
    }
  };
  pi.on('session_shutdown', stop);
  return { start, stop, row: () => row, owner: () => row && team ? { team: team.id, key: row.key } : undefined, update, routed, progress,
    reopened: () => {
      if (!lead || !finished) return;
      finished = false;
      if (row?.state === 'done') update('working');
    },
  };
}
