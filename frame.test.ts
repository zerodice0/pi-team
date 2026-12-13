import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { routesLine } from './frame.ts';
import type { Overrides } from './overrides.ts';

const routes = (overrides: Overrides, roles = Object.keys(overrides)) => ({ overrides, roles: new Set(roles) });
const text = (overrides: Overrides, width = 56, roles?: string[]) => routesLine(routes(overrides, roles), width)?.left.map(([value]) => value).join('');
const sonnet = 'anthropic/claude-sonnet-5-5:medium';

test('an empty effort/model override store has no routes line', () => {
  assert.equal(routesLine(undefined, 56), undefined);
  assert.equal(routesLine(routes({}), 56), undefined);
  assert.equal(routesLine(routes({ task: {}, scout: { preset: 'other', models: [sonnet] } }), 56), undefined);
});

test('routes summarize effort or the short overridden model, or both on one role', () => {
  assert.equal(text({ task: { level: 'low' } }), '  routes: task low');
  assert.equal(text({ scout: { model: sonnet } }), '  routes: scout sonnet-5-5');
  assert.equal(text({ task: { level: 'low', model: sonnet } }), '  routes: task low sonnet-5-5');
  assert.equal(text({ task: { level: 'off' } }), '  routes: task off');
  assert.deepEqual(routesLine(routes({ task: { level: 'low' } }), 56)?.left.at(-1), ['routes: task low', 'dim']);
});

test('overrides for removed roles are neither displayed nor counted', () => {
  const overrides: Overrides = { retired: { level: 'high' }, task: { level: 'low' } };
  assert.equal(text(overrides, 18, ['task']), '  routes: task low');
  assert.equal(text(overrides, 56, ['scout']), undefined);
});

test('routes fit the available columns, counting omitted roles', () => {
  const overrides: Overrides = { task: { level: 'low' }, scout: { model: sonnet }, reviewer: { level: 'high' } };
  const complete = '  routes: task low · scout sonnet-5-5 · reviewer high';
  assert.equal(text(overrides, visibleWidth(complete)), complete);
  assert.equal(text(overrides, 45), '  routes: task low · scout sonnet-5-5 · +1');
  assert.equal(text(overrides, 23), '  routes: task low · +2');
  assert.equal(text(overrides, 22), '  routes: +3');
  assert.equal(text(overrides, 4), '  +3');
  assert.equal(text(overrides, 1), undefined);
  const wideRole: Overrides = { '검토': { level: 'low' }, scout: { model: sonnet } };
  assert.equal(text(wideRole, 23), '  routes: 검토 low · +1');
  assert.equal(text(wideRole, 22), '  routes: +2');
});
