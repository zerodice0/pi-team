import './test-isolation.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { minComparableUses, skillHitLines, skillHitSummary, skillHits, skillSearchFrom, type SkillSearchRecord } from './skill-hits.ts';
import { retroReport } from './stats-report.ts';
import type { RunStat } from './stats.ts';

const run = (key: string, role: string, extra: Partial<RunStat> = {}): RunStat => ({
  v: 1, team: 'hits', preset: 'mix', repo: 'fixture', role, key, sessionId: key, startedAt: 1000, endedAt: 2000,
  state: 'done', resumed: false, models: [], turns: 3, cost: 1, maxContext: 1000,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, skills: { listed: [], listedChars: 0, read: [] }, ...extra,
});
const call = (at: number, method: SkillSearchRecord['method'], shown: string[], extra: Partial<SkillSearchRecord> = {}): SkillSearchRecord =>
  ({ at, method, limit: 5, shown, ...extra });
const lead = (...searches: SkillSearchRecord[]) => run('lead', 'orchestrator', { startedAt: 0, skillSearches: searches });
// A member that was given `extra` skills beyond its role's defaults and read each whole.
const member = (key: string, role: string, startedAt: number, extra: string[], more: Partial<RunStat['skills']> = {}) => run(key, role, { startedAt, skills: {
  listed: [...extra, 'role-default'], listedChars: 0, sources: { ...Object.fromEntries(extra.map(n => [n, ['other']])), 'role-default': ['role'] },
  read: [...extra, 'role-default'].map(name => ({ name, turn: 1, chars: 10 })), ...more } });

test('team_skills details are read back only when they have the recorded shape', () => {
  const details = { skillSearch: { method: 'fallback', limit: 15, shown: ['a', 'b', 7], query: 'x'.repeat(300), role: 'modeler', reason: 'server unavailable' } };
  assert.deepEqual(skillSearchFrom(details, 42), { at: 42, method: 'fallback', limit: 15, shown: ['a', 'b'], query: 'x'.repeat(200), role: 'modeler', reason: 'server unavailable' });
  assert.deepEqual(skillSearchFrom({ skillSearch: { method: 'no-query', limit: 2, shown: [] } }, 1), { at: 1, method: 'no-query', limit: 2, shown: [] });
  for (const bad of [undefined, {}, { skillSearch: { method: 'other', limit: 1, shown: [] } }, { skillSearch: { method: 'semantic', shown: [] } }, { skillSearch: { method: 'semantic', limit: 1 } }]) {
    assert.equal(skillSearchFrom(bad, 1), undefined);
  }
});

test('a hit is the rank in the latest earlier call, or not shown', () => {
  const runs = [
    lead(call(100, 'semantic', ['alpha', 'beta', 'gamma'])),
    member('m1', 'modeler', 1000, ['beta', 'missing']),
  ];
  const { hits } = skillHits(runs);
  assert.deepEqual(hits.map(h => [h.skill, h.rank, h.call?.method]), [['beta', 2, 'semantic'], ['missing', undefined, 'semantic']]);
  // Default role skills, partial reads and skills that were never read are not uses.
  const partial = member('m2', 'modeler', 1000, ['alpha'], { read: [{ name: 'alpha', turn: 1, chars: 5, partial: true }] });
  assert.deepEqual(skillHits([runs[0], partial]).hits, []);
});

test('with several calls the most recent one before the member started decides', () => {
  const runs = [
    lead(call(100, 'semantic', ['gamma', 'alpha']), call(500, 'fallback', ['alpha', 'gamma']), call(2000, 'semantic', ['gamma'])),
    member('m1', 'modeler', 1000, ['gamma']),
  ];
  // The call at 500 is the latest one before the start at 1000; the call at 2000 came later and does not count.
  assert.deepEqual(skillHits(runs).hits.map(h => [h.rank, h.call?.at, h.call?.method]), [[2, 500, 'fallback']]);
  // A skill shown first by an older call but absent from the newer one is not shown.
  const newer = [lead(call(100, 'semantic', ['gamma']), call(500, 'semantic', ['alpha'])), member('m1', 'modeler', 1000, ['gamma'])];
  assert.deepEqual(skillHits(newer).hits.map(h => h.rank), [undefined]);
});

test('a role-specific call counts for that role only and a call without a role counts for every role', () => {
  const runs = [
    lead(call(100, 'semantic', ['alpha', 'beta']), call(200, 'semantic', ['beta', 'alpha'], { role: 'animator' })),
    member('modeler-1', 'modeler', 1000, ['alpha']),
    member('animator-1', 'animator', 1000, ['alpha']),
  ];
  const by = Object.fromEntries(skillHits(runs).hits.map(h => [h.role, h.rank]));
  assert.deepEqual(by, { modeler: 1, animator: 2 });
  // Another team's calls and runs never mix in.
  const other = { ...lead(call(100, 'semantic', ['alpha'])), team: 'elsewhere' };
  assert.deepEqual(skillHits([other, member('m1', 'modeler', 1000, ['alpha'])]).hits.map(h => h.call), [undefined]);
});

test('a role-only defaults lookup yields to the latest earlier call with a query', () => {
  const searches = [call(100, 'semantic', ['gamma', 'alpha'], { query: 'dog' }), call(200, 'semantic', ['alpha', 'gamma'], { query: 'cat', role: 'animator' }),
    call(300, 'no-query', ['alpha'], { role: 'modeler' }), call(400, 'no-query', ['alpha'])];
  const runs = [lead(...searches), member('m1', 'modeler', 1000, ['gamma']), member('a1', 'animator', 1000, ['gamma'])];
  // Modeler: the latest call is a no-query one, the call at 200 is for another role, so the query at 100 is the reference.
  // Animator: the same, but its own query call at 200 is newer.
  const by = Object.fromEntries(skillHits(runs).hits.map(h => [h.role, [h.call?.at, h.rank]]));
  assert.deepEqual(by, { modeler: [100, 1], animator: [200, 2] });
  // With no query call to fall back on, the no-query call stays the reference.
  const only = [lead(call(300, 'no-query', ['alpha'], { role: 'modeler' }), call(400, 'no-query', ['gamma'])), member('m1', 'modeler', 1000, ['gamma'])];
  assert.deepEqual(skillHits(only).hits.map(h => [h.call?.at, h.rank]), [[400, 1]]);
  // A query call from another team is not a fallback.
  const elsewhere = { ...lead(call(100, 'semantic', ['gamma'], { query: 'dog' })), team: 'elsewhere' };
  assert.deepEqual(skillHits([elsewhere, lead(call(400, 'no-query', ['alpha'])), member('m1', 'modeler', 1000, ['gamma'])]).hits.map(h => [h.call?.at, h.rank]), [[400, undefined]]);
});

test('main-mode members are left out because team_skills exists only for worktree leads', () => {
  const runs = [lead(call(100, 'semantic', ['alpha'])), member('w', 'modeler', 1000, ['alpha']), { ...member('m', 'modeler', 1000, ['alpha', 'beta']), teamKind: 'main' as const }];
  const summary = skillHitSummary(runs);
  assert.deepEqual([summary.uses, summary.unsearched], [1, 0]);
  assert.deepEqual(skillHits(runs).hits.map(h => h.member), ['w']);
});

test('uses with no earlier call are counted apart and the window limits calls and member starts', () => {
  const runs = [lead(call(100, 'semantic', ['alpha']), call(5000, 'fallback', ['alpha'])), member('early', 'modeler', 50, ['alpha']), member('late', 'modeler', 6000, ['alpha'])];
  const all = skillHitSummary(runs);
  assert.deepEqual([all.calls, all.uses, all.unsearched], [2, 1, 1]);
  const windowed = skillHitSummary(runs, { since: 4000, until: 7000 });
  assert.deepEqual([windowed.calls, windowed.uses, windowed.unsearched], [1, 1, 0]);
  assert.deepEqual(windowed.groups.find(g => g.method === 'fallback')?.hit1, 1);
});

test('the summary counts hit@1, hit@3, hit@limit and not shown per method', () => {
  const searches = [call(100, 'semantic', ['a', 'b', 'c', 'd'], { limit: 4 }), call(200, 'fallback', ['d', 'a'], { limit: 4 }), call(300, 'no-query', ['a'])];
  const runs = [lead(...searches), member('s1', 'x', 150, ['a']), member('s2', 'x', 160, ['c']), member('s3', 'x', 170, ['d', 'zz']), member('f1', 'y', 250, ['zz'])];
  // Role x members follow the semantic call at 100 only when nothing newer exists before them: both start before 200.
  const summary = skillHitSummary(runs);
  const group = (m: string) => summary.groups.find(g => g.method === m);
  assert.deepEqual(group('semantic'), { method: 'semantic', calls: 1, uses: 4, hit1: 1, hit3: 2, hitLimit: 3, notShown: 1 });
  assert.deepEqual(group('fallback'), { method: 'fallback', calls: 1, uses: 1, hit1: 0, hit3: 0, hitLimit: 0, notShown: 1 });
  assert.deepEqual(group('no-query'), { method: 'no-query', calls: 1, uses: 0, hit1: 0, hit3: 0, hitLimit: 0, notShown: 0 });
  assert.equal(summary.comparable, false);
});

test('the report text counts calls and warns when there are too few uses to compare', () => {
  const few = skillHitLines(skillHitSummary([lead(call(100, 'semantic', ['a']), call(200, 'fallback', [])), member('m', 'x', 300, ['a'])]));
  assert.match(few[0], /^team_skills calls: 2 \(semantic 1, keyword fallback 1, no query 0\)$/);
  assert.ok(few.some(l => /^- semantic: 1 calls, 0 uses;/.test(l)) || few.some(l => /^- keyword fallback: 1 calls, 1 uses; hit@1 0 \(0%\), hit@3 0 \(0%\), hit@limit 0 \(0%\), not shown 1 \(100%\)/.test(l)));
  assert.match(few.at(-1)!, new RegExp(`Too few uses to compare .*${minComparableUses} each needed`));
  const many = [lead(call(100, 'semantic', ['a']), call(200, 'fallback', ['b'])),
    ...Array.from({ length: minComparableUses }, (_, i) => member(`s${i}`, 'x', 150, ['a'])),
    ...Array.from({ length: minComparableUses }, (_, i) => member(`f${i}`, 'x', 250, ['a']))];
  const lines = skillHitLines(skillHitSummary(many));
  assert.ok(!lines.some(l => /Too few/.test(l)));
  assert.ok(lines.some(l => /^- semantic: 1 calls, 10 uses; hit@1 10 \(100%\), hit@3 10 \(100%\), hit@limit 10 \(100%\), not shown 0 \(0%\)$/.test(l)));
  assert.ok(lines.some(l => /^- keyword fallback: 1 calls, 10 uses; hit@1 0 \(0%\).*not shown 10 \(100%\)$/.test(l)));
  assert.deepEqual(skillHitLines(skillHitSummary([])), ['team_skills calls: 0 (semantic 0, keyword fallback 0, no query 0)']);
});

test('a team retrospective has a team_skills section only when searches or uses were recorded', () => {
  const runs = [lead(call(100, 'semantic', ['alpha', 'beta'])), member('m1', 'modeler', 1000, ['beta'])];
  const text = retroReport('hits', runs, '/nonexistent');
  assert.match(text, /## Signals\n[\s\S]*\n## team_skills hits\nteam_skills calls: 1 \(semantic 1, keyword fallback 0, no query 0\)\n/);
  assert.match(text, /- semantic: 1 calls, 1 uses; hit@1 0 \(0%\), hit@3 1 \(100%\), hit@limit 1 \(100%\), not shown 0 \(0%\)/);
  assert.match(text, /Too few uses to compare/);
  assert.doesNotMatch(retroReport('hits', [run('m1', 'modeler')], '/nonexistent'), /team_skills hits/);
});
