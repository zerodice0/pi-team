// The selected run's checkout only. Rendering reads the last snapshot; it never starts a git process.
import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { clip, plainText } from './fence.ts';
import { gitLocation, type RunView } from './runtime/index.ts';
import { maskSecrets } from './step.ts';

export const GIT_REFRESH_MS = 3000;
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BYTES = 256 * 1024;
const FILES_SHOWN = 2;
const COMMITS_SHOWN = 3;

type GitNote = 'reading git…' | 'worktree missing' | 'not a git checkout' | 'git timed out' | 'git read error';
export type GitSnapshot = { branch: string; changed: number; files: string[]; commits: string[] } | { note: GitNote };
type GitFailure = { killed?: boolean; signal?: string; stderr?: string; code?: string | number };
class CheckoutError extends Error {
  readonly note: GitNote;
  constructor(note: GitNote) { super(note); this.note = note; }
}

const display = (text: string) => clip(maskSecrets(plainText(text)).replace(/[\n\t\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' '), 256);
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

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
  private readonly controller = new AbortController();
  private inFlight = false;
  private latest: GitSnapshot;
  get snapshot() { return this.latest; }

  constructor(worktree: NonNullable<RunView['worktree']>) {
    this.path = worktree.path;
    this.latest = this.pathProblem() ?? { note: 'reading git…' };
  }

  private pathProblem(): { note: GitNote } | undefined {
    try {
      if (realpathSync(this.path) !== this.path || !statSync(this.path).isDirectory()) return { note: 'not a git checkout' };
    } catch (error) { return { note: missing(error as NodeJS.ErrnoException) ? 'worktree missing' : 'git read error' }; }
  }

  private git(args: string[], options: string[] = []): Promise<string> {
    const problem = this.pathProblem();
    if (problem) throw new CheckoutError(problem.note);
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitLocation.test(key)));
    env.GIT_OPTIONAL_LOCKS = '0';
    env.GIT_TERMINAL_PROMPT = '0';
    // Treat this directory as the checkout root, never discover a repository above it.
    env.GIT_CEILING_DIRECTORIES = dirname(this.path);
    env.LC_ALL = 'C';
    return new Promise((resolve, reject) => {
      execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...options, '-C', this.path, ...args], {
        timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BYTES, encoding: 'utf8', env, signal: this.controller.signal,
      }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(stdout);
      });
    });
  }

  // Status can otherwise execute a checkout's configured Git filters while comparing changed files.
  private async readOnlyFilters(): Promise<string[]> {
    try {
      const config = await this.git(['config', '-z', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']);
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
      const filters = await this.readOnlyFilters();
      // Don't inspect the working directories of nested submodules. Staged gitlink changes still appear.
      const status = readStatus(await this.git(['status', '--short', '--branch', '-z', '--ignore-submodules=dirty'], filters));
      // A repository without its first commit has a status but no log.
      const commits = status.branch.startsWith('No commits yet on ') || status.branch.startsWith('Initial commit on ') ? []
        : (await this.git(['log', '-3', '--oneline', '--no-decorate', '--no-color'])).trimEnd().split('\n').slice(0, COMMITS_SHOWN).map(display);
      if (!this.controller.signal.aborted) this.latest = { ...status, commits };
    } catch (error) {
      if (this.controller.signal.aborted) return;
      if (error instanceof CheckoutError) { this.latest = { note: error.note }; return; }
      const failure = error as GitFailure;
      this.latest = this.pathProblem() ?? { note: failure.killed && failure.signal && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'git timed out'
        : failure.stderr?.includes('not a git repository') ? 'not a git checkout' : 'git read error' };
    } finally { this.inFlight = false; }
  }

  dispose() { this.controller.abort(); }
}
