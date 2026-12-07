import { lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function canonical(path: string): string {
  try { return realpathSync(path); }
  catch (err) {
    const parent = dirname(path);
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw err;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
    return join(canonical(parent), basename(path));
  }
}

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function assertTempAgentDir(path: string, expected?: string) {
  const agent = canonical(resolve(path));
  const host = canonical(resolve(homedir(), '.pi', 'agent'));
  if (!inside(realpathSync(tmpdir()), agent) || agent === host || inside(host, agent)) {
    throw new Error(`pi-team tests refuse to use a non-temporary agent directory: ${path}. Set PI_CODING_AGENT_DIR to an isolated directory beneath the system temp directory.`);
  }
  if (expected !== undefined && agent !== canonical(resolve(expected))) {
    throw new Error(`pi-team tests found a cached registry outside this test's agent directory: ${path}. Run each test file in its own process.`);
  }
}

export function assertTempRegistry(root: string, expectedAgentDir: string) {
  assertTempAgentDir(dirname(root), expectedAgentDir);
  assertTempAgentDir(root);
}
