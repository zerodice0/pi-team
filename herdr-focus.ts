import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { TuiMouseEvent } from '@earendil-works/pi-tui';
import { getLead, identityDiffers, isLive, processIdentityAsync, type Team } from './registry.ts';

export function herdrEnvironment(env = process.env, platform = process.platform) {
  const { HERDR_PANE_ID: pane, HERDR_SOCKET_PATH: socketPath, HERDR_WORKSPACE_ID: workspace } = env;
  if (platform !== 'win32' && env.HERDR_ENV === '1' && pane && socketPath) return { pane, socketPath, workspace };
}

type Herdr = NonNullable<ReturnType<typeof herdrEnvironment>>;
function request<T>(herdr: Herdr, method: string, params: object, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const id = randomUUID();
    const socket = createConnection(herdr.socketPath);
    let buffer = '';
    const finish = (result?: T) => {
      signal.removeEventListener('abort', abort);
      socket.destroy();
      resolve(result);
    };
    const abort = () => finish();
    signal.addEventListener('abort', abort, { once: true });
    socket.setEncoding('utf8');
    socket.once('error', abort);
    socket.once('close', abort);
    socket.once('connect', () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
    socket.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        if (buffer.length > 4 * 1024 * 1024) finish();
        return;
      }
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as { id?: string; result?: T; error?: unknown };
        finish(reply?.id === id && !reply.error ? reply.result : undefined);
      } catch { finish(); }
    });
  });
}

interface Pane { pane_id: string; focused?: boolean }
interface ProcessInfo { process_info?: { pane_id: string; shell_pid?: number; foreground_processes?: { pid: number }[] } }

export async function focusTeamPane(herdr: Herdr, team: Team, own: boolean, cancel: AbortSignal): Promise<boolean> {
  if (cancel.aborted) return false;
  if (own) return true;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(1450)]);
  try {
    const lead = getLead(team.id);
    if (!lead || !isLive(lead) || (team.kind === 'main' && lead.sessionId !== team.session)) return false;
    // A lookup that fails does not prove another process holds the PID; the pane match below decides.
    const liveIdentity = lead.processIdentity ? await processIdentityAsync(lead.pid) : undefined;
    if (lead.processIdentity && liveIdentity && identityDiffers(lead.processIdentity, liveIdentity)) return false;
    const matches = async (pane_id: string) => {
      const reply = await request<ProcessInfo>(herdr, 'pane.process_info', { pane_id }, signal);
      const info = reply?.process_info;
      return info?.pane_id === pane_id && (info.shell_pid === lead.pid || info.foreground_processes?.some(p => p.pid === lead.pid));
    };
    let pane = team.pane;
    if (!pane || !await matches(pane)) {
      const list = await request<{ panes?: Pane[] }>(herdr, 'pane.list', {}, signal);
      const candidates = [...new Set(list?.panes?.map(p => p.pane_id).filter(id => typeof id === 'string' && id && id !== pane))];
      pane = undefined;
      // Check a few panes at once without tying up the server or extending the deadline on large layouts.
      for (let i = 0; i < candidates.length && !signal.aborted; i += 8) {
        const batch = candidates.slice(i, i + 8);
        const found = (await Promise.all(batch.map(matches))).flatMap((match, index) => match ? [batch[index]] : []);
        if (found.length) { [pane] = found; break; }
      }
    }
    if (!pane || signal.aborted) return false;
    const current = getLead(team.id);
    if (!current || !isLive(current) || current.pid !== lead.pid || current.sessionId !== lead.sessionId ||
        current.startedAt !== lead.startedAt) return false;
    // Unlike CLI pane focus (which takes a direction), this activates the exact pane and its workspace.
    const result = await request<{ pane?: Pane }>(herdr, 'pane.focus', { pane_id: pane }, signal);
    return result?.pane?.pane_id === pane && result.pane.focused === true;
  } catch { return false; }
}

export function teamPaneClicks(activate: (team: Team) => void) {
  let press: { id: string; x: number; y: number } | undefined;
  return (event: TuiMouseEvent, team?: Team) => {
    if (event.type === 'press') {
      press = event.button === 'left' && team ? { id: team.id, x: event.screenX, y: event.screenY } : undefined;
      // Pi sends a click to the press target only if the pointer did not move.
      if (press) return { handled: true, render: false };
    } else if (press) {
      const sameCell = press.x === event.screenX && press.y === event.screenY;
      if (event.type === 'click') {
        const activateTeam = sameCell && team?.id === press.id && event.button === 'left';
        press = undefined;
        if (activateTeam) { activate(team); return { handled: true, render: false }; }
      } else if (!sameCell) press = undefined;
    }
    return undefined;
  };
}
