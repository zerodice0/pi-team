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

// Tests must run with both HOME and the agent directory beneath the system temp directory (npm test does this).
export function assertIsolatedTestEnvironment(agentDir: string) {
  const home = canonical(resolve(homedir()));
  if (!inside(realpathSync(tmpdir()), home)) {
    throw new Error(`pi-team tests refuse to run with a non-temporary home directory: ${homedir()}. Run them with \`npm test\` (optionally \`npm test -- <file>.test.ts\`), which sets an isolated HOME and PI_CODING_AGENT_DIR.`);
  }
  try { assertTempRegistry(join(agentDir, 'teams'), agentDir); }
  catch (err) {
    throw new Error(`${(err as Error).message} Run the tests with \`npm test\` (optionally \`npm test -- <file>.test.ts\`), which sets an isolated HOME and PI_CODING_AGENT_DIR.`);
  }
}
