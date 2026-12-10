import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { AGY_OFF, agyEnabled } from '../config.ts';
import { ACP_HELLO, type AcpHello } from './contract.ts';

export interface AgyHost { command: string[] }
type Availability = { host: AgyHost } | { reason: string };

function hello(events: ExtensionAPI['events']): Availability {
  const payload: AcpHello = { version: 1 };
  events.emit(ACP_HELLO, payload);
  const reply = payload.reply;
  if (!reply) return { reason: 'pi-acp-bridge did not answer hello; install or enable it and run /reload.' };
  if ('error' in reply) return { reason: `pi-acp-bridge rejected hello: ${reply.error}` };
  if (reply.version !== 1 || !Array.isArray(reply.agents)) return { reason: 'pi-acp-bridge sent an invalid v1 hello reply.' };
  const agy = reply.agents.find(agent => agent?.id === 'agy');
  if (!agy?.available) return { reason: agy?.reason ?? 'pi-acp-bridge did not offer agy on this host.' };
  const command = reply.hostCommand;
  if (!Array.isArray(command) || !command[0] || !command.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
    return { reason: 'pi-acp-bridge did not provide a valid agy host command.' };
  }
  return { host: { command: [...command] } };
}

type Roles = Record<string, { runtime?: 'acp:agy'; description?: string }>;
type PromptSection = { text?: string; reason?: string; needed?: string[] };

function unavailableNotice(needed: string[] | undefined, reason: string | undefined) {
  return reason && needed?.length
    ? `Roles ${needed.join(', ')} of this preset run through Antigravity CLI: ${reason}. Do not delegate to them.`
    : undefined;
}

export const agyTag = (reason: string) => reason === AGY_OFF ? 'off' : 'unavailable';

const instances = new WeakMap<ExtensionAPI, AgySupport>();
export type AgySupport = ReturnType<typeof createSupport>;

/** Register the shared session state during extension load. Hello is deferred until it is needed. */
export function agySupport(pi: ExtensionAPI): AgySupport {
  const existing = instances.get(pi);
  if (existing) return existing;
  const support = createSupport(pi);
  instances.set(pi, support);
  return support;
}

function createSupport(pi: ExtensionAPI) {
  let availability: Availability | undefined;
  let verdict: { reason?: string } | undefined;
  const sections = new Map<string, PromptSection>();
  pi.on('session_start', () => { availability = verdict = undefined; sections.clear(); });

  function reason(ask: boolean | 'setting' = true): string | undefined {
    if (!agyEnabled()) return AGY_OFF;
    if (ask === 'setting') return undefined;
    if (ask) availability ??= hello(pi.events);
    return availability && 'reason' in availability ? `agy is unavailable: ${availability.reason}` : undefined;
  }
  function section(roles: Roles): PromptSection {
    const acp = Object.entries(roles).filter(([, role]) => role.runtime === 'acp:agy');
    if (!acp.length) return {};
    const key = JSON.stringify(acp.map(([name]) => name).sort());
    const cached = sections.get(key);
    if (cached) return cached;
    const { reason: why } = verdict ??= { reason: reason() };
    const needed = acp.map(([name]) => name).filter(name => name !== 'agy');
    const text = why ? (why === AGY_OFF ? undefined : unavailableNotice(needed, why))
      : `Additional member_run roles (Antigravity CLI):\n${acp.map(([name, role]) => `- ${name}${role.description ? `: ${role.description}` : ''}`).join('\n')}`;
    const result = { text, reason: why, needed };
    sections.set(key, result);
    return result;
  }
  return {
    reason,
    host(): AgyHost {
      const why = reason();
      if (why) throw new Error(why);
      return (availability as { host: AgyHost }).host;
    },
    prompt: (roles: Roles = {}) => section(roles).text,
    promptHidesRoles: (roles: Roles) => !!section(roles).reason,
    notice(roles: Roles = {}) {
      const { reason: why, needed } = section(roles);
      if (!needed?.length) return;
      return unavailableNotice(needed, why === AGY_OFF && agyEnabled()
        ? 'agy has been turned on; run /reload to update the role guidance for this session' : why);
    },
  };
}
