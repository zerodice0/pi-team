import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mainMailTools, recipients } from './mailbox.ts';
import { mailLabeler, type Team } from './registry.ts';

const a = 'm-123456789abc-123456';
const b = 'm-123456789abd-654321';
const base = { preset: 'example', repo: '/repo', worktree: '/repo', branch: '', base: '', baseCommit: '', goal: '', createdAt: 0 };
const all: Team[] = [{ ...base, id: a, kind: 'main' }, { ...base, id: b, kind: 'main' }, { ...base, id: 'work-a' }, { ...base, id: 'work-b' }];
const registry = { getTeam: (id: string) => all.find(t => t.id === id), teams: () => all, members: () => [] };
const lead = (team: string) => ({ team, key: 'lead' });

test('explicit main addresses work, while worktree broadcasts exclude main teams', () => {
  assert.deepEqual(recipients(lead('work-a'), 'lead@*', registry), [lead('work-b')]);
  assert.deepEqual(recipients(lead('work-a'), `lead@${a}`, registry), [lead(a)]);
  assert.deepEqual(recipients(lead(a), 'lead@work-b', registry), [lead('work-b')]);
  assert.deepEqual(recipients(undefined, `lead@${a}`, registry), [lead(a)]);
  assert.deepEqual(recipients(lead(a), 'task-1', registry), [{ team: a, key: 'task-1' }]);
  assert.deepEqual(recipients({ team: a, key: 'task-1' }, 'lead', registry), [lead(a)]);
  assert.throws(() => recipients(undefined, 'task-1', registry), /only send to lead/);
  assert.throws(() => recipients(lead(a), 'lead@*', registry), /exact/);
});

test('main labels stay readable and retain origin after the registry record is pruned', () => {
  assert.equal(mailLabeler([], [a])(`lead@${a}`), 'main');
  assert.equal(mailLabeler([{ event: 'sent', at: 0, mainLeads: [a] }], [], true)(`lead@${a}`), 'main');
  const multi = mailLabeler([], [a, b]);
  assert.equal(multi(`lead@${a}`), 'main · 123456');
  assert.equal(multi(`lead@${b}`), 'main · 654321');
  assert.equal(multi(`task-1@${a}`), 'task-1');
  assert.equal(mailLabeler([], [a], true)('lead@work-a'), 'lead@work-a');
});

test('loader-first and main-mode-first share one registration and expose only the intended mail tools', () => {
  for (const loaderFirst of [true, false]) {
    const events = new Map<string, () => void>();
    const registered: string[] = [];
    let active = ['read'];
    const pi = {
      on: (name: string, handler: () => void) => events.set(name, handler),
      getActiveTools: () => active,
      setActiveTools: (tools: string[]) => { active = tools; },
      registerTool: ({ name }: { name: string }) => registered.push(name),
    } as unknown as ExtensionAPI;
    const tools = mainMailTools(pi, () => undefined);
    events.get('session_start')!();
    assert.deepEqual(active, ['read']);
    if (loaderFirst) {
      tools.load();
      assert.deepEqual(active, ['read', 'team_send']);
      tools.mode(true);
    } else {
      tools.mode(true);
      assert.deepEqual(new Set(active), new Set(['read', 'team_peers', 'team_send']));
      tools.mode(false);
      assert.deepEqual(active, ['read']);
      tools.mode(true);
      tools.load();
    }
    assert.deepEqual(new Set(active), new Set(['read', 'team_peers', 'team_send']));
    assert.deepEqual(registered.sort(), ['team_peers', 'team_send']);
    tools.mode(false);
    assert.deepEqual(active, ['read', 'team_send']);
    events.get('session_shutdown')!();
    events.get('session_start')!();
    assert.deepEqual(active, ['read']);
  }
});
