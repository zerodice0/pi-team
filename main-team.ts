import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getLead, getTeam, locked, members, pidLive, repoRoot, root, teamDir, teams, type Team } from './registry.ts';

export function mainTeamId(session: string): string | undefined {
  const hex = session.replaceAll('-', '').toLowerCase();
  if (!/^[0-9a-f]{18,}$/.test(hex)) return undefined;
  return `m-${hex.slice(0, 12)}-${hex.slice(-6)}`;
}

export function findMainTeam(session?: string) {
  const id = session && mainTeamId(session);
  const team = id ? getTeam(id) : undefined;
  // The shortened ID is a storage key, not proof that the record belongs to this session.
  return team?.kind === 'main' && team.session === session ? team : undefined;
}

export function mainRecord(session: string, cwd: string, preset: string): Team {
  const id = mainTeamId(session);
  if (!id) throw new Error(`Cannot derive a main team name from session ${session}.`);
  const worktree = realpathSync(cwd);
  return { id, kind: 'main', session, preset, worktree, repo: repoRoot(worktree) ?? worktree,
    branch: '', base: '', baseCommit: '', goal: '', createdAt: Date.now() };
}

const RETENTION_MS = 14 * 86_400_000;
export function canPruneMainTeam(team: Team, session: string, leadProcessLive: boolean, memberCount: number, now: number) {
  return team.kind === 'main' && team.session !== session && !leadProcessLive && (memberCount === 0 || now - team.createdAt > RETENTION_MS);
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
        const rows = members(t.id);
        if (canPruneMainTeam(current, session, !!lead && pidLive(lead.pid), rows.length, now)) {
          rmSync(teamDir(current.id), { recursive: true, force: true });
        }
      });
    } catch { /* A busy or unreadable team can be retried by a later session. */ }
  }
}
