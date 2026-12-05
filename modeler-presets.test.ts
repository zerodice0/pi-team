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
  assert.deepEqual(Object.keys(presets).sort(), ['advanced', 'claude', 'claude-advanced', 'codex', 'codex-advanced', 'mix']);
  for (const [preset, roles] of Object.entries(presets)) {
    for (const role of Object.keys(roles)) {
      assert.doesNotMatch(role, specialist, `${preset}.${role}`);
    }
    assert.deepEqual(roles.modeler.core, ['blender-core', 'model-delivery-checks'], preset);
    for (const skill of ['character-modeling-process', 'mech-modeling-process']) {
      assert.ok(roles.modeler.skills?.includes(skill), `${preset}.modeler must list ${skill}`);
    }
  }
});

test('a retired role in the project mix override is dropped without losing the modeler override', t => {
  const settings = join(project, '.pi', 'teams');
  const local = join(settings, 'presets.json');
  mkdirSync(settings, { recursive: true });
  t.after(() => rmSync(local, { force: true }));
  writeFileSync(local, '{"version": 2, "presets": {"mix": {"roles": {"modeler": {"models": ["anthropic/claude-opus-5-5:max"]}, "mech-modeler": {"models": ["anthropic/claude-opus-5-5:max"]}}}}}');

  const catalog = presetCatalog(project);
  const { presets, problems, warnings } = catalog;
  assert.equal(problems.mix, undefined);
  assert.ok(presets.mix.task);
  assert.deepEqual(presets.mix.modeler.models, ['anthropic/claude-opus-5-5:max']);
  assert.equal(presets.mix['mech-modeler'], undefined);
  assert.equal(warnings.mix.length, 1);
  assert.ok(warnings.mix[0].includes(local));
  assert.match(warnings.mix[0], /preset mix dropped role mech-modeler; it needs a description/);
  const ctx = { modelRegistry: { find: () => undefined } } as unknown as ExtensionContext;
  const output = presetView(presets, ctx, 'mix', catalog);
  assert.equal(output.split(warnings.mix[0]).length, 2);
  assert.doesNotMatch(output, /^\s+mech-modeler:/m);
});

test('host roles with no description or lower definition are dropped even in a new preset', t => {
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
    fresh: { roles: { orchestrator: retired, 'retired-specialist': retired, keeper: { ...retired, description } } },
    mix: { roles: { specialist: { ...retired, description } } },
  } }));
  writeFileSync(local, JSON.stringify({ version: 2, presets: {
    fresh: { roles: { 'retired-specialist': { max: 2 } } },
    mix: { roles: { specialist: { max: 2 }, modeler: retired } },
  } }));
  const { presets, problems, warnings } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets.fresh), ['orchestrator', 'keeper']);
  assert.equal(warnings.fresh.length, 1);
  assert.ok(warnings.fresh[0].includes(host), 'the warning names the layer that introduced the role');
  assert.match(warnings.fresh[0], /preset fresh dropped role retired-specialist; it needs a description/);
  assert.equal(warnings.mix, undefined);
  assert.ok(presets.advanced, 'unaffected presets still resolve');
  assert.equal(presets.mix.specialist.description, description);
  assert.equal(presets.mix.specialist.max, 2);
  assert.deepEqual(presets.mix.modeler.models, retired.models);
  assert.ok(presets.mix.modeler.description, 'model-only overrides inherit an existing description');
});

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
