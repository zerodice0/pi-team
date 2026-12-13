import './test-isolation.ts';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { editHostPresets, presetChanges, readHostPresetFile, saveHostPresetFile, validateHostPresetEdit } from './preset-editor.ts';
import { hostPresetLayout, hostPresetsPath, presetCatalog, readPresets } from './presets.ts';
import { hostPreset, mainConfigPath, mkdir, readJson, remove, teamDir, writeJson } from './registry.ts';
import { readOverrides } from './overrides.ts';
import { agySupport } from './runtime/index.ts';
import { routesView } from './routes-view.ts';
import type { RouteTarget } from './routing.ts';

const empty = { version: 2, presets: {} };
const slot = (models: string[]) => ({ preset: 'mix', slot: 'lead', models });

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-preset-edit-'));
  t.after(() => {
    remove(hostPresetsPath);
    remove(mainConfigPath);
    rmSync(cwd, { recursive: true, force: true });
  });
  return cwd;
}

test('the host diff contains only edited fields and preserves aliases, unrelated presets and unknown keys', () => {
  const baseline = { version: 2, models: { home: 'mock/host-model' }, future: { enabled: false }, presets: {
    mix: { roles: { task: { max: 5, custom: 'keep' } } }, saved: { extends: 'claude' },
  } };
  let draft = editHostPresets(baseline, slot(['home:low', 'opus:high']));
  draft = editHostPresets(draft, { preset: 'mix', role: 'task', route: { models: ['home:high'] } });
  assert.deepEqual(draft, { ...baseline, presets: { ...baseline.presets, mix: {
    slots: { lead: ['home:low', 'opus:high'] }, roles: { task: { max: 5, custom: 'keep', models: ['home:high'] } },
  } } });
  assert.deepEqual(presetChanges(baseline, draft).map(change => change.path.join('.')).sort(), ['presets.mix.roles.task.models', 'presets.mix.slots.lead']);
  const merged = presetCatalog(undefined, draft).presets.mix;
  assert.equal(merged.orchestrator.models[0], 'mock/host-model:low');
  assert.deepEqual(merged.task.models, ['mock/host-model:high']);
  assert.equal(merged.task.max, 5);
  assert.deepEqual(editHostPresets(draft, { preset: 'mix', role: 'task', route: null }), editHostPresets(baseline, slot(['home:low', 'opus:high'])));
  assert.deepEqual(editHostPresets(draft, slot(hostPresetLayout(empty, 'mix').layout!.slots.lead)), editHostPresets(baseline, { preset: 'mix', role: 'task', route: { models: ['home:high'] } }));
});

test('a new preset only names its parent and inherits factory and device routing', () => {
  const baseline = editHostPresets(empty, slot(['opus:low']));
  const draft = editHostPresets(baseline, { create: 'studio', base: 'mix' });
  assert.deepEqual(draft.presets, { mix: { slots: { lead: ['opus:low'] } }, studio: { extends: 'mix' } });
  validateHostPresetEdit(baseline, draft);
  assert.deepEqual(presetCatalog(undefined, draft).presets.studio, presetCatalog(undefined, baseline).presets.mix);
  assert.ok(hostPresetLayout(draft, 'studio').layout!.slotSources.has('lead'));
  assert.throws(() => editHostPresets(draft, { create: 'base', base: 'mix' }), /already exists/);
  assert.throws(() => editHostPresets(draft, { create: 'Not a name', base: 'mix' }), /lowercase/);
});

test('validation isolates existing problems but rejects new descendant failures and incompatible agy settings', () => {
  const baseline = { version: 2, presets: { broken: { extends: 'not-installed' }, studio: { extends: 'mix' } } };
  validateHostPresetEdit(baseline, editHostPresets(baseline, slot(['opus:low'])));
  assert.throws(() => validateHostPresetEdit(baseline, editHostPresets(baseline, slot([]))), /uses slot @lead/);
  assert.throws(() => validateHostPresetEdit(baseline, editHostPresets(baseline, slot(['unknown:low']))), /unknown model alias/);
  assert.throws(() => validateHostPresetEdit(baseline, editHostPresets(baseline, slot(['opus:bad']))), /Invalid physical model candidate/);
  const forRole = (role: string) => editHostPresets(baseline, { preset: 'mix', role, route: { runtime: 'acp:agy', agyModel: 'sample-low', effort: 'high' } });
  assert.throws(() => validateHostPresetEdit(baseline, forRole('task')), /suffix low conflicts/);
  assert.throws(() => validateHostPresetEdit(baseline, forRole('scout')), /writable member role without mcp/);
  assert.throws(() => validateHostPresetEdit(baseline, forRole('orchestrator')), /writable member role without mcp/);
});

test('role routes can switch to ACP, to Pi, and back to inherited defaults', () => {
  const agy = editHostPresets(empty, { preset: 'mix', role: 'task', route: { runtime: 'acp:agy', agyModel: 'sample', effort: 'high' } });
  validateHostPresetEdit(empty, agy);
  assert.deepEqual(agy.presets, { mix: { roles: { task: { models: [], runtime: 'acp:agy', agyModel: 'sample', effort: 'high' } } } });
  const acpRole = presetCatalog(undefined, agy).presets.mix.task;
  assert.equal(acpRole.runtime, 'acp:agy');
  assert.equal(acpRole.effort, 'high');
  assert.deepEqual(editHostPresets(agy, { preset: 'mix', role: 'task', route: null }), empty);
  const studio = editHostPresets(agy, { create: 'studio', base: 'mix' });
  const direct = editHostPresets(studio, { preset: 'studio', role: 'task', route: { models: ['opus:medium'] } });
  validateHostPresetEdit(agy, direct);
  const directRole = presetCatalog(undefined, direct).presets.studio.task;
  assert.equal(directRole.runtime, undefined);
  assert.equal(directRole.agyModel, undefined);
  assert.equal(directRole.effort, undefined);
  assert.equal(directRole.description, acpRole.description);
  assert.deepEqual(editHostPresets(direct, { preset: 'studio', role: 'task', route: null }), studio);
});

test('saving validates before writing, keeps the repository layer and running team capture, and rejects stale drafts', t => {
  const cwd = fixture(t);
  const repoPath = join(cwd, '.pi', 'teams', 'presets.json');
  const capturedPath = join(teamDir('captured'), 'preset.json');
  const original = presetCatalog(cwd).presets.mix;
  writeJson(capturedPath, { mix: original });
  writeJson(repoPath, { version: 2, presets: { mix: { slots: { lead: ['sol:high'] } } } });
  const repoContents = readFileSync(repoPath, 'utf8');
  const draft = editHostPresets({}, slot(['opus:low']));
  assert.throws(() => saveHostPresetFile({}, editHostPresets({}, slot([])), cwd), /uses slot @lead/);
  assert.ok(!existsSync(hostPresetsPath));
  assert.equal(saveHostPresetFile({}, draft, cwd), true);
  assert.deepEqual(readHostPresetFile(), draft);
  assert.equal(statSync(hostPresetsPath).mode & 0o777, 0o600);
  assert.deepEqual(readPresets(cwd, 'captured').mix, original);
  assert.match(readPresets(cwd).mix.orchestrator.models[0], /:high$/);
  assert.match(presetCatalog().presets.mix.orchestrator.models[0], /:low$/);
  assert.equal(readFileSync(repoPath, 'utf8'), repoContents);
  assert.throws(() => saveHostPresetFile({}, editHostPresets({}, slot(['sol:medium'])), cwd), /changed on disk/);
  assert.deepEqual(readHostPresetFile(), draft);
});

test('saving through a relative symlink replaces its target and preserves the mode', t => {
  const cwd = fixture(t);
  const target = join(cwd, 'shared-presets.json');
  const link = relative(dirname(hostPresetsPath), target);
  writeJson(target, empty);
  chmodSync(target, 0o664);
  mkdir(dirname(hostPresetsPath));
  symlinkSync(link, hostPresetsPath);
  const inode = statSync(target).ino;
  const draft = editHostPresets(empty, slot(['opus:low']));
  assert.equal(saveHostPresetFile(empty, draft, cwd), true);
  assert.ok(lstatSync(hostPresetsPath).isSymbolicLink());
  assert.equal(readlinkSync(hostPresetsPath), link);
  assert.notEqual(statSync(target).ino, inode);
  assert.equal(statSync(target).mode & 0o777, 0o664);
  assert.deepEqual(readJson(target), draft);
});

test('saving to a regular file preserves the mode and a dangling symlink gets a private target', t => {
  const cwd = fixture(t);
  writeJson(hostPresetsPath, empty);
  chmodSync(hostPresetsPath, 0o640);
  const draft = editHostPresets(empty, slot(['opus:low']));
  assert.equal(saveHostPresetFile(empty, draft, cwd), true);
  assert.equal(statSync(hostPresetsPath).mode & 0o777, 0o640);
  remove(hostPresetsPath);
  const target = join(cwd, 'missing.json');
  symlinkSync(target, hostPresetsPath);
  assert.equal(saveHostPresetFile({}, draft, cwd), true);
  assert.ok(lstatSync(hostPresetsPath).isSymbolicLink());
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readJson(target), draft);
});

test('legacy flat host presets keep their replacement behavior after a version 2 edit', () => {
  const legacy = { studio: { orchestrator: { models: ['mock/lead:low'] } } };
  const draft = editHostPresets(legacy, slot(['opus:low']));
  assert.deepEqual(draft, { version: 2, presets: { studio: { replace: true, roles: legacy.studio }, mix: { slots: { lead: ['opus:low'] } } } });
  validateHostPresetEdit(legacy, draft);
  assert.deepEqual(presetCatalog(undefined, draft).presets.studio, presetCatalog(undefined, legacy).presets.studio);
});

function terminal(cwd: string) {
  type Overlay = { render(width: number): string[]; handleInput(key: string): void };
  let component: Overlay;
  let opened = 0;
  const answers: (string | boolean | undefined)[] = [];
  const confirmations: string[] = [];
  const selections: string[][] = [];
  const notices: string[] = [];
  const ctx = { cwd, hasUI: true,
    modelRegistry: {
      find(provider: string, id: string) { return { provider, id }; }, hasConfiguredAuth() { return true; },
      getAll() { return [{ provider: 'mock', id: 'model' }]; },
    },
    ui: {
      notify(text: string) { notices.push(text); },
      custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: (result: unknown) => void) => Overlay) {
        return new Promise(resolve => {
          component = factory({ terminal: { rows: 30 }, requestRender() {} }, undefined, undefined, resolve);
          opened++;
        });
      },
      async select(_title: string, options: string[]) {
        selections.push(options);
        const answer = answers.shift();
        return options.find(option => option === answer || `${option.split('  ')[0]}  (...)` === answer);
      },
      async input() { return answers.shift(); },
      async confirm(title: string, detail: string) { confirmations.push(`${title}\n${detail}`); return answers.shift(); },
    },
  } as unknown as ExtensionContext;
  const pi = { getThinkingLevel: () => 'medium', on() {}, events: { emit() {} } } as unknown as ExtensionAPI;
  const render = (width = 110) => component.render(width).map(stripVTControlCharacters).join('\n');
  const key = (...keys: string[]) => { for (const k of keys) { render(); component.handleInput(k); } };
  const reopen = async (k: string, ...reply: (string | boolean | undefined)[]) => {
    const was = opened;
    answers.push(...reply);
    key(k);
    for (let i = 0; i < 20 && opened === was; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(opened, was + 1);
  };
  return { ctx, pi, render, key, reopen, confirmations, selections, notices, respond: (...reply: (string | boolean | undefined)[]) => answers.push(...reply) };
}
const down = '\x1b[B', left = '\x1b[D', shiftUp = '\x1b[1;2A', esc = '\x1b', enter = '\r', tab = '\t';

test('the session tab shows scope text when only the main or lead scope is available', async t => {
  const cwd = fixture(t);
  for (const [scope, label] of [[{ main: 'single-session' }, 'main mode mix'], [{ team: 'single-team' }, 'example team']] as const) {
    const ui = terminal(cwd);
    const target: RouteTarget = { cwd, scope, label, roles: { task: { models: ['mock/next:medium'] } } };
    const closed = routesView(ui.pi, ui.ctx, () => [target], { cwd });
    assert.ok(ui.render().includes(`Scope: ${label}`));
    ui.key(esc);
    await closed;
  }
});

test('the session tab tags unavailable ACP routes and explains the selected ACP route', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const { orchestrator, task, agy } = presetCatalog(cwd).presets['mix-gemini'];
  const target: RouteTarget = { cwd, scope: { main: 'agy-session' }, label: 'main mode mix-gemini', roles: { orchestrator, task, agy } };
  const closed = routesView(ui.pi, ui.ctx, () => [target], { cwd, agy: agySupport(ui.pi) });
  try {
    assert.match(ui.render(160), /agy\s+acp:agy \(unavailable\)/);
    assert.doesNotMatch(ui.render(160), /did not answer hello/);
    ui.key(down, down);
    assert.match(ui.render(160), /agy is unavailable: pi-acp-bridge did not answer hello/);
  } finally { ui.key(esc); await closed; }
});

test('the device list indicates hidden entries at the top and bottom', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'mix' });
  assert.match(ui.render(), /1–\d+ of \d+\s+↓ more below/);
  assert.doesNotMatch(ui.render(), /↑ more above/);
  ui.key(...Array<string>(24).fill(down));
  assert.match(ui.render(), /↑ more above\s+↓ more below/);
  ui.key(...Array<string>(100).fill(down));
  assert.match(ui.render(), /↑ more above/);
  assert.doesNotMatch(ui.render(), /↓ more below/);
  ui.key(esc);
  await closed;
});

test('device routes distinguish local resets, inherited overrides, and device slots used by roles', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const parent = editHostPresets(editHostPresets(empty, slot(['opus:low'])), { preset: 'mix', role: 'task', route: { models: ['opus:medium'] } });
  const baseline = editHostPresets(parent, { create: 'studio', base: 'mix' });
  writeJson(hostPresetsPath, baseline);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'studio' });
  const leadingSlots = Object.keys(hostPresetLayout(baseline, 'studio').layout!.slots).length;
  assert.match(ui.render(), /slot lead.*\[inherited device: mix\]/);
  assert.match(ui.render(), /role orchestrator.*\[via @lead: device mix\]/);
  assert.match(ui.render(), /role task.*\[inherited device: mix\]/);
  ui.key(...Array<string>(leadingSlots + 1).fill(down), enter);
  assert.doesNotMatch(ui.render(), /r: inherit/);
  await ui.reopen('+', 'opus  (...)', 'high');
  assert.match(ui.render(), /role task.*\[device\]/);
  assert.match(ui.render(), /r: inherit/);
  ui.key('r');
  assert.match(ui.render(), /role task.*\[inherited device: mix\]/);
  assert.doesNotMatch(ui.render(), /unsaved changes/);
  ui.key(esc);
  await ui.reopen('p', 'mix');
  assert.match(ui.render(), /slot lead.*\[device\]/);
  ui.key(enter, 'r');
  assert.match(ui.render(), /slot lead.*\[shipped\]/);
  ui.key('s', enter, esc, esc);
  await closed;
  const updated = readHostPresetFile();
  assert.equal(hostPresetLayout(updated, 'mix').layout!.slotSources.has('lead'), false);
  assert.match(JSON.stringify(updated), /opus:medium/);
});

test('legacy migration is shown in the review before the host file is converted', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const legacy = { studio: { orchestrator: { models: ['mock/lead:low'] } } };
  writeJson(hostPresetsPath, legacy);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'studio' });
  assert.match(ui.render(), /role orchestrator.*\[device definition\]/);
  ui.key(enter, left, 's');
  assert.match(ui.render(), /legacy flat → version 2.*replace: true/);
  assert.deepEqual(readHostPresetFile(), legacy);
  ui.key(enter, esc, esc);
  await closed;
  assert.deepEqual(readHostPresetFile(), { version: 2, presets: { studio: { replace: true, roles: { orchestrator: { models: ['mock/lead:minimal'] } } } } });
});

test('changing only agy effort keeps the current model and only explicit input changes it', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const baseline = editHostPresets(empty, { preset: 'mix', role: 'task', route: { runtime: 'acp:agy', agyModel: 'sample', effort: 'low' } });
  writeJson(hostPresetsPath, baseline);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'mix' });
  const leadingSlots = Object.keys(hostPresetLayout(baseline, 'mix').layout!.slots).length;
  ui.key(...Array<string>(leadingSlots + 1).fill(down), enter);
  assert.match(ui.render(), /acp:agy.*sample.*low/);
  await ui.reopen('a', 'Keep current model (sample)', 'high');
  assert.deepEqual(ui.selections.at(-2), ['Keep current model (sample)', 'Use CLI default model', 'Enter a model ID']);
  assert.match(ui.render(), /acp:agy.*sample.*high/);
  ui.key('s', enter);
  assert.deepEqual(readHostPresetFile(), editHostPresets(baseline, { preset: 'mix', role: 'task', route: { runtime: 'acp:agy', agyModel: 'sample', effort: 'high' } }));
  await ui.reopen('a', 'Enter a model ID', '  ', 'medium');
  assert.match(ui.render(), /acp:agy.*sample.*medium/);
  await ui.reopen('a', 'Enter a model ID', undefined);
  assert.match(ui.render(), /acp:agy.*sample.*medium/);
  await ui.reopen('a', 'Enter a model ID', 'other-model', 'Keep current or use the default');
  assert.match(ui.render(), /acp:agy.*other-model.*medium/);
  ui.key('s', enter, esc, esc);
  await closed;
});

test('the editor tags unavailable ACP roles but allows converting roles and saving a default', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  writeJson(mainConfigPath, { keep: 1 });
  const agy = agySupport(ui.pi);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'mix', agy });
  assert.doesNotMatch(ui.render(160), /agy is unavailable/);
  const leadingSlots = Object.keys(hostPresetLayout(empty, 'mix').layout!.slots).length;
  ui.key(...Array<string>(leadingSlots + 1).fill(down), enter);
  await ui.reopen('a', 'Use CLI default model', 'high');
  assert.match(ui.render(), /acp:agy.*high.*\(unavailable\)/);
  ui.key('s', enter, esc);
  assert.equal(presetCatalog(cwd).presets.mix.task.runtime, 'acp:agy');
  await ui.reopen('d', true);
  assert.deepEqual(readJson(mainConfigPath), { preset: 'mix', keep: 1 });
  assert.match(ui.notices.at(-1) ?? '', /Default saved.*Preset mix.*did not answer hello/);
  ui.key(esc);
  await closed;
});

test('explicitly choosing the CLI default clears the inherited agy model ID', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const parent = editHostPresets(empty, { preset: 'mix', role: 'task', route: { runtime: 'acp:agy', agyModel: 'sample', effort: 'low' } });
  const baseline = editHostPresets(parent, { create: 'studio', base: 'mix' });
  writeJson(hostPresetsPath, baseline);
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'studio' });
  const leadingSlots = Object.keys(hostPresetLayout(baseline, 'studio').layout!.slots).length;
  ui.key(...Array<string>(leadingSlots + 1).fill(down), enter);
  assert.match(ui.render(), /acp:agy.*sample.*low/);
  await ui.reopen('a', undefined);
  assert.match(ui.render(), /acp:agy.*sample.*low/);
  await ui.reopen('a', 'Use CLI default model', 'Keep current or use the default');
  assert.match(ui.render(), /acp:agy.*\(default model\).*low/);
  assert.match(ui.render(), /role task.*\[device\].*\[inherited device: mix\]/);
  ui.key('s', enter);
  const saved = readHostPresetFile();
  assert.deepEqual(saved.presets, { ...parent.presets as object, studio: { extends: 'mix', roles: { task: { agyModel: null } } } });
  assert.equal(presetCatalog(undefined, saved).presets.studio.task.agyModel, undefined);
  assert.equal(presetCatalog(undefined, saved).presets.studio.task.effort, 'low');
  ui.key('r');
  assert.match(ui.render(), /acp:agy.*sample.*low/);
  ui.key(esc);
  ui.respond(true);
  ui.key(esc);
  await closed;
});

test('tabs keep temporary session adjustments separate from staged device edits', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  const scope = { main: 'editor-session' };
  const target: RouteTarget = { cwd, scope, label: 'Main example', self: 'main', current: { model: 'mock/current', level: 'medium' },
    roles: { task: { models: ['mock/next:medium', 'mock/fallback:low'] } } };
  const closed = routesView(ui.pi, ui.ctx, () => [target, { ...target, label: 'Other example' }], { cwd });
  assert.match(ui.render(), /이 세션.*이 기기/);
  assert.match(ui.render(), /NEXT.*FALLBACK.*RUNNING/);
  ui.key('s');
  assert.match(ui.render(), /Scope: 2\/2 Other example/);
  ui.key(left);
  assert.equal(readOverrides(scope).task.level, 'low');
  assert.ok(!existsSync(hostPresetsPath));
  ui.key(tab);
  assert.match(ui.render(), /slot lead.*\[shipped\]/);
  ui.key(enter);
  await ui.reopen('+', 'opus  (...)', 'low');
  ui.key(shiftUp, left);
  assert.match(ui.render(), /2\. opus:minimal/);
  ui.key(down, '-');
  assert.match(ui.render(), /slot lead.*\[device\]/);
  ui.key('s');
  assert.match(ui.render(), /Review changes to device presets/);
  assert.match(ui.render(), /lead/);
  assert.ok(!existsSync(hostPresetsPath));
  ui.key(esc, 's', enter);
  assert.match(ui.render(), /Device presets saved/);
  assert.match(ui.render(), /existing teams keep their captured preset/);
  assert.doesNotMatch(ui.render(), /unsaved changes/);
  assert.equal(readOverrides(scope).task.level, 'low');
  assert.deepEqual(readHostPresetFile(), { version: 2, presets: { mix: { slots: { lead: ['astra:high', 'opus:minimal'] } } } });
  ui.key(tab, esc);
  await closed;
});

test('device entry selects the requested preset, creates and confirms its default, and renders validation errors', async t => {
  const cwd = fixture(t);
  const ui = terminal(cwd);
  writeJson(mainConfigPath, { preset: 'mix', cacheRetention: 'long' });
  const closed = routesView(ui.pi, ui.ctx, () => [], { cwd, tab: 'device', preset: 'claude' });
  assert.match(ui.render(), /claude/);
  await ui.reopen('n', 'claude', 'studio');
  assert.match(ui.render(), /studio.*unsaved changes/);
  await ui.reopen('d');
  assert.match(ui.render(), /Unknown preset: studio/);
  ui.key('s', enter);
  assert.deepEqual(readHostPresetFile(), { version: 2, presets: { studio: { extends: 'claude' } } });
  await ui.reopen('d', false);
  assert.equal(hostPreset(), 'mix');
  await ui.reopen('d', true);
  assert.match(ui.confirmations.at(-1) ?? '', /mix → studio/);
  assert.match(ui.render(), /New sessions without --model use this default/);
  assert.deepEqual(readJson(mainConfigPath), { preset: 'studio', cacheRetention: 'long' });
  ui.key(enter, '-', 's');
  assert.match(ui.render(), /uses slot @lead/);
  assert.deepEqual(readHostPresetFile(), { version: 2, presets: { studio: { extends: 'claude' } } });
  ui.key(esc);
  await ui.reopen(esc, false);
  assert.match(ui.render(), /unsaved changes/);
  // Confirm the second close so the test also verifies that the invalid draft is discarded.
  const prior = ui.confirmations.length;
  ui.respond(true);
  ui.key(esc);
  await closed;
  assert.equal(ui.confirmations.length, prior + 1);
});
