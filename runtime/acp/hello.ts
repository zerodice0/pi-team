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

/** Call from the first prompt or run, never while extensions or session_start handlers are loading. */
export function agySupport(pi: ExtensionAPI) {
  let availability: Availability | undefined;
  let section: string | undefined;
  pi.on('session_start', () => { availability = undefined; section = undefined; });
  const get = () => availability ??= hello(pi.events);
  return {
    host(): AgyHost {
      const state = get();
      if ('reason' in state) throw new Error(`agy is unavailable: ${state.reason}`);
      return state.host;
    },
    prompt(roles: Roles = {}): string | undefined {
      const agy = Object.entries(roles).filter(([, role]) => role.runtime === 'acp:agy');
      if (!agy.length) return undefined;
      if (section !== undefined) return section;
      const state = get();
      return section = 'reason' in state
        ? `Antigravity CLI member delegation is unavailable: ${state.reason}`
        : `Additional member_run roles (Antigravity CLI):\n${agy.map(([name, role]) => `- ${name}${role.description ? `: ${role.description}` : ''}`).join('\n')}`;
    },
  };
}
