import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { EVENTS } from './names.ts';

export interface Registration { dispose(): void }

/**
 * Register a member definition under `name` for this session. Throws when pi-subagents is missing
 * or rejects the definition. `context` names the caller in the error for a missing runtime.
 */
export function registerMemberAgent(pi: ExtensionAPI, name: string, definition: object, context = 'pi-team'): Registration {
  const request: { version: 1; name: string; definition: object; result?: { ok: true; registration: Registration } | { ok: false; error: Error } } = {
    version: 1, name, definition,
  };
  pi.events.emit(EVENTS.registerAgent, request);
  if (!request.result) throw new Error(`${context} requires the pi-subagents 0.90 runtime agent API.`);
  if (!request.result.ok) throw request.result.error;
  return request.result.registration;
}

interface RequiredExtensionAPI {
  registerRequiredChildExtensions(input: { sessionId: string; extensions: { id: string; path: string }[]; requireForAllRunners: boolean }): Registration;
}
async function requiredExtensions(): Promise<RequiredExtensionAPI> {
  const resolver = createRequire(join(getAgentDir(), 'npm', 'package.json'));
  const entry = resolver.resolve('pi-subagents/required-child-extensions');
  return import(pathToFileURL(entry).href);
}
/**
 * Load `path` into every member this session launches, on every runner. Resolve the returned
 * function once at load (it imports pi-subagents), then call it at each session start.
 */
export async function memberExtensionRequirer() {
  const required = await requiredExtensions();
  return (sessionId: string, id: string, path: string): Registration =>
    required.registerRequiredChildExtensions({ sessionId, extensions: [{ id, path }], requireForAllRunners: true });
}

/** One status read for the token and model figures of this session's members. */
export function requestFleet<T>(pi: ExtensionAPI, onEntries: (entries: T[]) => void): () => void {
  const requestId = randomUUID();
  const off = pi.events.on(`${EVENTS.rpcReplyPrefix}${requestId}`, value => {
    off();
    const r = value as { success?: boolean; data?: { fleet?: { entries?: T[] } } };
    if (r.success && Array.isArray(r.data?.fleet?.entries)) onEntries(r.data.fleet.entries);
  });
  pi.events.emit(EVENTS.rpcRequest, { version: 1, requestId, method: 'status', params: {} });
  return off;
}
