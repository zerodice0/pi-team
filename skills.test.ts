import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import { roleAgent, type Role } from './presets.ts';
import { blenderSkillsDir, inside, leadSkillArgs, repoSkills, roleSkillsDir, skillCatalog } from './skills.ts';
import defaults from './presets.default.json' with { type: 'json' };

const item: Role = { ...defaults.presets.base.roles.modeler, models: [] };
const collisions = ['blender-animation', 'blender-geometry-nodes', 'blender-rendering'];

test('modeler gets the complete bundled set, with routing and delivery checks inlined', () => {
  const agent = roleAgent('mix', 'modeler', item, 'main');
  const bundled = readdirSync(blenderSkillsDir).filter(name => name !== 'blender-core');
  assert.equal(bundled.length, 27);
  assert.deepEqual([...agent.skills].sort(), [...bundled, 'reference-to-3d'].sort());
  assert.match(agent.systemPrompt, /Core skill blender-core:[\s\S]*\|[^\n]*blender-asset-qa/);
  assert.match(agent.systemPrompt, /Core skill model-delivery-checks:/);
  assert.ok(agent.systemPrompt.includes(`Use ${blenderSkillsDir} for <skills_dir>`));
  assert.deepEqual(agent.skillPath, [roleSkillsDir]);
  const local = loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: agent.skillPath, includeDefaults: false }).skills;
  for (const name of collisions) assert.equal(local.find(s => s.name === name)?.filePath, join(blenderSkillsDir, name, 'SKILL.md'));
});

test('member reports lead with the short summary and keep the detailed headings', () => {
  const scout = defaults.presets.base.roles.scout;
  const prompt = roleAgent('mix', 'scout', { ...scout, models: [] }).systemPrompt;
  assert.match(prompt, /Open with a Summary well under 1,500 characters: the short form of Result \(1–2 sentences\), Open issues, Changed files and Artifacts \(paths\)[^\n]*\n\nThen use Result; Checks.*Open issues; Changed files; Artifacts\. Add details or refer back to the Summary\./);
});

test('mobile and QA members get HAM and must confirm a granted claim before using a device', () => {
  for (const role of ['mobile-dev', 'qa-tester'] as const) {
    const agent = roleAgent('mix', role, { ...defaults.presets.base.roles[role], models: [] });
    assert.ok(agent.skills.includes('herdr-agent-messenger'));
    assert.match(agent.systemPrompt, /Do not use a device until the HAM device claim command exits 0 and reports that the claim was granted\. When done, run `device release <kind> <device>` for that claim; never use a bare release\./);
  }
});

test('repo skills override bundled skills for both listed and core skills, without giving a lead the bundle', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = (parent: string, name: string) => {
    const dir = join(root, parent, name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'SKILL.md');
    writeFileSync(path, `---\nname: ${name}\ndescription: Project-specific Blender workflow.\n---\nUse the project workflow for ${name}.\n`);
    return path;
  };
  const paths = [fixture('.omp/skills', collisions[0]), fixture('.agents/skills', collisions[1]), fixture('.pi/skills', collisions[2])];
  fixture('.agents/skills', 'blender-core');
  const agent = roleAgent('mix', 'modeler', item, 'team', repoSkills(root));
  assert.ok(agent.skillPath);
  const local = loadSkills({ cwd: root, agentDir: getAgentDir(), skillPaths: agent.skillPath, includeDefaults: false }).skills;
  for (const [i, name] of collisions.entries()) {
    assert.equal(local.find(s => s.name === name)?.filePath, paths[i]);
    assert.equal(skillCatalog(root).find(s => s.name === name)?.filePath, paths[i]);
  }
  assert.match(agent.systemPrompt, /Core skill blender-core:[\s\S]*Use the project workflow for blender-core\./);
  assert.ok(leadSkillArgs(undefined, root).every(arg => !inside(roleSkillsDir, arg) && arg !== roleSkillsDir));
  assert.ok(leadSkillArgs(collisions, root).includes(join(root, '.omp/skills', collisions[0])));
  assert.ok(leadSkillArgs(['blender-asset-qa'], root).every(arg => !inside(roleSkillsDir, arg) && arg !== roleSkillsDir));
});
