import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { basename, join, relative, resolve } from 'node:path';
import { diffStatAsync, errorCode, getLead, getTeam, isLive, locked, members, mkdir, readJson, RegistryLockBusy, root, teamDir, writeJson, type Participant, type Team } from './registry.ts';
import { recordFailure } from './presets.ts';
import { mainLeadLive, processIdentity } from './main-team.ts';
import { isRevivalNotice, maskSecrets, pathPreview, summarizeStep, taskLabel } from './step.ts';
import type { TestProgress } from './progress.ts';
import { trackTestProgress } from './test-progress.ts';
import { RUN_DIR_ENV } from './runtime/index.ts';

// A member started by the runtime knows its run: the id from its environment, the label from the run spec.
function runOfMember() {
  const dir = process.env[RUN_DIR_ENV];
  const label = dir ? readJson<{ label?: unknown }>(join(dir, 'spec.json'))?.label : undefined;
  return { runId: process.env.PI_TEAM_RUN_ID || undefined, label: typeof label === 'string' && label.trim() ? label : undefined };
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
      const run = lead ? undefined : runOfMember();
      // A resumed member keeps the task it showed; a new one shows its launch label, or its brief once it starts.
      const kept = previous?.task?.trim() && !isRevivalNotice(previous.task) ? previous.task : undefined;
      const task = kept ?? (run?.label ? taskLabel(run.label, '') : undefined);
      taskResolved = lead || !!task;
      row = { key, role: partRole, sessionId, sessionFile, pid: process.pid, at: now, startedAt: now, ...(run?.runId ? { runId: run.runId } : {}),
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
  pi.on('agent_start', () => {
    if (!taskResolved && row && initialBrief !== undefined) {
      row.task = taskLabel(undefined, initialBrief);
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
    const safePath = typeof target === 'string' ? pathPreview(target) : undefined;
    // When a path exceeds the record's limit, keep its filename rather than its first directories.
    const path = safePath && (safePath.length > 240 ? basename(safePath).slice(0, 240) : safePath);
    const active = { tool: maskSecrets(e.toolName), path, step: summarizeStep(e.toolName, e.args, cwd, process.env.HOME), stepSince };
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
