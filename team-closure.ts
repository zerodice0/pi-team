import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { errorCode, getLead, isLive, members, teams, type Team } from './registry.ts';

function inspect(repo: string, ...args: string[]) {
  return spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
}
function pathState(path: string): 'exists' | 'missing' | 'unknown' {
  try { lstatSync(path); return 'exists'; }
  catch (e) { return errorCode(e) === 'ENOENT' ? 'missing' : 'unknown'; }
}
export function sameCheckoutPath(a: string, b: string) {
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  return canonical(a) === canonical(b);
}

type Ref = { state: 'found'; tip: string } | { state: 'missing' | 'unknown' };
function ref(repo: string, name: string): Ref {
  const result = inspect(repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`);
  if (result.status === 0 && result.stdout.trim()) return { state: 'found', tip: result.stdout.trim() };
  return { state: result.status === 1 ? 'missing' : 'unknown' };
}
function worktreeList(repo: string) {
  const result = inspect(repo, 'worktree', 'list', '--porcelain', '-z');
  return result.status === 0 && result.stdout.startsWith('worktree ') && result.stdout.endsWith('\0\0') ? result.stdout : undefined;
}
export function closeSnapshot(repo: string) {
  // Include the remote-tracking refs, since a team can have one as its base.
  const refs = inspect(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes');
  const worktrees = worktreeList(repo);
  if (refs.status === 0 && worktrees !== undefined) return { refs: refs.stdout, worktrees };
}

export interface CloseFacts {
  repo: 'available' | 'missing' | 'unknown';
  worktree: 'present' | 'missing' | 'unregistered' | 'unknown';
  registered: boolean;
  otherCheckout?: string;
  branch: Ref;
  base: Ref;
  merged?: boolean;
  gone: boolean;
}
export function closeFacts(team: Team, listing?: string): CloseFacts {
  const checkout = pathState(team.worktree);
  const unavailable: CloseFacts = { repo: 'unknown', worktree: 'unknown', registered: false,
    branch: { state: 'unknown' }, base: { state: 'unknown' }, gone: false };
  if (pathState(team.repo) === 'missing') return { ...unavailable, repo: 'missing', worktree: checkout === 'missing' ? 'missing' : 'unknown' };
  listing ??= worktreeList(team.repo);
  if (listing === undefined) return unavailable;
  const checkouts = listing.split('\0\0').filter(Boolean).map(entry => {
    const [path, ...fields] = entry.split('\0');
    return { path: path.slice('worktree '.length), branch: fields.find(line => line.startsWith('branch '))?.slice('branch '.length) };
  });
  const branchRef = `refs/heads/${team.branch}`;
  const registered = checkouts.some(entry => sameCheckoutPath(entry.path, team.worktree));
  const otherCheckout = checkouts.find(entry => entry.branch === branchRef && !sameCheckoutPath(entry.path, team.worktree))?.path;
  const worktree = checkout === 'exists' ? (registered ? 'present' : 'unregistered') : checkout;
  const branch = ref(team.repo, branchRef);
  const base = ref(team.repo, team.baseBranch ?? team.baseCommit);
  let merged: boolean | undefined;
  if (branch.state === 'found' && base.state === 'found') {
    const result = inspect(team.repo, 'merge-base', '--is-ancestor', branch.tip, base.tip);
    if (result.status === 0 || result.status === 1) merged = result.status === 0;
  }
  const known = branch.state !== 'unknown' && base.state !== 'unknown' &&
    (merged !== undefined || branch.state === 'missing' || base.state === 'missing');
  const gone = known && worktree === 'missing' && !otherCheckout;
  return { repo: 'available', worktree, registered, otherCheckout, branch, base, merged, gone };
}

export type CloseHint = { kind: 'gone' | 'branch-missing' | 'merged-idle'; reason: string };
const factsCache = new Map<string, { key: string; until: number; facts: CloseFacts }>();
export function closeHint(team: Team, now = Date.now()): CloseHint | undefined {
  if (team.kind === 'main') return;
  // Board and status can include teams from other repositories. Bound Git calls per team, but
  // notice that a directory disappeared without waiting for the cache (even if Git has not changed).
  const key = JSON.stringify([team.repo, team.worktree, team.branch, team.baseBranch, team.baseCommit, pathState(team.worktree)]);
  let entry = factsCache.get(team.id);
  if (!entry || entry.key !== key || entry.until <= now) {
    entry = { key, until: now + 30_000, facts: closeFacts(team) };
    factsCache.set(team.id, entry);
  }
  const { facts } = entry;
  if (facts.gone) return { kind: 'gone', reason: 'worktree removed' };
  if (facts.worktree === 'present' && facts.branch.state === 'missing') return { kind: 'branch-missing', reason: 'recorded branch missing' };
  if (facts.worktree !== 'present' || facts.merged !== true || facts.branch.state !== 'found' || facts.branch.tip === team.baseCommit) return;
  const lead = getLead(team.id);
  if ((!isLive(lead) || lead?.state === 'done') && !members(team.id).some(isLive)) return { kind: 'merged-idle', reason: 'branch merged' };
}

// Do not use cached display hints for a candidate that may be archived.
export function goneTeams(all = teams()) {
  return all.filter(t => t.kind !== 'main' && pathState(t.worktree) === 'missing').flatMap(team => {
    const facts = closeFacts(team);
    return facts.gone ? [{ team, facts }] : [];
  });
}
