#!/usr/bin/env node
// Runs the Node tests in an isolated HOME and Pi agent directory, as the README's Tests section describes.
// Extra arguments are passed to `node --test` (for example a test name filter); test files can be named
// as arguments too, and every *.test.ts file runs otherwise.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'pi-team-test-'));
mkdirSync(join(scratch, 'home'));
mkdirSync(join(scratch, 'agent'));
const env = { ...process.env, HOME: join(scratch, 'home'), USERPROFILE: join(scratch, 'home'), PI_CODING_AGENT_DIR: join(scratch, 'agent') };
const unset = [
  // Tests started inside a pi-team member should not appear to be members themselves.
  'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_SOCKET', 'PI_TEAM_MEMBER', 'PI_SUBAGENT_CHILD', 'PI_TEAM_RUN_DIR', 'PI_TEAM_MAIN_KEY', 'PI_TEAM_RUN_ID', 'PI_TEAM_MAIN_SCOPE', 'PI_SUBAGENT_CACHE_RETENTION', 'PI_CODING_AGENT',
  // Tests started inside a git hook should not act on the hook's repository. Keep in sync with gitLocation.
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_PREFIX',
];
for (const name of unset) delete env[name];
const args = process.argv.slice(2);
const named = args.filter(arg => arg.endsWith('.test.ts'));
const files = named.length ? [] : readdirSync(root).filter(name => name.endsWith('.test.ts')).sort();
let status = 1;
try {
  status = spawnSync(process.execPath, ['--import', './test-preload.ts', '--test', ...args, ...files], { cwd: root, env, stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(status);
