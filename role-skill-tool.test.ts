import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager, type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions, type Skill } from '@earendil-works/pi-coding-agent';
import type { Role } from './presets.ts';
import { registerRoleSkills } from './role-skill-tool.ts';
import { skillCatalog } from './skills.ts';

const core = '핵심 workflow';
function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-role-skills-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function skill(name: string, body: string, hidden = false) {
    const dir = join(cwd, '.pi', 'skills', name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'SKILL.md');
    writeFileSync(path, `---\nname: ${name}\ndescription: About ${name}.${hidden ? '\ndisable-model-invocation: true' : ''}\n---\n${body}\n`);
    return path;
  }
  skill('test-core', core);
  const catalogPath = skill('test-catalog', 'Do not inline this body.');
  skill('test-base', 'Base skill.');
  skill('test-hidden', 'Hidden.', true);
  const base = skillCatalog(cwd).find(s => s.name === 'test-base')!;
  const roles: Record<string, Role> = {
    orchestrator: { models: [] },
    modeler: { models: [], core: ['test-core', 'test-core', 'test-missing'], skills: ['test-base', 'test-catalog', 'test-core', 'test-hidden'] },
    animator: { models: [], skills: ['test-catalog'] },
    empty: { models: [] },
  };
  return { cwd, catalogPath, base, roles, session: SessionManager.inMemory(cwd) };
}
function runtime(f: ReturnType<typeof fixture>, preset = 'test') {
  let execute!: (_id: string, input: { action: string; role?: string }) => Promise<{ content: { text: string }[] }>;
  const handlers = new Map<string, (event: { systemPromptOptions: NormalizedBuildSystemPromptOptions }) => unknown>();
  let displayed: string[] = [];
  const pi = {
    on: (event: string, handler: (event: { systemPromptOptions: NormalizedBuildSystemPromptOptions }) => unknown) => handlers.set(event, handler),
    registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; },
    appendEntry: (type: string, data: unknown) => f.session.appendCustomEntry(type, data),
  } as unknown as ExtensionAPI;
  const controller = registerRoleSkills(pi, f.cwd, () => ({ preset, roles: f.roles }), roles => { displayed = roles; }, true);
  const turn = (baseSkills: Skill[] = [f.base]) => {
    const options: NormalizedBuildSystemPromptOptions = { cwd: f.cwd, selectedTools: ['read'], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
      promptGuidelines: [], appendSystemPrompt: '', contextFiles: [], sections: { other: 'untouched' }, skills: [...baseSkills] };
    assert.equal(handlers.get('before_agent_start')!({ systemPromptOptions: options }), undefined);
    assert.equal(Object.hasOwn(options, 'forceSystemPrompt'), false);
    assert.equal(handlers.has('context'), false);
    assert.equal(options.sections.other, 'untouched');
    assert.deepEqual(options.selectedTools, ['read']);
    return options;
  };
  return { ...controller, displayed: () => displayed, turn,
    restore: () => controller.restore({ sessionManager: f.session } as unknown as ExtensionContext),
    tool: async (action: string, role?: string) => (await execute('call', { action, role })).content[0].text };
}

test('role skills load only core bodies and readable catalog entries and unload without touching history', async t => {
  const f = fixture(t);
  const s = runtime(f);
  assert.deepEqual(s.turn().skills, [f.base]);
  assert.equal(await s.tool('list'), 'No role skills loaded.');
  await assert.rejects(s.tool('load', 'orchestrator'), /Valid roles: modeler, animator, empty/);
  await assert.rejects(s.tool('unload', 'invalid'), /Valid roles: modeler, animator, empty/);
  assert.equal(await s.tool('load', 'empty'), 'empty has no configured skills.');
  assert.match(await s.tool('load', 'modeler'), new RegExp(`${Buffer.byteLength(core)} bytes.*1 catalog skill.*Role tools are not included`));
  assert.match(await s.tool('load', 'modeler'), /already loaded/);
  assert.deepEqual(s.displayed(), ['modeler']);
  const loaded = s.turn();
  assert.match(loaded.sections['pi-team-role-skills-modeler'], /핵심 workflow/);
  assert.doesNotMatch(loaded.sections['pi-team-role-skills-modeler'], /Do not inline|Hidden/);
  assert.deepEqual(loaded.skills.map(({ name, description, filePath }) => [name, description, filePath]), [
    [f.base.name, f.base.description, f.base.filePath], ['test-catalog', 'About test-catalog.', f.catalogPath],
  ]);
  assert.match(await s.tool('load', 'animator'), /0 bytes.*0 catalog skills/);
  assert.match(await s.tool('list'), /modeler: .*2 catalog skills\n- animator: .*1 catalog skill/);
  assert.match(await s.tool('unload', 'modeler'), /Skill text already read stays in context until the next compaction/);
  const oneLeft = s.turn();
  assert.deepEqual(oneLeft.sections, { other: 'untouched' });
  assert.deepEqual(oneLeft.skills.map(s => s.name), ['test-base', 'test-catalog']);
  assert.deepEqual(s.displayed(), ['animator']);
  assert.match(await s.tool('unload', 'animator'), /Unloaded/);
  assert.match(await s.tool('unload', 'animator'), /not loaded/);
  assert.deepEqual(s.turn().skills, [f.base]);
  assert.deepEqual(s.displayed(), []);
});

test('a new extension instance restores the session entry after compaction and respects unload and preset changes', async t => {
  const f = fixture(t);
  const first = runtime(f);
  await first.tool('load', 'modeler');
  const keep = f.session.appendMessage({ role: 'user', content: 'Keep this turn', timestamp: Date.now() });
  f.session.appendCompaction('Summary of prior turns', keep, 1024);

  const reloaded = runtime(f);
  reloaded.restore();
  assert.deepEqual(reloaded.displayed(), ['modeler']);
  assert.match(reloaded.turn().sections['pi-team-role-skills-modeler'], /핵심 workflow/);
  assert.ok(reloaded.turn().skills.some(skill => skill.filePath === f.catalogPath));
  const different = runtime(f, 'other');
  different.restore();
  assert.equal(await different.tool('list'), 'No role skills loaded.');

  await reloaded.tool('unload', 'modeler');
  const reopened = runtime(f);
  reopened.restore();
  assert.deepEqual(reopened.turn().sections, { other: 'untouched' });
  assert.equal(await reopened.tool('list'), 'No role skills loaded.');
});
