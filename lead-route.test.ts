import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { approvedBy, requestedWords } from './lead-route.ts';

const main = 'm-123456789abc-123456';
type Entry = { type: string; customType?: string; message?: unknown; details?: unknown };
const user = (text: string): Entry => ({ type: 'message', message: { role: 'user', content: text } });
const assistant = (text: string): Entry => ({ type: 'message', message: { role: 'assistant', content: text } });
const mail = (from: string, body: string): Entry => ({ type: 'custom_message', customType: 'pi-team-mail', details: { from, body, mainLeads: [main] } });
const session = (...entries: Entry[]) => ({ sessionManager: { getBranch: () => entries } }) as unknown as ExtensionContext;
const goal = user('Build the importer. Set every reviewer to opus at high effort when you can.');

test('the team goal, the first user message, is not a basis for approval', () => {
  assert.equal(approvedBy(session(goal), 'reviewer to opus at high effort'), false);
  assert.equal(approvedBy(session(goal, assistant('Working.'), user('Please put reviewer on opus now.')), 'put reviewer on opus now'), true);
  assert.equal(approvedBy(session(goal, user('Please put reviewer on opus now.')), 'reviewer to opus at high effort'), false, 'words from the goal stay refused');
});

test('the approval must come with the requested alias or effort as a whole word', () => {
  const ctx = session(goal, user('Raise the reviewer effort to xhigh, thanks.'));
  assert.equal(approvedBy(ctx, 'Raise the reviewer effort', requestedWords('effort', 'xhigh')), true);
  assert.equal(approvedBy(ctx, 'Raise the reviewer effort', requestedWords('effort', 'high')), false, '"high" is not inside "xhigh"');
  assert.equal(approvedBy(ctx, 'Raise the reviewer effort', requestedWords('model', 'opus:high')), false, 'the message names no opus');
  assert.equal(approvedBy(session(goal, user('reviewer를 opus로 바꿔 주세요')), 'opus로 바꿔 주세요', requestedWords('model', 'opus:high')), true, 'Korean particles attach to the word');
  assert.equal(approvedBy(session(goal, user('Use opus-mini for the reviewer please')), 'for the reviewer please', requestedWords('model', 'opus:high')), false);
  assert.equal(approvedBy(session(goal, user('Use anthropic/claude-opus-5-5 for the reviewer')), 'for the reviewer', requestedWords('model', 'anthropic/claude-opus-5-5:high')), true);
  assert.equal(approvedBy(session(goal, user('Route the team through claude, please.')), 'Route the team through claude', requestedWords('preset', 'claude')), true);
  assert.equal(approvedBy(session(goal, user('Route the team through claude-advanced, please.')), 'Route the team through', requestedWords('preset', 'claude')), false);
});

test('words that name nothing are checked as before, and a reset has nothing to name', () => {
  assert.equal(requestedWords('model', 'reset'), undefined);
  assert.equal(requestedWords('effort', undefined), undefined);
  assert.equal(approvedBy(session(goal, user('Reset the reviewer routes now.')), 'Reset the reviewer routes now', requestedWords('model', 'reset')), true);
  assert.equal(approvedBy(session(goal, user('ok')), 'ok'), false, 'a quote under four characters is refused');
});

test('mail from the main session still counts, mail from other senders does not', () => {
  const body = 'The user asked: put reviewer on opus.';
  assert.equal(approvedBy(session(goal, mail('main', body)), 'put reviewer on opus', requestedWords('model', 'opus:high')), true);
  assert.equal(approvedBy(session(goal, mail(`lead@${main}`, body)), 'put reviewer on opus', requestedWords('model', 'opus:high')), true);
  assert.equal(approvedBy(session(goal, mail('lead@work-a', body)), 'put reviewer on opus', requestedWords('model', 'opus:high')), false);
  assert.equal(approvedBy(session(goal, mail('main', body)), 'put reviewer on opus', requestedWords('effort', 'high')), false);
});
