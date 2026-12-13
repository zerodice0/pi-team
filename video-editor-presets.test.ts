import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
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
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { modelsEntry, presetCatalog, roleAgent } = await import('./presets.ts');
const { routingGuide } = await import('./lifecycle.ts');
const { registerTeamSkills } = await import('./index.ts');
const { repoSkills, roleSkillCatalog, skillCatalog } = await import('./skills.ts');

function hostSkill(name: string, hidden = false) {
  const folder = join(temp, '.agents', 'skills', name);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'SKILL.md');
  writeFileSync(path, `---\nname: ${name}\ndescription: Test skill.${hidden ? '\ndisable-model-invocation: true' : ''}\n---\nFixture content.\n`);
  return path;
}

function defaultsTool(roles: ReturnType<typeof presetCatalog>['presets'][string], cwd: string) {
  let execute!: (_id: string, params: { role: string; query: string }) => Promise<{ content: { text: string }[] }>;
  const pi = { registerTool: (tool: { name: string; execute: typeof execute }) => {
    assert.equal(tool.name, 'team_skills');
    execute = tool.execute;
  } } as unknown as ExtensionAPI;
  registerTeamSkills(pi, roles, cwd);
  return async (role: string) => (await execute('skill-search', { role, query: 'no matching skills' })).content[0].text.split('\n')[0];
}

test('all built-in presets resolve video-editor with its core and model-invocable optional skill', async () => {
  const base = defaults.presets.base.roles['video-editor'];
  assert.deepEqual(base.models, ['@deep']);
  assert.deepEqual(base.skills, ['fluent-korean', 'video-brief', 'code-video-production']);
  assert.deepEqual(base.optionalSkills, ['shorts']);
  const { presets, problems } = presetCatalog(project);
  assert.deepEqual(problems, {});
  assert.deepEqual(Object.keys(presets).sort(), Object.keys(defaults.presets).filter(name => name !== 'base').sort());
  hostSkill('fluent-korean');
  const repo = repoSkills(project);
  const tool = defaultsTool(presets.mix, project);
  for (const state of ['missing', 'hidden', 'visible']) {
    const shorts = state === 'missing' ? undefined : hostSkill('shorts', state === 'hidden');
    const entry = skillCatalog(project).find(s => s.name === 'shorts');
    assert.equal(entry?.filePath, shorts);
    if (entry) assert.equal(entry.disableModelInvocation, state === 'hidden');
    const listed = ['fluent-korean', 'video-brief', 'code-video-production'];
    const expected = state === 'visible' ? [...listed, 'shorts'] : listed;
    assert.equal(await tool('video-editor'),
      `video-editor default skills: ${expected.join(', ')}; core skills already in its prompt (do not list them): video-edit-process`);
    for (const [preset, roles] of Object.entries(presets)) {
      const editor = roles['video-editor'];
      assert.ok(editor, preset);
      assert.deepEqual(editor.models, roles.animator.models, preset);
      assert.deepEqual(editor.models, roles['motion-designer'].models, preset);
      assert.deepEqual(editor.core, ['video-edit-process'], preset);
      assert.deepEqual(editor.skills, base.skills, preset);
      assert.deepEqual(editor.optionalSkills, base.optionalSkills, preset);
      assert.ok(!editor.readOnly && !editor.mcp?.length, preset);
      for (const mode of ['team', 'main'] as const) {
        const agent = roleAgent(preset, 'video-editor', editor, mode, repo);
        assert.equal(agent.model, `team/${preset}.video-editor`);
        assert.deepEqual(agent.skills, expected);
        assert.match(agent.systemPrompt, /Core skill video-edit-process:[\s\S]*# Video editing process/);
        assert.match(agent.systemPrompt, /## 8\. Check the final files before delivery\n[^#]+In newly written titles and descriptions only[^#]+Never use this check to rewrite transcripts, quotes, dialogue, captions, or timing\./);
        assert.ok(agent.tools.includes('bash') && agent.tools.includes('write'));
        assert.deepEqual(agent.memberExtensions, mode === 'main' ? [modelsEntry] : []);
      }
    }
  }
});

test('custom presets validate optional skills and preserve missing required names for preflight', async () => {
  const cwd = join(temp, 'custom');
  const settings = join(cwd, '.pi', 'teams');
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, 'presets.json'), JSON.stringify({ version: 2, presets: {
    custom: { extends: 'mix', roles: { task: {
      skills: ['required-missing'],
      optionalSkills: ['extra-visible', 'extra-hidden', 'extra-missing', 'required-missing'],
    } } },
    'invalid-list': { extends: 'mix', roles: { task: { optionalSkills: 'extra-visible' } } },
    'invalid-name': { extends: 'mix', roles: { task: { optionalSkills: ['contains a space'] } } },
    'invalid-entry': { extends: 'mix', roles: { task: { optionalSkills: [7] } } },
  } }));
  hostSkill('extra-visible');
  hostSkill('extra-hidden', true);
  const { presets, problems } = presetCatalog(cwd);
  for (const invalid of ['invalid-list', 'invalid-name', 'invalid-entry']) {
    assert.equal(presets[invalid], undefined);
    assert.equal(problems[invalid], `Invalid role: ${invalid}.task`);
  }
  assert.ok(!skillCatalog(cwd).some(s => s.name === 'required-missing'));
  const repo = repoSkills(cwd);
  const expected = ['required-missing', 'extra-visible'];
  for (const mode of ['team', 'main'] as const) {
    assert.deepEqual(roleAgent('custom', 'task', presets.custom.task, mode, repo).skills, expected);
  }
  assert.equal(await defaultsTool(presets.custom, cwd)('task'), `task default skills: ${expected.join(', ')}`);
});

test('a failed catalog scan is reused and falls back to required skill names', t => {
  const { presets } = presetCatalog(project);
  const editor = presets.mix['video-editor'];
  const repo = repoSkills(project);
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  t.after(() => { process.env.PI_CODING_AGENT_DIR = agentDir; });
  process.env.PI_CODING_AGENT_DIR = 'file:///%2Fagent';
  assert.throws(() => skillCatalog(project), { code: 'ERR_INVALID_FILE_URL_PATH' });
  const catalog = roleSkillCatalog(project);
  const agent = roleAgent('mix', 'video-editor', editor, 'main', repo, catalog);
  assert.deepEqual(agent.skills, ['fluent-korean', 'video-brief', 'code-video-production', 'video-edit-process']);
  const failedScan = catalog();
  assert.deepEqual(failedScan, []);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  assert.strictEqual(catalog(), failedScan);
  assert.ok(roleSkillCatalog(project)().some(s => s.name === 'video-edit-process'));
});

test('lead and main mode route finished videos to video-editor only when present', () => {
  const { presets } = presetCatalog(project);
  for (const prefix of ['pi-team.mix-', 'pi-team.']) {
    const line = routingGuide(presets, 'mix', prefix).split('\n').find(line => line.startsWith(`- ${prefix}video-editor:`));
    assert.ok(line);
    assert.match(line, /camera and screen recordings and rendered assets into finished videos/);
    assert.match(line, /2D animation in OpenToonz to animator, UI motion to motion-designer and 3D rendering to modeler/);
    assert.match(line, /have video-editor write VIDEO\.md first \(it alone edits it\).*shot IDs.*shots drawn with ffmpeg filters or scripts stay with video-editor/);
    assert.ok(!routingGuide({ mix: { task: presets.mix.task } }, 'mix', prefix).includes(`${prefix}video-editor:`));
  }
});
