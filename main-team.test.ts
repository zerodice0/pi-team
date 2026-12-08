import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPruneMainTeam, mainLeadLive, mainRecord, mainTeamId, processIdentity } from './main-team.ts';
import { teamDetails } from './frame.ts';
import { teamToken } from './herdr-status.ts';
import { hasParticipantRow } from './runtime/index.ts';
import { mainHistory } from './main-board.ts';
import { occupiedSlots, reservationActive } from './main.ts';
import { cleanGoal, namePattern, ownTeam, refreshIdentity, teamScope, teamTitle, type Participant, type Team } from './registry.ts';

test('team goals preserve multiple lines, strip control characters and have a bounded length', () => {
  assert.equal(cleanGoal(' Start\r\n\n\x1bsecond\tline\u202e '), 'Start\n\n second line');
  const long = cleanGoal('🙂'.repeat(8_000));
  assert.equal([...long].length, 4096);
  assert.ok(long.endsWith('…'));
});

const session = '01234567-89ab-7def-8abc-0123456789ab';
const main: Team = { id: 'm-0123456789ab-6789ab', kind: 'main', session, preset: 'claude', repo: '/repo', worktree: '/repo',
  branch: '', base: '', baseCommit: '', goal: '', createdAt: 100 };
const worktree: Team = { ...main, id: 'example', kind: undefined, session: undefined, worktree: '/worktrees/team-example', branch: 'pi-team/example' };

test('main team titles use the alias stored on their own session, not the shared branch', () => {
  const first = mainRecord(session, process.cwd(), 'claude', { sessionName: 'brown-panda', pane: 'w1:p1' });
  const second = mainRecord('other-session', first.worktree, 'claude', { sessionName: 'blue-otter' });
  assert.equal(first.pane, 'w1:p1');
  assert.equal(first.workspace, undefined);
  assert.equal(first.worktree, second.worktree);
  assert.notEqual(first.id, second.id);
  assert.equal(JSON.parse(JSON.stringify(first)).sessionName, 'brown-panda');
  assert.equal(teamTitle({ ...first, branch: 'main' }), 'main team · brown-panda');
  assert.equal(teamTitle({ ...second, branch: 'main' }), 'main team · blue-otter');
  assert.match(teamToken(first), /main team · brown-panda$/);
});

test('a missing or empty alias falls back to the worktree folder, not the repo or branch', () => {
  const legacy = { ...main, worktree: '/linked/local-folder/', branch: 'main' };
  assert.equal(Object.hasOwn(legacy, 'sessionName'), false);
  assert.equal(teamTitle(legacy), 'main team · local-folder');
  assert.equal(teamTitle({ ...legacy, sessionName: undefined }), 'main team · local-folder');
  assert.equal(teamTitle({ ...legacy, sessionName: '  ' }), 'main team · local-folder');
});

test('main team details have one line and omit a missing branch', () => {
  assert.deepEqual(teamDetails({ ...main, worktree: '/tmp/remote-support-analyzer', branch: 'main' }, 56), ['remote-support-analyzer · main · claude']);
  assert.deepEqual(teamDetails(main, 56), ['repo · claude']);
  assert.deepEqual(teamDetails(main, 8), ['repo · …']);
});

test('main team ID stays stable and fits worktree registry names', () => {
  assert.equal(mainTeamId(session), main.id);
  assert.equal(mainTeamId(session.toUpperCase().replaceAll('-', '')), main.id);
  assert.match(mainTeamId(session)!, namePattern);
  assert.match(mainTeamId('../not-a-session'), namePattern);
  assert.match(mainTeamId('custom-name-1'), namePattern);
  assert.notEqual(mainTeamId('custom-name-1'), mainTeamId('custom-name-2'));
  assert.notEqual(mainTeamId('custom-name-1'), mainTeamId('CUSTOM-name-1'));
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

test('prune from the latest lead or member activity, never while a member is live', () => {
  const day = 86_400_000;
  const done = { at: main.createdAt + day, key: 'task-1', pid: 0, state: 'done' as const };
  const live = { ...done, state: 'working' as const, pid: process.pid };
  const deadline = done.at + 14 * day;
  assert.equal(canPruneMainTeam(main, 'other', false, undefined, [], main.createdAt), true);
  assert.equal(canPruneMainTeam(main, 'other', false, done.at, [], deadline, true), false);
  assert.equal(canPruneMainTeam(main, 'other', false, done.at, [], deadline + 1, true), true);
  assert.equal(canPruneMainTeam(main, 'other', false, undefined, [done], deadline), false);
  assert.equal(canPruneMainTeam(main, 'other', false, undefined, [done], deadline + 1), true);
  assert.equal(canPruneMainTeam(main, 'other', false, done.at + day, [done], deadline + 1), false);
  assert.equal(canPruneMainTeam(main, 'other', false, undefined, [live], deadline + 1), false);
  assert.equal(canPruneMainTeam(main, 'other', true, undefined, [], deadline + 1), false);
  assert.equal(canPruneMainTeam(main, session, false, undefined, [], deadline + 1), false);
  assert.equal(canPruneMainTeam(worktree, 'other', false, undefined, [], deadline + 1), false);
});

test('a live PID alone does not prove that another Pi owns this session', () => {
  const lead: Participant = { key: 'lead', role: 'orchestrator', pid: process.pid, sessionId: session,
    at: Date.now(), state: 'idle', tokens: 0, sideEffects: false };
  assert.equal(mainLeadLive(lead, session), false);
  // A lookup can time out on a loaded machine, so it is repeated until it answers.
  let identity = processIdentity(process.pid);
  for (let i = 0; i < 20 && !identity; i++) identity = processIdentity(process.pid);
  if (identity) assert.equal(mainLeadLive({ ...lead, processIdentity: identity }, session), true);
  const other = identity?.startsWith('ps1:') ? 'ps1:Thu Jan 1 00:00:00 1970' : '00000000-0000-0000-0000-000000000000:1';
  assert.equal(mainLeadLive({ ...lead, processIdentity: other }, session), false);
  // A fingerprint in a format that cannot be compared, or one that was never read, is no proof of death.
  assert.equal(mainLeadLive({ ...lead, processIdentity: 'other-start' }, session), true);
  assert.equal(mainLeadLive({ ...lead, processIdentity: identity }, 'another-session'), false);
});

test('a stale cached identity does not make the main lead look dead', { skip: !processIdentity(process.pid) }, async () => {
  const lead: Participant = { key: 'lead', role: 'orchestrator', pid: process.pid, sessionId: session, at: Date.now(),
    state: 'idle', tokens: 0, sideEffects: false, processIdentity: 'ps1:Thu Jan 1 00:00:00 1970' };
  const other = processIdentity(process.pid)!.startsWith('ps1:') ? lead.processIdentity! : '00000000-0000-0000-0000-000000000000:1';
  await refreshIdentity(process.pid);
  assert.equal(mainLeadLive({ ...lead, processIdentity: other }, session), false);
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  try {
    assert.equal(mainLeadLive({ ...lead, processIdentity: other }, session), true);
    await refreshIdentity(process.pid);
    assert.equal(mainLeadLive({ ...lead, processIdentity: other }, session), false);
  } finally { Date.now = realNow; }
});

test('the panel does not hide an unregistered child with the same role as a registered child', () => {
  const launched = { agent: 'pi-team.task', label: 'first task', state: 'running' as const, runId: 'demo', runKind: 'subagent' };
  const registered = [{ role: 'task', sessionFile: '/test/async-demo/parallel-0/member.jsonl' }];
  assert.equal(hasParticipantRow({ ...launched, childId: 'step:0' }, registered), true);
  assert.equal(hasParticipantRow({ ...launched, childId: 'step:1' }, registered), false);
  assert.equal(hasParticipantRow({ ...launched, childId: 'step:0', runId: 'other' }, registered), false);
  // A revived run has a new id; its child keeps the session file of the first run in the chain.
  const revived = { ...launched, childId: 'step:0', runId: 'revived-twice' };
  const file = registered[0].sessionFile;
  assert.equal(hasParticipantRow(revived, registered, id => id === 'revived-twice' ? [file] : []), true);
  assert.equal(hasParticipantRow(revived, registered, () => []), false);
  assert.equal(hasParticipantRow(revived, registered, () => ['/elsewhere/run-0/session.jsonl']), false);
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

test('completed children release their slots in an otherwise active async run', () => {
  const row = (i: number, state: Participant['state'], runId = 'sample') => ({ role: 'task', key: `task-${i}`, state,
    pid: state === 'working' ? process.pid : 0, sessionFile: `/sessions/${runId}/run-${i}/session.jsonl` });
  const launched = { runId: 'sample', counts: new Map([['task', 3]]) };
  assert.equal(occupiedSlots('task', [], [launched]), 3);
  assert.equal(occupiedSlots('task', [row(0, 'done'), row(1, 'working')], [launched]), 2);
  assert.equal(occupiedSlots('task', [row(0, 'done'), row(1, 'working'), row(2, 'failed')], [launched]), 1);
  assert.equal(occupiedSlots('task', [row(1, 'done', 'other')], [launched]), 3);
});

test('dead local runners release reservations even when status still says running', () => {
  assert.equal(reservationActive({ status: 'running', pid: 12 }, () => false), false);
  assert.equal(reservationActive({ status: 'running', pid: 12 }, pid => pid === 12), true);
  assert.equal(reservationActive({ status: 'complete', pid: 12 }, () => true), false);
  assert.equal(reservationActive({ status: 'running', pid: 12, bootId: 'old' }, () => true, { bootId: 'new' }), false);
  assert.equal(reservationActive({ status: 'running', pid: 12, pidNamespaceScope: 'other' }, () => false, { pidNamespaceScope: 'local' }), true);
  assert.equal(reservationActive({ status: 'queued' }, () => false), true);
});
