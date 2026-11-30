import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPruneMainTeam, mainTeamId } from './main-team.ts';
import { mainHistory } from './main-board.ts';
import { namePattern, ownTeam, teamScope, type Team } from './registry.ts';

const session = '01234567-89ab-7def-8abc-0123456789ab';
const main: Team = { id: 'm-0123456789ab-6789ab', kind: 'main', session, preset: 'claude', repo: '/repo', worktree: '/repo',
  branch: '', base: '', baseCommit: '', goal: '', createdAt: 100 };
const worktree: Team = { ...main, id: 'example', kind: undefined, session: undefined, worktree: '/worktrees/team-example', branch: 'pi-team/example' };

test('main team ID stays stable and fits worktree registry names', () => {
  assert.equal(mainTeamId(session), main.id);
  assert.equal(mainTeamId(session.toUpperCase().replaceAll('-', '')), main.id);
  assert.match(mainTeamId(session)!, namePattern);
  assert.equal(mainTeamId('../not-a-session'), undefined);
  assert.equal(mainTeamId('deadbeef'), undefined);
});

test('main team visibility depends on session ID or same-repo live members, not checkout ownership', () => {
  const never = () => { assert.fail('should not inspect member rows'); };
  assert.ok(ownTeam(main, { session }));
  assert.equal(ownTeam(main, { team: main.id }), false);
  assert.equal(teamScope(main, { session }, false, never), 'here');
  assert.equal(teamScope(main, { session: 'other' }, true, () => true), 'here');
  assert.equal(teamScope(main, { session: 'other' }, true, () => false), 'hidden');
  assert.equal(teamScope(main, {}, false, never), 'hidden');
  assert.equal(teamScope(worktree, {}, true, never), 'here');
  assert.equal(teamScope(worktree, {}, false, never), 'elsewhere');
  assert.equal(teamScope(worktree, { team: worktree.id }, false, never), 'here');
});

test('prune only abandoned main records, preserving the record of the session being reopened', () => {
  const deadline = main.createdAt + 14 * 86_400_000;
  assert.equal(canPruneMainTeam(main, 'other', false, 0, main.createdAt), true);
  assert.equal(canPruneMainTeam(main, 'other', false, 1, deadline), false);
  assert.equal(canPruneMainTeam(main, 'other', false, 1, deadline + 1), true);
  assert.equal(canPruneMainTeam(main, 'other', true, 0, deadline + 1), false);
  assert.equal(canPruneMainTeam(main, session, false, 0, deadline + 1), false);
  assert.equal(canPruneMainTeam(worktree, 'other', false, 0, deadline + 1), false);
});

test('main Messages matches stored foreground reports and background notices to their briefs', () => {
  const call = (id: string, role: string, label: string) => ({ type: 'toolCall', id, name: 'subagent', arguments: { agent: role, label, task: 'Brief for ' + role } });
  const result = (toolCallId: string, details: object, timestamp: number) => ({ type: 'message', message: { role: 'toolResult', toolName: 'subagent', toolCallId, details, content: [], timestamp } });
  const entries = [
    { type: 'message', message: { role: 'assistant', timestamp: 100, content: [call('fg', 'pi-team.task', 'Foreground'), call('bg', 'pi-team.scout', 'Background'), call('other', 'scout', 'Other')] } },
    result('fg', { results: [{ exitCode: 0, finalOutput: 'Finished task.' }] }, 200),
    result('bg', { asyncId: 'async-id' }, 300),
    { type: 'custom_message', customType: 'subagent-notify', timestamp: '1970-01-01T00:00:00.400Z', details: { runs: [{ runId: 'async-id', agent: 'pi-team.scout', status: 'completed' }] },
      content: 'Background task completed: async-id\n\npi-team.scout:\nFinished scout.' },
  ] as Parameters<typeof mainHistory>[0];
  assert.deepEqual(mainHistory(entries).map(r => [r.label, r.task, r.outcome, r.report]), [
    ['Background', 'Brief for pi-team.scout', 'done', 'Finished scout.'],
    ['Foreground', 'Brief for pi-team.task', 'done', 'Finished task.'],
  ]);
});
