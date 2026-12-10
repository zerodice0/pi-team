import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { clip, plainText } from '../../fence.ts';
import { errorCode, getTeam, locked, readJson, root, writeJson } from '../../registry.ts';
import { maskSecrets } from '../../step.ts';
import { gitLocation, MEMBER_WORKTREE_DIR } from '../config.ts';
import type { MemberDefinition } from './launch.ts';
import { liveRunUsing, withHostLock, type RunSpec } from './store.ts';

export type Worktree = NonNullable<RunSpec['worktree']>;
type Location = { leadTop: string; mainCheckout: string };
const GIT_TIMEOUT = 60_000;
export class GitTimeout extends Error {}
export function gitEnv() {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitLocation.test(key))), GIT_TERMINAL_PROMPT: '0' };
}
export const git = (cwd: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], { env: gitEnv(), timeout: GIT_TIMEOUT, maxBuffer: 1024 * 1024, windowsHide: true }, (e, out) => {
    if (!e) resolve(out);
    else if (e.killed && e.signal) reject(new GitTimeout(`git ${args[0]} timed out after 60 s.`, { cause: e }));
    else reject(e);
  });
});
type Git = typeof git;
const value = (out: string) => out.replace(/\r?\n$/, '');
const fields = (out: string) => out.split('\0').filter(Boolean);
const ref = (branch: string) => `refs/heads/${branch}`;
const shown = (text: string) => plainText(maskSecrets(text)).replace(/[\n\t]/g, ' ');
export const worktreeLabel = (w: Pick<Worktree, 'branch' | 'path'>) => `Worktree ${shown(w.branch)}: ${shown(w.path)}.`;
const within = (sub: string) => sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub);
export function worktreeContains(path: string, cwd: string) {
  try { return realpathSync(path) === path && within(relative(path, realpathSync(cwd))) && statSync(cwd).isDirectory(); }
  catch { return false; }
}
const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

export async function locateWorktree(cwd: string): Promise<Location> {
  try {
    const result = value(await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])).split('\n');
    if (result.length !== 2 || !result.every(isAbsolute)) throw new Error('Git did not return checkout paths.');
    const [top, common] = result;
    return { leadTop: realpathSync(top), mainCheckout: realpathSync(dirname(common)) };
  } catch (e) {
    if (e instanceof GitTimeout) throw e;
    throw new Error(`${shown(cwd)} is not a git repository.`, { cause: e });
  }
}
const pending = new Map<string, Promise<unknown>>();
export function inRepository<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const next = (pending.get(repo) ?? Promise.resolve()).catch(() => {}).then(fn);
  pending.set(repo, next);
  return next.finally(() => { if (pending.get(repo) === next) pending.delete(repo); });
}
export function memberSlug(branch: string) {
  return branch.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 60).replace(/[.-]+$/g, '') || 'branch';
}
export function memberWorktreePath(mainCheckout: string, slug: string, n = 1) {
  return join(dirname(mainCheckout), 'worktrees', basename(mainCheckout), MEMBER_WORKTREE_DIR, n === 1 ? slug : `${slug}-${n}`);
}
function reserve(repo: string, branch: string, preferred?: string) {
  const slug = memberSlug(branch);
  const parent = dirname(memberWorktreePath(repo, slug));
  mkdirSync(parent, { recursive: true });
  const paths = Array.from({ length: 9 }, (_, i) => memberWorktreePath(repo, slug, i + 1));
  // Only reserve a previously recorded path if it still belongs to this repository's member folder.
  if (preferred && dirname(preferred) === realpathSync(parent)) paths.unshift(preferred);
  for (const path of new Set(paths)) {
    try { mkdirSync(path); return realpathSync(path); }
    catch (e) { if (errorCode(e) !== 'EEXIST') throw e; }
  }
  throw new Error(`No free worktree folder for ${slug} under ${shown(parent)}; choose another branch name.`);
}
async function branchTip(repo: string, branch: string, run = git) {
  try { return value(await run(repo, ['rev-parse', '--verify', '--quiet', ref(branch)])); }
  catch (e) { if ((e as { code?: unknown }).code !== 1) throw e; }
}
async function registered(repo: string, run = git) {
  const rows: { path: string; branch?: string }[] = [];
  for (const item of fields(await run(repo, ['worktree', 'list', '--porcelain', '-z']))) {
    if (item.startsWith('worktree ')) {
      const path = item.slice(9);
      // Missing paths are reported verbatim; don't follow a replacement symlink on disk.
      rows.push({ path });
    } else if (item.startsWith('branch refs/heads/') && rows.length) rows.at(-1)!.branch = item.slice(18);
  }
  return rows;
}
export type WorktreeAttempt = Pick<Worktree, 'path' | 'branch' | 'repo' | 'baseCommit'> & { createdBranch: boolean; timedOut: boolean };
export async function discardRunWorktree(w: WorktreeAttempt, run = git) {
  const row = (await registered(w.repo, run)).find(r => r.path === w.path);
  if (row) {
    if (row.branch !== w.branch || !worktreeContains(w.path, w.path)) return;
    await run(w.repo, ['worktree', 'remove', '--force', w.path]);
  } else if (!w.timedOut) {
    try { rmdirSync(w.path); }
    catch (e) { if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(e) ?? '')) throw e; }
  }
  if (w.createdBranch && !w.timedOut && await branchTip(w.repo, w.branch, run) === w.baseCommit) {
    await run(w.repo, ['branch', '-D', '--', w.branch]);
  }
}
export class WorktreeBranchExists extends Error {
  constructor(branch: string) {
    super(`Branch ${shown(branch)} already exists; choose a new branch name or delete the existing branch if you no longer need it.`);
  }
}
async function add(w: WorktreeAttempt, run: Git, createBranch = false) {
  try {
    if (createBranch) {
      // Create the ref without force before checkout, so Git's checkout rollback cannot erase our proof of creation.
      await run(w.repo, ['branch', '--no-track', '--', w.branch, w.baseCommit]);
      w.createdBranch = true;
    }
    await run(w.repo, ['worktree', 'add', '--', w.path, w.branch]);
  } catch (e) {
    w.timedOut = e instanceof GitTimeout;
    try { await discardRunWorktree(w, run); } catch { /* retain the original Git failure */ }
    if (createBranch) {
      const check = `check \`git branch --list ${shown(w.branch)}\` and \`git worktree list\`, then delete it if you no longer need it or pick another name.`;
      if (w.timedOut) {
        const command = w.createdBranch ? 'git worktree add' : 'git branch';
        throw new GitTimeout(`${command} timed out after 60 s. Branch ${shown(w.branch)} may remain in ${shown(w.repo)}; ${check}`, { cause: e });
      }
      const tip = await branchTip(w.repo, w.branch, run).catch(() => null);
      if (tip && !w.createdBranch) throw new WorktreeBranchExists(w.branch);
      if (tip || tip === null) {
        const state = tip ? 'remains' : 'may remain';
        throw new Error(`${e instanceof Error ? e.message : e} Branch ${shown(w.branch)} ${state} in ${shown(w.repo)}; ${check}`, { cause: e });
      }
    }
    throw e;
  }
}
export async function createRunWorktree(leadCwd: string, branch: string, location?: Location, run = git): Promise<WorktreeAttempt> {
  const { mainCheckout: repo } = location ?? await locateWorktree(leadCwd);
  const invalid = () => new Error(`Invalid new worktree branch name: ${shown(branch)}.`);
  if (!branch || branch.startsWith('-')) throw invalid();
  let checked: string;
  try { checked = value(await run(leadCwd, ['check-ref-format', '--branch', branch])); }
  catch (e) { if ((e as { code?: unknown }).code === 128) throw invalid(); throw e; }
  if (checked !== branch) throw invalid(); // Git otherwise expands @{-1} to a different branch.
  if (await branchTip(repo, branch, run)) throw new WorktreeBranchExists(branch);
  const baseCommit = value(await run(leadCwd, ['rev-parse', '--verify', 'HEAD^{commit}']));
  const w = { repo, branch, baseCommit, path: reserve(repo, branch), createdBranch: false, timedOut: false };
  await add(w, run, true);
  return w;
}
export function memberCwd(w: Pick<Worktree, 'path'>, sub: string) {
  const cwd = join(w.path, sub);
  if (!within(sub) || !worktreeContains(w.path, cwd)) {
    throw new Error(`Folder ${shown(sub || '.')} is not in the new worktree (not committed); run from the checkout root or commit it.`);
  }
  return cwd;
}
export function rebaseDefinition(def: MemberDefinition, leadTop: string, worktreePath: string) {
  const rebase = (path: string) => {
    const sub = relative(leadTop, path);
    if (!within(sub)) return path;
    const target = join(worktreePath, sub);
    try { if (within(relative(worktreePath, realpathSync(target)))) return target; } catch { /* not checked out */ }
    throw new Error(`Repository skill or extension ${shown(sub)} is not in the worktree (not committed in the lead checkout); commit it or run without worktree.`);
  };
  return { ...def, skillDirs: def.skillDirs.map(rebase), extensions: def.extensions.map(rebase),
    ...(def.acp ? { acp: { ...def.acp, skills: def.acp.skills.map(skill => ({ ...skill, path: rebase(skill.path) })) } } : {}) };
}
export async function missingLeadItems(leadTop: string, path: string) {
  // Without exclude rules ls-files reports ignored and ordinary untracked entries together.
  const items = fields(await git(leadTop, ['ls-files', '--others', '--directory', '--no-empty-directory', '-z']))
    .filter(name => !present(join(path, name)));
  return items.length ? `Lead-only untracked or ignored items (not copied): ${sample(items)}.` : undefined;
}
export async function verifyRunWorktree(w: Worktree) {
  if (!worktreeContains(w.path, w.path)) return;
  const row = (await registered(w.repo)).find(row => row.path === w.path);
  if (!row) return;
  const location = await locateWorktree(w.path);
  if (location.mainCheckout !== w.repo || location.leadTop !== w.path) return;
  if (!row.branch) throw new Error(`Worktree ${shown(w.path)} has a detached HEAD; check out a branch before resuming.`);
  return { ...w, branch: row.branch };
}
export async function recreateRunWorktree(w: Worktree, runId: string) {
  await git(w.repo, ['worktree', 'prune', '--expire', 'now']);
  if (!await branchTip(w.repo, w.branch)) throw new Error(`Run ${runId}'s branch ${shown(w.branch)} no longer exists; start a new run with a new worktree branch name.`);
  const other = (await registered(w.repo)).find(row => row.branch === w.branch);
  if (other) throw new Error(`Branch ${shown(w.branch)} is checked out at ${shown(other.path)}; remove that worktree first, or start a new run with a new branch name.`);
  const path = reserve(w.repo, w.branch, w.path);
  await add({ ...w, path, createdBranch: false, timedOut: false }, git);
  moveRecord(w, path);
  return { ...w, path };
}

interface Entry extends Omit<Worktree, 'createdBy'> { team: string; runId: string; createdAt: number; removing?: number }
const recordFile = join(root, 'member-worktrees.json');
const recordLock = join(root, '.member-worktrees.lock');
const entries = (): Entry[] => {
  const file = readJson<{ v: number; entries: Entry[] }>(recordFile);
  if (!file) return [];
  if (file.v !== 1 || !Array.isArray(file.entries)) throw new Error('Invalid member-worktrees.json.');
  return file.entries;
};
const writeEntries = (rows: Entry[]) => writeJson(recordFile, { v: 1, entries: rows });
const removing = (row: Entry, now = Date.now()) => row.removing !== undefined && now - row.removing < 600_000;
export const worktreeRemovalError = (path: string) => `Worktree ${shown(path)} is being removed; try again after the cleanup finishes.`;
export function worktreeBeingRemoved(path: string, createdBy?: string, now = Date.now()) {
  return entries().some(row => (row.path === path || row.runId === createdBy) && removing(row, now));
}
export function recordRunWorktree(spec: RunSpec) {
  const { path, branch, repo, baseCommit } = spec.worktree!;
  locked(recordLock, () => writeEntries([...entries().filter(e => e.repo !== repo || e.branch !== branch),
    { path, branch, repo, baseCommit, team: spec.team, runId: spec.runId, createdAt: spec.createdAt }]));
}
export function recordedWorktree(w: Worktree) {
  const row = entries().find(e => e.runId === w.createdBy && e.repo === w.repo && e.branch === w.branch);
  return row ? { ...w, path: row.path } : w;
}
function moveRecord(w: Worktree, path: string) {
  locked(recordLock, () => {
    const rows = entries();
    const row = rows.find(e => e.runId === w.createdBy && e.repo === w.repo && e.branch === w.branch);
    if (!row) return;
    if (removing(row)) throw new Error(worktreeRemovalError(row.path));
    row.path = path;
    writeEntries(rows);
  });
}
const sample = (paths: string[]) => [...paths.slice(0, 10).map(p => clip(shown(p), 180)), ...(paths.length > 10 ? [`+${paths.length - 10} more`] : [])].join(', ');
async function changes(path: string) {
  const status = fields(await git(path, ['--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=normal', '-z']));
  return { dirty: status.some(item => !item.startsWith('!! ')), ignored: status.filter(item => item.startsWith('!! ')).map(item => item.slice(3)) };
}
const describe = (row: Entry) => `${shown(row.branch)}: ${shown(row.path)}`;
const absent = (row: Entry) => !present(row.path);
const unregisteredFolder = 'folder left (not a registered worktree)';
async function matching(row: Entry, active?: { branch?: string }) {
  if (active?.branch !== row.branch) return false;
  if (absent(row)) return true;
  if (!worktreeContains(row.path, row.path)) return false;
  const location = await locateWorktree(row.path).catch(e => { if (e instanceof GitTimeout) throw e; });
  return location?.mainCheckout === row.repo && location.leadTop === row.path;
}

export async function listRunWorktrees(cwd: string) {
  const { mainCheckout: repo } = await locateWorktree(cwd);
  return inRepository(repo, async () => {
    const actual = await registered(repo), lines: string[] = [];
    for (const row of entries().filter(e => e.repo === repo)) {
      const active = actual.find(item => item.path === row.path);
      const owner = getTeam(row.team) ? `team ${row.team}` : `team ${row.team} gone`;
      if (active && !await matching(row, active)) {
        lines.push(`${describe(row)} · skipped: worktree no longer matches record · ${shown(owner)}`);
      } else if (absent(row) || !active) {
        const tip = await branchTip(repo, row.branch);
        if (!active && !absent(row)) lines.push(`${describe(row)} · ${unregisteredFolder}; branch ${tip ? 'kept' : 'gone'} · ${shown(owner)}`);
        else if (tip) lines.push(`${describe(row)} · missing (worktree gone, branch kept) · ${shown(owner)}`);
        if (!tip) locked(recordLock, () => {
          const rows = entries();
          writeEntries(rows.filter(e => e.runId !== row.runId || e.path !== row.path || e.removing !== row.removing || removing(e)));
        });
      } else {
        const { dirty, ignored } = await changes(row.path);
        const state = liveRunUsing(row.path) ? 'live' : removing(row) ? 'removing' : dirty ? 'changes' : 'clean';
        lines.push(`${describe(row)} · ${state}${ignored.length ? ` · ignored: ${sample(ignored)}` : ''} · ${shown(owner)}`);
      }
    }
    return lines;
  });
}
const COMMIT_PREVIEW_LIMIT = 20;
async function previewCommits(repo: string, range: string) {
  const log = (format: string) => git(repo, ['log', '--no-show-signature', '--no-notes', '--no-decorate', '--no-patch', `--max-count=${COMMIT_PREVIEW_LIMIT}`, `--format=${format}`, range]);
  const [preview, count] = await Promise.all([
    log('%h %<(120,trunc)%s').catch(e => {
      // Subject truncation uses display width, which does not bound byte size for combining characters.
      if (errorCode(e) !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e;
      return log('%h');
    }),
    git(repo, ['rev-list', '--count', range]),
  ]);
  const lines = value(preview).split('\n').filter(Boolean).map(line => shown(line.trimEnd()));
  const remaining = Number(value(count)) - lines.length;
  if (remaining > 0) lines.push(`+${remaining} more`);
  return lines.join('\n');
}
type ConfirmIgnored = (branch: string, ignored: string) => Promise<boolean>;
type ConfirmUnmerged = (branch: string, commits: string) => Promise<boolean>;
export async function cleanupRunWorktree(branch: string, cwd: string, confirmIgnored: ConfirmIgnored, confirmUnmerged?: ConfirmUnmerged) {
  const { mainCheckout: repo } = await locateWorktree(cwd);
  return inRepository(repo, async () => {
    let row: Entry | undefined;
    const began = Date.now();
    const existing = locked(recordLock, () => {
      const rows = entries(), found = rows.find(e => e.repo === repo && e.branch === branch);
      if (found && !removing(found, began)) {
        found.removing = began;
        writeEntries(rows);
        row = found;
      }
      return found;
    });
    if (!row) return existing ? `${describe(existing)} · skipped: cleanup already in progress` : `No recorded member worktree for ${shown(branch)} in this repository.`;
    const w = row;
    const result = (text: string) => `${describe(w)} · ${text}`;
    const active = async () => (await registered(repo)).find(item => item.path === w.path);
    let forget = false;
    try {
      if (withHostLock(() => liveRunUsing(w.path))) return result('skipped: in use');
      if (worktreeContains(w.path, cwd)) return result('skipped: this worktree is the current checkout');
      const checkout = await active();
      const folderLeft = !checkout && !absent(w);
      const afterRemoval = (normal: string, branchState: string) => result(folderLeft ? `${unregisteredFolder}; ${branchState}` : normal);
      if (checkout) {
        if (!await matching(w, checkout)) return result('skipped: worktree no longer matches record');
        if (!absent(w)) {
          const status = await changes(w.path);
          if (status.dirty) return result('skipped: has changes');
          if (status.ignored.length) {
            if (!await confirmIgnored(shown(w.branch), sample(status.ignored))) return result('skipped: ignored files not confirmed');
            if (!await matching(w, await active()) || absent(w)) return result('skipped: worktree changed during confirmation');
            const current = await changes(w.path);
            if (current.dirty || current.ignored.join('\0') !== status.ignored.join('\0')) return result('skipped: files changed during confirmation');
          }
        }
        // Recheck ownership before deleting even when no confirmation was needed.
        if (!await matching(w, await active())) return result('skipped: worktree no longer matches record');
        // Do not let a confirmation that outlived its marker race with a new resume or cleanup.
        if (!ownsRemoval(w, began)) return result('skipped: cleanup expired; try again');
        await git(repo, ['worktree', 'remove', w.path]);
      }
      const tip = await branchTip(repo, w.branch);
      if (!tip) { forget = true; return afterRemoval(checkout ? 'removed' : 'already gone', 'branch already gone'); }
      const head = value(await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']));
      let merged: boolean;
      try { await git(repo, ['merge-base', '--is-ancestor', tip, head]); merged = true; }
      catch (e) { if ((e as { code?: unknown }).code !== 1) throw e; merged = false; }
      if (!merged) {
        const commits = confirmUnmerged && await previewCommits(repo, `${head}..${tip}`);
        if (!commits || !await confirmUnmerged!(shown(w.branch), commits)) return afterRemoval('worktree gone, branch kept (not merged)', 'branch kept (not merged)');
      }
      if (!ownsRemoval(w, began)) return afterRemoval('worktree gone, branch kept (cleanup expired; try again)', 'branch kept (cleanup expired; try again)');
      if (value(await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])) !== head || await branchTip(repo, w.branch) !== tip) {
        return afterRemoval('worktree gone, branch kept (branch or HEAD changed; try again)', 'branch kept (branch or HEAD changed; try again)');
      }
      await git(merged ? cwd : repo, ['branch', merged ? '-d' : '-D', '--', w.branch]);
      forget = true;
      return afterRemoval('removed (branch deleted)', 'branch deleted');
    } finally {
      locked(recordLock, () => {
        const rows = entries(), current = rows.find(e => e.runId === w.runId && e.removing === began);
        if (!current) return;
        if (forget) rows.splice(rows.indexOf(current), 1);
        else delete current.removing;
        writeEntries(rows);
      });
    }
  });
}
function ownsRemoval(w: Entry, began: number) {
  return entries().some(e => e.runId === w.runId && e.removing === began && removing(e));
}
