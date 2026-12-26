import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { status } from './board.ts';
import { clip } from './fence.ts';
import { activity, diffShort, live, type Info } from './frame.ts';
import { getTeam, participantProgress, teamIcon, teamTitle, type Team } from './registry.ts';
import { mainStateLabel, type MainState } from './main-state.ts';
import { runWorktree } from './runtime/index.ts';

// team and team_now feed the sidebars; team_state feeds the main pane's status.
// Pane-only kids and kid_1..kid_6 describe the lead's live members for Beardr.
const SOURCE = 'pi-team';
const REFRESH_MS = 2000;
const KID_TTL_MS = 15 * 60_000;
const KID_REPEAT_MS = 5 * 60_000;
const KID_SLOTS = 6;
const kidLabel = (value: string) => value.replace(/[\p{Cc}|]/gu, '').trim().match(/^.{0,32}/su)![0];
const emptyKids: Record<string, string | null> = { kids: null };
for (let slot = 1; slot <= KID_SLOTS; slot++) emptyKids[`kid_${slot}`] = null;

function kidTokens(d: Info | undefined) {
  if (!d) return emptyKids;
  let count = 0;
  const tokens = { ...emptyKids };
  const add = (key: string, name: string, worktree?: { path: string; branch: string }) => {
    if (++count > KID_SLOTS) return;
    const id = createHash('sha256').update(d.team.id).update('\0').update(key).digest('base64url').slice(0, 12);
    const branch = worktree && resolve(worktree.path) !== resolve(d.team.worktree) ? kidLabel(worktree.branch) : '';
    tokens[`kid_${count}`] = `${id}|${kidLabel(name) || 'Member'}|${isAbsolute(branch) ? '' : branch}`;
  };
  for (const p of d.rows) {
    if (p.key !== 'lead' && live.has(p.state))
      add(p.runId ?? p.key, p.key || p.role, p.runId && count < KID_SLOTS ? runWorktree(d.team.id, p.runId) : undefined);
  }
  for (const p of d.pending) add(p.runId, p.role, p.worktree);
  if (!count) return emptyKids;
  tokens.kids = String(count);
  return tokens;
}

export function teamToken(team: Team) {
  return clip(`${teamIcon(team)} ${teamTitle(team)}`, 80);
}
export function nowToken(d: ReturnType<typeof status> | undefined, testsOnly = false, main?: MainState) {
  const people = [...(d?.lead ? [d.lead] : []), ...(d?.rows ?? [])];
  const tests = people.filter(p => participantProgress(p));
  const parts = tests.map(p => `${p.key} ${activity(p, d && p === d.lead ? d.state : p.state)}`);
  if (testsOnly) {
    if (main?.phase === 'waiting' || main?.phase === 'done') parts.unshift(mainStateLabel(main));
    return parts.length ? clip(parts.join(' · '), 120) : null;
  }
  if (!d) return null;
  if (d.decision) return '? needs you';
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
  const enabled = process.env.HERDR_ENV === '1' && !!process.env.HERDR_PANE_ID && !!process.env.HERDR_SOCKET_PATH;
  let blocked: string | undefined;
  return (state?: MainState, sound = false) => {
    if (!enabled) return;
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
  return new Promise<boolean>(resolve => {
    const id = `${SOURCE}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const socket = createConnection(socketPath);
    let buffer = '';
    const finish = (ok: boolean) => { clearTimeout(timer); socket.destroy(); resolve(ok); };
    const fail = () => finish(false);
    const timer = setTimeout(fail, 1000);
    timer.unref();
    socket.setEncoding('utf8');
    socket.once('error', fail);
    socket.once('close', fail);
    socket.once('connect', () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
    socket.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as { id?: string; error?: unknown };
        finish(reply?.id === id && !reply.error && Object.hasOwn(reply, 'result'));
      } catch { fail(); }
    });
  });
}

export function herdrStatus(pi: ExtensionAPI, team: Team | (() => string | undefined), localState?: () => MainState | undefined) {
  const pane = process.env.HERDR_PANE_ID;
  const socketPath = process.env.HERDR_SOCKET_PATH;
  if (process.env.HERDR_ENV !== '1' || !pane || !socketPath || process.platform === 'win32') return;
  const fixedTeam = typeof team === 'function' ? undefined : team;
  let timer: NodeJS.Timeout | undefined;
  let last = '';
  let attempted = '';
  let teamNow: string | null | undefined;
  let inFlight: Promise<boolean> | undefined;
  let rerun: 'all' | 'state' | undefined;
  let closing = false;
  let kidFlight: Promise<void> | undefined;
  let lastKids = '';
  let lastKidsAt = 0;
  let kidsDirty = false;
  const publishKids = (tokens: Record<string, string | null>) =>
    request(socketPath, 'pane.report_metadata', { pane_id: pane, source: SOURCE, tokens, ttl_ms: KID_TTL_MS });
  const updateKids = (d: Info | undefined) => {
    if (kidFlight) return;
    const tokens = kidTokens(d);
    if (!tokens.kids && !kidsDirty) return;
    const key = JSON.stringify(tokens);
    if (key === lastKids && Date.now() - lastKidsAt < KID_REPEAT_MS) return;
    kidsDirty = true;
    kidFlight = publishKids(tokens).then(ok => {
      if (ok) {
        lastKids = key;
        lastKidsAt = Date.now();
        kidsDirty = tokens.kids !== null;
      }
    }).finally(() => { kidFlight = undefined; });
  };
  const publish = async (tokens: Record<string, string | null>) => {
    const ok = await request(socketPath, 'pane.report_metadata', { pane_id: pane, source: SOURCE, tokens });
    if (fixedTeam?.workspace) await request(socketPath, 'workspace.report_metadata', { workspace_id: fixedTeam.workspace, source: SOURCE, tokens });
    return ok;
  };
  const tick = async (mode: 'all' | 'state' = 'all') => {
    if (closing) return;
    if (inFlight) { if (!fixedTeam && rerun !== 'all') rerun = mode; return; }
    try {
      const id = typeof team === 'function' ? team() : team.id;
      const current = () => { const record = id ? getTeam(id) : undefined; return record && status(record); };
      let tokens: Record<string, string | null>;
      if (fixedTeam) {
        const d = current();
        updateKids(d);
        if (!d) return;
        tokens = { team: teamToken(d.team), team_now: nowToken(d) };
      } else {
        const main = localState?.();
        if (mode === 'all') {
          // Keep the display on its own cadence. The local phase doesn't require registry data.
          let d: ReturnType<typeof status> | undefined;
          try { d = current(); updateKids(d); } catch { /* The registry may be unavailable. */ }
          const now = nowToken(d, true, main);
          if (teamNow !== undefined || now !== null) teamNow = now;
        }
        tokens = { team_state: id ? main?.phase ?? null : null };
        if (teamNow !== undefined) tokens.team_now = teamNow;
      }
      const next = JSON.stringify(tokens);
      // Retry unchanged payloads only on the periodic refresh, not on a queued state update.
      if (next === last || (mode === 'state' && next === attempted)) return;
      attempted = next;
      last = fixedTeam ? next : '';
      if (await (inFlight = publish(tokens))) last = next;
    } catch { /* Herdr may be unavailable. */ } finally {
      inFlight = undefined;
      if (rerun) { const next = rerun; rerun = undefined; void tick(next); }
    }
  };
  pi.on('session_start', () => { timer = setInterval(() => void tick(), REFRESH_MS); timer.unref(); void tick(); });
  pi.on('session_shutdown', async () => {
    clearInterval(timer);
    closing = true;
    last = '';
    if (!fixedTeam) {
      // Drain the last write before clearing. Pi waits for this handler before starting the new instance.
      await inFlight?.catch(() => undefined);
    }
    await Promise.all([
      publish(fixedTeam ? { team: null, team_now: null } : { team_now: null, team_state: null }).catch(() => undefined),
      (async () => {
        await kidFlight;
        if (kidsDirty) await publishKids(emptyKids);
      })(),
    ]);
  });
  return () => { if (timer) void tick('state'); };
}
