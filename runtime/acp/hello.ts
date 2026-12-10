import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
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
type PromptSection = { text?: string; notice?: string; unavailable?: boolean };

function unavailableNotice(needed: string[], reason: string | undefined) {
  return reason && needed.length
    ? `Roles ${needed.join(', ')} of this preset run through Antigravity CLI: ${reason}. Do not delegate to them.`
    : undefined;
}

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
  const sections = new Map<string, PromptSection>();
  pi.on('session_start', () => { availability = undefined; sections.clear(); });

  function reason(probe = true): string | undefined {
    if (probe) availability ??= hello(pi.events);
    return availability && 'reason' in availability ? `agy is unavailable: ${availability.reason}` : undefined;
  }
  function section(roles: Roles): PromptSection {
    const acp = Object.entries(roles).filter(([, role]) => role.runtime === 'acp:agy');
    if (!acp.length) return {};
    const key = JSON.stringify(acp.map(([name]) => name).sort());
    const cached = sections.get(key);
    if (cached) return cached;
    const why = reason();
    const needed = acp.map(([name]) => name).filter(name => name !== 'agy');
    const text = why ? undefined
      : `Additional member_run roles (Antigravity CLI):\n${acp.map(([name, role]) => `- ${name}${role.description ? `: ${role.description}` : ''}`).join('\n')}`;
    const result = { text, notice: unavailableNotice(needed, why), unavailable: !!why };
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
    promptHidesRoles: (roles: Roles) => !!section(roles).unavailable,
    notice: (roles: Roles = {}) => section(roles).notice,
  };
}
