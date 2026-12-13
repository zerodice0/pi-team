import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpointLimits, notifyCheckpoint, type CheckpointProgress } from './checkpoint.ts';

test('checkpoint configuration defaults, overrides, disables and rejects malformed thresholds', () => {
  assert.deepEqual(checkpointLimits(undefined), { cost: 20, compactions: 5 });
  assert.deepEqual(checkpointLimits({ cost: 0.5 }), { cost: 0.5, compactions: 5 });
  assert.deepEqual(checkpointLimits({ compactions: 3 }), { cost: 20, compactions: 3 });
  assert.equal(checkpointLimits(false), false);
  for (const input of [null, true, [], { costs: 2 }, { cost: 0 }, { cost: '1' }, { cost: Infinity }, { compactions: 1.5 }, { compactions: -5 }]) {
    assert.throws(() => checkpointLimits(input), /checkpoint/);
  }
});

test('either metric advances a shared doubling ladder without sending twice at the same level', () => {
  const sender = { team: 'work', key: 'task-1' };
  const delivered: string[] = [];
  const check = (cost: number, compactions: number, last = 0, limits = checkpointLimits(undefined)) =>
    notifyCheckpoint(sender, 'task', { cost, compactions, turns: 100, lastOutputAt: 1000 } satisfies CheckpointProgress, limits, last, 8000,
      (from, { to, subject, body }) => {
        assert.deepEqual(from, sender);
        assert.equal(to, 'lead');
        assert.equal(subject, 'Member checkpoint');
        delivered.push(body);
        return [{ to: 'lead@work', state: 'sent', id: `test-${delivered.length}` }];
      });
  assert.equal(check(19.99, 4), undefined);
  assert.equal(check(19.99, 5)?.level, 1);
  assert.equal(check(20, 5, 1), undefined);
  assert.equal(check(39.99, 9, 1), undefined);
  assert.equal(check(40, 9, 1)?.level, 2);
  assert.equal(check(40, 10, 2), undefined);
  assert.equal(check(40, 20, 2)?.level, 3);
  assert.equal(check(320, 21, 3)?.level, 5);
  assert.equal(check(320, 21, 0, false), undefined);
  assert.equal(delivered.length, 4);
  assert.match(delivered[0], /task-1 \(task\).*\$19\.99, 100 turns, 5 compactions.*7s ago.*intermediate output by team mail/);
});
