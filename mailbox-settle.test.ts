import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { mailboxReceiver, send } from './mailbox.ts';
import { ledger, teamDir, writeJson, writeTeam, type Participant } from './registry.ts';

const stateOf = (team: string, id?: string) => ledger(team).filter(e => e.id === id).at(-1)?.event;

type Handler = (event: any, ctx?: any) => any;
function harness(team: string, key: string) {
  const handlers = new Map<string, Handler[]>();
  const sent: { details: { id: string } }[] = [];
  const entries: { type: string; customType: string; details: { id: string } }[] = [];
  let idle = false;
  const pi = {
    on(name: string, handler: Handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
    sendMessage(message: { details: { id: string } }) { sent.push(message); },
  } as unknown as ExtensionAPI;
  const ctx = {
    isIdle: () => idle, hasUI: false,
    sessionManager: { getEntries: () => entries },
  } as unknown as ExtensionContext;
  const receiver = mailboxReceiver(pi, () => ({ team, key }));
  receiver.start(ctx);
  const emit = (name: string, event: object = {}) => (handlers.get(name) ?? []).map(h => h(event, ctx));
  return { receiver, sent, entries, emit, setIdle(value: boolean) { idle = value; } };
}
function setup(team: string) {
  writeTeam({ id: team, preset: 'example', repo: '/repo', worktree: '/repo', branch: '', base: '', baseCommit: '', goal: '', createdAt: 0 });
  const row: Participant = { key: 'coder-1', role: 'coder', pid: process.pid, sessionId: 's', at: Date.now(), state: 'working', tokens: 0, sideEffects: false };
  writeJson(join(teamDir(team), 'members', 'coder-1.json'), row);
}
const lead = (team: string) => ({ team, key: 'lead' });

test('an idle member keeps new mail in its inbox instead of entering it unread', () => {
  setup('settle-idle');
  const h = harness('settle-idle', 'coder-1');
  h.setIdle(true);
  const [result] = send(lead('settle-idle'), { to: 'coder-1', body: 'one more thing' });
  h.receiver.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(stateOf('settle-idle', result.id), 'sent');
  h.setIdle(false);
  h.receiver.drain();
  assert.equal(h.sent.length, 1);
  h.receiver.stop();
});

test('a member about to settle enters waiting mail and asks for one more turn', () => {
  setup('settle-before');
  const h = harness('settle-before', 'coder-1');
  h.setIdle(true);
  const [result] = send(lead('settle-before'), { to: 'coder-1', body: 'also update the test' });
  const [reply] = h.emit('agent_before_settle', { entries: [] });
  assert.equal(reply?.continue, true);
  assert.deepEqual(reply.entries.map((e: { details: { id: string } }) => e.details.id), [result.id]);
  // The entry is committed by Pi; the next scan records it as delivered and does not send it again.
  h.entries.push(...reply.entries);
  h.setIdle(false);
  h.receiver.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(stateOf('settle-before', result.id), 'delivered');
  assert.equal(h.emit('agent_before_settle', { entries: [] })[0], undefined);
  h.receiver.stop();
});

test('progress-only mail does not buy a member another turn, and leads are unchanged', () => {
  setup('settle-passive');
  const member = harness('settle-passive', 'coder-1');
  send(lead('settle-passive'), { to: 'coder-1', body: 'fyi' }, true);
  assert.equal(member.emit('agent_before_settle', { entries: [] })[0], undefined);
  member.receiver.stop();
  const leadSide = harness('settle-passive', 'lead');
  leadSide.setIdle(true);
  send({ team: 'settle-passive', key: 'coder-1' }, { to: 'lead', body: 'done with step one' });
  assert.equal(leadSide.emit('agent_before_settle', { entries: [] })[0], undefined);
  leadSide.receiver.drain();
  assert.equal(leadSide.sent.length, 1);
  leadSide.receiver.stop();
});
