import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RESUME_MESSAGE } from './handoff/resume.ts';
import { retroExport } from './retro-export.ts';
import { runReader } from './retro-requests.ts';
import { validateRetroReport } from './retro-schema.ts';

const since = new Date('2026-12-05T00:00:00Z');
const at = (hour: number) => +since + hour * 3_600_000;
const now = new Date(at(12));
const stamp = (hour: number) => new Date(at(hour)).toISOString();
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const [R1, R2, R3, R4, R5, R6, R7] = [1, 2, 3, 4, 5, 6, 7].map(n => `r-mxjnux2f-00000${n}`);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-requests-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relative: string, value: unknown) => {
    const path = join(root, relative);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  return { root, write, exportJson: () => retroExport(since, true, root, now, 'test-host') };
}

// Entries of a session tree: each takes the id of its parent, or the previous entry when none is named.
function session() {
  const rows: object[] = [];
  let last: string | undefined;
  let n = 0;
  const add = (hour: number, message: object, parent?: string | null, extra: object = {}) => {
    const id = `e${++n}`;
    rows.push({ type: 'message', id, parentId: parent === undefined ? last ?? null : parent, timestamp: stamp(hour), message, ...extra });
    last = id;
    return id;
  };
  return {
    rows, add,
    user: (hour: number, text: string, parent?: string | null) => add(hour, { role: 'user', content: text }, parent),
    turn: (hour: number, cost: number, content: object[] = [{ type: 'text', text: 'PRIVATE ANSWER' }], parent?: string | null) =>
      add(hour, { role: 'assistant', content, stopReason: 'stop', usage: { cost: { total: cost } } }, parent),
    result: (hour: number, toolName: string, toolCallId: string, details: object, isError = false) =>
      add(hour, { role: 'toolResult', toolName, toolCallId, isError, content: [{ type: 'text', text: 'PRIVATE RESULT' }], details }),
    custom: (hour: number, customType: string, details: object) => {
      const id = `e${++n}`;
      rows.push({ type: 'custom_message', id, parentId: last ?? null, timestamp: stamp(hour), customType, content: 'PRIVATE DELIVERY', details });
      last = id;
    },
  };
}
const call = (id: string, name: string, args: object = {}) => ({ type: 'toolCall', id, name, arguments: args });
const stat = (id: string, role: string, extra: object = {}) => ({ v: 1, team: 'main', teamKind: 'main', role, key: `member-${id.slice(-3)}`, sessionId: id,
  state: 'done', startedAt: at(1), endedAt: at(5), turns: 9, cost: 99, ...extra });

test('delegated requests join round usage and first-result quality only to the round that owns them', async t => {
  const { write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const s = session();
  const root = s.add(-3, { role: 'system', content: 'start' });
  // A request that began before the window and has one delegation in it.
  s.user(-2, 'PRIVATE USER ONE', root);
  const a1 = s.turn(1, 1, [call('c1', 'member_run', { role: 'task', task: 'PRIVATE BRIEF' }), call('c2', 'member_run', { role: 'reviewer' }), call('c-sub', 'subagent')]);
  s.result(1.1, 'member_run', 'c1', { runId: R1, role: 'task', label: 'PRIVATE LABEL' });
  s.result(1.1, 'member_run', 'c2', { runId: R2, role: 'reviewer' });
  s.result(1.2, 'subagent', 'c-sub', {});
  s.custom(2, 'pi-team-run-result', { runId: R1, state: 'done', role: 'task' });
  s.result(2.1, 'member_wait', 'w', { results: [{ runId: R2, state: 'done', text: 'x' }] });
  s.turn(2.2, 2);
  // A second request resumes the first run; its own cost belongs to it, not to the first request.
  s.user(3, 'PRIVATE USER TWO');
  s.turn(3.1, 4, [call('c3', 'member_resume', { run: R1, message: 'fix' })]);
  s.result(3.2, 'member_resume', 'c3', { runId: R3, role: 'task', resumedFrom: R1 });
  // An entry on the first request's branch, appended after another request began.
  s.turn(3.5, 8, [{ type: 'text', text: 'late' }], a1);
  // A request that never delegates is seen but not listed.
  s.user(4, 'PRIVATE USER THREE', root);
  s.turn(4.1, 100);
  // An automatic continuation is not a user request; it relaunches a run already attributed above.
  s.user(5, RESUME_MESSAGE, root);
  s.turn(5.1, 16, [call('c4', 'member_run', { role: 'reviewer' }), call('c5', 'member_run', { role: 'task' }), call('c6', 'member_run', { role: 'task' }), call('c7', 'member_run', { role: 'task' })]);
  s.result(5.2, 'member_run', 'c4', { runId: R2, role: 'reviewer' });
  s.result(5.2, 'member_run', 'c5', { runId: R4, role: 'task' });
  s.result(5.2, 'member_run', 'c6', {}, true);
  s.result(5.2, 'member_run', 'c7', { runId: '../../evil', role: 'task' });
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('main/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', startedAt: at(-3), at: at(6), state: 'working', sessionFile });
  const run = (id: string, spec: object, status: object) => {
    write(`main/runs/${id}/spec.json`, { v: 1, runId: id, team: 'main', preset: 'mix', label: 'PRIVATE LABEL', cwd: '/x', ownerSession: 'lead', background: true, createdAt: at(1), ...spec });
    write(`main/runs/${id}/status.json`, { v: 1, at: at(2), startedAt: at(1), endedAt: at(2), ...status });
  };
  run(R1, { role: 'task' }, { state: 'done', usage: { cost: 3, turns: 5 } });
  run(R2, { role: 'reviewer' }, { state: 'done', usage: { cost: 1.5, turns: 2 } });
  run(R3, { role: 'task', resumedFrom: R1 }, { state: 'done', usage: { cost: 2, turns: 3 } });
  // R4 has no folder at all (for example its team data was cleaned up).
  write('stats/r1.json', stat(R1, 'task', { cost: 5, quality: { coordinator: { firstResultAccepted: { value: false, at: 1, source: 'team_record_quality' }, reworkRounds: { value: 1, at: 1, source: 'team_record_quality' },
    // One confirmed round: the second cause and an identifier from another version are not exported.
    reworkCauses: { value: ['brief', 'environment', 'made-up'], at: 1, source: 'team_record_quality' } }, automatic: { resumeCount: 1 } },
    report: { chars: 90, missing: [], structured: { failed: 1, notRun: 0, unmet: 0 } } }));
  write('stats/r2.json', stat(R2, 'reviewer', { cost: 1.5, quality: { automatic: { firstResultAt: at(2), reviewerFindings: { p0: 0, p1: 2, labels: ['PRIVATE FINDING'], source: 'final text' } } } }));

  const d = await exportJson();
  const requests = d.requests;
  assert.equal(requests.notAddedToTotals, true);
  // The request that began before the window is not a request seen in it.
  assert.deepEqual(requests.coverage.requestsSeen, { user: 2, teamGoal: 0, automaticResume: 1 });
  assert.equal(requests.total, 3);
  const byLine = (line: number) => requests.items.find(r => r.line === line)!;
  const first = requests.items.find(r => r.origin === 'user' && r.startedBeforeWindow)!;
  assert.ok(first);
  // Coordination counts only turns inside the window, including the entry appended after another request started.
  assert.deepEqual(first.coordination, { turns: 3, cost: 11, compactions: 0, turnsWithoutCost: 0 });
  assert.equal(first.memberCost, 4.5);
  assert.equal(first.knownCost, 15.5);
  assert.equal(first.unlinkedDelegations, 1); // The opaque delegation tool has no run folder to link.
  assert.equal(first.costComplete, false);
  assert.deepEqual(first.rounds.items.map(r => [r.runId, r.kind, r.cost]), [[R1, 'run', 3], [R2, 'run', 1.5]]);
  // The first round carries first-result outcomes; the resumed run supersedes its verification.
  assert.deepEqual(first.rounds.items[0].quality, { firstResult: { accepted: false, reworkRounds: 1, reworkCauses: ['brief'] } });
  assert.deepEqual(first.rounds.items[1].quality, { firstResult: { reviewerP0: 0, reviewerP1: 2 } });
  const second = requests.items.find(r => r.origin === 'user' && !r.startedBeforeWindow)!;
  // Only this round's own usage is counted, not the cumulative stat cost of the resumed session.
  assert.equal(second.memberCost, 2);
  assert.deepEqual(second.coordination, { turns: 1, cost: 4, compactions: 0, turnsWithoutCost: 0 });
  assert.deepEqual(second.rounds.items.map(r => [r.runId, r.kind, r.resumedFrom, r.cost]), [[R3, 'resume', R1, 2]]);
  assert.deepEqual(second.rounds.items[0].quality, { verification: { failed: 1, notRun: 0, unmet: 0 } });
  const automatic = requests.items.find(r => r.origin === 'automaticResume')!;
  assert.deepEqual(automatic.coordination, { turns: 1, cost: 16, compactions: 0, turnsWithoutCost: 0 });
  assert.equal(automatic.failedLaunches, 1);
  assert.equal(automatic.unlinkedDelegations, 1); // Invalid run id in the result details.
  assert.deepEqual(automatic.rounds.items.map(r => [r.runId, r.cost]), [[R4, undefined]]);
  assert.equal(automatic.memberCost, 0);
  assert.equal(automatic.unknownRounds, 1);
  assert.deepEqual(requests.coverage, { orchestratorSessions: 1, requestsSeen: { user: 2, teamGoal: 0, automaticResume: 1 }, delegatingRequests: 3, linkedRounds: 4,
    duplicateRounds: 1, roundsWithoutRecord: 1, roundsEndedAfterWindow: 0, roundsWithoutCost: 1, unlinkedDelegations: 2, failedLaunches: 1 });
  assert.equal(byLine(first.line), first);
  // Existing totals do not include or change with the request view.
  assert.equal(d.sessionTotals.lead.cost, 1 + 2 + 4 + 8 + 100 + 16);
  assert.equal(d.runTotals.cost, 5 + 1.5);
  const text = JSON.stringify(d);
  assert.doesNotMatch(text, /PRIVATE|evil/);
  const wire = JSON.parse(text);
  assert.deepEqual(validateRetroReport(text, since, now)?.requests, wire.requests);
  const copy = structuredClone(wire);
  copy.requests.items[0].rounds.omitted = 1;
  assert.equal(validateRetroReport(JSON.stringify(copy), since, now), undefined);
  delete wire.requests;
  assert.ok(validateRetroReport(JSON.stringify(wire), since, now));
});

test('request linking does not follow a linked run folder or accept another team\'s run', async t => {
  const { root, write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const s = session();
  s.user(1, 'ask');
  s.turn(1.1, 1, [call('a', 'member_run', { role: 'task' }), call('b', 'member_run', { role: 'task' })]);
  s.result(1.2, 'member_run', 'a', { runId: R5, role: 'task' });
  s.result(1.2, 'member_run', 'b', { runId: R6, role: 'task' });
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('main/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  // R5's folder is a link to data outside the team; R6 claims to belong to another team.
  write('outside/status.json', { v: 1, state: 'done', at: at(2), usage: { cost: 999, turns: 1 } });
  write('outside/spec.json', { v: 1, team: 'main', role: 'task' });
  mkdirSync(join(root, 'main', 'runs'), { recursive: true });
  symlinkSync(join(root, 'outside'), join(root, 'main', 'runs', R5));
  write(`main/runs/${R6}/spec.json`, { v: 1, team: 'other', role: 'task' });
  write(`main/runs/${R6}/status.json`, { v: 1, state: 'done', at: at(2), usage: { cost: 500, turns: 1 } });
  const d = await exportJson();
  const [row] = d.requests.items;
  assert.equal(row.memberCost, 0);
  assert.equal(row.knownCost, 1);
  assert.equal(row.unlinkedDelegations, 1);
  assert.deepEqual(row.rounds.items.map(r => [r.runId, r.cost, r.state]), [[R5, undefined, undefined]]);
  assert.equal(row.costComplete, false);
  assert.doesNotMatch(JSON.stringify(d.requests), /"cost":(?:999|500)\b/);
});

test('a resumed team has no new goal and delegations without a user ancestor stay unlinked', async t => {
  const { write, exportJson } = fixture(t);
  write('work/team.json', { id: 'work', kind: 'worktree', preset: 'mix', repo: '/r', worktree: '/r' });
  const s = session();
  s.turn(1, 2, [call('orphan', 'member_run')], null);
  s.user(2, RESUME_MESSAGE);
  s.user(3, 'next request');
  s.turn(4, 3, [call('pending', 'member_resume')]);
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('work/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(5), state: 'working', sessionFile });
  const { requests } = await exportJson();
  assert.deepEqual(requests.coverage.requestsSeen, { user: 1, teamGoal: 0, automaticResume: 1 });
  assert.equal(requests.coverage.unlinkedDelegations, 2);
  assert.equal(requests.items[0]?.origin, 'user');
  assert.equal(requests.items[0]?.unlinkedDelegations, 1);
});

test('team goals, sessions without entry ids and a missing run folder stay visible but unproven', async t => {
  const { write, exportJson } = fixture(t);
  write('work/team.json', { id: 'work', kind: 'worktree', preset: 'mix', repo: '/r', worktree: '/r' });
  // Old sessions have no ids: every entry follows the one before it.
  const rows = [
    { type: 'message', timestamp: stamp(1), message: { role: 'user', content: 'goal' } },
    { type: 'message', timestamp: stamp(1.1), message: { role: 'assistant', content: [call('x', 'member_run', { role: 'task' })], usage: { cost: { total: 3 } } } },
    { type: 'message', timestamp: stamp(1.2), message: { role: 'toolResult', toolName: 'member_run', toolCallId: 'x', details: { runId: R7, role: 'task' } } },
    { type: 'compaction', timestamp: stamp(1.3) },
    { type: 'message', timestamp: stamp(2), message: { role: 'user', content: 'later ask' } },
    { type: 'message', timestamp: stamp(2.1), message: { role: 'assistant', content: [call('y', 'member_run', { role: 'task' })], usage: { cost: { total: 5 } } } },
  ];
  const sessionFile = write('lead.jsonl', jsonl(rows));
  write('work/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  const d = await exportJson();
  assert.deepEqual(d.requests.coverage.requestsSeen, { user: 1, teamGoal: 1, automaticResume: 0 });
  const goal = d.requests.items.find(r => r.origin === 'teamGoal')!;
  assert.deepEqual(goal.coordination, { turns: 1, cost: 3, compactions: 1, turnsWithoutCost: 0 });
  assert.deepEqual(goal.rounds.items.map(r => [r.runId, r.cost, r.quality]), [[R7, undefined, undefined]]);
  // A launch whose result was never read cannot be linked to a run.
  const later = d.requests.items.find(r => r.origin === 'user')!;
  assert.equal(later.unlinkedDelegations, 1);
  assert.equal(later.rounds.total, 0);
  assert.equal(d.sessionTotals.lead.cost, 8);
});

test('a round that ended after the window, or whose record is not this run\'s, contributes no cost or quality', async t => {
  const { write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const s = session();
  s.user(1, 'ask');
  s.turn(1.1, 1, [call('a', 'member_run', { role: 'task' }), call('b', 'member_run', { role: 'task' }), call('c', 'member_run', { role: 'task' }),
    call('d', 'member_run', { role: 'task' }), call('e', 'member_run', { role: 'task' })]);
  const [late, bare, other, owned, huge] = ['a', 'b', 'c', 'd', 'e'].map((id, i) => {
    const runId = `r-mxjnux2f-0000a${i}`;
    s.result(1.2, 'member_run', id, { runId, role: 'task' });
    return runId;
  });
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('main/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  const run = (id: string, spec: object | undefined, status: object) => {
    if (spec) write(`main/runs/${id}/spec.json`, { v: 1, runId: id, team: 'main', role: 'task', ownerSession: 'lead', createdAt: at(1), ...spec });
    write(`main/runs/${id}/status.json`, { v: 1, at: at(2), startedAt: at(1), endedAt: at(2), state: 'done', usage: { cost: 7, turns: 2 }, ...status });
  };
  // Finished after the window's end: unknown at that time, and the stat saved later must not leak in.
  run(late, {}, { endedAt: at(20) });
  // No spec: could be an agent-host run whose usage has a zero cost.
  run(bare, undefined, { usage: { cost: 0, turns: 4 } });
  run(other, { runId: 'r-mxjnux2f-ffffff' }, {});
  run(owned, { ownerSession: 'someone-else' }, {});
  // A time JavaScript cannot print and a cost the schema cannot hold are unknown, and do not stop the export.
  run(huge, {}, { endedAt: 9e15, startedAt: 9e15, usage: { cost: 1e300, turns: 1 } });
  write('stats/late.json', { v: 1, team: 'main', teamKind: 'main', role: 'task', key: 'm', sessionId: late, state: 'done', startedAt: at(1), endedAt: at(20), turns: 1, cost: 1,
    quality: { coordinator: { firstResultAccepted: { value: true, at: at(20), source: 'team_record_quality' } }, automatic: { firstResultAt: at(20), resumeCount: 0 } },
    report: { chars: 90, missing: [], structured: { failed: 3, notRun: 0, unmet: 0 } } });
  const d = await exportJson();
  const [row] = d.requests.items;
  assert.equal(row.unlinkedDelegations, 2); // Another run's spec and another launching session.
  assert.deepEqual(row.rounds.items.map(r => [r.runId, r.state, r.cost, r.quality, r.endedAfterWindow]), [
    [late, 'running', undefined, undefined, true], [bare, 'done', undefined, undefined, undefined], [huge, 'done', undefined, undefined, undefined]]);
  assert.equal(row.rounds.items[0].endedAt, undefined);
  assert.equal(row.memberCost, 0);
  assert.equal(row.costComplete, false);
  assert.equal(d.requests.coverage.roundsEndedAfterWindow, 1);
  assert.ok(validateRetroReport(JSON.stringify(d), since, now));
});

test('verification belongs to a round only when the record shows that round is the latest one', async t => {
  const { write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const s = session();
  s.user(1, 'ask');
  s.turn(1.1, 1, [call('a', 'member_run', { role: 'task' }), call('b', 'member_run', { role: 'task' }), call('c', 'member_run', { role: 'task' })]);
  const ids = ['a', 'b', 'c'].map((id, i) => { const runId = `r-mxjnux2f-0000b${i}`; s.result(1.2, 'member_run', id, { runId, role: 'task' }); return runId; });
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('main/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  for (const id of ids) {
    write(`main/runs/${id}/spec.json`, { v: 1, runId: id, team: 'main', role: 'task', ownerSession: 'lead', createdAt: at(1) });
    write(`main/runs/${id}/status.json`, { v: 1, at: at(2), startedAt: at(1), endedAt: at(2), state: 'done', usage: { cost: 1, turns: 1 } });
  }
  const report = { chars: 90, missing: [], structured: { failed: 1, notRun: 0, unmet: 0 } };
  const base = { v: 1, team: 'main', teamKind: 'main', role: 'task', key: 'm', state: 'done', startedAt: at(1), turns: 1, cost: 1, report };
  // Saved after the round ended and counting no resumes: proven.
  write('stats/one.json', { ...base, sessionId: ids[0], endedAt: at(3), quality: { automatic: { resumeCount: 0 } } });
  // Saved before the round ended: this report may be of an earlier round.
  write('stats/two.json', { ...base, sessionId: ids[1], endedAt: at(1.5), quality: { automatic: { resumeCount: 0 } } });
  // No count of resumes (older record): cannot tell which round the report belongs to.
  write('stats/three.json', { ...base, sessionId: ids[2], endedAt: at(3) });
  const d = await exportJson();
  const [row] = d.requests.items;
  assert.deepEqual(row.rounds.items.map(r => r.quality?.verification), [{ failed: 1, notRun: 0, unmet: 0 }, undefined, undefined]);
});

test('run folders are not listed or followed through links, and a resume chain has no length cap or loop', t => {
  const { root, write } = fixture(t);
  const id = (n: number) => `r-mxjnux2f-${n.toString(16).padStart(6, '0')}`;
  const spec = (n: number, from?: number) => ({ v: 1, runId: id(n), team: 'main', createdAt: at(1), ...(from === undefined ? {} : { resumedFrom: id(from) }) });
  write('outside/runs/' + id(1) + '/spec.json', spec(1));
  mkdirSync(join(root, 'main'), { recursive: true });
  symlinkSync(join(root, 'outside', 'runs'), join(root, 'main', 'runs'));
  const linked = runReader(join(root, 'main'), at(12));
  assert.equal(linked.get(id(1)), undefined);
  assert.equal(linked.resumedRuns(), undefined);
  // A long chain resolves to its first run; a loop is unknown.
  for (let n = 1; n <= 60; n++) write(`team/runs/${id(n)}/spec.json`, spec(n, n === 1 ? undefined : n - 1));
  const reader = runReader(join(root, 'team'), at(12));
  assert.deepEqual(reader.chain(id(60), reader.get(id(60))!.spec!), { root: id(1), hops: 59 });
  assert.equal(reader.resumedRuns()?.size, 59);
  write(`loop/runs/${id(1)}/spec.json`, spec(1, 2));
  write(`loop/runs/${id(2)}/spec.json`, spec(2, 1));
  const loop = runReader(join(root, 'loop'), at(12));
  assert.equal(loop.chain(id(2), loop.get(id(2))!.spec!), undefined);
  // A resume created after the window's end does not make an earlier round look superseded.
  write(`later/runs/${id(1)}/spec.json`, spec(1));
  write(`later/runs/${id(2)}/spec.json`, { ...spec(2, 1), createdAt: at(30) });
  assert.equal(runReader(join(root, 'later'), at(12)).resumedRuns()?.has(id(1)), false);
});

test('a turn without a cost or a usage record keeps the request incomplete instead of showing zero', async t => {
  const { write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const s = session();
  s.user(1, 'ask');
  s.turn(1.1, 2, [call('a', 'member_run', { role: 'task' })]);
  s.add(1.15, { role: 'assistant', content: [{ type: 'text', text: 'no usage' }], stopReason: 'aborted' });
  s.add(1.16, { role: 'assistant', content: [{ type: 'text', text: 'no cost' }], stopReason: 'stop', usage: {} });
  s.result(1.2, 'member_run', 'a', { runId: 'r-mxjnux2f-0000c1', role: 'task' });
  const sessionFile = write('lead.jsonl', jsonl(s.rows));
  write('main/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  write('main/runs/r-mxjnux2f-0000c1/spec.json', { v: 1, runId: 'r-mxjnux2f-0000c1', team: 'main', role: 'task', ownerSession: 'lead', createdAt: at(1) });
  write('main/runs/r-mxjnux2f-0000c1/status.json', { v: 1, at: at(2), startedAt: at(1), endedAt: at(2), state: 'done', usage: { cost: 1, turns: 1 } });
  const d = await exportJson();
  const [row] = d.requests.items;
  assert.deepEqual(row.coordination, { turns: 2, cost: 2, compactions: 0, turnsWithoutCost: 2 });
  assert.equal(row.memberCost, 1);
  assert.equal(row.knownCost, 3);
  assert.equal(row.costComplete, false);
});
