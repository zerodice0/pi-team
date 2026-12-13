import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { candidateRework, coordinatorQuality, hasQualityInput, qualityGuide, qualityInput, qualityLines, qualityTaskId, reportQualityGuide, reviewerFindings, reworkCauses } from './quality.ts';
import { Check } from 'typebox/value';
import { loadStats, type RunStat } from './stats.ts';
import { retroDraft, statsReport } from './stats-report.ts';

const fixture = (key: string, overrides: Partial<RunStat> = {}): RunStat => ({
  v: 1, team: 'quality-fixture', preset: 'fixture', repo: 'fixture', role: 'task', key, sessionId: `${key}-session`,
  startedAt: 100, endedAt: 200, state: 'done', resumed: false, models: [], turns: 1, cost: 0, maxContext: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, skills: { listed: [], listedChars: 0, read: [] }, ...overrides,
});

test('candidate rework requires a distinct session of the same role and an earlier result on the same full task', () => {
  const shared = 'A shared introduction. '.repeat(14);
  const task = `${shared}\nChange X`;
  const id = qualityTaskId(task);
  assert.equal(qualityTaskId(`  Task: ${task.replaceAll('\n', '\r\n')} \n`), id);
  assert.notEqual(qualityTaskId(`${shared}\nChange Y`), id);
  assert.equal(qualityTaskId('You are reviving a previous subagent conversation. Original run: task-1'), undefined);
  assert.equal(qualityTaskId('   '), undefined);

  const prior = fixture('task-1', { teamKind: 'main', quality: { automatic: { taskId: id, firstResultAt: 200 } } });
  const next = fixture('task-2', { teamKind: 'main', startedAt: 210, quality: { automatic: { taskId: id } } });
  assert.equal(candidateRework(next, [prior]), 1);
  assert.equal(candidateRework(next, [prior, { ...prior, sessionId: 'another-earlier-session' }]), 1);
  const resumed = { ...next, resumed: true, sessionId: prior.sessionId };
  assert.equal(candidateRework(resumed, [prior]), 0);
  for (const unrelated of [
    { ...prior, team: 'other-team' }, { ...prior, teamKind: 'worktree' as const }, { ...prior, role: 'reviewer' },
    { ...prior, quality: { automatic: { taskId: qualityTaskId(`${shared}\nChange Y`), firstResultAt: 200 } } },
    { ...prior, quality: { automatic: { taskId: id, firstResultAt: 211 } } }, // Parallel starts.
    { ...prior, state: 'failed', quality: { automatic: { taskId: id } } }, // No first result.
    { ...prior, state: 'stopped', quality: undefined, task: task.slice(0, 240) }, // Legacy/truncated task.
  ]) assert.equal(candidateRework(next, [unrelated]), 0);
  assert.equal(candidateRework({ ...next, quality: undefined }, [prior]), undefined);
  const earlierResumed = { ...prior, resumed: true, endedAt: 250 };
  assert.equal(candidateRework(next, [earlierResumed]), 1); // First result, not latest end.
});

test('reviewer counts come from explicit labels and preserve their evidence', () => {
  const verdict = 'Only P0 and P1 are the severities we need to track here.';
  const final = `${verdict}\n\n## Findings\n- **P0:** core path fails\n- [P1] timeout is swallowed\n- P2 - copy typo\n## Examples\n- P0: a teaching example\n\n> P0: quoted text\n\n\`\`\`text\n- P1: example in a code fence\n\`\`\``;
  assert.deepEqual(reviewerFindings('reviewer', final), { p0: 1, p1: 1, source: 'final text',
    labels: ['P0: core path fails', '[P1] timeout is swallowed', 'P2 - copy typo'] });
  for (const role of ['task', 'art-reviewer', 'ux-reviewer', 'security-reviewer']) assert.equal(reviewerFindings(role, final), undefined);
  assert.deepEqual(reviewerFindings('reviewer', '## Findings\nNo P0/P1 findings.'), { p0: 0, p1: 0, labels: ['No P0/P1 findings.'], source: 'final text' });
  assert.deepEqual(reviewerFindings('reviewer', '### P1: Handle the error'), { p0: 0, p1: 1, labels: ['P1: Handle the error'], source: 'final text' });
  assert.deepEqual(reviewerFindings('reviewer', 'P0: none\nP1: no findings.'), { p0: 0, p1: 0, labels: ['P0: none', 'P1: no findings.'], source: 'final text' });
  for (const unknown of [verdict, 'This could be a P1 issue; verify first.', '## Findings\n- P0/P1: unclear',
    '**Examples:**\n- P0: example only', 'P1: none', 'P0/P1: ambiguous\nP0: Possible outage',
    '## Findings\n- **P1:** cache breaks\n- High: whitespace', '## Findings\n- P1: bug\n- Unlabelled defect',
    '## Findings\n- P1: bug\n- No findings', 'Full report: /tmp/reviewer.md', 'P0: 2 findings',
    'P0: valid prefix but clipped elsewhere\n'.padEnd(16_384, 'x')]) assert.equal(reviewerFindings('reviewer', unknown), undefined, unknown.slice(0, 100));
});

test('Korean reviewer summaries and unresolved labels never fabricate findings or a confirmed zero', () => {
  const emptyBlock = '```acceptance-report\n{"reviewFindings": []}\n```';
  const ambiguous = '**P1** `stats.ts:509` — 재검토 결과가 기존 집계를 덮어씁니다.';
  for (const result of [
    'P0: 없음',
    'P0: 해당 없음 (검토 완료)',
    'P0: 0, P1: 1',
    '[P1] : ２건 (a, b)',
    '## 지적 사항\n- P1: 2 (a, b)\n- P1: 오류 처리가 빠졌습니다.',
    '## Result\n### P1\n- **presets.ts:288-296: Summary 앞머리 규칙이 사라졌습니다.**\n## Open issues\nNone.',
    '## Result\nP1 (high): 동시 실행을 구분하지 못합니다.\n## Open issues\nNone.',
    `## Result\n${ambiguous}\n## Open issues\nNone.`,
    `## Findings\n- P2: 문구가 모호합니다.\n${ambiguous}`,
    `## Result\n${ambiguous}\n${emptyBlock}`,
    '## Open issues\nNone.',
    '## 지적 사항\n**Open issues:**\nNone.',
    '## Artifacts\n없음',
    '## Result\nP2: 문구가 모호합니다.',
    '## 지적 사항\n- P0: 지적 없음\n- P1: 1건',
  ]) assert.equal(reviewerFindings('reviewer', result), undefined, result);
  assert.deepEqual(reviewerFindings('reviewer', '## 지적 사항\n- P0: 없음\n- P1: 오류 처리가 빠졌습니다.\n## Open issues\nNone.'),
    { p0: 0, p1: 1, labels: ['P0: 없음', 'P1: 오류 처리가 빠졌습니다.'], source: 'final text' });
  for (const [result, label] of [['## 지적 사항\n없습니다.', '없습니다.'], ['**P0 / P1:** 없음.', 'P0 / P1: 없음.']])
    assert.deepEqual(reviewerFindings('reviewer', result), { p0: 0, p1: 0, labels: [label], source: 'final text' });
  assert.deepEqual(reviewerFindings('reviewer', '## 이전 지적별 해결 여부\n### 세부 내용\n- P1: 오류 처리가 빠졌습니다. (해결)\n## 새 지적\n없음'),
    { p0: 0, p1: 0, labels: ['없음'], source: 'final text' });
  assert.deepEqual(reviewerFindings('reviewer', '## Resolved findings\n- P0: 오류 처리가 빠졌습니다.\n## Findings\n- P1: 검증이 누락됐습니다.'),
    { p0: 0, p1: 1, labels: ['P1: 검증이 누락됐습니다.'], source: 'final text' });
});

test('reviewer count lines, numbered labels and spoken absences are counted; contradictions stay unknown', () => {
  const numbered = '**Result:** needs changes\nFindings: P0 0, P1 2\n\n**P1-1. Timeout is swallowed**\n`a.ts:1` hides the error.\n\n**P1-2: Retry loops forever**\n**P2-1. Typo**';
  assert.deepEqual(reviewerFindings('reviewer', numbered), { p0: 0, p1: 2, source: 'final text',
    labels: ['P1-1. Timeout is swallowed', 'P1-2: Retry loops forever', 'P2-1. Typo'] });
  // An optional P2 or a P1 for an unmet criterion is read by its severity; the P2 never changes the P0/P1 counts.
  assert.deepEqual(reviewerFindings('reviewer', 'Findings: P0 0, P1 1\n\n**P1-1. Criterion not met: no check for the boundary**\n**P2-1. Optional: rename the helper**'),
    { p0: 0, p1: 1, source: 'final text', labels: ['P1-1. Criterion not met: no check for the boundary', 'P2-1. Optional: rename the helper'] });
  assert.deepEqual(reviewerFindings('reviewer', 'Findings: P0 0, P1 0\n\n**P2-1. Optional: rename the helper**')?.p1, 0);
  // The numbered labels alone, with no count line, are enough.
  assert.equal(reviewerFindings('reviewer', numbered.replace('Findings: P0 0, P1 2\n', ''))?.p1, 2);
  assert.equal(reviewerFindings('reviewer', `${numbered}\n## Open issues\n- P1-2의 해결 여부는 재검토합니다.`)?.p1, 2);
  assert.equal(reviewerFindings('reviewer', `${numbered}\n- P1-20의 원인은 미확인입니다.`), undefined);
  assert.equal(reviewerFindings('reviewer', `${numbered}\nFindings: P0 1, P1 ?`), undefined);
  assert.deepEqual(reviewerFindings('reviewer', 'Verdict: pass\nFindings: P0 0, P1 0\nFull report: /tmp/r.md'),
    { p0: 0, p1: 0, labels: ['Findings: P0 0, P1 0'], source: 'count line' });
  assert.deepEqual(reviewerFindings('reviewer', '- **Findings: P0 1, P1 3**\nFull report: /tmp/r.md'),
    { p0: 1, p1: 3, labels: ['Findings: P0 1, P1 3'], source: 'count line' });
  assert.equal(reviewerFindings('reviewer', '`Findings: P0 0, P1 1, P2 2`')?.p1, 1);
  assert.equal(reviewerFindings('reviewer', 'Findings: P0 0, P1 0\nFindings: P0 0, P1 0')?.p1, 0);
  assert.deepEqual(reviewerFindings('reviewer', 'Findings: P0 0, P1 0\n## Findings\n- P2: copy typo')?.p1, 0);
  for (const absence of ['P0·P1 결함은 없습니다.', 'P0/P1 지적 없음.', 'No P0 or P1 issues.'])
    assert.deepEqual(reviewerFindings('reviewer', `판정: 통과\n${absence}`), { p0: 0, p1: 0, labels: [absence], source: 'final text' }, absence);
  for (const unknown of [
    'Findings: P0 0, P1 1\nFindings: P0 0, P1 2', // Count lines disagree.
    'Findings: P0 0, P1 0\n**P1-1. Real problem**', // Count line against labels.
    'Findings: P0 0, P1 2\n**P1-1. Only one label**',
    'Findings: P0 0, P1 0\n```acceptance-report\n{"reviewFindings": ["[P1] problem"]}\n```',
    'Findings: P0 0, P1 0\n- High: unlabeled severity', // Ambiguity stays unknown.
    'Findings: P0 0, P1 many', 'Findings: P0 0', 'Findings: about P0 0, P1 0',
    '## Examples\nFindings: P0 1, P1 0', // Examples are ignored.
    'P0·P1 결함은 없습니다. 다만 P1 1건이 남아 있습니다.', 'P0·P1 결함은 없습니다 … P2 1건',
    'No P0 or P1 issues were checked.', 'No P0 or P1 issues remain, but tests were not run.',
    'Findings: P01, P12', 'Findings: P0 0 P1 1x', 'Findings: P00, P10',
    'P0·P1 결함은 없습니다.\n**P1-1. Late finding**',
    '**P1-1 Missing punctuation**', 'Full report: /tmp/reviewer.md',
    `Findings: P0 0, P1 0\n${'x'.repeat(16_384)}`, // Possibly clipped.
  ]) assert.equal(reviewerFindings('reviewer', unknown), undefined, unknown.slice(0, 80));
  assert.equal(reviewerFindings('task', 'Findings: P0 0, P1 0'), undefined);
});

test('reviewer acceptance-report findings are explicit, not counted again from the surrounding text', () => {
  const block = (findings: string[]) => `\`\`\`acceptance-report\n${JSON.stringify({ reviewFindings: findings })}\n\`\`\``;
  const findings = block(['[P1] fix the timeout']);
  assert.deepEqual(reviewerFindings('reviewer', `## Findings\n- P1: fix the timeout\n${findings}`),
    { p0: 0, p1: 1, labels: ['[P1] fix the timeout'], source: 'acceptance-report' });
  assert.equal(reviewerFindings('reviewer', `- P0: fix the timeout\n${findings}`), undefined);
  assert.equal(reviewerFindings('reviewer', block(['P0: known problem', 'severity unknown: failed to open attachment'])), undefined);
  assert.equal(reviewerFindings('reviewer', '```acceptance-report\n{"reviewFindings": []'), undefined);
  assert.deepEqual(reviewerFindings('reviewer', block([])), { p0: 0, p1: 0, labels: [], source: 'acceptance-report' });
});

test('legacy v1 loads unchanged; retro and stats keep modes and unknown denominators separate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-team-quality-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = fixture('task-0');
  const accepted = fixture('task-1', { teamKind: 'main', quality: { coordinator: {
    firstResultAccepted: { value: true, source: 'team_record_quality', at: 222 },
    reworkRounds: { value: 0, source: 'team_record_quality', at: 222 },
  }, automatic: { resumeCount: 1, candidateReworkCount: 0 } } });
  const rejected = fixture('task-2', { teamKind: 'worktree', quality: { coordinator: {
    firstResultAccepted: { value: false, source: 'team_report', at: 222 },
    reworkRounds: { value: 2, source: 'team_report', at: 222 },
    userRejectedOrReverted: { value: true, source: 'team_report', at: 333 },
  }, automatic: { resumeCount: 2, candidateReworkCount: 1 } } });
  const review = fixture('reviewer-1', { role: 'reviewer', teamKind: 'worktree', quality: { automatic: {
    reviewerFindings: reviewerFindings('reviewer', 'P0: unsafe migration\nP1: rollback not checked'),
  } } });
  const unknown = fixture('reviewer-2', { role: 'reviewer', teamKind: 'worktree' });
  const lead = fixture('lead', { role: 'orchestrator', teamKind: 'worktree' });
  const all = [legacy, accepted, rejected, review, unknown, lead];
  for (const run of all) writeFileSync(join(dir, `${run.team}-${run.key}.json`), JSON.stringify(run));
  const runs = loadStats(dir);
  assert.deepEqual(runs.find(r => r.key === 'task-0'), legacy);
  const draft = retroDraft('quality-fixture', runs, dir).text;
  const quality = `## Quality
- main (1 member run): first result accepted 1 yes, 0 no, 0 unknown; rework rounds 0 (1 recorded, 0 unknown); user rejected or reverted 0 yes, 0 no, 1 unknown.
  Automatic evidence: resumes 1 (1 recorded, 0 unknown); candidate rework 0 (1 recorded, 0 unknown); reviewer P0/P1 not applicable (0 parsed, 0 unknown).
- unknown mode (1 member run): first result accepted 0 yes, 0 no, 1 unknown; rework rounds unknown (0 recorded, 1 unknown); user rejected or reverted 0 yes, 0 no, 1 unknown.
  Automatic evidence: resumes unknown (0 recorded, 1 unknown); candidate rework unknown (0 recorded, 1 unknown); reviewer P0/P1 not applicable (0 parsed, 0 unknown).
- worktree (3 member runs): first result accepted 0 yes, 1 no, 2 unknown; rework rounds 2 (1 recorded, 2 unknown); user rejected or reverted 1 yes, 0 no, 2 unknown.
  Automatic evidence: resumes 2 (1 recorded, 2 unknown); candidate rework 1 (1 recorded, 2 unknown); reviewer P0/P1 1/1 (1 parsed, 1 unknown).`;
  assert.equal(draft.split('## Quality')[1]?.split('\n\n')[0], quality.slice('## Quality'.length));
  const stats = statsReport(runs);
  assert.ok(stats.endsWith(quality.replace('## Quality', 'Quality:')));
  assert.doesNotMatch(statsReport(runs, 'reviewer'), /main \(/);
});

test('rework causes are kept apart from review severity and validated against the confirmed rounds', () => {
  const at = 7, source = 'team_record_quality' as const;
  const record = (previous: Parameters<typeof coordinatorQuality>[0], input: Record<string, unknown>) =>
    coordinatorQuality(previous, { member: 'task-1', ...input } as Parameters<typeof coordinatorQuality>[1], source, at);
  assert.deepEqual(reworkCauses, ['requirement-mismatch', 'implementation-defect', 'verification-gap', 'optional-improvement', 'requirement-change', 'environment', 'brief']);
  assert.ok(Check(qualityInput, [{ member: 'a', reworkCauses: ['brief', 'environment'] }]));
  assert.ok(Check(qualityInput, [{ member: 'a', reworkCauses: null }]));
  assert.ok(!Check(qualityInput, [{ member: 'a', reworkCauses: ['P1'] }]));
  assert.ok(!Check(qualityInput, [{ member: 'a', reworkCauses: 'brief' }]));
  assert.ok(hasQualityInput({ member: 'a', reworkCauses: null }));
  assert.match(qualityGuide('team_record_quality'), /^- When a delegated task is finished, use team_record_quality to record its known quality outcomes\.\n- For each rework round whose cause you know/);
  assert.match(reportQualityGuide, /^- In your final team_report, include quality outcomes you know for delegated tasks\.\n- For each rework round/);
  assert.match(reportQualityGuide, /Never infer a cause from review severity or a resume/);

  const stored = record(undefined, { reworkRounds: 3, reworkCauses: ['implementation-defect', 'verification-gap'] });
  assert.deepEqual(stored.reworkCauses, { value: ['implementation-defect', 'verification-gap'], at, source });
  // A later call that leaves the causes out keeps them; null clears them.
  assert.deepEqual(record(stored, { firstResultAccepted: false }).reworkCauses?.value, ['implementation-defect', 'verification-gap']);
  assert.equal(record(stored, { reworkCauses: null }).reworkCauses?.value, null);
  // More causes than confirmed rounds, or rounds that are unknown, are refused, whichever call made it so.
  assert.throws(() => record(undefined, { reworkRounds: 1, reworkCauses: ['brief', 'brief'] }), /2 rework causes for 1 rework rounds/);
  assert.throws(() => record(undefined, { reworkCauses: ['brief'] }), /need a known reworkRounds[^]*clear reworkCauses with null/);
  assert.throws(() => record(undefined, { reworkRounds: null, reworkCauses: ['brief'] }), /need a known reworkRounds/);
  assert.throws(() => record(stored, { reworkRounds: 1 }), /2 rework causes for 1 rework rounds/);
  assert.throws(() => record(stored, { reworkRounds: null }), /need a known reworkRounds/);
  assert.equal(record(stored, { reworkRounds: 1, reworkCauses: ['brief'] }).reworkCauses?.value?.length, 1);
  assert.equal(record(undefined, { reworkRounds: 0, reworkCauses: [] }).reworkCauses?.value?.length, 0);
  // Follow-up runs carry no task outcomes, causes included; the existing outcome list is not widened for it.
  assert.throws(() => record(stored, { followUp: true }), /Record task outcomes on the first run/);
  assert.throws(() => record({ followUp: { value: true, at, source } }, { reworkRounds: 1, reworkCauses: ['brief'] }), /Record task outcomes on the first run/);
  assert.equal(record({ followUp: { value: true, at, source } }, { reworkCauses: null }).reworkCauses?.value, null);
  // Without causes the stored record is exactly what it was before.
  assert.deepEqual(record(undefined, { reworkRounds: 2 }), { reworkRounds: { value: 2, at, source } });
});

test('rework cause totals count only confirmed rounds, ignore unknown identifiers and leave old records unchanged', () => {
  const coordinator = (rounds: number | null, causes?: unknown) => ({
    reworkRounds: { value: rounds, source: 'team_report' as const, at: 1 },
    ...(causes === undefined ? {} : { reworkCauses: { value: causes as never, source: 'team_report' as const, at: 1 } }),
  });
  const run = (c: object, teamKind: 'main' | 'worktree' = 'main') => ({ role: 'task', teamKind, quality: { coordinator: c } });
  const line = (runs: Parameters<typeof qualityLines>[0]) => qualityLines(runs).find(l => l.includes('Rework causes'));
  // No cause recorded anywhere: no extra line, even when rounds are known.
  assert.equal(line([run(coordinator(3))]), undefined);
  assert.equal(qualityLines([run(coordinator(3))]).length, 2);
  assert.equal(line([run(coordinator(3, []))]), undefined);
  assert.equal(line([run(coordinator(null, ['brief']))]), undefined);
  assert.equal(
    line([run(coordinator(3, ['implementation-defect', 'implementation-defect', 'verification-gap'])), run(coordinator(2)), run(coordinator(0))]),
    '  Rework causes (coordinator-stated): implementation-defect 2, verification-gap 1; unknown 2 of 5 rounds.');
  // A record from another version: entries past the rounds, unknown ids and a missing round count never inflate a total.
  assert.equal(
    line([run(coordinator(2, ['environment', 'made-up-cause', 'brief'])), run(coordinator(null, ['brief']))]),
    '  Rework causes (coordinator-stated): environment 1; unknown 1 of 2 rounds.');
  // Modes stay separate, and a confirmed follow-up run is not applicable.
  const followUp = { ...run(coordinator(1)), quality: { coordinator: { ...coordinator(1, ['brief']), followUp: { value: true as const, source: 'team_report' as const, at: 1 } } } };
  const text = qualityLines([run(coordinator(1, ['requirement-change'])), run(coordinator(2), 'worktree'), followUp]).join('\n');
  assert.match(text, /- main[^\n]+\n[^\n]+\n  Rework causes \(coordinator-stated\): requirement-change 1; unknown 0 of 1 rounds\.\n- worktree[^\n]+\n[^\n]+$/);
});
