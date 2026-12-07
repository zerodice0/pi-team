import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-game-dev-presets-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { presetCatalog, roleAgent } = await import('./presets.ts');
const { roleSkillsDir } = await import('./skills.ts');
for (const [name, listedRoles] of [
  ['game-randomness', ['game-dev']],
  ['game-hud-feedback', ['game-dev']],
  ['pixel-art-procedure', ['game-dev', 'animator', 'image']],
] as const) {
  const allowed = new Set<string>(listedRoles);
  test(`built-in presets list ${name} only for ${listedRoles.join(', ')} and never inline it`, () => {
    const { presets, problems } = presetCatalog(temp);
    assert.deepEqual(problems, {});
    const concrete = Object.entries(defaults.presets).filter(([, def]) => !('abstract' in def && def.abstract));
    assert.deepEqual(Object.keys(presets).sort(), concrete.map(([preset]) => preset).sort());
    for (const [preset, roles] of Object.entries(presets)) {
      for (const role of listedRoles) {
        const removed = role === 'image' && (preset === 'claude' || preset === 'claude-advanced');
        assert.equal(Object.hasOwn(roles, role), !removed, `${preset}.${role}`);
      }
      for (const [role, item] of Object.entries(roles)) {
        const key = `${preset}.${role}`;
        assert.equal(item.skills?.filter(skill => skill === name).length ?? 0, allowed.has(role) ? 1 : 0, key);
        assert.ok(!item.core?.includes(name), key);
        assert.ok(!item.optionalSkills?.includes(name), key);
        if (!allowed.has(role)) continue;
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
}
