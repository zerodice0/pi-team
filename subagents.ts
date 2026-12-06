import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Participant } from './registry.ts';
import { ago } from './disk.ts';
import { clip, glyph, modelName, oneLine, spin, type Line } from './frame.ts';

export type Launch = {
  agent?: string; action?: string; model?: unknown; output?: unknown; workflow?: unknown; options?: Launch;
  tasks?: Launch[]; chain?: (Launch & { parallel?: Launch[] })[];
};
export const hasWorkflow = (input: Launch) => Object.hasOwn(input, 'workflow') || !!input.options && Object.hasOwn(input.options, 'workflow');
export const directMemberCall = (agent: string) =>
  `Do not pass workflow to launch a team member directly. Use subagent(${JSON.stringify({ agent, task: '<your brief>' })}).`;

// Groups of children that can launch together. Scripted workflows resolve their children inside
// pi-subagents, after this tool-call boundary; only structured children are visible here.
export function launchGroups(input: Launch) {
  const array = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value.filter(Boolean) : [];
  return [
    [...(input.agent ? [input] : []), ...array(input.tasks ?? input.options?.tasks)],
    ...array(input.chain ?? input.options?.chain).map(step => step.parallel ? array(step.parallel) : [step]),
  ];
}
export function resolveLaunchOutput(input: Launch, cwd: string) {
  // Structured tasks and chain take one output on the enclosing call, not on individual steps.
  // pi-subagents derives their child paths from this aggregate path.
  for (const args of [input, input.options]) {
    const output = args?.output;
    if (args && typeof output === 'string' && output && !['null', 'true', 'false'].includes(output) && !isAbsolute(output)) {
      args.output = resolve(cwd, output);
    }
  }
}

// This session's background subagents for the side panel, read through pi-subagents' in-process RPC
// (docs/extension-api.md, "Refresh a host view without polling"): one `status` read when the panel
// opens, then one more after any change event, coalesced. Nothing is read while the panel is hidden.
interface Activity { currentTool?: string; currentToolStartedAt?: number; turnCount?: number }
interface SnapshotNode {
  id?: string; kind: string; label: string; state: string; agent?: string; model?: string; thinking?: string;
  startedAt?: number; endedAt?: number; activity?: Activity; children?: SnapshotNode[];
}
interface FleetEntry {
  key: string; agent: string; role?: string; model?: string; effort?: string; goal?: string; startedAt: number;
  tokens?: { input?: number; output?: number; total?: number };
}
interface StatusData { fleet?: { entries?: FleetEntry[] }; asyncSnapshot?: { runs?: SnapshotNode[] } }
export interface SubRow {
  agent: string; label: string; state: 'running' | 'queued' | 'done' | 'failed' | 'stopped';
  tool?: string; toolSince?: number; turns?: number; model?: string; level?: string; startedAt?: number;
  runId?: string; childId?: string; runKind?: string; endedAt?: number;
}
export interface SubData { rows: SubRow[]; tokens: number }
type FeedData = SubData & { fleet: FleetEntry[] };

const REQUEST = 'subagents:rpc:v1:request';
const REPLY = 'subagents:rpc:v1:reply:';
const CHANGES = ['subagents:rpc:v1:ready', 'subagent:jobs-changed', 'subagent:async-started', 'subagent:child-status', 'subagent:async-complete', 'subagent:process-terminal'];
const COALESCE_MS = 250;

function exactRunStatus(pi: ExtensionAPI, id: string) {
  return new Promise<string>(resolve => {
    const requestId = randomUUID();
    const finish = (text = '') => { clearTimeout(timer); off(); resolve(text); };
    const off = pi.events.on(`${REPLY}${requestId}`, raw => {
      const reply = raw as { success?: boolean; data?: { text?: string }; error?: { code?: string; message?: string } };
      finish(reply.success ? reply.data?.text : reply.error?.code === 'not_found' ? 'Run not found.' : reply.error?.message);
    });
    // A hint must not prevent the original result from returning if no RPC responder is loaded.
    const timer = setTimeout(finish, 500);
    pi.events.emit(REQUEST, { version: 1, requestId, method: 'status', params: { id } });
  });
}

const readRunState = (text: string) => {
  const header = /^Run: ([\w.-]+)[ \t]*\r?\n(?:[^\r\n]+\r?\n){0,4}?State: (running|live foreground|remembered foreground|queued|complete|completed|done|failed|paused|stopped)[ \t]*\r?$/im.exec(text);
  if (header) {
    let state = header[2].toLowerCase();
    if (state === 'live foreground') state = 'running';
    if (state === 'remembered foreground') {
      if (!/^Revive(?: child)?:/m.test(text)) return;
      state = 'finished';
    }
    return { id: header[1], state };
  }
  if (/\b(?:not found|no (?:such|async) run|unknown (?:async )?run)\b/i.test(text)) return { state: 'unknown' };
  if (/\bwas stopped and cannot be resumed\b/i.test(text)) return { state: 'stopped' };
  if (/\b(?:is still running|is already running|is running and cannot be resumed|not (?:yet )?(?:finished|completed))\b/i.test(text)) return { state: 'running' };
  const terminal = /\bis (complete|completed|finished|done|failed|paused|stopped) and cannot be steered\b/i.exec(text);
  if (terminal) return { state: terminal[1].toLowerCase() };
};

// Let pi-subagents validate ownership and eligibility. Supplement its result, never substitute a
// guess from a directory name or block a valid foreground action.
export async function teamRunHint(pi: ExtensionAPI, e: ToolResultEvent) {
  if (e.toolName !== 'subagent') return;
  const { action, id, runId, view, options } = e.input;
  const target = action === 'steer' ? runId ?? id : id ?? runId;
  const index = (options as { index?: unknown } | undefined)?.index ?? e.input.index;
  if (!['resume', 'steer', 'status'].includes(String(action)) || typeof target !== 'string' || !target ||
      !e.isError && (action !== 'status' || view || (options as { view?: unknown } | undefined)?.view)) return;
  const original = e.content.find(c => c.type === 'text')?.text ?? '';
  let statusText = original;
  let status = readRunState(statusText);
  if (!status && e.isError && /\b(?:no (?:active |running |live )?foreground|not a live workflow-owned child|is not running or queued and cannot be steered)\b/i.test(original)) {
    statusText = await exactRunStatus(pi, target);
    status = readRunState(statusText);
  }
  if (!status) return;
  const run = status.id ?? target;
  const label = `Run ${JSON.stringify(run)}`;
  const revive = /^Revive(?: child)?: (subagent\([^\r\n]+)$/m.exec(statusText)?.[1] ??
    `subagent(${JSON.stringify({ action: 'resume', id: run, message: '<follow-up>',
      ...(typeof index === 'number' && Number.isInteger(index) && index >= 0 ? { options: { index } } : {}) })})`;
  const hint = status.state === 'unknown'
    ? `${label} is not in the current run list. List this session's team runs with subagent({"action":"status"}) and copy the exact run id.`
    : ['running', 'queued'].includes(status.state)
      ? `${label} is ${status.state}. For a team member, use team_peers to find its member key and team_send to send mail.`
      : status.state === 'stopped' || /^Resume: (?:unavailable|not available)/im.test(statusText)
        ? `${label} cannot be resumed. Read its saved result or start a new run if needed.`
        : /^Resume: use the external-job follow-up hint/im.test(statusText)
          ? `${label} is ${status.state}. Use the external-job follow-up shown in its status.`
          : `${label} is ${status.state}. To continue it, use ${revive}.`;
  return { content: [...e.content, { type: 'text' as const, text: hint }] };
}
const TIMEOUT_MS = 5000;

const stateOf = (s: string): SubRow['state'] =>
  s === 'running' ? 'running' : s === 'queued' ? 'queued' : s === 'complete' ? 'done' : s === 'paused' || s === 'stopped' ? 'stopped' : 'failed';
// One row per child: a single or parallel run lists its steps; a workflow is one row of its own.
export function rowsOf(runs: SnapshotNode[], skip: (agent: string) => boolean, workflowSteps = false): SubRow[] {
  const rows: SubRow[] = [];
  for (const run of runs) {
    const steps = run.kind !== 'workflow' || workflowSteps ? (run.children ?? []).filter(c => c.kind === 'step') : [];
    for (const n of steps.length ? steps : [run]) {
      const agent = n.agent ?? n.label;
      if (skip(agent)) continue;
      const a = n.activity ?? run.activity;
      rows.push({
        agent, label: n.label, state: stateOf(n.state), tool: a?.currentTool, toolSince: a?.currentToolStartedAt, turns: a?.turnCount,
        model: n.model, level: n.thinking, startedAt: n.startedAt ?? run.startedAt,
        runId: run.id, childId: n.id, runKind: run.kind, endedAt: n.endedAt ?? run.endedAt,
      });
    }
  }
  return rows;
}

export function subagentFeed(pi: ExtensionAPI, skip: (agent: string) => boolean, changed: () => void, options: { workflowSteps?: boolean } = {}) {
  let data: FeedData = { rows: [], tokens: 0, fleet: [] };
  let active = false;
  let reading = false;
  let again = false;
  let timer: NodeJS.Timeout | undefined;
  let cancelRead: (() => void) | undefined;
  let unsubscribe: (() => void)[] = [];
  const read = () => {
    if (!active) return;
    if (reading) { again = true; return; }
    reading = true;
    const requestId = randomUUID();
    let off = () => {};
    const done = () => {
      off(); clearTimeout(limit); reading = false; cancelRead = undefined;
      if (again) { again = false; schedule(); }
    };
    // Without pi-subagents nobody answers; the panel then simply has no subagents to show.
    const limit = setTimeout(done, TIMEOUT_MS);
    limit.unref?.();
    cancelRead = done;
    off = pi.events.on(`${REPLY}${requestId}`, raw => {
      const reply = raw as { success?: boolean; data?: StatusData };
      done();
      if (reply.success && reply.data) {
        const fleet = (reply.data.fleet?.entries ?? []).filter(e => !skip(e.agent));
        data = {
          rows: rowsOf(reply.data.asyncSnapshot?.runs ?? [], skip, options.workflowSteps), fleet,
          tokens: fleet.reduce((sum, e) => sum + (e.tokens?.total ?? 0), 0),
        };
        changed();
      }
    });
    pi.events.emit(REQUEST, { version: 1, requestId, method: 'status', params: {} });
  };
  const schedule = () => {
    if (!active || timer) return;
    timer = setTimeout(() => { timer = undefined; read(); }, COALESCE_MS);
    timer.unref?.();
  };
  return {
    data: () => data,
    start() {
      if (active) return;
      active = true;
      unsubscribe = CHANGES.map(name => pi.events.on(name, schedule));
      read();
    },
    stop() {
      active = false;
      for (const off of unsubscribe) off();
      unsubscribe = [];
      clearTimeout(timer); timer = undefined; cancelRead?.();
      data = { rows: [], tokens: 0, fleet: [] };
    },
  };
}

export function runHasSession(runId: string, sessionFile?: string) {
  return !!sessionFile?.split('/').some(segment => segment === runId || segment === `async-${runId}`);
}
// pi-subagents keeps one folder per async run with a status.json naming each step's session file.
// A revived run gets a new run id but its child goes on writing the session file of the run it
// was revived from (through a whole chain of revivals), so the run id is not in the file's path.
const runsRoot = () => join(process.env.PI_SUBAGENTS_TEMP_ROOT?.trim() || join(tmpdir(), `pi-subagents-uid-${userInfo().uid}`), 'async-subagent-runs');
const stepSessions = new Map<string, { at: number; files: (string | undefined)[] }>();
export function runSessionFiles(runId: string, root = runsRoot(), now = Date.now()): (string | undefined)[] {
  const key = `${root}\0${runId}`;
  const cached = stepSessions.get(key);
  // A run's session files never change once known; an unreadable status is asked again shortly.
  if (cached && (cached.files.some(Boolean) || now - cached.at < 2_000)) return cached.files;
  let files: (string | undefined)[] = [];
  try {
    if (/^[\w.-]+$/.test(runId)) {
      const status = JSON.parse(readFileSync(join(root, runId, 'status.json'), 'utf8')) as { sessionFile?: unknown; steps?: { sessionFile?: unknown }[] };
      files = (status.steps ?? []).map(s => typeof s?.sessionFile === 'string' ? s.sessionFile : undefined);
      if (!files.some(Boolean) && typeof status.sessionFile === 'string') files = [status.sessionFile];
    }
  } catch { /* not written yet, or pi-subagents keeps its runs elsewhere */ }
  stepSessions.set(key, { at: now, files });
  if (stepSessions.size > 256) stepSessions.delete(stepSessions.keys().next().value!);
  return files;
}
export function hasParticipantRow(row: SubRow, participants: readonly Pick<Participant, 'role' | 'sessionFile'>[],
  sessionsOf: (runId: string) => (string | undefined)[] = runSessionFiles) {
  // Async child session files are nested under the run ID. A different launch of the same role
  // is not proof that this child registered (for example, one child failed to start its extension).
  const role = row.agent.replace(/^pi-team\./, '');
  const index = /^step:(\d+)$/.exec(row.childId ?? '')?.[1];
  if (!row.agent.startsWith('pi-team.') || !row.runId || row.runKind === 'workflow' || index === undefined) return false;
  const mine = participants.filter(p => p.role === role && p.sessionFile);
  if (mine.some(p => runHasSession(row.runId!, p.sessionFile) &&
    p.sessionFile!.split('/').some(part => part === `run-${index}` || part === `parallel-${index}`))) return true;
  // Revived runs: compare the step's own session file with the rows'.
  if (!mine.length) return false;
  const file = sessionsOf(row.runId)[Number(index)];
  return !!file && mine.some(p => p.sessionFile === file);
}

const short = (agent: string) => agent.replace(/^pi-team\./, '');
const tokens = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
const NAME = 10;
const since = (ms: number) => ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : ago(ms);
const STATS = 22;
function doing(r: SubRow, now: number) {
  if (r.state === 'queued') return 'queued';
  if (!r.tool) return 'thinking';
  const secs = r.toolSince ? Math.floor((now - r.toolSince) / 1000) : 0;
  return secs >= 5 ? `${r.tool} ${since(secs * 1000)}` : r.tool;
}
// Two lines per live child (what it is doing and its model; its label, turns and age), then the
// finished ones folded into a line per outcome. Empty when nothing ran.
export function subagentLines(d: SubData, inner: number, now = Date.now()): Line[] {
  if (!d.rows.length) return [];
  const live = d.rows.filter(r => r.state === 'running' || r.state === 'queued');
  const running = live.filter(r => r.state === 'running').length;
  const lines: Line[] = [{
    left: [[running ? spin(0, now) : '⋮', running ? 'ok' : 'label'], [' '], ['subagents', 'name', true]],
    right: [[[running && `${running} running`, live.length - running && `${live.length - running} queued`, d.tokens && `${tokens(d.tokens)} tok`].filter(Boolean).join(' · '), 'label']],
  }];
  for (const [i, r] of live.entries()) {
    const [mark, tone] = r.state === 'running' ? [spin(i + 1, now), glyph.working[1]] : glyph.starting;
    lines.push({
      left: [['    '], [mark, tone], [' '], [clip(short(r.agent), NAME).padEnd(NAME), 'name'], [' '], [doing(r, now), 'name']],
      right: [[modelName(r.model, r.level), 'label']],
    });
    const stats = [r.turns != null && `${r.turns} turns`, r.startedAt && since(now - r.startedAt)].filter(Boolean).join(' · ');
    const label = r.label !== r.agent ? oneLine(r.label) : '';
    if (label || stats) lines.push({ left: [['      '], [clip(label, inner - 6 - STATS - 1), 'label']], right: [[stats, 'label']] });
  }
  for (const [state, title] of [['done', 'finished'], ['failed', 'failed'], ['stopped', 'stopped']] as const) {
    const ended = d.rows.filter(r => r.state === state);
    if (!ended.length) continue;
    const [mark, tone] = glyph[state];
    lines.push({ left: [['    '], [mark, tone], [' '], [`${ended.length} ${title}: ${ended.map(r => r.label !== r.agent ? oneLine(r.label) : short(r.agent)).join(', ')}`, 'label']] });
  }
  return lines;
}

// pi-subagents' under-editor async widget repeats what the panel shows, so it gives way while the
// panel is on screen. pi-subagents reads its `asyncWidget` setting once and has no runtime switch,
// and pi has no API to hide another extension's widget, so this wraps the session's shared
// ctx.ui.setWidget: the widget pi-subagents mounts under its key renders no lines while `hidden()`
// holds and is otherwise untouched (its updates, mouse folding and dispose still reach it). If a
// later pi-subagents renames the key, nothing is wrapped and the widget simply stays.
const ASYNC_WIDGET = 'subagent-async';
const HOOK = Symbol.for('pi-team.async-widget');
type Ui = ExtensionContext['ui'] & { [HOOK]?: true };
type Hidden = () => boolean;
const shared = globalThis as { [HOOK]?: { hidden: Hidden; mounted: number } };
// Pass a context from an event handler: its ui is the object every extension's ctx.ui returns. A
// shortcut's or command's context can carry another copy, and wrapping that one would miss
// pi-subagents' calls.
export function quietAsyncWidget(ctx: ExtensionContext, hidden: Hidden) {
  // A reloaded pi-team replaces the predicate; the wrapper reads whichever is current.
  const state = shared[HOOK] ??= { hidden, mounted: 0 };
  state.hidden = hidden;
  const ui = ctx.ui as Ui;
  if (!ui[HOOK]) {
    const original = ui.setWidget.bind(ui) as (key: string, content: unknown, options?: unknown) => void;
    ui[HOOK] = true;
    (ui as { setWidget: unknown }).setWidget = (key: string, content: unknown, options?: unknown) => {
      if (key !== ASYNC_WIDGET || typeof content !== 'function') return original(key, content, options);
      return original(key, (tui: { requestRender(): void }, theme: unknown) => {
        const inner = (content as (tui: unknown, theme: unknown) => { render(width: number): string[]; dispose?(): void })(tui, theme);
        state.mounted++;
        return new Proxy(inner, {
          get(target, prop) {
            if (prop === 'render') return (width: number) => state.hidden() ? [] : target.render(width);
            if (prop === 'dispose') return () => { state.mounted--; target.dispose?.(); };
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }, options);
    };
  }
  // A widget mounted before the wrapper existed cannot be hidden; drop it so pi-subagents mounts it
  // again through the wrapper on its next update (it remounts whenever its mounted widget is gone).
  if (!state.mounted) ui.setWidget(ASYNC_WIDGET, undefined);
}
