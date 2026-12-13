import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseResume, quiet, RESUME_MESSAGE, RESUME_REQUEST, resumes } from './handoff/resume.ts';

const doc = (resume: string) => `## Goal and user constraints\nShip it.\n\n## Open items and next step\n1. Merge.\n\n${resume}`;

test('a well-formed resume section is read, with a report of at most two lines', () => {
  const parsed = parseResume(doc('## Resume\nContinue: yes\nNext: Send the merge request.\nReport: 병합 요청을 준비하던 중입니다.\n인계받은 핵심: 검증은 모두 끝났습니다.\n세 번째 줄은 버립니다.\n'));
  assert.deepEqual(parsed, { proceed: true, report: '병합 요청을 준비하던 중입니다.\n인계받은 핵심: 검증은 모두 끝났습니다.' });
});

test('markdown decoration around the keys and the answer is tolerated', () => {
  assert.equal(parseResume(doc('## Resume\n- **Continue:** `Yes`.\n- **Next:** Do it.\n- **Report:** Working.')).proceed, true);
});

test('no resumes means no turn, but the report is still kept', () => {
  assert.deepEqual(parseResume(doc('## Resume\nContinue: no\nNext: wait\nReport: Waiting for your answer.')), { proceed: false, report: 'Waiting for your answer.' });
});

for (const [name, resume] of [
  ['a missing section', ''],
  ['an unknown answer', '## Resume\nContinue: maybe\nNext: Do it.\nReport: x'],
  ['an answer with extra words', '## Resume\nContinue: yes, after checking\nNext: Do it.'],
  ['a missing next action', '## Resume\nContinue: yes\nNext:\nReport: x'],
  ['a missing continue line', '## Resume\nNext: Do it.\nReport: x'],
  ['a heading level other than ## or ###', '#### Resume\nContinue: yes\nNext: Do it.'],
  ['a section that is not a heading of its own', 'Resume\nContinue: yes\nNext: Do it.'],
  ['a section cut off by another heading', '## Resume\n## Open items and next step\nContinue: yes\nNext: Do it.'],
] as const) {
  test(`${name} never resumes`, () => assert.equal(parseResume(doc(resume)).proceed, false));
}

test('a missing report shows nothing, and control characters and length are cleaned', () => {
  assert.equal(parseResume(doc('## Resume\nContinue: no\nNext: x')).report, undefined);
  const report = parseResume(doc(`## Resume\nContinue: no\nNext: x\nReport: a\u001b[31m${'b'.repeat(500)}`)).report!;
  assert.ok(!report.includes('\u001b') && report.length <= 240);
});

test('the last resume heading wins when the record quotes an earlier one', () => {
  assert.equal(parseResume(doc('## Resume\nContinue: yes\nNext: old\n\n## Resume\nContinue: no\nNext: new')).proceed, false);
});

test('only a threshold switch with a yes continues; an idle switch never does', () => {
  const yes = { proceed: true, report: 'r' }, no = { proceed: false };
  assert.equal(resumes('threshold', yes), true);
  assert.equal(resumes('threshold', no), false);
  assert.equal(resumes('threshold', undefined), false);
  assert.equal(resumes('idle', yes), false);
});

test('the fixed text stays short and never embeds generated text', () => {
  assert.ok(RESUME_REQUEST.length < 400 && RESUME_MESSAGE.length < 300);
  assert.ok(!RESUME_MESSAGE.includes('${'));
});

test('the heading is found in any case and at level ## or ###, and a sibling heading ends the section', () => {
  for (const heading of ['## RESUME', '### Resume', '##  resume  ']) {
    assert.deepEqual(parseResume(doc(`${heading}\nContinue: yes\nNext: Do it.\nReport: Working.`)), { proceed: true, report: 'Working.' }, heading);
  }
  assert.equal(parseResume(doc('### Resume\n## Other\nContinue: yes\nNext: Do it.')).proceed, false);
  assert.equal(parseResume(doc('## Resume\nContinue: no\nNext: x\n### Detail\nContinue: yes')).proceed, false);
  // The answer is still only "Continue: yes", whatever the heading looks like.
  assert.equal(parseResume(doc('### resume\nContinue: Maybe\nNext: Do it.')).proceed, false);
});

test('a resume turn needs a quiet session: not busy, nothing queued, no draft in the TUI editor', () => {
  const session = (over: Partial<{ mode: string; idle: boolean; pending: boolean; draft: string }> = {}) => {
    const v = { mode: 'tui', idle: true, pending: false, draft: '', ...over };
    return { mode: v.mode, isIdle: () => v.idle, hasPendingMessages: () => v.pending, ui: { getEditorText: () => v.draft } };
  };
  assert.equal(quiet(session()), true);
  assert.equal(quiet(session({ idle: false })), false);
  assert.equal(quiet(session({ pending: true })), false);
  assert.equal(quiet(session({ draft: 'half-typed' })), false);
  // Without a TUI the editor text does not exist and is not consulted.
  assert.equal(quiet(session({ mode: 'rpc', draft: 'ignored' })), true);
});
