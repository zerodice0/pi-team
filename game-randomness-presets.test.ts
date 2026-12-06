import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-randomness-presets-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
const { presetCatalog, roleAgent } = await import('./presets.ts');
const { roleSkillsDir } = await import('./skills.ts');
const name = 'game-randomness';

test('built-in presets list game randomness only for game-dev and never inline it', () => {
  const { presets, problems } = presetCatalog(temp);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), Object.keys(defaults.presets).filter(preset => preset !== 'base').sort());
  for (const [preset, roles] of Object.entries(presets)) {
    assert.ok(roles['game-dev'], preset);
    for (const [role, item] of Object.entries(roles)) {
      const key = `${preset}.${role}`;
      assert.equal(item.skills?.includes(name) ?? false, role === 'game-dev', key);
      assert.ok(!item.core?.includes(name), key);
      assert.ok(!item.optionalSkills?.includes(name), key);
      if (role !== 'game-dev') continue;
      for (const mode of ['team', 'main'] as const) {
        const agent = roleAgent(preset, role, item, mode);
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
