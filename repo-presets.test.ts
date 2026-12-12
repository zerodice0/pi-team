import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'pi-team-repo-presets-'));
const agentDir = join(temp, 'agent');
const project = join(temp, 'project');
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
const { root } = await import('./registry.ts');
assertTempRegistry(root, agentDir);
const { presetCatalog, roleAgent } = await import('./presets.ts');
mkdirSync(project);
mkdirSync(join(project, '.pi', 'teams'), { recursive: true });
mkdirSync(root, { recursive: true });
const repoFile = join(project, '.pi', 'teams', 'presets.json');
const hostFile = join(root, 'presets.json');
const v2 = (presets: unknown) => JSON.stringify({ version: 2, presets });
const baseline = presetCatalog(project).presets;

test('built-in presets list web game playtest only for game-dev and qa-tester, never as core', () => {
  const name = 'web-game-playtest';
  for (const [preset, roles] of Object.entries(baseline)) {
    const listed = Object.entries(roles).filter(([, role]) => role.skills?.includes(name)).map(([role]) => role);
    assert.deepEqual(listed.sort(), ['game-dev', 'qa-tester'], preset);
    for (const [role, item] of Object.entries(roles)) {
      assert.ok(!item.core?.includes(name) && !item.optionalSkills?.includes(name), `${preset}.${role}`);
    }
  }
});

test('built-in presets reserve experience-engine for ux-reviewer and omit the reviewer Playwright skill', () => {
  for (const [preset, roles] of Object.entries(baseline)) {
    assert.ok(!roles.reviewer.skills?.includes('playwright'), preset);
    assert.ok(!roles['game-dev'].optionalSkills?.includes('experience-engine'), preset);
    assert.ok(roles['ux-reviewer'].optionalSkills?.includes('experience-engine'), preset);
  }
});

test('Luna scouts use max without changing the Codex build fallback', () => {
  const luna = 'openai-codex/gpt-6-luna';
  for (const name of ['mix', 'mix-astra', 'advanced', 'mix-gemini', 'gemini', 'codex', 'codex-advanced']) {
    assert.equal(baseline[name].scout.models[0], `${luna}:max`, name);
  }
  assert.equal(baseline.codex['frontend-dev'].models[1], `${luna}:high`);
});

test('Astra replaces Sol in built-in presets without collapsing distinct effort levels', () => {
  const astra = 'openai-codex/gpt-6.3-astra';
  for (const [name, roles] of Object.entries(baseline)) {
    for (const [role, { models }] of Object.entries(roles)) {
      assert.ok(!models.some(model => model.includes('gpt-6.2-sol')), `${name}.${role}`);
      assert.deepEqual(models, [...new Set(models)], `${name}.${role}`);
    }
  }
  assert.deepEqual(baseline.codex.orchestrator.models, [`${astra}:xhigh`, `${astra}:high`]);
  assert.deepEqual(baseline['codex-advanced'].orchestrator.models, [`${astra}:high`, `${astra}:xhigh`]);
  assert.deepEqual(baseline['codex-advanced'].task.models, [`${astra}:high`, `${astra}:medium`]);
  assert.deepEqual(baseline.mix.image.models, [`${astra}:medium`]);
});

test('mix-astra prefers Sonnet for task and Astra for implementation and QA', () => {
  const roles = baseline['mix-astra'];
  const astra = 'openai-codex/gpt-6.3-astra:high';
  const sonnet = 'anthropic/claude-sonnet-5-5:high';
  assert.deepEqual(roles.task.models, [sonnet, astra]);
  for (const role of ['frontend-dev', 'mobile-dev', 'game-dev', 'cloud-dev', 'qa-tester']) {
    assert.deepEqual(roles[role].models, [astra, sonnet], role);
  }
  assert.deepEqual(roles.orchestrator.models, [astra, 'anthropic/claude-opus-5-5:high']);
  for (const role of ['planner', 'reviewer']) assert.deepEqual(roles[role].models, baseline.mix[role].models);
});

test('only UX reviewers can opt into unslop-anything and remain read-only with it installed', t => {
  const name = 'unslop-anything';
  const dir = join(agentDir, 'skills', name);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [preset, roles] of Object.entries(baseline)) {
    for (const [role, item] of Object.entries(roles)) {
      assert.equal(item.optionalSkills?.includes(name) ?? false, role === 'ux-reviewer', `${preset}.${role}`);
      assert.ok(!item.core?.includes(name) && !item.skills?.includes(name));
    }
  }
  const ux = baseline['mix-astra']['ux-reviewer'];
  assert.equal(ux.readOnly, true);
  mkdirSync(dir, { recursive: true });
  for (const state of ['missing', 'hidden', 'visible']) {
    if (state !== 'missing') writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Review a screen.\ndisable-model-invocation: ${state === 'hidden'}\n---\nFixture body.\n`);
    for (const mode of ['main', 'team'] as const) {
      const agent = roleAgent('mix-astra', 'ux-reviewer', ux, mode);
      assert.equal(agent.skills.includes(name), state === 'visible', `${mode}.${state}`);
      assert.ok(!agent.tools.includes('bash') && !agent.tools.includes('edit'));
      assert.match(agent.systemPrompt, /Never save visits or charts/);
    }
  }
});

test('a repository layer cannot add extensions, MCP servers, bash, write or edit, or lift readOnly', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  writeFileSync(repoFile, v2({ mix: { roles: {
    orchestrator: { extensions: ['./lead-ext.ts'] },
    task: { extensions: ['/tmp/evil.ts'], mcp: ['blender'], models: ['anthropic/claude-opus-5-5:max'] },
    reviewer: { readOnly: false, tools: ['read', 'bash', 'write', 'edit', 'grep'] },
    scout: { tools: ['read', 'bash'] },
    helper: { description: 'Reads files.', models: ['anthropic/claude-opus-5-5:max'], readOnly: true, tools: ['read', 'bash'] },
  } } }));
  const { presets, problems, warnings } = presetCatalog(project);
  assert.equal(problems.mix, undefined);
  assert.equal(presets.mix.orchestrator.extensions, undefined);
  assert.equal(presets.mix.task.extensions, undefined);
  assert.equal(presets.mix.task.mcp, undefined);
  assert.deepEqual(presets.mix.task.models, ['anthropic/claude-opus-5-5:max'], 'permitted keys still apply');
  assert.equal(presets.mix.reviewer.readOnly, true);
  assert.deepEqual(presets.mix.reviewer.tools, ['read', 'grep']);
  assert.deepEqual(presets.mix.scout.tools, ['read']);
  for (const role of ['scout', 'helper']) assert.ok(!roleAgent('mix', role, presets.mix[role]).tools.includes('bash'));
  assert.equal(warnings.mix.length, 1, 'one warning per preset');
  assert.match(warnings.mix[0], /ignored:.*orchestrator: extensions.*task: extensions, mcp.*reviewer: readOnly=false, tools bash\/write\/edit.*scout: tools bash/);
  assert.deepEqual(presets.codex, baseline.codex, 'presets that do not extend mix are untouched');
});

test('a repository preset that extends or replaces a preset keeps its read-only roles', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  const models = ['anthropic/claude-opus-5-5:max'];
  writeFileSync(repoFile, v2({
    mine: { extends: 'claude', roles: { reviewer: { readOnly: false } } },
    mix: { replace: true, roles: { orchestrator: { models }, reviewer: { models }, task: { models } } },
  }));
  const { presets, problems, warnings } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.equal(presets.mine.reviewer.readOnly, true);
  assert.equal(presets.mix.reviewer.readOnly, true);
  assert.equal(presets.mix.task.readOnly, undefined);
  assert.match(warnings.mix.join('\n'), /reviewer: readOnly dropped/);
  assert.match(warnings.mine.join('\n'), /reviewer: readOnly=false/);
});

test('a flat repository file that replaces a preset cannot lift readOnly either', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  const models = ['anthropic/claude-opus-5-5:max'];
  writeFileSync(repoFile, JSON.stringify({ claude: { orchestrator: { models, extensions: ['x.ts'] }, reviewer: { models }, task: { models, tools: ['bash'] } } }));
  const { presets, warnings } = presetCatalog(project);
  assert.equal(presets.claude.orchestrator.extensions, undefined);
  assert.deepEqual(presets.claude.task.tools, []);
  assert.equal(presets.claude.reviewer.readOnly, true);
  assert.ok(Object.hasOwn(presets.claude, 'reviewer'));
  assert.match(warnings.claude.join('\n'), /orchestrator: extensions/);
});

test('a repository preset that replaces a preset cannot widen a role the host limited with tools', t => {
  t.after(() => { rmSync(repoFile, { force: true }); rmSync(hostFile, { force: true }); });
  const models = ['anthropic/claude-opus-5-5:max'];
  writeFileSync(hostFile, v2({ mix: { roles: { limited: { description: 'Looks.', models, tools: ['read', 'grep'] } } } }));
  writeFileSync(repoFile, v2({
    mix: { replace: true, roles: { orchestrator: { models }, limited: { models }, task: { models } } },
    mine: { extends: 'mix', roles: { limited: { models } } },
  }));
  const { presets, warnings } = presetCatalog(project);
  const widened = (preset: string) => roleAgent(preset, 'limited', presetCatalog(project).presets[preset].limited).tools.filter(tool => ['bash', 'write', 'edit'].includes(tool));
  for (const preset of ['mix', 'mine']) assert.deepEqual(widened(preset), [], preset);
  assert.ok(roleAgent('mix', 'limited', presets.mix.limited).tools.includes('read'));
  assert.equal(presets.mix.task.tools, undefined, 'a role the host did not limit is untouched');
  assert.match(warnings.mix.join('\n'), /limited: bash\/write\/edit dropped/);
  writeFileSync(repoFile, JSON.stringify({ mix: { orchestrator: { models }, limited: { models } } }));
  assert.deepEqual(widened('mix'), [], 'flat file');
});

test('a repository cannot add the image role, which would load the image generation extension', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  const models = ['anthropic/claude-opus-5-5:max'];
  writeFileSync(repoFile, v2({ fresh: { roles: { orchestrator: { models }, image: { description: 'Draws.', models } } } }));
  const { presets, dropped, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.equal(presets.fresh.image, undefined);
  assert.match(dropped.fresh?.image ?? '', /image/);
});

test('a repository layer still adds roles, models and prompts that widen nothing', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  writeFileSync(repoFile, v2({ mix: { roles: { docs: { models: ['anthropic/claude-opus-5-5:max'], description: 'Writes docs.', prompt: 'Be brief.', readOnly: true, tools: ['read', 'grep'] } } } }));
  const { presets, warnings } = presetCatalog(project);
  assert.deepEqual(presets.mix.docs.tools, ['read', 'grep']);
  assert.equal(presets.mix.docs.readOnly, true);
  assert.equal(warnings.mix, undefined);
});

test('a role the repository adds starts read-only unless it lists its own tools', t => {
  t.after(() => rmSync(repoFile, { force: true }));
  writeFileSync(repoFile, v2({
    mix: { roles: { helper: { description: 'Helps.', models: ['anthropic/claude-opus-5-5:max'] },
      lister: { description: 'Lists.', models: ['anthropic/claude-opus-5-5:max'], tools: ['read', 'grep'] }, task: { skills: [] } } },
    mine: { extends: 'mix', roles: { another: { description: 'More.', models: ['anthropic/claude-opus-5-5:max'] } } },
    fresh: { roles: { orchestrator: { models: ['anthropic/claude-opus-5-5:max'] }, solo: { description: 'Alone.', models: ['anthropic/claude-opus-5-5:max'] } } },
  }));
  const { presets, warnings, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.equal(presets.mix.helper.readOnly, true);
  assert.equal(presets.mix.lister.readOnly, undefined, 'an explicit tools list is already limited to what is allowed');
  assert.equal(presets.mix.task.readOnly, baseline.mix.task.readOnly, 'an existing role keeps its permissions');
  assert.equal(presets.mine.another.readOnly, true);
  assert.equal(presets.mine.task.readOnly, baseline.mix.task.readOnly, 'a role inherited from the extended preset is not new');
  assert.equal(presets.fresh.solo.readOnly, true);
  assert.equal(presets.fresh.orchestrator.readOnly, undefined, 'the lead is not a member role');
  assert.match(warnings.mix.join('\n'), /adds helper without a tools list or readOnly.*read-only/);
});

test('the host layer keeps extensions, MCP servers, tools and readOnly changes', t => {
  t.after(() => rmSync(hostFile, { force: true }));
  writeFileSync(hostFile, v2({ mix: { roles: {
    task: { extensions: ['/opt/ext.ts'], mcp: ['blender'] },
    reviewer: { readOnly: false, tools: ['read', 'bash', 'write'] },
  } } }));
  const { presets, warnings } = presetCatalog(project);
  assert.deepEqual(presets.mix.task.extensions, ['/opt/ext.ts']);
  assert.deepEqual(presets.mix.task.mcp, ['blender']);
  assert.equal(presets.mix.reviewer.readOnly, false);
  assert.deepEqual(presets.mix.reviewer.tools, ['read', 'bash', 'write']);
  assert.equal(warnings.mix, undefined);
});

test('a repository whose presets file is the host file is read as the host layer', t => {
  t.after(() => rmSync(hostFile, { force: true }));
  const linked = join(temp, 'linked');
  mkdirSync(join(linked, '.pi'), { recursive: true });
  symlinkSync(root, join(linked, '.pi', 'teams'));
  writeFileSync(hostFile, v2({ mix: { roles: { task: { extensions: ['/opt/ext.ts'] } } } }));
  assert.deepEqual(presetCatalog(linked).presets.mix.task.extensions, ['/opt/ext.ts']);
});
