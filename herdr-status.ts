import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { status } from './board.ts';
import { activity, diffShort, live } from './frame.ts';
import { getTeam, participantProgress, teamIcon, teamTitle, type Team } from './registry.ts';
import { mainStateLabel, type MainState } from './main-state.ts';

// The lead publishes who the team is and what it is doing as Herdr metadata tokens, so the
// agents and spaces sidebars can show `$team` and `$team_now` rows. Tokens are a flat map per
// pane, so pi-team uses its own names and never touches HAM's display_agent, label or tokens.
const SOURCE = 'pi-team';
const REFRESH_MS = 2000;
const clip = (s: string, n: number) => [...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s;

export function teamToken(team: Team) {
  return clip(`${teamIcon(team)} ${teamTitle(team)}`, 80);
}
export function nowToken(d: ReturnType<typeof status>, testsOnly = false) {
  const people = [...(d.lead ? [d.lead] : []), ...d.rows];
  const tests = people.filter(p => participantProgress(p));
  const parts = tests.map(p => `${p.key} ${activity(p, p === d.lead ? d.state : p.state)}`);
  if (testsOnly) {
    const main = d.team.kind === 'main' ? d.team.mainState : undefined;
    if (main?.phase === 'waiting' || main?.phase === 'done') parts.unshift(mainStateLabel(main));
    return parts.length ? clip(parts.join(' · '), 120) : null;
  }
  if (d.state === 'done' && !parts.length) return ['✓ done', diffShort(d.diff)].filter(Boolean).join(' · ');
  if (d.lead?.tool && !tests.some(p => p.key === 'lead')) parts.push(`lead ${activity(d.lead, d.state)}`);
  for (const p of d.rows.filter(p => live.has(p.state) && !tests.includes(p))) parts.push(`${p.key} ${activity(p, p.state)}`);
  for (const p of d.pending) parts.push(`${p.role} starting`);
  if (!parts.length) parts.push(`lead ${activity({}, d.state)}`);
  const finished = d.rows.filter(p => !live.has(p.state)).length;
  if (finished) parts.push(`${finished} done`);
  return clip(parts.join(' · '), 120);
}

// Herdr's Pi integration owns the pane dot and counts blocked spans from all extensions.
export function mainHerdrState(pi: ExtensionAPI, notify = (title: string, body: string, sound: 'request' | 'done') => {
  execFile('herdr', ['notification', 'show', title, '--body', body, '--sound', sound], { timeout: 1500 }, () => {});
}) {
  let blocked: string | undefined;
  return (state?: MainState, sound = false) => {
    if (process.env.HERDR_ENV !== '1' || !process.env.HERDR_PANE_ID || !process.env.HERDR_SOCKET_PATH) return;
    const label = state?.phase === 'needs-you' ? state.question.summary : undefined;
    if (blocked !== label) {
      if (blocked !== undefined) pi.events.emit('herdr:blocked', { active: false });
      blocked = label;
      if (label !== undefined) pi.events.emit('herdr:blocked', { active: true, label });
    }
    if (sound && state?.phase === 'needs-you') notify(mainStateLabel(state), state.question.summary, 'request');
    if (sound && state?.phase === 'done') notify(mainStateLabel(state), 'Main team', 'done');
  };
}

function request(socketPath: string, method: string, params: object) {
  return new Promise<void>(resolve => {
    const socket = createConnection(socketPath);
    const finish = () => { clearTimeout(timer); socket.destroy(); resolve(); };
    const timer = setTimeout(finish, 1000);
    timer.unref();
    socket.on('error', finish);
    socket.on('data', finish);
    socket.on('end', finish);
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: `${SOURCE}:${Date.now()}:${Math.random().toString(36).slice(2)}`, method, params })}\n`));
  });
}

export function herdrStatus(pi: ExtensionAPI, team: Team | (() => string | undefined)) {
  const pane = process.env.HERDR_PANE_ID;
  const socketPath = process.env.HERDR_SOCKET_PATH;
  if (process.env.HERDR_ENV !== '1' || !pane || !socketPath || process.platform === 'win32') return;
  const fixedTeam = typeof team === 'function' ? undefined : team;
  let timer: NodeJS.Timeout | undefined;
  let last = '';
  let busy = false;
  const publish = async (tokens: Record<string, string | null>) => {
    await request(socketPath, 'pane.report_metadata', { pane_id: pane, source: SOURCE, tokens });
    if (fixedTeam?.workspace) await request(socketPath, 'workspace.report_metadata', { workspace_id: fixedTeam.workspace, source: SOURCE, tokens });
  };
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const id = typeof team === 'function' ? team() : team.id;
      const current = id ? getTeam(id) : undefined;
      if (fixedTeam && !current) return;
      // Main panes publish their waiting/done state and recent tests, not the worktree team token.
      const tokens: Record<string, string | null> = fixedTeam && current ? { team: teamToken(current), team_now: nowToken(status(current)) }
        : { team_now: current ? nowToken(status(current), true) : null };
      if (!last && !tokens.team_now && !fixedTeam) return;
      const next = JSON.stringify(tokens);
      if (next === last) return;
      last = next;
      await publish(tokens);
    } catch { /* display only */ } finally { busy = false; }
  };
  pi.on('session_start', () => { timer = setInterval(() => void tick(), REFRESH_MS); timer.unref(); void tick(); });
  pi.on('session_shutdown', async () => {
    clearInterval(timer);
    last = '';
    await publish(fixedTeam ? { team: null, team_now: null } : { team_now: null }).catch(() => undefined);
  });
}
