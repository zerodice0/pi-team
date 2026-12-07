import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Presets } from './presets.ts';
import type { Team } from './registry.ts';

// Isolated home and agent directory: the real teams are never touched.
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-goal-')));
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_TEAM_ROLE: process.env.PI_TEAM_ROLE, PI_TEAM_ID: process.env.PI_TEAM_ID, PI_CTX_TEAM_GOAL_CHARS: process.env.PI_CTX_TEAM_GOAL_CHARS };
const cwd = process.cwd();
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
delete process.env.PI_CTX_TEAM_GOAL_CHARS;
delete process.env.PI_SUBAGENT_CHILD; // a run inside a subagent would make the extension skip itself
after(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
const { default: piTeam } = await import('./index.ts');
const { goalPath, goalProbe, goalSection, leadPrompt, leadPromptPath, refreshLeadPrompt, setGoal, shortenGoal, teamGoalChars } = await import('./lifecycle.ts');
const { getTeam, writeJson, writeTeam, teamDir } = await import('./registry.ts');

const presets: Presets = { test: { orchestrator: { models: ['mock/main:off'] }, task: { models: ['mock/member:off'] } } };
function makeTeam(id: string, goal: string): Team {
  const worktree = join(temp, `wt-${id}`);
  mkdirSync(worktree, { recursive: true });
  const team: Team = { id, preset: 'test', repo: worktree, worktree, branch: `pi-team/${id}`, base: 'HEAD', baseCommit: '', goal, createdAt: Date.now() };
  writeTeam(team);
  writeJson(join(teamDir(id), 'preset.json'), presets);
  return team;
}
function env(t: TestContext, name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}
const paragraph = (label: string, size: number) => `${label} ${'word '.repeat(Math.ceil(size / 5))}`.slice(0, size - 1).trimEnd() + '.';
const longGoal = [paragraph('Outcome', 700), paragraph('Scope', 700), paragraph('Done criteria', 700), paragraph('Constraints', 700)].join('\n\n');

test('the goal limit defaults to 1500 and 0 or a bad value is handled', t => {
  assert.equal(teamGoalChars(), 1500);
  env(t, 'PI_CTX_TEAM_GOAL_CHARS', '0');
  assert.equal(teamGoalChars(), 0);
  env(t, 'PI_CTX_TEAM_GOAL_CHARS', '800');
  assert.equal(teamGoalChars(), 800);
  env(t, 'PI_CTX_TEAM_GOAL_CHARS', 'many');
  assert.equal(teamGoalChars(), 1500);
  env(t, 'PI_CTX_TEAM_GOAL_CHARS', '-5');
  assert.equal(teamGoalChars(), 1500);
});

test('shortenGoal cuts at a paragraph, else a sentence, else a space, else the limit', () => {
  const a = 'A'.repeat(40), b = 'B'.repeat(40);
  assert.equal(shortenGoal('short', 100), 'short');
  const long = 'L'.repeat(60);
  assert.equal(shortenGoal(`${long}.\n\n${b}. ${b}. ${b}.`, 100), `${long}.`);
  assert.equal(shortenGoal(`${a}. ${b}. ${b}. tail`, 100), `${a}. ${b}.`);
  assert.equal(shortenGoal(`${a} ${b} ${b} ${b}`, 100), `${a} ${b}`);
  assert.equal(shortenGoal('C'.repeat(300), 100), 'C'.repeat(100));
  // Korean sentences end in a period followed by a space.
  assert.equal(shortenGoal('가'.repeat(30) + '다. ' + '나'.repeat(30) + '다. ' + '라'.repeat(80), 90), `${'가'.repeat(30)}다. ${'나'.repeat(30)}다.`);
  // A cut never splits a surrogate pair.
  const cut = shortenGoal('😀'.repeat(100), 51);
  assert.ok(!/[\ud800-\udbff]$/.test(cut));
});

test('a short goal is injected unchanged and a long one is cut to the limit with the file path', () => {
  const short = makeTeam('goal-short', 'Fix the login bug.');
  assert.equal(goalSection(short).text, 'Team goal:\nFix the login bug.');
  assert.match(leadPrompt(short, presets), /Team goal:\nFix the login bug\./);

  const long = makeTeam('goal-long', longGoal);
  const section = goalSection(long);
  assert.equal(section.file, goalPath('goal-long'));
  assert.ok(section.text.length <= 1500, `section is ${section.text.length} chars`);
  assert.match(section.text, /^Team goal \(shortened\):\nOutcome /);
  assert.ok(section.text.includes(goalPath('goal-long')));
  assert.match(section.text, new RegExp(`full ${longGoal.length}-character goal`));
  assert.match(section.text, /Read that file when the full goal matters/);
  assert.ok(!section.text.includes('Constraints'), 'the last paragraph is left out');
  const prompt = leadPrompt(long, presets);
  assert.ok(prompt.includes(section.text));
  assert.ok(!prompt.includes(longGoal));
  // A goal exactly at the limit is not cut.
  assert.equal(goalSection(makeTeam('goal-exact', 'x'.repeat(1500))).file, undefined);
  assert.equal(goalSection(makeTeam('goal-over', 'x'.repeat(1501))).file, goalPath('goal-over'));
});

test('PI_CTX_TEAM_GOAL_CHARS=0 injects the full goal as before and writes no file', t => {
  env(t, 'PI_CTX_TEAM_GOAL_CHARS', '0');
  const team = makeTeam('goal-off', longGoal);
  assert.equal(goalSection(team).text, `Team goal:\n${longGoal}`);
  assert.ok(leadPrompt(team, presets).includes(`Team goal:\n${longGoal}`));
  refreshLeadPrompt(team, presets);
  assert.equal(existsSync(goalPath('goal-off')), false);
  assert.equal(goalProbe(team), undefined);
});

test('refreshLeadPrompt writes the full goal file and /team goal updates the file and the prompt', () => {
  const team = makeTeam('goal-update', longGoal);
  assert.equal(refreshLeadPrompt(team, presets), true);
  assert.equal(readFileSync(goalPath('goal-update'), 'utf8'), `${longGoal}\n`);
  assert.ok(readFileSync(leadPromptPath('goal-update'), 'utf8').includes(goalPath('goal-update')));
  assert.equal(refreshLeadPrompt(team, presets), false);

  const next = ['New outcome. '.repeat(60), 'New scope. '.repeat(100)].map(s => s.trim()).join('\n\n');
  const message = setGoal('goal-update', next);
  assert.match(message, new RegExp(`full goal is saved in ${goalPath('goal-update').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(readFileSync(goalPath('goal-update'), 'utf8'), `${next}\n`);
  const prompt = readFileSync(leadPromptPath('goal-update'), 'utf8');
  assert.match(prompt, /Team goal \(shortened\):\nNew outcome\./);
  assert.ok(!prompt.includes('Outcome word'));

  // A goal that fits again leaves no stale file and goes into the prompt whole.
  assert.ok(!/saved in/.test(setGoal('goal-update', 'Just this.')));
  assert.equal(existsSync(goalPath('goal-update')), false);
  assert.match(readFileSync(leadPromptPath('goal-update'), 'utf8'), /Team goal:\nJust this\./);
  assert.equal(getTeam('goal-update')?.goal, 'Just this.');
});

test('goalProbe reports the full and injected sizes and the file', () => {
  const long = makeTeam('goal-probe-long', longGoal);
  const probe = goalProbe(long)!;
  assert.deepEqual(probe, { v: 1, item: 'team-goal', teamId: 'goal-probe-long', fullChars: longGoal.length, injectedChars: goalSection(long).text.length, goalFile: goalPath('goal-probe-long') });
  assert.ok(probe.injectedChars <= 1500 && probe.injectedChars < probe.fullChars);
  const short = makeTeam('goal-probe-short', 'Small goal.');
  assert.deepEqual(goalProbe(short), { v: 1, item: 'team-goal', teamId: 'goal-probe-short', fullChars: 11, injectedChars: 'Team goal:\nSmall goal.'.length, goalFile: null });
});

test('a lead session writes one team-goal ctx-probe at start and another when its goal changes', async t => {
  const team = makeTeam('goal-lead', longGoal);
  process.chdir(team.worktree);
  t.after(() => process.chdir(cwd));
  // The lead loads pi-subagents' required-child API from the agent directory; a stub stands in for it.
  const stub = join(temp, 'agent', 'npm', 'node_modules', 'pi-subagents');
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'pi-subagents', type: 'module', exports: { './required-child-extensions': './required.js' } }));
  writeFileSync(join(stub, 'required.js'), 'export function registerRequiredChildExtensions() { return { dispose() {} }; }\n');
  process.env.PI_TEAM_ROLE = 'lead';
  process.env.PI_TEAM_ID = team.id;
  t.after(() => { delete process.env.PI_TEAM_ROLE; delete process.env.PI_TEAM_ID; });

  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const commands = new Map<string, { handler(args: string, ctx: unknown): unknown }>();
  const entries: { type: 'custom'; customType: string; data: unknown }[] = [];
  const base: Record<string, unknown> = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, command: { handler(args: string, ctx: unknown): unknown }) => commands.set(name, command),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }),
    events: { on: () => () => {}, emit() {} },
  };
  const pi = new Proxy(base, { get: (target, key) => key in target ? target[key as string] : () => [] }) as unknown as ExtensionAPI;
  const ctx = { hasUI: false, cwd: team.worktree, ui: { notify() {}, setStatus() {}, setWidget() {} }, isIdle: () => true,
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => 'goal-lead-session', getBranch: () => [], getEntries: () => entries } } as unknown as ExtensionContext;
  await piTeam(pi);
  const start = async (reason: string) => { for (const h of handlers.get('session_start') ?? []) { try { await h({ type: 'session_start', reason }, ctx); } catch { /* other handlers need more of pi than this fake */ } } };
  const probes = () => entries.filter(e => e.customType === 'ctx-probe' && (e.data as { item: string }).item === 'team-goal').map(e => e.data);
  await start('startup');
  assert.deepEqual(probes(), [goalProbe(team)]);
  assert.equal(existsSync(goalPath('goal-lead')), true);
  await start('reload');
  assert.equal(probes().length, 1, 'a reload does not repeat an equal record');

  const next = ['Changed outcome. '.repeat(90), 'Changed scope. '.repeat(90)].map(s => s.trim()).join('\n\n');
  const command = commands.get('team');
  assert.ok(command, 'the /team command is registered');
  await command.handler(`goal ${next}`, ctx);
  const records = probes() as { fullChars: number }[];
  assert.equal(records.length, 2);
  assert.equal(records[1].fullChars, next.length);
  assert.equal(readFileSync(goalPath('goal-lead'), 'utf8'), `${next}\n`);
});
