import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import { blenderTools, toolName } from './blender-mcp/extension.ts';
import { routingGuide } from './lifecycle.ts';
import { presetCatalog, reportFilesRequired, roleAgent, type Role } from './presets.ts';
import { blenderSkillsDir, coreSkills, inside, leadSkillArgs, repoSkills, roleSkillsDir, skillCatalog } from './skills.ts';
import defaults from './presets.default.json' with { type: 'json' };

const item: Role = { ...defaults.presets.base.roles.modeler, models: [] };
const collisions = ['blender-animation', 'blender-geometry-nodes', 'blender-rendering'];

test('modeler gets the complete bundled set plus the Forma parts path, with routing and delivery checks inlined', () => {
  const agent = roleAgent('mix', 'modeler', item, 'main');
  const bundled = readdirSync(blenderSkillsDir).filter(name => name !== 'blender-core');
  assert.equal(bundled.length, 27);
  assert.deepEqual([...agent.skills].sort(), [...bundled, 'forma-hard-surface', 'reference-to-3d'].sort());
  assert.match(agent.systemPrompt, /Core skill blender-core:[\s\S]*\|[^\n]*blender-asset-qa/);
  assert.match(agent.systemPrompt, /Core skill model-delivery-checks:/);
  assert.ok(agent.systemPrompt.includes(`Use ${blenderSkillsDir} for <skills_dir>`));
  assert.deepEqual(agent.skillPath, [roleSkillsDir]);
  const local = loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: agent.skillPath, includeDefaults: false }).skills;
  for (const name of collisions) assert.equal(local.find(s => s.name === name)?.filePath, join(blenderSkillsDir, name, 'SKILL.md'));
  assert.equal(local.find(s => s.name === 'forma-hard-surface')?.filePath, join(roleSkillsDir, 'forma-hard-surface', 'SKILL.md'));
});

const baseRoles = defaults.presets.base.roles;
const specialists = [
  ['character-modeler', 'character-modeling-process'],
  ['mech-modeler', 'mech-modeling-process'],
] as const;

for (const [role, processSkill] of specialists) {
  test(`${role} gets its own inlined procedure, listed skills, and member-only Blender`, () => {
    const spec = baseRoles[role];
    const blenderEntry = fileURLToPath(new URL('./blender-mcp/extension.ts', import.meta.url));
    assert.deepEqual(spec.models, baseRoles.modeler.models);
    assert.deepEqual(spec.mcp, ['blender']);
    assert.deepEqual(spec.core, ['blender-core', 'model-delivery-checks', processSkill]);
    const hostPointer = baseRoles.modeler.prompt.split('\n').find(line => line.startsWith('Further host skills'));
    assert.ok(hostPointer);
    const expectedProcedure = readFileSync(join(roleSkillsDir, processSkill, 'SKILL.md'), 'utf8')
      .replace(/^---\n[\s\S]*?\n---\n/, '').trim();
    for (const mode of ['team', 'main'] as const) {
      const agent = roleAgent('mix', role, spec, mode);
      const general = roleAgent('mix', 'modeler', baseRoles.modeler, mode);
      assert.equal(agent.model, `team/mix.${role}`);
      assert.deepEqual(agent.tools, general.tools);
      assert.ok(blenderTools.every(tool => agent.tools.includes(toolName(tool))));
      assert.deepEqual(agent.subagentOnlyExtensions, general.subagentOnlyExtensions);
      assert.ok(agent.subagentOnlyExtensions.includes(blenderEntry));
      assert.deepEqual(agent.extensions, []);
      assert.match(agent.systemPrompt, /You have your own headless Blender/);
      assert.ok(agent.systemPrompt.includes(`Use ${blenderSkillsDir} for <skills_dir>`));
      for (const name of spec.core) assert.ok(agent.systemPrompt.includes(`Core skill ${name}:`), name);
      assert.ok(agent.systemPrompt.includes(expectedProcedure));
      assert.ok(agent.systemPrompt.includes(hostPointer));
      assert.deepEqual(agent.skills, spec.skills);
      assert.deepEqual(agent.skillPath, [roleSkillsDir]);
    }
    const local = loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: [roleSkillsDir], includeDefaults: false }).skills;
    for (const name of spec.skills) {
      // The host installs reference reconstruction and supplemental rigging skills separately.
      if (name === 'blender-animation-rigging') continue;
      const expectedDir = name === 'forma-hard-surface' ? roleSkillsDir : name.startsWith('blender-') ? blenderSkillsDir : undefined;
      if (expectedDir) assert.equal(local.find(skill => skill.name === name)?.filePath, join(expectedDir, name, 'SKILL.md'), name);
    }
    for (const name of [
      'reference-to-3d', 'forma-hard-surface', 'blender-character-rigging', 'multiview-constraint-solver',
      'animation-quality-gate', 'closed-surface-uv-coverage', 'blender-scene-setup', 'blender-game-optimization',
      'blender-workflow-recipes', 'blender-lighting-lookdev',
    ]) assert.ok(spec.skills.includes(name), name);
    if (role === 'character-modeler') assert.ok(spec.skills.includes('landmark-fit-repair'));
  });
}

test('3D role descriptions and lead/main guidance route character-like mecha by the main risk', () => {
  assert.match(baseRoles['character-modeler'].description, /character-like mecha when likeness is the main risk/);
  assert.match(baseRoles['mech-modeler'].description, /character-like mecha when fit, clearance, and motion are the main risks/);
  assert.match(baseRoles.modeler.description, /props, environments, scenes.*edits to existing assets/);
  const presets = { mix: baseRoles };
  for (const prefix of ['pi-team.mix-', 'pi-team.']) {
    const guide = routingGuide(presets, 'mix', prefix);
    assert.ok(guide.includes(`${prefix}character-modeler:`) && guide.includes('reads as the intended character'));
    assert.ok(guide.includes(`${prefix}mech-modeler:`) && guide.includes('whether the parts fit and move'));
    assert.ok(guide.includes(`${prefix}modeler:`) && guide.includes('props, environments, scenes'));
  }
  assert.doesNotMatch(routingGuide({ mix: { modeler: baseRoles.modeler } }, 'mix'), /(?:character|mech)-modeler/);
});

test('member report instructions follow their actual tool capabilities', () => {
  const base = defaults.presets.base.roles;
  for (const role of ['scout', 'reviewer', 'vision', 'ux-reviewer', 'security-reviewer', 'art-reviewer'] as const) {
    const item = { ...base[role], models: [] };
    assert.equal(reportFilesRequired(role, item), false);
    const prompt = roleAgent('mix', role, item).systemPrompt;
    assert.match(prompt, /Open with a Summary[^\n]+Result \(1–2 sentences\) and Open issues/);
    assert.match(prompt, /Then use Result; Checks[^\n]+Open issues\. Add details/);
    assert.doesNotMatch(prompt, /Changed files|Artifacts/);
  }
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'grep'] }), false);
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'bash'], readOnly: true }), false);
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'bash'] }), true);
  assert.match(roleAgent('mix', 'task', { ...base.task, models: [] }).systemPrompt,
    /Open with a Summary[^\n]+Changed files and Artifacts \(paths\)[^\n]*\n\nThen use Result; Checks.*Open issues; Changed files; Artifacts\. Add details/);
});

test('default Flutter roles keep their skills and describe the design-to-implementation handoff', () => {
  const { 'mobile-dev': dev, 'flutter-designer': designer } = defaults.presets.base.roles;
  assert.match(dev.description, /Implements approved.*visual proposals and mockups to flutter-designer/);
  assert.match(designer.description, /visuals and mockups.*implementation and device runs to mobile-dev/);
  assert.deepEqual(dev.skills, ['flutter-frontend-design', 'flutter-docs-latest', 'kotlin-docs-latest', 'swift-docs-latest', 'android-cli', 'herdr-agent-messenger']);
  assert.deepEqual(designer.skills, ['flutter-frontend-design', 'ui-ux-pro-max', 'design-system']);
});

test('higher preset layers only replace descriptions that they explicitly override', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-preset-description-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // The project layer uses the same v2 merge as the host layer.
  mkdirSync(join(cwd, '.pi', 'teams'), { recursive: true });
  writeFileSync(join(cwd, '.pi', 'teams', 'presets.json'), JSON.stringify({ version: 2, presets: {
    mix: { roles: { 'mobile-dev': { description: 'Local mobile description' }, 'flutter-designer': { max: 2 } } },
  } }));
  const roles = presetCatalog(cwd).presets.mix;
  assert.equal(roles['mobile-dev'].description, 'Local mobile description');
  assert.match(roles['flutter-designer'].description ?? '', /implementation and device runs to mobile-dev/);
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

test('catalog resolves configured paths from their settings directories with project, role, then host precedence', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-settings-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, 'agent');
  const cwd = join(root, 'checkout');
  const project = join(cwd, '.pi');
  const skill = (dir: string, name: string) => {
    const folder = join(dir, name);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'SKILL.md');
    writeFileSync(file, `---\nname: ${name}\ndescription: Fixture skill.\n---\nUse the configured ${name} workflow.\n`);
    return file;
  };
  const host = join(agent, 'managed');
  const configured = join(project, 'project-managed');
  const hostFile = skill(host, 'configured-host');
  const projectFile = skill(configured, 'configured-project');
  const absoluteFile = skill(join(root, 'absolute'), 'configured-absolute');
  skill(host, 'configured-project');
  skill(host, 'blender-core');
  skill(join(cwd, 'project-managed'), 'wrong-base');
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ skills: ['managed', null] }));
  writeFileSync(join(project, 'settings.json'), JSON.stringify({ skills: ['project-managed', absoluteFile] }));
  const catalog = skillCatalog(cwd, true, agent);
  const pathFor = (name: string) => catalog.find(s => s.name === name)?.filePath;
  assert.equal(pathFor('configured-host'), hostFile);
  assert.equal(pathFor('configured-project'), projectFile);
  assert.equal(pathFor('configured-absolute'), absoluteFile);
  assert.equal(pathFor('blender-core'), join(blenderSkillsDir, 'blender-core', 'SKILL.md'));
  assert.equal(pathFor('wrong-base'), undefined);
  assert.match(coreSkills(['configured-project'], cwd).found[0]?.body ?? '', /configured configured-project workflow/);
  assert.equal(skillCatalog(undefined, true, agent).find(s => s.name === 'configured-host')?.filePath, hostFile);
  writeFileSync(join(project, 'settings.json'), '{broken');
  assert.equal(skillCatalog(cwd, true, agent).find(s => s.name === 'configured-host')?.filePath, hostFile);
});
