import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { ANSWER_ENTRY, EVENTS, LAUNCH_TOOL, LOADER_TOOL, QUESTION_MESSAGE, querySwitchBlockers, RESULT_MESSAGE, RESULT_PENDING, SUPERVISOR_TOOL } from '../runtime/index.ts';

type RecordValue = Record<string, unknown>;
const record = (raw: unknown): RecordValue => raw !== null && typeof raw === 'object' ? raw as RecordValue : {};
const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;

// The incoming extension can be a new module instance, and session_start can precede setup.
const AUTOMATIC_TARGETS = Symbol.for('pi-team.automatic-handoff-targets');
const shared = globalThis as { [AUTOMATIC_TARGETS]?: Map<string, string> };
export function expectAutomaticHandoff(from: string, to: string) {
  const targets = shared[AUTOMATIC_TARGETS] ??= new Map();
  targets.set(to, from);
  return () => { if (targets.get(to) === from) targets.delete(to); };
}

// This is a local estimate, not pi-subagents' private work inventory. Its switch hook still runs.
export function trackHandoffWork(pi: ExtensionAPI) {
  const foreground = new Set<string>(), background = new Set<string>(), notices = new Set<string>();
  let current: ExtensionContext | undefined;
  let untracked = false;
  let existing = false;
  let unresolvedNested = false;
  let revision = 0;
  let snapshot: Awaited<ReturnType<typeof querySwitchBlockers>>;
  const changed = () => { revision++; snapshot = undefined; };
  const checkNested = (children: unknown) => {
    if (children === undefined) return;
    if (!Array.isArray(children) || children.some(raw => {
      const c = record(raw);
      return !['complete', 'completed', 'failed', 'aborted', 'stopped', 'cancelled'].includes(String(c.state ?? c.status));
    })) unresolvedNested = true;
    if (Array.isArray(children)) for (const raw of children) checkNested(record(raw).children);
  };
  const owned = (owner: unknown) => owner === undefined || owner === current?.sessionManager.getSessionId() ||
    owner === current?.sessionManager.getSessionFile();
  pi.on('session_start', (event, ctx) => {
    current = ctx;
    changed();
    const targets = shared[AUTOMATIC_TARGETS];
    const file = event.reason === 'new' && ctx.sessionManager.getSessionFile();
    // Only a just-approved automatic switch can start with the same estimate as a fresh session.
    // Reopening a handoff file later does not prove that its background work has stopped.
    const automatic = !!file && !!event.previousSessionFile && targets?.get(file) === event.previousSessionFile;
    if (automatic) targets?.delete(file);
    existing = !automatic && ((event.reason !== undefined && event.reason !== 'startup') ||
      ctx.sessionManager.getEntries().some(e => e.type === 'message' || (e.type === 'custom_message' && e.customType !== 'pi-handoff')));
  });
  const off = [
    pi.events.on(EVENTS.lifecycle, raw => {
      changed();
      const { id, status } = record(raw);
      const key = text(id);
      if (!key) { untracked = true; return; }
      if (status === 'started') foreground.add(key);
      else if (status === 'completed' || status === 'failed' || status === 'aborted') foreground.delete(key);
      else untracked = true;
    }),
    pi.events.on(EVENTS.asyncStarted, raw => {
      const { id, runId, sessionId } = record(raw);
      if (!owned(sessionId)) return;
      changed();
      const key = text(runId) ?? text(id);
      if (key) background.add(key); else untracked = true;
    }),
    pi.events.on(EVENTS.asyncComplete, raw => {
      const { id, runId, sessionId, awaitedByWorkflow, intercomDelivered, nestedChildren } = record(raw);
      const key = text(runId) ?? text(id);
      if (!owned(sessionId) && !(key && background.has(key))) return;
      changed();
      if (!key) { untracked = true; return; }
      background.delete(key);
      checkNested(nestedChildren);
      if (awaitedByWorkflow !== true && intercomDelivered !== true) notices.add(key);
    }),
    pi.events.on(EVENTS.foregroundComplete, raw => {
      const { id, runId, sessionId } = record(raw);
      if (!owned(sessionId)) return;
      changed();
      const key = text(runId) ?? text(id);
      if (key) notices.add(key); else untracked = true;
    }),
  ];
  pi.on('tool_call', e => { if (e.toolName === LAUNCH_TOOL || e.toolName === SUPERVISOR_TOOL) changed(); });
  pi.on('session_shutdown', () => { changed(); for (const dispose of off) dispose?.(); current = undefined; });
  const available = () => pi.getAllTools().some(t => t.name === LAUNCH_TOOL || t.name === LOADER_TOOL);
  const refresh = async (ctx: ExtensionContext) => {
    const generation = ++revision;
    snapshot = undefined;
    const reply = await querySwitchBlockers(pi, ctx, available() ? 125 : 15);
    if (current && generation === revision) snapshot = reply;
  };
  const noRun = () => foreground.size === 0 && background.size === 0 &&
    (snapshot?.noRun ?? (!untracked && !unresolvedNested && !(existing && available())));
  const clear = (ctx: ExtensionContext) => {
    if (!noRun()) return false;
    const pending = new Set<string>(), entered = new Set<string>(), delivered = new Set<string>();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === 'custom_message') {
        const details = record(entry.details);
        if (entry.customType === QUESTION_MESSAGE && details.expectsReply !== false) {
          const id = text(details.requestId) ?? text(details.id);
          if (!id) return false;
          pending.add(id);
        } else if (entry.customType === RESULT_MESSAGE) {
          if (typeof entry.content === 'string') entered.add(entry.content);
          if (Array.isArray(details.runs)) for (const raw of details.runs) {
            const id = text(record(raw).runId);
            if (id) delivered.add(id);
          }
        }
      } else if (entry.type === 'custom' && entry.customType === ANSWER_ENTRY) {
        const id = text(record(entry.data).requestId);
        if (id) pending.delete(id);
      }
    }
    if (pending.size) return false;
    if (snapshot) return snapshot.clear;
    if ([...notices].some(id => !delivered.has(id))) return false;
    return !ctx.sessionManager.getBranch().some(e => {
      if (e.type !== 'custom' || e.customType !== RESULT_PENDING) return false;
      const content = record(record(e.data).message).content;
      return typeof content !== 'string' || !entered.has(content);
    });
  };
  return { noRun, clear, refresh };
}
