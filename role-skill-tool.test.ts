import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager, type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import type { Role } from './presets.ts';
import { RegistryLockBusy } from './registry.ts';
import { registerRoleSkills, roleSkillsTool } from './role-skill-tool.ts';
import { skillCatalog } from './skills.ts';

const core = '핵심 workflow';
const section = 'pi-team-role-skills-modeler';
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
  const corePath = skill('test-core', core);
  const catalogPath = skill('test-catalog', 'Do not inline this body.');
  skill('test-base', 'Base skill.');
  skill('test-hidden', 'Do not show this body.', true);
  const base = skillCatalog(cwd).find(s => s.name === 'test-base')!;
  const roles: Record<string, Role> = {
    orchestrator: { models: [] },
    modeler: { models: [], core: ['test-core', 'test-core', 'test-missing', 'test-hidden'], skills: ['test-base', 'test-catalog', 'test-core'] },
    animator: { models: [], skills: ['test-catalog'] },
    empty: { models: [] },
    hidden: { models: [], skills: ['test-hidden'] },
  };
  let nextId = 0;
  return { cwd, corePath, catalogPath, base, roles, session: SessionManager.inMemory(cwd), nextCallId: () => `call-${++nextId}` };
}
function runtime(f: ReturnType<typeof fixture>, preset = 'test') {
  let execute!: (_id: string, input: { action: string; role?: string }, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<{
    content: { type: 'text'; text: string }[]; details: { role?: string; loadId?: string };
  }>;
  const handlers = new Map<string, (event: { systemPromptOptions?: NormalizedBuildSystemPromptOptions }, ctx: ExtensionContext) => unknown>();
  const ctx = { sessionManager: f.session } as unknown as ExtensionContext;
  let displayed: string[] = [];
  let inScope = true;
  let busy = false;
  const pi = {
    on: (event: string, handler: NonNullable<ReturnType<typeof handlers.get>>) => handlers.set(event, handler),
    registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; },
    appendEntry: (type: string, data: unknown) => f.session.appendCustomEntry(type, data),
  } as unknown as ExtensionAPI;
  const controller = registerRoleSkills(pi, f.cwd, () => inScope ? { preset, roles: f.roles } : undefined, roles => {
    if (busy) throw new RegistryLockBusy('Test team record is locked.');
    displayed = roles;
  }, true);
  const turn = () => {
    const options: NormalizedBuildSystemPromptOptions = { cwd: f.cwd, selectedTools: ['read'], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
      promptGuidelines: [], appendSystemPrompt: '', contextFiles: [], sections: { other: 'untouched' }, skills: [f.base] };
    const catalog = options.skills;
    Object.freeze(catalog);
    assert.equal(handlers.get('before_agent_start')!({ systemPromptOptions: options }, ctx), undefined);
    assert.equal(Object.hasOwn(options, 'forceSystemPrompt'), false);
    assert.equal(handlers.has('context'), false);
    assert.equal(options.sections.other, 'untouched');
    assert.deepEqual(options.selectedTools, ['read']);
    assert.equal(options.skills, catalog);
    return options.sections;
  };
  return { ...controller, displayed: () => displayed, turn,
    restore: () => controller.restore(ctx),
    leaveScope: () => { inScope = false; },
    setBusy: (value: boolean) => { busy = value; },
    tree: (leaf: string) => { f.session.branch(leaf); handlers.get('session_tree')!({}, ctx); },
    tool: async (action: string, role?: string, toolCallId = f.nextCallId()) => {
      const { content, details } = await execute(toolCallId, { action, role }, undefined, undefined, ctx);
      f.session.appendMessage({ role: 'toolResult', toolCallId, toolName: roleSkillsTool, content, details, isError: false, timestamp: Date.now() });
      return content[0].text;
    },
  };
}
const user = (f: ReturnType<typeof fixture>, content: string) => f.session.appendMessage({ role: 'user', content, timestamp: Date.now() });

test('load returns the full reference immediately and counts the same skills as list', async t => {
  const f = fixture(t);
  const s = runtime(f);
  assert.deepEqual(s.turn(), { other: 'untouched' });
  assert.equal(await s.tool('list'), 'No role skills loaded.');
  await assert.rejects(s.tool('load', 'orchestrator'), /Valid roles: modeler, animator, empty, hidden/);
  await assert.rejects(s.tool('unload', 'invalid'), /Valid roles: modeler, animator, empty, hidden/);
  assert.equal(await s.tool('load', 'empty'), 'empty has no configured skills.');
  assert.match(await s.tool('load', 'hidden'), /no loadable skills.*Hidden from model invocation.*test-hidden/);
  const loaded = await s.tool('load', 'modeler');
  const size = `${Buffer.byteLength(core)} bytes of core skill text, 2 catalog skills`;
  assert.ok(loaded.includes(size));
  assert.match(loaded, /Core skill test-core.*\n\n핵심 workflow\n\nCatalog skills/);
  assert.ok(loaded.includes(`test-catalog: About test-catalog.\n  Path: ${f.catalogPath}`));
  assert.match(loaded, /Unavailable: test-missing\. Hidden from model invocation \(not loaded\): test-hidden\. Role tools are not included/);
  assert.doesNotMatch(loaded, /Do not inline|Do not show|next turn/);
  assert.match(await s.tool('load', 'modeler'), /already loaded/);
  assert.deepEqual(s.displayed(), ['modeler']);
  assert.match(await s.tool('load', 'animator'), /0 bytes.*1 catalog skill/);
  assert.equal(await s.tool('list'), `- modeler: ${size}\n- animator: 0 bytes of core skill text, 1 catalog skill`);
  assert.deepEqual(s.turn(), { other: 'untouched' });
});

test('role bundles show installed optional skills and still report unavailable required skills', async t => {
  const f = fixture(t);
  f.roles.animator.skills = ['test-catalog', 'test-missing'];
  f.roles.animator.optionalSkills = ['test-base', 'test-hidden', 'test-optional-missing'];
  const loaded = await runtime(f).tool('load', 'animator');
  assert.match(loaded, /2 catalog skills/);
  assert.match(loaded, /test-base: About test-base\./);
  assert.match(loaded, /Unavailable: test-missing\./);
  assert.doesNotMatch(loaded, /test-hidden|test-optional-missing/);
});

test('reload and compaction retain only one copy; unload removes the fallback and never edits history', async t => {
  const f = fixture(t);
  const first = runtime(f);
  const kept = user(f, 'Please load modeler');
  const loaded = await first.tool('load', 'modeler');
  const reloaded = runtime(f);
  reloaded.restore();
  assert.deepEqual(reloaded.displayed(), ['modeler']);
  assert.deepEqual(reloaded.turn(), { other: 'untouched' });
  f.session.appendCompaction('First summary (load result kept)', kept, 1024);
  assert.deepEqual(reloaded.turn(), { other: 'untouched' });
  const keepLater = user(f, 'Move on to the next task');
  f.session.appendCompaction('Second summary (load result dropped)', keepLater, 2048);
  assert.equal(reloaded.turn()[section], loaded);

  rmSync(f.corePath);
  const afterCompaction = runtime(f);
  afterCompaction.restore();
  assert.equal(afterCompaction.turn()[section], loaded);
  const different = runtime(f, 'other');
  different.restore();
  assert.equal(await different.tool('list'), 'No role skills loaded.');
  afterCompaction.leaveScope();
  assert.deepEqual(afterCompaction.turn(), { other: 'untouched' });

  const unload = await reloaded.tool('unload', 'modeler');
  assert.match(unload, /no longer in effect.*stays until the next compaction.*not be re-added/);
  assert.match(await reloaded.tool('unload', 'modeler'), /not loaded/);
  assert.deepEqual(reloaded.turn(), { other: 'untouched' });
  assert.ok(f.session.getBranch().some(e => e.type === 'message' && e.message.role === 'toolResult' &&
    e.message.content.some(c => c.type === 'text' && c.text === loaded)));
  const keepAfterUnload = user(f, 'Nothing to restore');
  f.session.appendCompaction('Third summary', keepAfterUnload, 3072);
  const reopened = runtime(f);
  reopened.restore();
  assert.deepEqual(reopened.turn(), { other: 'untouched' });
  assert.equal(await reopened.tool('list'), 'No role skills loaded.');
});

test('load replays a reference lost to mid-run compaction but not one already in a section', async t => {
  const f = fixture(t);
  const s = runtime(f);
  assert.equal(s.turn()[section], undefined);
  const loaded = await s.tool('load', 'modeler', 'first-load');
  const keep = user(f, 'Continue the run');
  f.session.appendCompaction('Compacted during the run', keep, 1024);
  assert.equal(await s.tool('load', 'modeler', 'replayed-load'), loaded);
  assert.match(await s.tool('load', 'modeler'), /already loaded/);
  const results = f.session.getBranch().flatMap(e => e.type === 'message' && e.message.role === 'toolResult' ? [e.message] : []);
  assert.equal(results[0].toolCallId, 'first-load');
  assert.equal(results[1].toolCallId, 'replayed-load');
  assert.notDeepEqual(results[0].details, results[1].details);
  rmSync(f.corePath);
  const reopened = runtime(f);
  reopened.restore();
  assert.equal(reopened.turn()[section], undefined);
  const keepLater = user(f, 'Continue after replay');
  f.session.appendCompaction('Replay is now compacted', keepLater, 2048);
  assert.equal(reopened.turn()[section], loaded);
  assert.match(await reopened.tool('load', 'modeler'), /already loaded/);
});

test('reused provider call IDs cannot replace a marked load on restore or suppress its replay', async t => {
  const f = fixture(t);
  const s = runtime(f);
  const loaded = await s.tool('load', 'modeler', 'call_0');
  const keep = user(f, 'Do something else');
  assert.match(await s.tool('list', undefined, 'call_0'), /^- modeler:/);
  assert.match(await s.tool('unload', 'animator', 'call_0'), /not loaded/);
  assert.equal(s.turn()[section], undefined);
  assert.match(await s.tool('load', 'modeler', 'call_0'), /already loaded/);
  rmSync(f.corePath);
  const reopened = runtime(f);
  reopened.restore();
  assert.equal(reopened.turn()[section], undefined);
  f.session.appendCompaction('The later results reuse the same ID', keep, 1024);
  assert.equal(await reopened.tool('load', 'modeler', 'call_0'), loaded);
  assert.equal(reopened.turn()[section], undefined);
});

test('tree navigation reads the chosen branch and uses the section only if its result is gone', async t => {
  const f = fixture(t);
  const s = runtime(f);
  const beforeLoad = user(f, 'Before load');
  const loaded = await s.tool('load', 'modeler');
  const afterLoad = f.session.getLeafId()!;
  const keep = user(f, 'After load with compaction');
  const compacted = f.session.appendCompaction('Summary', keep, 1024);
  await s.tool('unload', 'modeler');
  s.tree(beforeLoad);
  assert.deepEqual(s.displayed(), []);
  s.tree(afterLoad);
  assert.deepEqual(s.displayed(), ['modeler']);
  assert.deepEqual(s.turn(), { other: 'untouched' });
  s.tree(compacted);
  assert.deepEqual(s.displayed(), ['modeler']);
  assert.equal(s.turn()[section], loaded);
});

test('a busy team record does not block load, restore or unload', async t => {
  const f = fixture(t);
  const s = runtime(f);
  s.setBusy(true);
  assert.match(await s.tool('load', 'modeler'), /Loaded modeler/);
  assert.deepEqual(s.displayed(), []);
  assert.match(await s.tool('list'), /modeler/);
  const reopened = runtime(f);
  reopened.setBusy(true);
  reopened.restore();
  assert.match(await reopened.tool('list'), /modeler/);
  assert.match(await reopened.tool('unload', 'modeler'), /Unloaded modeler/);
  reopened.setBusy(false);
  reopened.restore();
  assert.deepEqual(reopened.displayed(), []);
  assert.equal(await reopened.tool('list'), 'No role skills loaded.');
});

test('unmarked snapshots reuse a matching load heading, not later calls with the same ID', async t => {
  const f = fixture(t);
  const reference = `Loaded modeler skills: ${Buffer.byteLength(core)} bytes of core skill text, 2 catalog skills.\n\nLegacy core text.`;
  f.session.appendCustomEntry('pi-team-role-skills', { preset: 'test', roles: [{ role: 'modeler', callId: 'call_0', bytes: Buffer.byteLength(core), count: 2 }] });
  f.session.appendMessage({ role: 'toolResult', toolCallId: 'call_0', toolName: roleSkillsTool,
    content: [{ type: 'text', text: reference }], details: {}, isError: false, timestamp: Date.now() });
  const keep = user(f, 'Keep this part');
  const s = runtime(f);
  s.restore();
  await s.tool('list', undefined, 'call_0');
  s.restore();
  assert.equal(s.turn()[section], undefined);
  f.session.appendCompaction('Legacy load result compacted', keep, 1024);
  assert.equal(s.turn()[section], reference);
});

test('old role-name-only snapshots remain loaded without a tool result to reuse', t => {
  const f = fixture(t);
  f.session.appendCustomEntry('pi-team-role-skills', { preset: 'test', roles: ['modeler'] });
  const s = runtime(f);
  s.restore();
  assert.deepEqual(s.displayed(), ['modeler']);
  assert.match(s.turn()[section], /핵심 workflow/);
});
