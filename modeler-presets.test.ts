import assert from 'node:assert/strict';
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
const { presetCatalog, unknownPreset } = await import('./presets.ts');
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

test('a model-only role with no lower definition is reported for host and project layers', t => {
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
    claude: { roles: { 'retired-specialist': retired } },
    mix: { roles: { specialist: { ...retired, description } } },
  } }));
  writeFileSync(local, JSON.stringify({ version: 2, presets: {
    codex: { roles: { 'retired-specialist': retired } },
    mix: { roles: { specialist: { max: 2 }, modeler: retired } },
  } }));
  const { presets, problems } = presetCatalog(project);
  for (const name of ['claude', 'codex']) {
    assert.equal(presets[name], undefined);
    assert.match(problems[name], /retired-specialist needs a description/);
    assert.match(unknownPreset(project, name).message, /is invalid: role retired-specialist needs a description/);
  }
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
