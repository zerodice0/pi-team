import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-motion-presets-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { presetCatalog, roleAgent } = await import('./presets.ts');
const { roleSkillCatalog, roleSkillsDir } = await import('./skills.ts');

const name = 'motion-vocabulary';
const motionRoles = new Set<string>(['motion-designer', 'ui-designer', 'flutter-designer', 'frontend-dev', 'mobile-dev', 'game-dev']);

test('built-in presets list motion vocabulary only for motion roles and never inline it', () => {
  const { presets, problems } = presetCatalog(temp);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), Object.keys(defaults.presets).filter(preset => preset !== 'base').sort());
  for (const role of motionRoles) assert.ok(Object.hasOwn(defaults.presets.base.roles, role), role);
  const catalog = roleSkillCatalog(temp);
  for (const [preset, roles] of Object.entries(presets)) {
    for (const [role, item] of Object.entries(roles)) {
      const key = `${preset}.${role}`;
      assert.equal(item.skills?.includes(name) ?? false, motionRoles.has(role), key);
      assert.ok(!item.core?.includes(name), key);
      assert.ok(!item.optionalSkills?.includes(name), key);
      if (!motionRoles.has(role)) continue;
      for (const mode of ['team', 'main'] as const) {
        const agent = roleAgent(preset, role, item, mode, undefined, catalog);
        assert.ok(agent.skills.includes(name), key);
        assert.ok(agent.skillPath?.includes(roleSkillsDir), key);
        assert.ok(!agent.systemPrompt.includes(`Core skill ${name}:`), key);
      }
    }
  }
  const local = loadSkills({ cwd: temp, agentDir: getAgentDir(), skillPaths: [roleSkillsDir], includeDefaults: false }).skills;
  const skill = local.find(skill => skill.name === name);
  assert.equal(skill?.filePath, join(roleSkillsDir, name, 'SKILL.md'));
  assert.equal(skill.disableModelInvocation, false);
});
