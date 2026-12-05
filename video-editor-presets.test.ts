import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-video-editor-'));
const project = join(temp, 'project');
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
mkdirSync(project);
const { modelsEntry, presetCatalog, roleAgent } = await import('./presets.ts');
const { routingGuide } = await import('./lifecycle.ts');
const { repoSkills, skillCatalog } = await import('./skills.ts');

function hostSkill(name: string) {
  const folder = join(temp, '.agents', 'skills', name);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'SKILL.md');
  writeFileSync(path, `---\nname: ${name}\ndescription: Test skill.\n---\nFixture content.\n`);
  return path;
}

test('all built-in presets resolve video-editor with its core and installed listed skills', () => {
  const base = defaults.presets.base.roles['video-editor'];
  assert.deepEqual(base.models, ['@deep']);
  assert.deepEqual(base.skills, ['shorts', 'fluent-korean']);
  const { presets, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), Object.keys(defaults.presets).filter(name => name !== 'base').sort());
  hostSkill('fluent-korean');
  const repo = repoSkills(project);
  for (const installed of [false, true]) {
    const shorts = installed ? hostSkill('shorts') : undefined;
    assert.equal(skillCatalog(project).find(s => s.name === 'shorts')?.filePath, shorts);
    for (const [preset, roles] of Object.entries(presets)) {
      const editor = roles['video-editor'];
      assert.ok(editor, preset);
      assert.deepEqual(editor.models, roles.animator.models, preset);
      assert.deepEqual(editor.models, roles['motion-designer'].models, preset);
      assert.deepEqual(editor.core, ['video-edit-process'], preset);
      assert.deepEqual(editor.skills, base.skills, preset);
      assert.ok(!editor.readOnly && !editor.mcp?.length, preset);
      for (const mode of ['team', 'main'] as const) {
        const agent = roleAgent(preset, 'video-editor', editor, mode, repo);
        assert.equal(agent.model, `team/${preset}.video-editor`);
        assert.deepEqual(agent.skills, installed ? base.skills : ['fluent-korean']);
        assert.match(agent.systemPrompt, /Core skill video-edit-process:[\s\S]*# Video editing process/);
        assert.ok(agent.tools.includes('bash') && agent.tools.includes('write'));
        assert.deepEqual(agent.subagentOnlyExtensions, mode === 'main' ? [modelsEntry] : []);
      }
    }
  }
});

test('lead and main mode route finished videos to video-editor only when present', () => {
  const { presets } = presetCatalog(project);
  for (const prefix of ['pi-team.mix-', 'pi-team.']) {
    const line = routingGuide(presets, 'mix', prefix).split('\n').find(line => line.startsWith(`- ${prefix}video-editor:`));
    assert.ok(line);
    assert.match(line, /camera and screen recordings and rendered assets into finished videos/);
    assert.match(line, /2D animation in OpenToonz to animator, UI motion to motion-designer and 3D rendering to modeler/);
    assert.ok(!routingGuide({ mix: { task: presets.mix.task } }, 'mix', prefix).includes(`${prefix}video-editor:`));
  }
});
