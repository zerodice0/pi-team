import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { MainQuestion, MainState } from './main-state.ts';
import { exec, exists, getLead, getTeam, isLive, locked, members, readJson, repoRoot, reservedTeamIcon, root, teamDir, teamIcon, teams, unusedTeamIcon, withTeamRegistryLock, writeTeam, type Participant, type Team } from './registry.ts';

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

// The lead's participant lock protects restored fields; the shared registry lock serializes icon
// allocation with other main teams and worktree starts.
export function saveMainTeam(team: Team, paneReady?: boolean, previous?: Pick<Participant, 'pid' | 'startedAt' | 'sessionId'>) {
  withTeamRegistryLock(() => {
    // A worktree start can replace its reservation with a record while we hold the registry lock.
    const reserved = reservedTeamIcon(team.id);
    const existing = getTeam(team.id);
    const row = previous && getLead(team.id);
    const transferring = previous && row?.pid === previous.pid && row?.startedAt === previous.startedAt &&
      row?.sessionId === previous.sessionId && existing?.session === previous.sessionId;
    if (existing ? existing.kind !== 'main' || (existing.session !== team.session && !transferring) : reserved || previous) {
      throw new Error(`Team ID ${team.id} is already in use.`);
    }
    writeTeam({
      ...team, mainOwner: existing?.mainOwner ?? team.mainOwner, sessionName: paneReady ? team.sessionName : existing?.sessionName,
      icon: existing ? teamIcon(existing) : team.icon ?? unusedTeamIcon(team.id),
      createdAt: existing?.createdAt ?? team.createdAt, mainState: existing?.mainState,
      mainResumeQuestion: existing?.mainResumeQuestion,
      loadedRoleSkills: existing?.preset === team.preset ? existing.loadedRoleSkills : undefined,
    });
  });
}

type LeadClaim = Pick<Participant, 'pid' | 'sessionId' | 'startedAt'>;
function updateMainTeam(id: string, claim: LeadClaim, change: (team: Team) => Team | undefined) {
  return locked(join(root, `.participants-${id}.lock`), () => {
    const team = getTeam(id);
    const lead = getLead(id);
    // A previous owner must not overwrite the team after another Pi takes over its lead row.
    if (team?.kind !== 'main' || team.session !== claim.sessionId || lead?.sessionId !== claim.sessionId ||
        lead.pid !== claim.pid || lead.startedAt !== claim.startedAt) return false;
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

export function processIdentity(pid: number) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') return undefined;
      const start = fields[19];
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (start && boot) return `${boot}:${start}`;
    } catch { /* Use ps if procfs is unavailable. */ }
  }
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 150, killSignal: 'SIGKILL',
    }).trim() || undefined;
  } catch { return undefined; }
}

export function mainLeadLive(lead: Participant | undefined, session?: string) {
  if (!lead || lead.sessionId !== session || !isLive(lead)) return false;
  const identity = processIdentity(lead.pid);
  if (!identity) return false;
  if (lead.processIdentity) return identity === lead.processIdentity;
  // Older rows have no process fingerprint. Only trust an explicit session argument on a Pi process
  // that already existed when the row was written (procfs identity itself is not a wall-clock date).
  try {
    const launched = Date.parse(exec('ps', ['-p', String(lead.pid), '-o', 'lstart='], process.cwd()));
    if (!(launched <= (lead.startedAt ?? lead.at))) return false;
    const argv = process.platform === 'linux' ? readFileSync(`/proc/${lead.pid}/cmdline`, 'utf8').split('\0')
      : exec('ps', ['-p', String(lead.pid), '-o', 'args='], process.cwd()).split(/\s+/);
    const isPi = argv.slice(0, 2).some(arg => /^(?:pi|pi\.m?js)$/.test(basename(arg)) || /\/pi-coding-agent\/.*\/cli\.js$/.test(arg));
    return isPi && argv.some((arg, i) => (arg === '--session-id' && argv[i + 1] === session) ||
      (!!lead.sessionFile && arg === '--session' && argv[i + 1] === lead.sessionFile));
  } catch { return false; }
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
export function canPruneMainTeam(team: Team, session: string, leadLive: boolean, leadAt: number | undefined,
  rows: readonly Pick<Participant, 'at' | 'pid' | 'state' | 'key'>[], now: number, hasMail = false) {
  if (team.kind !== 'main' || team.session === session || leadLive || rows.some(isLive)) return false;
  const last = rows.reduce((at, row) => Math.max(at, row.at), leadAt ?? team.createdAt);
  return (!rows.length && !hasMail) || now - last > RETENTION_MS;
}

export function pruneMainTeams(session: string) {
  const now = Date.now();
  for (const t of teams()) {
    if (t.kind !== 'main' || t.session === session) continue;
    // Recheck under the same lock that publishes leads and member rows; don't race a session restart.
    try {
      locked(join(root, `.participants-${t.id}.lock`), () => {
        const current = getTeam(t.id);
        if (!current || current.kind !== 'main') return;
        const lead = getLead(t.id);
        // A recent heartbeat from an older Pi is enough to defer deletion, not proof of ownership.
        const recentLegacyLead = lead && !lead.processIdentity && now - lead.at < 10_000 && isLive(lead);
        const live = !!recentLegacyLead || mainLeadLive(lead, current.session) || !!mainInboxTransfer(t.id, lead);
        const rows = members(t.id);
        if (!canPruneMainTeam(current, session, live, lead?.at, rows, now)) return;
        const dir = teamDir(t.id);
        locked(join(root, '.mail.lock'), () => {
          if (canPruneMainTeam(current, session, live, lead?.at, rows, now, exists(join(dir, 'ledger.jsonl')))) {
            rmSync(dir, { recursive: true, force: true });
          }
        }, 0);
      }, 0);
    } catch { /* A busy or unreadable team can be retried by a later session. */ }
  }
}
