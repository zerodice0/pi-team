import './test-isolation.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

test('every test file imports the isolation check before anything else', () => {
  for (const name of readdirSync(root).filter(file => file.endsWith('.test.ts'))) {
    const first = readFileSync(join(root, name), 'utf8').split('\n', 1)[0];
    assert.equal(first, "import './test-isolation.ts';", `${name} must start with the isolation import`);
  }
});

function scratch() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pi-team-isolation-'));
  mkdirSync(join(dir, 'home'));
  mkdirSync(join(dir, 'agent'));
  return dir;
}

// Starts a test file directly, the way a developer would, with the given HOME and agent directory.
function direct(file: string, env: Record<string, string | undefined>, ...args: string[]) {
  const child: NodeJS.ProcessEnv = { ...process.env, ...env };
  // A nested `node --test` must not believe it is a worker of this run.
  delete child.NODE_TEST_CONTEXT;
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete child[key];
  return spawnSync(process.execPath, ['--test', ...args, file], { cwd: root, env: child, encoding: 'utf8', timeout: 120_000 });
}

test('a direct run without an isolated agent directory is blocked before the test body or setup runs', () => {
  const dir = scratch();
  try {
    // HOME is a throwaway directory, so the default agent directory is HOME/.pi/agent and nothing real is at risk.
    const home = join(dir, 'home');
    for (const file of ['native-runtime.test.ts', 'preset-editor.test.ts']) {
      const result = direct(file, { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: undefined });
      assert.notEqual(result.status, 0, file);
      assert.match(result.stdout + result.stderr, /non-temporary agent directory/, file);
      assert.equal(existsSync(join(home, '.pi')), false, `${file} must not create anything under the fake home`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a direct run with a temporary agent directory but a home outside the temp directory is blocked', { skip: process.platform === 'win32' }, () => {
  const dir = scratch();
  try {
    // Narrow the temp directory so the throwaway HOME stands in for a real home outside it.
    const narrow = join(dir, 'narrow-tmp');
    mkdirSync(join(narrow, 'agent'), { recursive: true });
    const home = join(dir, 'home');
    const result = direct('test-agent-dir.test.ts', { HOME: home, USERPROFILE: home, TMPDIR: narrow, PI_CODING_AGENT_DIR: join(narrow, 'agent') });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /non-temporary home directory/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a direct run in an isolated home and agent directory still works', () => {
  const dir = scratch();
  try {
    const home = join(dir, 'home');
    const result = direct('test-agent-dir.test.ts', { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(dir, 'agent') });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
