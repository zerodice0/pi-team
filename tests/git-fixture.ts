import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { gitLocation } from '../runtime/index.ts';

/** A repository and its sibling worktrees share one temporary parent. */
export function gitFixture(t: TestContext) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'pi-team-git-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitLocation.test(key)));
    return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', env }).trim();
  };
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  return { repo, git };
}
