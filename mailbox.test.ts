import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { fromMainSession, mainMailTools, recipients, send, teamMailCount } from './mailbox.ts';
import { mailLabeler, type Team } from './registry.ts';
import { approvedBy } from './lead-route.ts';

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

test('mail validation reports UTF-8 bytes, the limit and where to get reply IDs', () => {
  assert.throws(() => send(undefined, { to: 'lead', body: '가'.repeat(1366) }), /4098 UTF-8 bytes.*4096.*file.*path/);
  assert.throws(() => send(undefined, { to: 'lead', body: '😀'.repeat(1024), replyTo: 'not-an-id' }), /team_inbox.*received message ID/);
  assert.throws(() => send(undefined, { to: 'lead', body: '　' }), /blank \(3 UTF-8 bytes\)/);
});

test('main mail labels use the team title without losing origin after pruning', () => {
  const [first, second] = all;
  assert.equal(mailLabeler([], [{ ...first, sessionName: 'brown-panda' }])(`lead@${a}`), 'main team · brown-panda');
  assert.equal(mailLabeler([], [first])(`lead@${a}`), 'main team · repo');
  assert.equal(mailLabeler([{ event: 'sent', at: 0, mainLeads: [a] }], [], true)(`lead@${a}`), 'main');
  const multi = mailLabeler([], [first, second]);
  assert.equal(multi(`lead@${a}`), 'main team · repo (123456)');
  assert.equal(multi(`lead@${b}`), 'main team · repo (654321)');
  assert.equal(multi(`task-1@${a}`), 'task-1');
  assert.equal(mailLabeler([], [first], true)('lead@work-a'), 'lead@work-a');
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

test('main sender recognition accepts plain and recorded main leads, not worktree leads or members', () => {
  const lookup = registry.getTeam;
  assert.ok(fromMainSession({ from: 'main' }, lookup));
  assert.ok(fromMainSession({ from: `lead@${a}` }, lookup));
  assert.ok(fromMainSession({ from: `lead@${a}`, mainLeads: [a] }, () => undefined));
  assert.ok(!fromMainSession({ from: `task-1@${a}`, mainLeads: [a] }, lookup));
  assert.ok(!fromMainSession({ from: 'lead@work-a', mainLeads: [a] }, lookup));
  assert.ok(!fromMainSession({ from: `lead@${a}` }, () => undefined));
});

test('route approval accepts the quoted main-mode delegation but not the same words from a member', () => {
  const body = 'Set the task effort to medium for the smoke check.';
  const withMailFrom = (from: string) => ({ sessionManager: { getBranch: () => [
    { type: 'custom_message', customType: 'pi-team-mail', details: { from, body, mainLeads: [a] } },
  ] } }) as unknown as ExtensionContext;
  assert.ok(approvedBy(withMailFrom(`lead@${a}`), body));
  assert.ok(approvedBy(withMailFrom('main'), body));
  assert.ok(!approvedBy(withMailFrom(`task-1@${a}`), body));
  assert.ok(!approvedBy(withMailFrom('lead@work-a'), body));
});

test('main team cap counts only sends in the last day; worktree cap still counts all sends', () => {
  const day = 86_400_000;
  const now = 2 * day;
  const old = { event: 'sent' as const, at: now - day };
  const newMail = { event: 'sent' as const, at: now - day + 1 };
  const events = [...Array(500).fill(old), newMail, { event: 'delivered' as const, at: now }];
  assert.equal(teamMailCount(events, true, now), 1);
  assert.equal(teamMailCount(events, false, now), 501);
});
