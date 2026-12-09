import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { MainQuestion, MainState } from './main-state.ts';
import { errorCode, exists, getLead, getTeam, isLive, leadInactiveReason, locked, members, mkdir, processIdentity, readJson, repoRoot, reservedTeamIcon, root, teamDir, teamIcon, teams, unusedTeamIcon, withTeamRegistryLock, writeAtomic, writeJson, writeTeam, type Participant, type Team } from './registry.ts';

export function mainTeamId(session: string): string {
  const hex = session.replaceAll('-', '').toLowerCase();
  // Preserve existing IDs for ordinary Pi sessions; hash custom IDs without normalizing them.
  const digits = /^[0-9a-f]{18,}$/.test(hex) ? hex : createHash('sha256').update(session).digest('hex');
  return `m-${digits.slice(0, 12)}-${digits.slice(-6)}`;
}

export function findMainTeam(session?: string) {
  const id = session && mainTeamId(session);
  const team = id ? getTeam(id) : undefined;
  // The shortened ID is a storage key, not proof that the record belongs to this session.
  return team?.kind === 'main' && team.session === session ? team : session ? teams().find(t => t.kind === 'main' && t.session === session) : undefined;
}

// A main team stores its pane for focusing but never a workspace: pi-team versions that predate main
// teams treat a recorded workspace as the team's own and may close it, which here is the user's workspace.
export type MainPane = Pick<Team, 'pane' | 'sessionName'>;
export function mainRecord(session: string, cwd: string, preset: string, location: MainPane = {}): Team {
  const worktree = realpathSync(cwd);
  return { id: mainTeamId(session), kind: 'main', session, sessionName: location.sessionName, pane: location.pane, preset, worktree, repo: repoRoot(worktree) ?? worktree,
    branch: '', base: '', baseCommit: '', goal: '', createdAt: Date.now() };
}

type LeadClaim = Pick<Participant, 'pid' | 'sessionId' | 'startedAt'>;
const sameClaim = (row: Participant | undefined, claim: LeadClaim) =>
  row?.pid === claim.pid && row.startedAt === claim.startedAt && row.sessionId === claim.sessionId;
const ledgerPath = (dir: string) => join(dir, 'ledger.jsonl');
function ensureMainLedger(dir: string) {
  mkdir(dir);
  // Older pruners see even an empty ledger as a reason to wait for retention. Create it before
  // publishing records, and never truncate it if mail was already written.
  try { writeFileSync(ledgerPath(dir), '', { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (errorCode(e) !== 'EEXIST') throw e; }
}

// The lead's participant lock protects restored fields; the shared registry lock serializes icon
// allocation with other main teams and worktree starts.
export function saveMainTeam(team: Team, paneReady?: boolean, previous?: LeadClaim) {
  return withTeamRegistryLock(() => {
    // A worktree start can replace its reservation with a record while we hold the registry lock.
    const reserved = reservedTeamIcon(team.id);
    const existing = getTeam(team.id);
    const transferring = previous && sameClaim(getLead(team.id), previous) && existing?.session === previous.sessionId;
    if (existing ? existing.kind !== 'main' || (existing.session !== team.session && !transferring) : reserved || previous) {
      throw new Error(`Team ID ${team.id} is already in use.`);
    }
    const record = {
      ...team, mainOwner: existing?.mainOwner ?? team.mainOwner, sessionName: paneReady ? team.sessionName : existing?.sessionName,
      icon: existing ? teamIcon(existing) : team.icon ?? unusedTeamIcon(team.id),
      createdAt: existing?.createdAt ?? team.createdAt, mainState: existing?.mainState,
      mainResumeQuestion: existing?.mainResumeQuestion,
      loadedRoleSkills: existing?.preset === team.preset ? existing.loadedRoleSkills : undefined,
    };
    ensureMainLedger(teamDir(team.id));
    writeTeam(record, false);
    return record;
  });
}

export function recoverMainTeam(snapshot: Team, claim: Participant) {
  const { id, session } = snapshot;
  if (snapshot.kind !== 'main' || session !== claim.sessionId) return 'superseded';
  const dir = teamDir(id), registered = getLead(id);
  if (registered && !sameClaim(registered, claim)) return 'superseded';
  if (registered && exists(join(dir, 'team.json'))) return;
  return locked(join(root, `.participants-${id}.lock`), () => withTeamRegistryLock(() => {
    const current = getTeam(id), lead = getLead(id);
    // Repair missing records only. A surviving record or reservation can belong to another owner.
    if (current ? current.kind !== 'main' || current.session !== session : reservedTeamIcon(id)) return 'superseded';
    if (lead && !sameClaim(lead, claim)) return 'superseded';
    if (current && lead) return;
    ensureMainLedger(dir);
    if (!current) writeTeam(snapshot, false);
    if (!lead) writeJson(join(dir, 'lead.json'), { ...claim, at: Date.now() }, false);
    return 'restored';
  }), 0);
}

function updateMainTeam(id: string, claim: LeadClaim, change: (team: Team) => Team | undefined) {
  return locked(join(root, `.participants-${id}.lock`), () => {
    const team = getTeam(id);
    const lead = getLead(id);
    // A previous owner must not overwrite the team after another Pi takes over its lead row.
    if (team?.kind !== 'main' || team.session !== claim.sessionId || !sameClaim(lead, claim)) return false;
    const next = change(team);
    if (next) writeTeam(next, false);
    return !!next;
  }, 3);
}

export function refreshMainTeamPane(id: string, claim: LeadClaim, { sessionName, pane }: MainPane) {
  return updateMainTeam(id, claim, team => team.sessionName !== sessionName || team.pane !== pane || team.workspace !== undefined
    ? { ...team, sessionName, pane, workspace: undefined } : undefined);
}

export function writeMainState(id: string, claim: LeadClaim, mainState?: MainState, mainResumeQuestion?: MainQuestion, clearRoleSkills = false) {
  return updateMainTeam(id, claim, team => ({ ...team, mainState, mainResumeQuestion,
    loadedRoleSkills: clearRoleSkills ? undefined : team.loadedRoleSkills }));
}

export { processIdentity };

// No reason means alive or inconclusive. A failed fingerprint lookup or a different format is
// not enough to take over a session or delete its team.
function mainLeadDeadReason(lead: Participant | undefined, session?: string) {
  if (!lead) return 'missing-lead';
  if (lead.sessionId !== session) return 'session-mismatch';
  const reason = leadInactiveReason(lead);
  if (reason || lead.processIdentity) return reason;
  // Older rows have no process fingerprint. Only trust an explicit session argument on a Pi process
  // that already existed when the row was written (procfs identity itself is not a wall-clock date).
  const ps = (field: string) => execFileSync('ps', ['-p', String(lead.pid), '-o', `${field}=`],
    { encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } }).trim();
  let launched: number;
  try { launched = Date.parse(ps('lstart')); } catch { return; }
  if (!(launched <= (lead.startedAt ?? lead.at))) return 'legacy-start-not-confirmed';
  let argv: string[];
  try { argv = process.platform === 'linux' ? readFileSync(`/proc/${lead.pid}/cmdline`, 'utf8').split('\0') : ps('args').split(/\s+/); }
  catch { return process.platform === 'linux' ? 'legacy-cmdline-unavailable' : undefined; }
  const isPi = argv.slice(0, 2).some(arg => /^(?:pi|pi\.m?js)$/.test(basename(arg)) || /\/pi-coding-agent\/.*\/cli\.js$/.test(arg));
  if (!isPi || !argv.some((arg, i) => (arg === '--session-id' && argv[i + 1] === session) ||
    (!!lead.sessionFile && arg === '--session' && argv[i + 1] === lead.sessionFile))) return 'legacy-session-not-confirmed';
}
export function mainLeadLive(lead: Participant | undefined, session?: string) {
  return mainLeadDeadReason(lead, session) === undefined;
}

export type MainInboxTransfer = { token: string; pid: number; startedAt: number; processIdentity: string };
export const mainInboxTransferPath = (team: string) => join(teamDir(team), 'inbox', '.lead-listener-transfer.json');
export function mainInboxTransfer(team: string, lead: Participant | undefined) {
  const row = readJson<MainInboxTransfer>(mainInboxTransferPath(team));
  // The outgoing Pi releases or hands off this token. Never inherit it from a dead or reused PID.
  return row?.processIdentity && lead?.pid === row.pid && lead.processIdentity === row.processIdentity &&
    processIdentity(row.pid) === row.processIdentity ? row : undefined;
}

const RETENTION_MS = 14 * 86_400_000;
export function mainPruneReason(team: Team, session: string, leadAt: number | undefined,
  rows: readonly Pick<Participant, 'at' | 'pid' | 'state' | 'key'>[], now: number, hasLedger = false) {
  if (team.kind !== 'main' || team.session === session || rows.some(isLive)) return;
  if (!rows.length && !hasLedger) return 'empty-team';
  const last = rows.reduce((at, row) => Math.max(at, row.at), leadAt ?? team.createdAt);
  if (now - last > RETENTION_MS) return 'retention-expired';
}

const PRUNE_LOG_MAX = 256 * 1024;
// The mail lock also serializes this log across pruners. Record the decision before deleting so a
// failed audit write leaves the team in place; an entry is not proof that rm completed.
function recordPrune(entry: object) {
  const path = join(root, '.prune.log');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Main-team prune log is not a regular file.');
  const line = JSON.stringify(entry) + '\n';
  const size = stat?.size ?? 0;
  if (size + Buffer.byteLength(line) <= PRUNE_LOG_MAX) {
    appendFileSync(path, line, { mode: 0o600 });
  } else {
    const tail = size <= PRUNE_LOG_MAX ? readFileSync(path).subarray(-PRUNE_LOG_MAX / 2) : Buffer.alloc(0);
    const newline = tail.indexOf(10);
    writeAtomic(path, (newline < 0 ? '' : tail.subarray(newline + 1).toString()) + line, false);
  }
}

export function pruneMainTeams(session: string) {
  const now = Date.now();
  for (const t of teams()) {
    if (t.kind !== 'main' || t.session === session) continue;
    // Recheck under the same lock that publishes leads and member rows; don't race a session restart.
    try {
      locked(join(root, `.participants-${t.id}.lock`), () => {
        const current = getTeam(t.id);
        if (!current || current.kind !== 'main' || current.session === session) return;
        const lead = getLead(t.id);
        // A recent heartbeat from an older Pi is enough to defer deletion, not proof of ownership.
        if (lead && !lead.processIdentity && now - lead.at < 10_000 && isLive(lead)) return;
        const leadReason = mainLeadDeadReason(lead, current.session);
        if (!leadReason || mainInboxTransfer(t.id, lead)) return;
        const rows = members(t.id);
        if (!mainPruneReason(current, session, lead?.at, rows, now)) return;
        const dir = teamDir(t.id);
        locked(join(root, '.mail.lock'), () => {
          const hasLedger = exists(ledgerPath(dir));
          const reason = mainPruneReason(current, session, lead?.at, rows, now, hasLedger);
          if (!reason) return;
          recordPrune({ at: Date.now(), pid: process.pid, session: session.slice(0, 128), team: t.id, action: 'prune-attempt',
            teamSession: typeof current.session === 'string' ? current.session.slice(0, 128) : undefined,
            leadPid: typeof lead?.pid === 'number' ? lead.pid : undefined, leadReason, reason, members: rows.length, hasLedger });
          rmSync(dir, { recursive: true, force: true });
        }, 0);
      }, 0);
    } catch { /* A busy or unreadable team or audit log can be retried by a later session. */ }
  }
}
