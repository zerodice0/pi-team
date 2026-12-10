// The selected run's checkout only. Rendering reads the last snapshot; it never starts a git process.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { clip, plainText } from './fence.ts';
import { MEMBER_WORKTREE_DIR, type RunView } from './runtime/index.ts';
import { maskSecrets } from './step.ts';

export const GIT_REFRESH_MS = 3000;
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BYTES = 256 * 1024;
const FILES_SHOWN = 2;
const COMMITS_SHOWN = 3;

const UNVERIFIED = 'worktree could not be verified';
type GitNote = 'reading git…' | 'worktree missing' | typeof UNVERIFIED | 'git timed out' | 'git read error';
export type GitSnapshot = { branch: string; changed: number; files: string[]; commits: string[] } | { note: GitNote };
type GitFailure = { killed?: boolean; signal?: string; stderr?: string; code?: string | number };
class CheckoutError extends Error {
  readonly note: GitNote;
  constructor(note: GitNote) { super(note); this.note = note; }
}

const display = (text: string) => clip(maskSecrets(plainText(text)).replace(/[\n\t\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' '), 256);
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const canonicalDir = (path: string) => realpathSync(path) === path && statSync(path).isDirectory();
function gitPointer(file: string): string {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 8192) throw new CheckoutError(UNVERIFIED);
  return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

/** Each `-z` status record is one file; a rename/copy adds its original path as a second field. */
function readStatus(stdout: string) {
  const [head, ...fields] = stdout.split('\0');
  if (!head?.startsWith('## ')) throw new Error('Missing status header');
  const label = head.slice(3);
  const branch = label === 'HEAD (no branch)' ? 'detached HEAD' : display(label);
  let changed = 0;
  const files: string[] = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const field = fields[i];
    const original = /[RC]/.test(field.slice(0, 2)) ? fields[++i] : undefined;
    if (changed < FILES_SHOWN) files.push(display(original === undefined ? field : `${field.slice(0, 3)}${original} → ${field.slice(3)}`));
    changed++;
  }
  return { branch, changed, files };
}

export class WorktreeGit {
  private readonly path: string;
  private readonly repo: string | undefined;
  private readonly controller = new AbortController();
  private inFlight = false;
  private latest: GitSnapshot;
  get snapshot() { return this.latest; }

  constructor(worktree: NonNullable<RunView['worktree']>, repo: string | undefined) {
    this.path = worktree.path;
    this.repo = repo;
    this.latest = this.pathProblem() ?? { note: 'reading git…' };
  }

  private pathProblem(): { note: GitNote } | undefined {
    if (typeof this.repo !== 'string' || !isAbsolute(this.repo)) return { note: UNVERIFIED };
    const members = join(dirname(this.repo), 'worktrees', basename(this.repo), MEMBER_WORKTREE_DIR);
    if (dirname(this.path) !== members || join(members, basename(this.path)) !== this.path) return { note: UNVERIFIED };
    try {
      if (!canonicalDir(this.path)) return { note: UNVERIFIED };
    } catch (error) { return { note: missing(error as NodeJS.ErrnoException) ? 'worktree missing' : 'git read error' }; }
  }

  // A registration can outlive the checkout. Verify both pointers so a replacement directory
  // cannot make status/log read a different repository, even if the old entry is still listed.
  private linkedGitDir(common: string): string {
    try {
      const dotGit = join(this.path, '.git');
      const pointer = gitPointer(dotGit);
      if (!pointer.startsWith('gitdir: ')) throw new CheckoutError(UNVERIFIED);
      const dir = resolve(this.path, pointer.slice('gitdir: '.length));
      if (dirname(dir) !== join(common, 'worktrees') || !canonicalDir(dir)
        || resolve(dir, gitPointer(join(dir, 'commondir'))) !== common
        || resolve(dir, gitPointer(join(dir, 'gitdir'))) !== dotGit) throw new CheckoutError(UNVERIFIED);
      return dir;
    } catch { throw new CheckoutError(UNVERIFIED); }
  }

  private git(cwd: string, gitDir: string, args: string[], options: string[] = []): Promise<string> {
    const problem = this.pathProblem();
    if (problem) throw new CheckoutError(problem.note);
    if (cwd === this.path && this.linkedGitDir(join(this.repo!, '.git')) !== gitDir) throw new CheckoutError(UNVERIFIED);
    // Use the verified Git directory and work tree, not discovery or caller-supplied Git config.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.GIT_TERMINAL_PROMPT = '0';
    // Reading a partial clone must not start a remote helper to fetch missing objects.
    env.GIT_NO_LAZY_FETCH = '1';
    env.GIT_ALLOW_PROTOCOL = '';
    env.LC_ALL = 'C';
    const flags = ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`,
      '-c', 'diff.external=', '-c', 'log.showSignature=false', '-c', 'status.submoduleSummary=false'];
    return new Promise((resolve, reject) => {
      execFile('git', [...flags, ...options, `--git-dir=${gitDir}`, `--work-tree=${cwd}`, ...args], {
        cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BYTES, encoding: 'utf8', env, signal: this.controller.signal,
      }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(stdout);
      });
    });
  }

  // Status can otherwise execute a checkout's configured Git filters while comparing changed files.
  private async readOnlyFilters(gitDir: string): Promise<string[]> {
    try {
      const config = await this.git(this.path, gitDir, ['config', '-z', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']);
      const keys = [...new Set(config.split('\0').filter(Boolean))];
      if (keys.some(key => key.includes('='))) throw new CheckoutError('git read error');
      return keys.flatMap(key => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
    } catch (error) {
      // `git config --get-regexp` exits 1 if there are no matching keys.
      const { code, stderr } = error as GitFailure;
      if (code === 1 && !stderr) return [];
      throw error;
    }
  }

  async refresh(): Promise<void> {
    if (this.inFlight || this.controller.signal.aborted) return;
    this.inFlight = true;
    try {
      const problem = this.pathProblem();
      if (problem) { this.latest = problem; return; }
      const repo = this.repo!;
      const common = join(repo, '.git');
      try { if (!canonicalDir(common)) throw new CheckoutError(UNVERIFIED); }
      catch { throw new CheckoutError(UNVERIFIED); }
      const gitDir = this.linkedGitDir(common);
      const listing = await this.git(repo, common, ['worktree', 'list', '--porcelain', '-z']);
      const registered = listing.split('\0\0').slice(1).some(entry => {
        const [path, ...fields] = entry.split('\0');
        return path === `worktree ${this.path}` && !fields.some(field => field === 'prunable' || field.startsWith('prunable '));
      });
      if (!registered) throw new CheckoutError(UNVERIFIED);
      const filters = await this.readOnlyFilters(gitDir);
      // Don't inspect the working directories of nested submodules. Staged gitlink changes still appear.
      const status = readStatus(await this.git(this.path, gitDir, ['status', '--short', '--branch', '-z', '--ignore-submodules=dirty'], filters));
      // A repository without its first commit has a status but no log.
      const commits = status.branch.startsWith('No commits yet on ') || status.branch.startsWith('Initial commit on ') ? []
        : (await this.git(this.path, gitDir, ['log', '-3', '--oneline', '--no-decorate', '--no-color', '--no-show-signature',
          '--no-patch', '--no-ext-diff', '--no-textconv', '--no-notes'])).trimEnd().split('\n').slice(0, COMMITS_SHOWN).map(display);
      if (!this.controller.signal.aborted) this.latest = { ...status, commits };
    } catch (error) {
      if (this.controller.signal.aborted) return;
      if (error instanceof CheckoutError) { this.latest = { note: error.note }; return; }
      const failure = error as GitFailure;
      this.latest = this.pathProblem() ?? { note: failure.killed && failure.signal && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'git timed out'
        : failure.stderr?.includes('not a git repository') ? UNVERIFIED : 'git read error' };
    } finally { this.inFlight = false; }
  }

  dispose() { this.controller.abort(); }
}
