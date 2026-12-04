import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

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
const { presetCatalog } = await import('./presets.ts');
const { root } = await import('./registry.ts');
assert.equal(root, join(agentDir, 'teams'));
mkdirSync(project);

const specialists = ['character-modeler', 'mech-modeler'];

test('all six built-in presets resolve the same models for all three 3D roles', () => {
  const { presets, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), ['advanced', 'claude', 'claude-advanced', 'codex', 'codex-advanced', 'mix']);
  for (const [preset, roles] of Object.entries(presets)) {
    for (const role of specialists) {
      assert.deepEqual(roles[role]?.models, roles.modeler.models, `${preset}.${role}`);
    }
  }
});

test('a host override of only modeler.models leaves both specialists on their defaults', t => {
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
    for (const role of specialists) {
      assert.deepEqual(presets[preset][role]?.models, roles[role].models, `${preset}.${role}`);
    }
  }
});
