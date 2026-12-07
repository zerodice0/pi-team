import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type RecordValue = Record<string, unknown>;
const record = (raw: unknown): RecordValue => raw !== null && typeof raw === 'object' ? raw as RecordValue : {};
const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;

// This is a local estimate, not pi-subagents' private work inventory. Its switch hook still runs.
export function trackHandoffWork(pi: ExtensionAPI) {
  const foreground = new Set<string>(), background = new Set<string>(), notices = new Set<string>();
  let current: ExtensionContext | undefined;
  let untracked = false;
  let existing = false;
  let unresolvedNested = false;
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
  pi.on('session_start', (_event, ctx) => {
    current = ctx;
    existing = ctx.sessionManager.getEntries().some(e => e.type === 'message' ||
      (e.type === 'custom_message' && e.customType !== 'pi-handoff'));
  });
  const off = [
    pi.events.on('task:subagent:lifecycle', raw => {
      const { id, status } = record(raw);
      const key = text(id);
      if (!key) { untracked = true; return; }
      if (status === 'started') foreground.add(key);
      else if (status === 'completed' || status === 'failed' || status === 'aborted') foreground.delete(key);
      else untracked = true;
    }),
    pi.events.on('subagent:async-started', raw => {
      const { id, runId, sessionId } = record(raw);
      if (!owned(sessionId)) return;
      const key = text(runId) ?? text(id);
      if (key) background.add(key); else untracked = true;
    }),
    pi.events.on('subagent:async-complete', raw => {
      const { id, runId, sessionId, awaitedByWorkflow, nestedChildren } = record(raw);
      const key = text(runId) ?? text(id);
      if (!owned(sessionId) && !(key && background.has(key))) return;
      if (!key) { untracked = true; return; }
      background.delete(key);
      checkNested(nestedChildren);
      if (awaitedByWorkflow !== true) notices.add(key);
    }),
    pi.events.on('subagent:foreground-complete', raw => {
      const { id, runId, sessionId } = record(raw);
      if (!owned(sessionId)) return;
      const key = text(runId) ?? text(id);
      if (key) notices.add(key); else untracked = true;
    }),
  ];
  pi.on('session_shutdown', () => { for (const dispose of off) dispose?.(); current = undefined; });
  const noRun = () => !untracked && !unresolvedNested && foreground.size === 0 && background.size === 0 &&
    // After restart/reload we might have missed launch events belonging to this session.
    !(existing && pi.getAllTools().some(t => t.name === 'subagent' || t.name === 'subagents_enable'));
  const clear = (ctx: ExtensionContext) => {
    if (!noRun()) return false;
    const pending = new Set<string>(), entered = new Set<string>(), delivered = new Set<string>();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === 'custom_message') {
        const details = record(entry.details);
        if (entry.customType === 'subagent_supervisor_request' && details.expectsReply !== false) {
          const id = text(details.requestId) ?? text(details.id);
          if (!id) return false;
          pending.add(id);
        } else if (entry.customType === 'subagent-notify') {
          if (typeof entry.content === 'string') entered.add(entry.content);
          if (Array.isArray(details.runs)) for (const raw of details.runs) {
            const id = text(record(raw).runId);
            if (id) delivered.add(id);
          }
        }
      } else if (entry.type === 'custom' && entry.customType === 'subagent_supervisor_reply') {
        const id = text(record(entry.data).requestId);
        if (id) pending.delete(id);
      }
    }
    if (pending.size || [...notices].some(id => !delivered.has(id))) return false;
    return !ctx.sessionManager.getBranch().some(e => {
      if (e.type !== 'custom' || e.customType !== 'subagent-notify-pending') return false;
      const content = record(record(e.data).message).content;
      return typeof content !== 'string' || !entered.has(content);
    });
  };
  return { noRun, clear };
}
