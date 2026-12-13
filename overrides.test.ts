import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { readOverrides, scopePath, setOverride } from './overrides.ts';

test('a damaged overrides file is not overwritten by a new override, and routers still read it as empty', () => {
  const scope = { main: 'damaged-overrides' };
  const path = scopePath(scope);
  setOverride(scope, 'task', { level: 'low' });
  setOverride(scope, 'scout', { level: 'high' });
  const damaged = '{"task":{"level":"low"},"scout":{"lev';
  writeFileSync(path, damaged);
  assert.deepEqual(readOverrides(scope), {}, 'the read side keeps working with no overrides');
  assert.throws(() => setOverride(scope, 'coder', { level: 'medium' }), (error: Error) => error.message.includes(path) && /Nothing was changed/.test(error.message));
  assert.throws(() => setOverride(scope, 'task', null), (error: Error) => error.message.includes(path));
  assert.equal(readFileSync(path, 'utf8'), damaged, 'the file is exactly as it was');
  writeFileSync(path, '["not","an","object"]');
  assert.deepEqual(readOverrides(scope), {});
  assert.throws(() => setOverride(scope, 'coder', { level: 'medium' }), (error: Error) => error.message.includes(path));
  // Once the file is repaired, updates work again and keep the entries that were there.
  writeFileSync(path, '{"task":{"level":"low"}}\n');
  assert.deepEqual(setOverride(scope, 'coder', { level: 'medium' }), { task: { level: 'low' }, coder: { level: 'medium' } });
});

test('a first override creates the file when none exists', () => {
  const scope = { main: 'fresh-overrides' };
  assert.deepEqual(setOverride(scope, 'task', { level: 'low' }), { task: { level: 'low' } });
  assert.deepEqual(readOverrides(scope), { task: { level: 'low' } });
});
