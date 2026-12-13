import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-repo-tools-'));
assertTempRegistry((await import('./registry.ts')).root, process.env.PI_CODING_AGENT_DIR ?? '');
after(() => rmSync(temp, { recursive: true, force: true }));
const { roleAgent, reportFilesRequired } = await import('./presets.ts');
const { reviewToolNames } = await import('./repo-tools/names.ts');
const { gatedTool } = await import('./skill-gate.ts');
const { default: repoTools } = await import('./repo-tools/extension.ts');
const { confirmTestRun, registerTeamOps, runOps } = await import('./repo-tools/ops.ts');

const roles = defaults.presets.base.roles as unknown as Record<string, { readOnly?: boolean; mcp?: string[]; tools?: string[] }>;
const reviewRoles = ['scout', 'reviewer', 'ux-reviewer', 'security-reviewer'];

test('the read-only review roles get the repository tools and stay read-only', () => {
  for (const name of reviewRoles) {
    const role = roles[name];
    assert.deepEqual(role.mcp, ['review'], name);
    assert.equal(role.readOnly, true, name);
    const agent = roleAgent('default', name, role as never, 'team');
    for (const tool of reviewToolNames) assert.ok(agent.tools.includes(tool), `${name} lacks ${tool}`);
    assert.ok(agent.tools.includes('write') && !agent.tools.includes('edit'), `${name} can save reports but not edit`);
    assert.ok(agent.excludeTools.includes('edit') && !agent.excludeTools.includes('write'));
    assert.equal(reportFilesRequired(name, role as never), false, `${name} would be asked to report changed files`);
    assert.ok(agent.memberExtensions.some(path => path.endsWith('repo-tools/extension.ts')), `${name} does not load the tools`);
    assert.match(agent.systemPrompt, /repo_search, repo_show/);
  }
  // A role that was not asked for the tools does not get them.
  const other = roleAgent('default', 'vision', roles.vision as never, 'team');
  assert.ok(!other.tools.includes('repo_search'));
  assert.ok(!other.memberExtensions.some(path => path.endsWith('repo-tools/extension.ts')));
});

test('a reviewer or scout is not forced through the skill choice to use the repository tools', () => {
  for (const tool of reviewToolNames) assert.equal(gatedTool(tool), false, tool);
  const scout = roleAgent('default', 'scout', roles.scout as never, 'team');
  assert.ok(scout.tools.includes('skill_skip'), 'writing reports still follows the skill choice');
});

type Registered = { name: string; parameters: { properties: Record<string, unknown>; required?: string[] }; execute: (id: string, params: Record<string, unknown>, signal: undefined, update: undefined, ctx: { cwd: string }) => Promise<{ content: { text: string }[] }> };
function fakePi() {
  const tools = new Map<string, Registered>();
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = { registerTool: (tool: Registered) => tools.set(tool.name, tool), on: (event: string, handler: (...args: unknown[]) => unknown) => (handlers[event] ??= []).push(handler),
    getActiveTools: () => [...tools.keys()], setActiveTools: () => {} };
  return { pi, tools, handlers };
}

test('the extension registers every review tool with a bounded schema', () => {
  const { pi, tools } = fakePi();
  repoTools(pi as never);
  assert.deepEqual([...tools.keys()], reviewToolNames);
  for (const tool of tools.values()) assert.ok(Object.keys(tool.parameters.properties).length > 0, tool.name);
  assert.deepEqual(tools.get('repo_search')!.parameters.required, ['pattern']);
  assert.deepEqual(tools.get('repo_diff')!.parameters.required, ['range']);
});

test('team_ops is registered once with the three operations', () => {
  const { pi, tools } = fakePi();
  registerTeamOps(pi as never);
  assert.deepEqual([...tools.keys()], ['team_ops']);
  assert.match(JSON.stringify(tools.get('team_ops')!.parameters), /"stats".*"hosts".*"test"/);
});

type OpsCtx = { cwd: string; hasUI?: boolean; ui?: { confirm: (title: string, message: string) => Promise<boolean> } };
const callOps = (params: Record<string, unknown>, ctx: OpsCtx) => {
  const { pi, tools } = fakePi();
  registerTeamOps(pi as never);
  return tools.get('team_ops')!.execute('1', params, undefined, undefined, ctx as never);
};

test('the model calling team_ops test is refused without an interactive UI', async () => {
  let asked = 0;
  const ui = { confirm: async () => { asked += 1; return true; } };
  await assert.rejects(() => callOps({ command: 'test' }, { cwd: temp, hasUI: false, ui }), /needs the user's confirmation.*no interactive UI.*\/team ops test/);
  await assert.rejects(() => callOps({ command: 'test', suite: 'rpc' }, { cwd: temp, ui }), /no interactive UI/);
  assert.equal(asked, 0, 'nobody is asked when there is no UI');
});

test('the model calling team_ops test needs the user to confirm what will run, and a no stops it', async () => {
  const seen: { title: string; message: string }[] = [];
  const ui = { confirm: async (title: string, message: string) => { seen.push({ title, message }); return false; } };
  await assert.rejects(() => callOps({ command: 'test', repo: '/some/checkout', suite: 'rpc', files: ['a.test.ts'] }, { cwd: temp, hasUI: true, ui }), /the user declined/);
  assert.equal(seen.length, 1);
  assert.match(seen[0].message, /\/some\/checkout/);
  assert.match(seen[0].message, /suite rpc/);
  assert.match(seen[0].message, /a\.test\.ts/);
  assert.match(seen[0].message, /executes that checkout's code/);
  // A yes lets the call continue.
  await confirmTestRun({ hasUI: true, ui: { confirm: async () => true } }, '/some/checkout', {});
});

test('/team ops rejects unknown commands before starting anything', async () => {
  await assert.rejects(() => runOps('rm -rf /', temp), /Usage: \/team ops/);
  await assert.rejects(() => runOps('', temp), /Usage: \/team ops/);
});

// The remaining tests run the built program, so they need cargo; the first one builds it.
const home = userInfo().homedir;
process.env.CARGO_HOME ??= join(home, '.cargo');
process.env.RUSTUP_HOME ??= join(home, '.rustup');
process.env.PATH = `${join(home, '.cargo', 'bin')}:${process.env.PATH}`;
let cargo = true;
try { execFileSync('cargo', ['--version'], { stdio: 'ignore' }); } catch { cargo = false; }

test('team_ops stats and hosts need no confirmation, since they only read', { skip: !cargo, timeout: 900_000 }, async () => {
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR!, 'teams', 'stats'), { recursive: true });
  let asked = 0;
  const ui = { confirm: async () => { asked += 1; return false; } };
  const stats = await callOps({ command: 'stats' }, { cwd: temp, hasUI: false, ui });
  assert.match(stats.content[0].text, /no run records/);
  assert.equal(asked, 0);
});

test('a review tool runs the program against the repository and returns its text', { skip: !cargo, timeout: 900_000 }, async () => {
  const repo = join(temp, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.org', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.org' } }).toString();
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), `alpha\nbeta\nkey = ghp_${'a1B2'.repeat(10)}\n`);
  git('commit', '-qam', 'second');
  const { pi, tools } = fakePi();
  repoTools(pi as never);
  const call = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute('1', params, undefined, undefined, { cwd: repo });
  const search = await call('repo_search', { pattern: 'beta' });
  assert.match(search.content[0].text, /a\.txt:2:beta/);
  const diff = await call('repo_diff', { range: 'HEAD~1..HEAD' });
  assert.match(diff.content[0].text, /M {4}.*a\.txt/);
  assert.doesNotMatch(diff.content[0].text, /ghp_a1B2/);
  const scan = await call('repo_scan', {});
  assert.match(scan.content[0].text, /github-token a\.txt:3/);
  await assert.rejects(() => call('repo_show', { path: '../outside' }), /inside the repository/);
  await assert.rejects(() => call('repo_search', { pattern: 'x', rev: '--output=/tmp/x' }), /invalid revision/);
});
