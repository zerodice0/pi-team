import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { EVENTS } from './names.ts';

type Blockers = { noRun: boolean; clear: boolean };
const object = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};

export function querySwitchBlockers(pi: ExtensionAPI, ctx: ExtensionContext, timeout = 125): Promise<Blockers | undefined> {
  const id = randomUUID();
  // Upstream keys its inventory by the file path where one exists.
  const session = () => ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId();
  const owner = session();
  return new Promise(resolve => {
    let done = false;
    const finish = (result?: Blockers) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dispose();
      resolve(result);
    };
    const timer = setTimeout(() => finish(), timeout);
    const dispose = pi.events.on(`${EVENTS.rpcReplyPrefix}${id}`, raw => {
      const reply = object(raw);
      if (reply.version !== 1 || reply.requestId !== id || reply.success !== true) { finish(); return; }
      const b = object(object(reply.data).sessionSwitchBlockers);
      try {
        if (b.version !== 1 || b.sessionId !== owner || owner !== session() ||
          typeof b.activeRunCount !== 'number' || !Number.isSafeInteger(b.activeRunCount) || b.activeRunCount < 0 ||
          typeof b.hasNestedWork !== 'boolean' || typeof b.hasPendingResults !== 'boolean' ||
          typeof b.hasPendingSupervisorRequest !== 'boolean') { finish(); return; }
        const noRun = b.activeRunCount === 0 && !b.hasNestedWork;
        finish({ noRun, clear: noRun && !b.hasPendingResults && !b.hasPendingSupervisorRequest });
      } catch { finish(); }
    });
    try { pi.events.emit(EVENTS.rpcRequest, { version: 1, requestId: id, method: 'status', params: { includeSessionSwitchBlockers: true } }); }
    catch { finish(); }
  });
}
