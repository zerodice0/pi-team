import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Participant, Team } from './registry.ts';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-surfaces-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
const { displayTeams, setMainDisplaySession, teamDir, writeJson } = await import('./registry.ts');
const { status, widget } = await import('./board.ts');
const { teamLines } = await import('./panel.ts');

function checkout(name: string) {
  const cwd = join(temp, name);
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  return cwd;
}
function fixture(id: string, cwd: string, session?: string): Team {
  const team: Team = { id, repo: cwd, worktree: cwd, kind: session ? 'main' : undefined, session,
    icon: '🦁', preset: 'claude', branch: 'main', base: '', baseCommit: '', goal: '', createdAt: Date.now() };
  writeJson(join(teamDir(id), 'team.json'), team);
  return team;
}
function lead(team: Team) {
  writeJson(join(teamDir(team.id), 'lead.json'), { key: 'lead', role: 'orchestrator', pid: process.pid,
    sessionId: team.session, at: Date.now(), state: 'idle', tokens: 0, sideEffects: false });
}
function member(team: Team, state: Participant['state'] = 'done') {
  writeJson(join(teamDir(team.id), 'members', 'task-1.json'), { key: 'task-1', role: 'task', pid: process.pid,
    sessionId: 'member', at: Date.now(), state, tokens: 0, sideEffects: true });
}

test('the display scope lists the viewer’s empty main team first, and hides it from another viewer', t => {
  t.after(() => setMainDisplaySession(undefined));
  const cwd = checkout('scope');
  const main = fixture('m-own', cwd, 'owner');
  lead(main);
  const work = fixture('a-work', cwd);
  const other = fixture('m-other', cwd, 'other');
  const all = [other, work, main];
  lead(other);
  setMainDisplaySession('owner');
  assert.deepEqual(displayTeams(cwd, { session: 'owner' }, all).here, [main, work]);
  assert.deepEqual(displayTeams(cwd, { session: 'other' }, all).here, [work]);
  assert.deepEqual(displayTeams(cwd, { session: 'spectator' }, all).here, [work]);
  member(main, 'working');
  assert.deepEqual(displayTeams(cwd, { team: work.id }, [main, work, other]).here, [work, main]);
  const outside = displayTeams(temp, { session: 'owner' }, all);
  assert.deepEqual(outside.here, [main]);
  assert.deepEqual(outside.elsewhere, [work]);
  setMainDisplaySession(undefined);
  assert.deepEqual(displayTeams(cwd, { session: 'owner' }, all).here, [work]);
  assert.deepEqual(displayTeams(cwd, { session: 'spectator' }, all).here, [work, main]);
});

test('the empty main panel card has details, routes, and an explanation instead of an idle lead row', () => {
  const cwd = checkout('panel');
  const main = fixture('m-panel', cwd, 'viewer');
  lead(main);
  const lines = teamLines(status(main), 56, Date.now(), 'detail', [main], { task: { level: 'low' } }, true);
  assert.deepEqual(lines.map(l => l.left.map(([s]) => s).join('').trim()), [
    '○ 🦁 main team · panel', 'panel · main · claude', 'routes: task low', 'no members yet · delegated work shows here',
  ]);
  assert.equal(lines[0].right?.[0][0], 'this session');
  assert.equal(lines.at(-1)?.left.at(-1)?.[1], 'dim');
});

test('the widget uses the same teams segment before, during, and after the first member, then clears on off', t => {
  const cwd = checkout('widget');
  const events = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  let render: ((width: number) => string[]) | undefined;
  let preset: string | undefined;
  const pi = {
    on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) {
      events.set(name, [...(events.get(name) ?? []), fn]);
    },
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, hasUI: true, sessionManager: { getSessionId: () => 'widget-owner' },
    ui: {
      setWidget(_key: string, factory?: (tui: { requestRender(): void }) => { render(width: number): string[] }) {
        render = factory?.({ requestRender() {} }).render;
      },
      notify: (message: string) => assert.fail(message),
    },
  } as unknown as ExtensionContext;
  const refresh = widget(pi, { mainPreset: () => preset });
  const emit = (name: string) => { for (const fn of events.get(name) ?? []) fn({}, ctx); };
  t.after(() => { setMainDisplaySession(undefined); emit('session_shutdown'); });
  const line = () => render?.(120)?.[0];
  emit('session_start');
  assert.equal(line(), undefined);

  const main = fixture('m-widget', cwd, 'widget-owner');
  preset = 'claude';
  lead(main);
  setMainDisplaySession(main.session);
  refresh();
  const prefix = 'teams: 🦁 main team · widget · claude ▶ ';
  assert.equal(line(), `${prefix}0/0`);
  member(main, 'working');
  refresh();
  assert.equal(line(), `${prefix}1 working · 0/1`);
  member(main);
  refresh();
  assert.equal(line(), `${prefix}1/1`);

  preset = undefined;
  setMainDisplaySession(undefined);
  refresh();
  assert.equal(line(), undefined);
});
