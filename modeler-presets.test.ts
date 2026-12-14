import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-modeler-presets-'));
const agentDir = join(temp, 'agent');
const project = join(temp, 'project');
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, agentDir);
const { presetCatalog, presetView } = await import('./presets.ts');
const { root } = await import('./registry.ts');
assert.equal(root, join(agentDir, 'teams'));
mkdirSync(project);

test('the built-in preset definitions and resolved catalog have no specialist 3D roles', () => {
  const specialist = /^(?:character|mech)-modeler$/;
  for (const [preset, def] of Object.entries(defaults.presets)) {
    if (!('roles' in def)) continue;
    for (const role of Object.keys(def.roles)) {
      assert.doesNotMatch(role, specialist, `${preset}.${role}`);
    }
  }

  const { presets, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), ['advanced', 'claude', 'claude-advanced', 'codex', 'gemini', 'mix', 'mix-gemini']);
  for (const [preset, roles] of Object.entries(presets)) {
    for (const role of Object.keys(roles)) {
      assert.doesNotMatch(role, specialist, `${preset}.${role}`);
    }
    assert.deepEqual(roles.modeler.core, ['blender-core', 'model-delivery-checks'], preset);
    for (const skill of ['character-modeling-process', 'mech-modeling-process', 'environment-shot-stages', 'cinematic-camera-move', 'model-production-planning', 'model-visual-review', 'baku-modeling']) {
      assert.ok(roles.modeler.skills?.includes(skill), `${preset}.modeler must list ${skill}`);
      assert.ok(!roles.modeler.core?.includes(skill), `${preset}.modeler must not make ${skill} core`);
    }
    for (const skill of ['model-production-planning', 'model-visual-review']) {
      assert.match(roles.modeler.prompt ?? '', new RegExp(`read ${skill}`), `${preset}.modeler prompt must link ${skill}`);
    }
    assert.match(roles.modeler.prompt ?? '', /only when the brief or the user explicitly chooses Baku: then read baku-modeling first/, `${preset}.modeler prompt must gate Baku on an explicit choice`);
    assert.deepEqual(roles.modeler.mcp, ['blender'], preset);
  }
});

test('mixed presets prefer Astra for modeling without changing reviewer priority', () => {
  const { presets } = presetCatalog(project);
  const astra = 'openai-codex/gpt-6.3-astra:high';
  const sol = 'openai-codex/gpt-6.2-sol:high';
  const opus = 'anthropic/claude-opus-5-5:high';
  for (const name of ['mix', 'advanced', 'mix-gemini', 'gemini']) {
    assert.deepEqual(presets[name].modeler.models, [astra, opus], name);
    assert.deepEqual(presets[name].reviewer.models, [opus, sol], name);
  }
  for (const name of ['claude', 'claude-advanced']) {
    assert.deepEqual(presets[name].modeler.models, presets[name].reviewer.models, name);
  }
  assert.deepEqual(presets.codex.modeler.models, [astra]);
  assert.deepEqual(presets.codex.reviewer.models, [sol, astra]);
});

test('a retired role in the project mix override is dropped without losing the modeler override', t => {
  const settings = join(project, '.pi', 'teams');
  const local = join(settings, 'presets.json');
  mkdirSync(settings, { recursive: true });
  t.after(() => rmSync(local, { force: true }));
  writeFileSync(local, '{"version": 2, "presets": {"mix": {"roles": {"modeler": {"models": ["anthropic/claude-opus-5-5:max"]}, "mech-modeler": {"models": ["anthropic/claude-opus-5-5:max"]}}}}}');

  const catalog = presetCatalog(project);
  const { presets, problems, warnings, dropped } = catalog;
  assert.equal(problems.mix, undefined);
  assert.ok(presets.mix.task);
  assert.deepEqual(presets.mix.modeler.models, ['anthropic/claude-opus-5-5:max']);
  assert.equal(presets.mix['mech-modeler'], undefined);
  assert.equal(warnings.mix.length, 1);
  assert.ok(warnings.mix[0].includes(local));
  assert.match(warnings.mix[0], /preset mix dropped role mech-modeler; it needs a description/);
  assert.equal(warnings.mix[0], `Warning: ${dropped.mix?.['mech-modeler']}`);
  assert.deepEqual(Object.keys(dropped.mix ?? {}), ['mech-modeler']);
  assert.match(dropped.advanced?.['mech-modeler'] ?? '', /preset advanced dropped role mech-modeler \(from mix\)/);
  const ctx = { modelRegistry: { find: () => undefined } } as unknown as ExtensionContext;
  const output = presetView(presets, ctx, 'mix', catalog);
  assert.equal(output.split(warnings.mix[0]).length, 2);
  assert.doesNotMatch(output, /^\s+mech-modeler:/m);
});

test('a new preset keeps roles without descriptions, while patches to existing presets drop only newly added ones', t => {
  const host = join(root, 'presets.json');
  const settings = join(project, '.pi', 'teams');
  const local = join(settings, 'presets.json');
  mkdirSync(root, { recursive: true });
  mkdirSync(settings, { recursive: true });
  t.after(() => {
    rmSync(host, { force: true });
    rmSync(local, { force: true });
  });
  const retired = { models: ['fixture/model:high'] };
  const description = 'A custom specialist.';
  writeFileSync(host, JSON.stringify({ version: 2, presets: {
    fresh: { roles: { orchestrator: retired, 'host-member': retired, keeper: { ...retired, description } } },
    mix: { roles: { 'retired-specialist': retired, specialist: { ...retired, description } } },
  } }));
  writeFileSync(local, JSON.stringify({ version: 2, presets: {
    fresh: { roles: { 'host-member': { max: 2 } } },
    'fresh-child': { extends: 'mix', roles: { 'retired-specialist': retired } },
    mix: { roles: { 'retired-specialist': { max: 2 }, specialist: { max: 2 }, modeler: retired } },
  } }));
  const { presets, problems, warnings, dropped } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets.fresh), ['orchestrator', 'host-member', 'keeper']);
  assert.equal(presets.fresh['host-member'].max, 2);
  assert.equal(warnings.fresh, undefined);
  assert.ok(presets['fresh-child']['retired-specialist']);
  // The host dropped this role, so the repository's definition adds it anew: read-only, and it says so.
  assert.equal(presets['fresh-child']['retired-specialist'].readOnly, true);
  assert.match(warnings['fresh-child'].join('\n'), /adds retired-specialist without a tools list or readOnly/);
  assert.equal(presets.mix['retired-specialist'], undefined);
  assert.equal(warnings.mix.length, 1);
  assert.ok(dropped.mix?.['retired-specialist'].startsWith(`${host}:`), 'the message names the layer that introduced the role');
  assert.ok(presets.advanced, 'other presets still resolve');
  assert.equal(presets.mix.specialist.description, description);
  assert.equal(presets.mix.specialist.max, 2);
  assert.deepEqual(presets.mix.modeler.models, retired.models);
  assert.ok(presets.mix.modeler.description, 'model-only overrides inherit an existing description');
});

for (const format of ['version 2 replace', 'legacy unversioned'] as const) {
  test(`a ${format} preset replaces built-in roles and keeps description-less members`, t => {
    const settings = join(project, '.pi', 'teams');
    const local = join(settings, 'presets.json');
    mkdirSync(settings, { recursive: true });
    t.after(() => rmSync(local, { force: true }));
    const roles = { orchestrator: { models: ['fixture/lead:low'] }, task: { models: ['fixture/work:high'] } };
    writeFileSync(local, JSON.stringify(format === 'version 2 replace'
      ? { version: 2, presets: { mix: { replace: true, roles } } }
      : { mix: roles }));

    const { presets, problems, warnings, dropped } = presetCatalog(project);
    assert.deepEqual(problems, {});
    assert.deepEqual(presets.mix, {
      orchestrator: { ...roles.orchestrator, extensions: undefined },
      task: { ...roles.task, extensions: undefined },
    });
    assert.equal(warnings.mix, undefined);
    assert.equal(dropped.mix, undefined);
  });
}

test('a host override of modeler.models applies to every built-in preset', t => {
  const defaults = presetCatalog(project).presets;
  const models = ['fixture/host-model:high'];
  const file = join(root, 'presets.json');
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(file, { force: true }));
  writeFileSync(file, JSON.stringify({ version: 2, presets: { base: { roles: { modeler: { models } } } } }));

  const { presets, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  for (const [preset, roles] of Object.entries(defaults)) {
    assert.notDeepEqual(roles.modeler.models, models, preset);
    assert.deepEqual(presets[preset].modeler.models, models, preset);
  }
});
