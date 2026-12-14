import './test-isolation.ts';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import { blenderTools, toolName } from './blender-mcp/extension.ts';
import { routingGuide } from './lifecycle.ts';
import { presetCatalog, reportFilesRequired, reviewerBashEntry, roleAgent, type Role } from './presets.ts';
import { blenderSkillsDir, coreSkills, inside, isRepoSkill, leadSkillArgs, repoSkills, repoSkillsForRole, roleSkillsDir, skillCatalog } from './skills.ts';
import defaults from './presets.default.json' with { type: 'json' };

const item: Role = { ...defaults.presets.base.roles.modeler, models: [] };
const collisions = ['blender-animation', 'blender-geometry-nodes', 'blender-rendering'];
const reconstructionDir = join(roleSkillsDir, 'cc-blender', 'skills');
const reconstruction = [
  'animation-quality-gate', 'atlas-uv-fitting', 'blender-skill-harmonizer', 'blender-uv-texturing',
  'closed-surface-uv-coverage', 'contour-to-mesh', 'fit-repair-optimizer', 'landmark-fit-repair',
  'mascot-logo-reconstruction', 'multiview-constraint-solver', 'multiview-fit-loop', 'orbital-hud-motion',
  'orthographic-registration', 'quality-refinement-autoloop', 'reference-analysis-validator', 'reference-look-calibration',
  'reference-to-3d', 'source-part-segmentation', 'texture-driven-mesh-fitting', 'texture-state-animation', 'wireframe-to-3d',
];

test('modeler lists Blender procedures, parts and reconstruction skills without inlining them', () => {
  const procedures = ['character-modeling-process', 'mech-modeling-process', 'environment-shot-stages', 'cinematic-camera-move'];
  const common = ['model-production-planning', 'model-visual-review'];
  const optionalTools = ['sculta-hard-surface', 'baku-modeling'];
  const bundled = readdirSync(blenderSkillsDir).filter(name => name !== 'blender-core');
  assert.equal(bundled.length, 27);
  assert.deepEqual(item.core, ['blender-core', 'model-delivery-checks']);
  const blenderEntry = fileURLToPath(new URL('./blender-mcp/extension.ts', import.meta.url));
  for (const mode of ['team', 'main'] as const) {
    const agent = roleAgent('mix', 'modeler', item, mode);
    assert.deepEqual([...agent.skills].sort(), [...bundled, ...procedures, ...common, ...optionalTools, ...reconstruction].sort());
    assert.doesNotMatch(agent.systemPrompt, /Core skill (?:reference-to-3d|atlas-uv-fitting):|~\/\.agents\/skills/);
    assert.match(agent.systemPrompt, /Core skill blender-core:[\s\S]*\|[^\n]*blender-asset-qa/);
    assert.match(agent.systemPrompt, /Core skill model-delivery-checks:/);
    assert.match(agent.systemPrompt, /You have your own headless Blender/);
    for (const name of common) assert.match(agent.systemPrompt, new RegExp(`read ${name}`), `${name} must be linked from the prompt`);
    assert.match(agent.systemPrompt, /specialist procedures \(reference-to-3d[^)]*\) keep their own order, criteria and records/);
    assert.match(agent.systemPrompt, /Skip both for work unrelated to building or changing a model; for a small bounded edit or visual fix, only note the change and briefly check the view it touches/);
    assert.ok(agent.systemPrompt.includes(`Use ${blenderSkillsDir} for <skills_dir>`));
    assert.ok(blenderTools.every(tool => agent.tools.includes(toolName(tool))));
    assert.ok(agent.memberExtensions.includes(blenderEntry));
    for (const name of [...procedures, ...common, ...optionalTools]) {
      const body = readFileSync(join(roleSkillsDir, name, 'SKILL.md'), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
      assert.ok(!agent.systemPrompt.includes(body), `${name} must not be inlined`);
    }
  }
  const local = loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: [roleSkillsDir], includeDefaults: false }).skills;
  for (const name of collisions) assert.equal(local.find(s => s.name === name)?.filePath, join(blenderSkillsDir, name, 'SKILL.md'));
  for (const name of [...procedures, ...common, ...optionalTools]) {
    assert.equal(local.find(s => s.name === name)?.filePath, join(roleSkillsDir, name, 'SKILL.md'));
  }
});

test('baku-modeling is an explicit-choice path with a runnable procedure and no diagnostic pass marks', () => {
  const path = join(roleSkillsDir, 'baku-modeling', 'SKILL.md');
  const content = readFileSync(path, 'utf8');
  const text = content.replace(/\s+/g, ' ');
  assert.match(content, /^---\nname: baku-modeling\ndescription: .+\n---\n/);
  assert.match(text, /Use it only when the brief or the user names Baku/);
  assert.match(text, /Do not install or update Baku, and do not quietly fall back to Blender MCP/);
  assert.match(text, /the path the brief gives \(a wrapper is fine\), else `ba` on `PATH`/);
  assert.match(text, /else the standard install layout `<install>\/skills\/baku\/SKILL\.md`[\s\S]*else `ba guide`/);
  assert.match(text, /Read that whole `SKILL\.md`[\s\S]*read it again/);
  for (const command of ['camera.project', 'snapshot.save', 'snapshot.diff', 'snapshot.restore', 'scene.overlaps', 'session.shutdown', 'daemon list', 'job.cancel', 'asset.export', 'scene.validate']) {
    assert.ok(content.includes(command), `baku-modeling must cover ${command}`);
  }
  assert.match(text, /exact: true,[\s\S]*occlusion: true,/);
  assert.match(text, /`summary\.added`, `changed` and `removed` as 0/);
  assert.match(text, /`reference\.guide`[\s\S]*never a pass mark/);
  assert.match(text, /Confirm `rolled_back: true`[\s\S]*retry only when `retryable` is true/);
  assert.match(text, /Never run `daemon stop --all`, `daemon restart` or `session\.shutdown` on any other name/);
  assert.match(text, /`result` is `null` above 32 KiB: read `result_file`/);
  assert.match(text, /`blender -b` with `qa_check\.py` and `audit_asset\.py`/);
  assert.doesNotMatch(content, /\/home\/|\.cache\/|baku-trial|baku-recheck|kidori/i);
  assert.doesNotMatch(content, /\b\d+\s*(?:triangles|polygons|attempts|retries|rounds|px|pixels)\b/i);
  assert.doesNotMatch(content, /\b(?:edge_overlap|mae8|rms_px)\s*(?:[<>]=?|=)\s*\d/);
  const names = new Set([...item.skills ?? [], ...item.core ?? []]);
  const routed = [...content.matchAll(/`((?:blender|model|reference|character|mech|environment)-[a-z0-9-]+)`/g)].map(([, skill]) => skill);
  assert.ok(routed.includes('blender-asset-qa') && routed.includes('model-delivery-checks') && routed.includes('model-visual-review'));
  for (const skill of routed) assert.ok(names.has(skill), `baku-modeling routes to unavailable skill ${skill}`);
  for (const name of ['model-production-planning', 'model-visual-review']) {
    const common = readFileSync(join(roleSkillsDir, name, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    assert.match(common, /## When the brief chose Baku Only when the brief or the user chose Baku/, name);
    assert.match(common, /baku-modeling/, name);
  }
  const prompt = item.prompt ?? '';
  assert.match(prompt, /Use the Baku CLI only when the brief or the user explicitly chooses Baku: then read baku-modeling first/);
  assert.match(prompt, /Without that choice, never use or install Baku/);
  assert.deepEqual(item.mcp, ['blender']);
});

test('only the built-in modeler gets the reconstruction bundle and resolves it without host skills', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-cc-blender-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent');
  mkdirSync(agentDir);
  assert.deepEqual(readdirSync(reconstructionDir).sort(), reconstruction);
  for (const [preset, definition] of Object.entries(defaults.presets)) {
    if (!('roles' in definition)) continue;
    type SkillFields = Pick<Role, 'skills' | 'optionalSkills' | 'core'> & { description?: string; models?: unknown };
    for (const [name, role] of Object.entries<SkillFields | null>(definition.roles)) {
      const assigned = [...(role?.skills ?? []), ...(role?.optionalSkills ?? []), ...(role?.core ?? [])];
      if (preset !== 'base' || name !== 'modeler') {
        assert.deepEqual(assigned.filter(skill => reconstruction.includes(skill)), [], `${preset}.${name}`);
      }
    }
  }
  for (const mode of ['team', 'main'] as const) {
    const agent = roleAgent('mix', 'modeler', item, mode, repoSkills(root));
    const load = (skillPaths: string[]) => loadSkills({ cwd: root, agentDir, skillPaths, includeDefaults: false });
    assert.deepEqual(load([]).skills, []);
    const { skills, diagnostics } = load([...repoSkills(root).dirs, roleSkillsDir]);
    assert.ok(!diagnostics.some(({ message }) => reconstruction.some(name => message.includes(name))));
    for (const name of reconstruction) {
      const skill = skills.find(skill => skill.name === name && !skill.disableModelInvocation);
      const path = join(reconstructionDir, name, 'SKILL.md');
      assert.equal(skill?.filePath, path, name);
      const content = readFileSync(path, 'utf8');
      const body = content.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
      assert.ok(!agent.systemPrompt.includes(body), `${name} must not be inlined`);
      for (const [, link, relativePath] of content.matchAll(/\]\((\.\.?\/[^)]+)\)|`((?:references|scripts)\/[^`\s]+)`/g)) {
        const ref = link ?? relativePath;
        assert.ok(existsSync(join(dirname(path), ref)), `${name}: missing ${ref}`);
      }
    }
  }
});

test('reconstruction guidance and the quality planner name available modeler skills', () => {
  const names = new Set([...item.skills ?? [], ...item.core ?? []]);
  const skillDocs = reconstruction.map(name => join(reconstructionDir, name, 'SKILL.md'));
  const compat = join(reconstructionDir, '..', 'references', 'blender-version-compat.md');
  for (const path of [...skillDocs, compat]) {
    const content = readFileSync(path, 'utf8');
    for (const [, name] of content.matchAll(/`(blender-[a-z0-9-]+)(?:`| Recipe \d)/g)) {
      assert.ok(names.has(name), `${path} routes to unavailable skill ${name}`);
    }
  }
  const planner = join(reconstructionDir, 'quality-refinement-autoloop', 'scripts', 'ralph_autoloop_plan.py');
  const source = readFileSync(planner, 'utf8');
  const hints = source.match(/^SKILL_HINTS = \{\n([\s\S]*?)^\}/m)?.[1];
  assert.ok(hints);
  const candidates = [...hints.matchAll(/'([a-z][a-z0-9]*(?:-[a-z0-9]+)+)'/g)].map(([, name]) => name);
  for (const required of ['blender-pbr-materials', 'blender-lighting-lookdev', 'blender-export-pipelines']) {
    assert.ok(candidates.includes(required), `planner is missing ${required}`);
  }
  for (const name of candidates) assert.ok(names.has(name), `planner routes to unavailable skill ${name}`);
  assert.doesNotMatch(source, /patch_skill_if_needed|release_prep_if_requested/);
});

test('common modeler procedures name only skills the modeler has and defer to the specialist ones', () => {
  const names = new Set([...item.skills ?? [], ...item.core ?? []]);
  for (const name of ['model-production-planning', 'model-visual-review']) {
    const content = readFileSync(join(roleSkillsDir, name, 'SKILL.md'), 'utf8');
    assert.match(content, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
    const referenced = [...content.matchAll(/`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`/g)].map(([, skill]) => skill).filter(skill => skill !== name);
    for (const skill of ['reference-to-3d', 'character-modeling-process', 'mech-modeling-process', 'environment-shot-stages', 'model-delivery-checks']) {
      assert.ok(referenced.includes(skill), `${name} must mention ${skill}`);
    }
    for (const skill of referenced) assert.ok(names.has(skill), `${name} routes to unavailable skill ${skill}`);
    assert.match(content, /Do not invent a (?:triangle budget|score)/);
    assert.doesNotMatch(content, /\b\d+\s*(?:triangles|polygons|attempts|retries|rounds)\b/i);
  }
});

test('visual review keeps the pass conditions of the specialist reconstruction procedure', () => {
  const reference = readFileSync(join(reconstructionDir, 'reference-to-3d', 'SKILL.md'), 'utf8');
  assert.match(reference, /"validation_thresholds"/);
  assert.match(reference, /pass the manifest thresholds/);
  const review = readFileSync(join(roleSkillsDir, 'model-visual-review', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(review, /Keep every pass condition and threshold that the brief or a specialist procedure states/);
  assert.match(review, /manifest thresholds of `reference-to-3d`/);
  assert.match(review, /this skill never relaxes them/);
  assert.match(review, /Only a measure that has no stated pass condition, such as silhouette overlap, is a diagnostic and not a pass mark/);
  assert.doesNotMatch(review, /Silhouette overlap and similar measures are diagnostics/);
  const planning = readFileSync(join(roleSkillsDir, 'model-production-planning', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(planning, /specialist procedure applies, its order, criteria and records win/);
});

test('lead and main mode route character and machine work to modeler when the role is present', () => {
  const presets = { mix: { task: defaults.presets.base.roles.task, modeler: item } };
  for (const prefix of ['pi-team.mix-', 'pi-team.']) {
    const guide = routingGuide(presets, 'mix', prefix);
    const line = guide.split('\n').find(line => line.startsWith(`- ${prefix}modeler:`));
    assert.ok(line);
    assert.match(line, /characters, machines/);
    assert.doesNotMatch(guide, /(?:character|mech)-modeler:/);
    assert.ok(!routingGuide({ mix: { task: presets.mix.task } }, 'mix', prefix).includes(`${prefix}modeler:`));
  }
});

test('member report instructions follow their actual tool capabilities', () => {
  const base = defaults.presets.base.roles;
  for (const mode of ['team', 'main'] as const) {
    for (const role of ['scout', 'planner', 'reviewer', 'vision', 'ux-reviewer', 'security-reviewer', 'art-reviewer'] as const) {
      const item = { ...base[role], models: [] };
      assert.equal(reportFilesRequired(role, item), false);
      const def = roleAgent('mix', role, item, mode);
      const prompt = def.systemPrompt;
      assert.ok(def.tools.includes('write'));
      assert.ok(!def.tools.includes('edit') && def.excludeTools.includes('edit'));
      assert.equal(def.memberExtensions.includes(reviewerBashEntry), role === 'reviewer' || role === 'planner');
      if (role === 'planner') {
        assert.match(prompt, /goal, ordered implementation steps, files to change with path:line locations, risks, and test and verification commands/);
        assert.doesNotMatch(prompt, /playwright|browser checks|Chromium/i);
      }
      if (role === 'reviewer') {
        assert.ok(def.tools.includes('bash'));
        assert.ok(!def.skills.includes('playwright'));
        assert.doesNotMatch(prompt, /before your first command|call skill_skip/i);
        assert.match(prompt, /working[^\n]*diff|uncommitted changes directly with git diff/);
        assert.match(prompt, /cited line, traced failure path, or reproduced by execution/);
        const { systemPrompt } = roleAgent('mix', role, { ...item, prompt: '' }, mode);
        assert.match(systemPrompt, /call the pinned pi-team `playwright-cli` from PATH.*do not use `npx` or `playwright_cli\.sh`/);
        assert.doesNotMatch(prompt, /\/scripts\/playwright_cli\.sh|playwright-cli\.js/);
        assert.match(systemPrompt, /`--browser chromium` in headless mode/);
        if (process.platform === 'darwin') {
          assert.match(systemPrompt, /On macOS.*chrome-headless-shell.*visit only trusted local pages/);
        } else {
          assert.doesNotMatch(systemPrompt, /On macOS|chrome-headless-shell|--single-process/);
        }
        assert.doesNotMatch(systemPrompt, /docs\/roles-and-skills\.md/);
      }
      assert.match(prompt, /Save the full report and step notes as separate unique Markdown files under ~\/\.cache\/pi-team\/reports\/ \(use brief paths only inside it\)/);
      assert.match(prompt, /To append, read the notes and write them back with the new entry; edit is unavailable/);
      assert.match(prompt, /In the full report, use Result; Checks \(outcomes and not run\); Open issues\./);
      assert.match(prompt, /put the verdict and every P0 or P1 finding with its evidence in the final answer/);
      assert.match(prompt, /If you saved the full report[^\n]+Full report: <path>/);
      assert.doesNotMatch(prompt, /changed files|artifacts/i);
    }
    const image = roleAgent('mix', 'image', { ...base.image, models: [] }, mode).systemPrompt;
    assert.match(image, /Put the full report in your final answer, but keep it concise/);
    assert.match(image, /Open with a Summary well under 1,500 characters:[^\n]+paths of changed files and artifacts/);
    assert.match(image, /Changed files; Artifacts\./);
    assert.doesNotMatch(image, /Save the full report before replying/);
    const prompt = roleAgent('mix', 'task', { ...base.task, models: [] }, mode).systemPrompt;
    assert.match(prompt, /Save the full report before replying\. Use the report path in the brief\. If none is given, use a unique Markdown file under ~\/\.cache\/pi-team\/reports\/: that report file is allowed even if it is outside the repository or worktree write scope\. Keep writing any other reports/);
    assert.match(prompt, /If you saved the full report, the short final answer is itself the summary:[^\n]+"Full report: <path>" with the absolute path\. Do not add a separate Summary or repeat the full report\./);
    assert.match(prompt, /If you could not save it, put the full report in your final answer, but keep it concise\./);
    assert.match(prompt, /If the final answer contains the full report, open with a Summary well under 1,500 characters:[^\n]+paths of changed files and artifacts[^\n]+Do not repeat the Summary at the end\./);
    assert.match(prompt, /Keep any required structured acceptance-report block in the final answer\./);
    assert.match(prompt, /In the full report, use Result; Checks \(outcomes and not run\); Open issues; Changed files; Artifacts\. Include evidence/);
  }
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'grep'] }), false);
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'bash'], readOnly: true }), false);
  assert.equal(reportFilesRequired('custom', { models: [], tools: ['read', 'bash'] }), true);
});

test('default presets put planner on Fable before the deep slot, except Codex-only presets', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-planner-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { presets } = presetCatalog(cwd);
  const base = defaults.presets.base.roles.planner;
  assert.deepEqual(base.models, ['fable:high', '@deep']);
  const fable = `${defaults.models.fable}:high`;
  for (const name of Object.keys(defaults.presets).filter(name => name !== 'base')) {
    assert.ok(presets[name]?.planner, name);
    const { planner, reviewer } = presets[name];
    assert.equal(planner.readOnly, true, name);
    assert.equal(planner.runtime, undefined, name);
    const expected = name.startsWith('codex') ? reviewer.models : [fable, ...reviewer.models.filter(model => model !== fable)];
    assert.deepEqual(planner.models, expected, name);
    for (const mode of ['team', 'main'] as const) {
      const agent = roleAgent(name, 'planner', planner, mode);
      const review = roleAgent(name, 'reviewer', reviewer, mode);
      assert.equal(agent.model, `team/${name}.planner`);
      assert.deepEqual(agent.tools, review.tools, name);
      assert.deepEqual(agent.memberExtensions, review.memberExtensions, name);
    }
  }
});

test('default writing and review prompts limit prose changes to their role', () => {
  const base = defaults.presets.base.roles;
  for (const mode of ['team', 'main'] as const) {
    const prompt = (role: 'tech-writer' | 'reviewer' | 'ui-designer' | 'flutter-designer') =>
      roleAgent('mix', role, { ...base[role], models: [] }, mode).systemPrompt;
    assert.match(prompt('tech-writer'), /mark the passages that need work and note why\. Revise only those passages; if none need work, leave the text alone\./);
    assert.match(prompt('reviewer'), /Lead with the verdict and the evidence for it[^\n]+static read with no tests run\./);
    assert.match(prompt('reviewer'), /For a plan review, read the supplied plan and check it against the goal and done criteria;/);
    assert.match(prompt('reviewer'), /write exactly `Findings: P0 <n>, P1 <n>`[^\n]+in English[^\n]+`\*\*P1-1\. Title\*\*`[^\n]+For a low-risk change, focus on the changed parts[^\n]+high-risk change, review independently and run the verification yourself[^\n]+re-review, start from the earlier findings/);
    assert.match(prompt('reviewer'), /Judge by the shared criteria in your task\. In each P0 or P1 say which criterion[^\n]+defect outside the criteria; a bug, regression or security flaw stays P0 or P1 even when the criteria do not mention it, and a criterion the work does not meet is P0 or P1 too: both must be fixed\. P2 is only an optional improvement the criteria do not require; never rate a real defect P2[^\n]+In the verdict, say whether any P0 or P1 remains\. A lead's `Judgment:` line is a choice, not a requirement\./);
    // The self-check paragraph belongs to implementation roles only.
    const selfCheck = /If your work changed code, before you report compare the change with the done-when criteria[^\n]+local or test environment; do not run checks that could affect production or shared systems unless the brief asks for them\. Under Checks, give each done-when criterion its evidence \(command and result\) or the reason you could not check it\. If you changed no code[^\n]+skip the diff and test steps[^\n]+Do not investigate unrelated areas or run checks this environment cannot run/;
    for (const role of ['task', 'frontend-dev', 'mobile-dev', 'game-dev', 'cloud-dev'] as const) {
      if (base[role]) assert.match(roleAgent('mix', role, { ...base[role], models: [] }, mode).systemPrompt, selfCheck, role);
    }
    for (const role of ['reviewer', 'scout', 'planner', 'tech-writer'] as const)
      if (base[role]) assert.doesNotMatch(roleAgent('mix', role, { ...base[role], models: [] }, mode).systemPrompt, /compare the change with the done-when criteria/, role);
    assert.doesNotMatch(prompt('tech-writer'), /shared criteria|Judgment:/);
    assert.doesNotMatch(prompt('tech-writer'), /Findings: P0/);
    assert.doesNotMatch(roleAgent('mix', 'art-reviewer', { ...base['art-reviewer'], models: [] }, mode).systemPrompt, /Findings: P0 <n>/);
    assert.match(prompt('reviewer'), /build on them: start from what changed\. Reuse still-valid evidence, rerun affected or required checks/);
    for (const role of ['ui-designer', 'flutter-designer'] as const) {
      assert.match(prompt(role), /review only the strings you add or change\. Then check that they still describe the screen's actual state, available actions, and conditions\. Do not change approved copy, accessible names, or string keys\./);
    }
  }
});

test('default Flutter roles keep their skills and describe the design-to-implementation handoff', () => {
  const { 'mobile-dev': dev, 'flutter-designer': designer } = defaults.presets.base.roles;
  assert.match(dev.description, /Implements approved.*visual proposals and mockups to flutter-designer/);
  assert.match(designer.description, /visuals and mockups.*implementation and device runs to mobile-dev/);
  assert.deepEqual(dev.skills, ['flutter-frontend-design', 'flutter-docs-latest', 'kotlin-docs-latest', 'swift-docs-latest', 'android-cli', 'herdr-agent-messenger', 'motion-vocabulary']);
  assert.deepEqual(designer.skills, ['flutter-frontend-design', 'ui-ux-pro-max', 'design-system', 'motion-vocabulary']);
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

test('web game playtest resolves from the bundled skill and stays out of role prompts', () => {
  const name = 'web-game-playtest';
  const { skills } = loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: [roleSkillsDir], includeDefaults: false });
  const skill = skills.find(s => s.name === name && !s.disableModelInvocation);
  assert.equal(skill?.filePath, join(roleSkillsDir, name, 'SKILL.md'));
  assert.match(skill.description, /web game.*QA.*code-generated pixel effects/);
  const body = readFileSync(skill.filePath, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  for (const role of ['game-dev', 'qa-tester'] as const) {
    const item = { ...defaults.presets.base.roles[role], models: [] };
    for (const mode of ['team', 'main'] as const) {
      const agent = roleAgent('mix', role, item, mode);
      assert.ok(agent.skills.includes(name), `${mode}.${role}`);
      assert.doesNotMatch(agent.systemPrompt, /web-game-playtest/);
      assert.ok(!agent.systemPrompt.includes(body), `${mode}.${role} must not inline the skill`);
    }
  }
});

test('QA uses the pinned CLI by absolute path without replacing built-in bash', () => {
  const qa = { ...defaults.presets.base.roles['qa-tester'], models: [] };
  const bin = join(realpathSync(new URL('./node_modules/.bin', import.meta.url)), 'playwright-cli');
  for (const mode of ['team', 'main'] as const) {
    const agent = roleAgent('mix', 'qa-tester', qa, mode);
    assert.ok(agent.tools.includes('bash'));
    assert.ok(!agent.memberExtensions.includes(reviewerBashEntry));
    assert.ok(agent.systemPrompt.includes(`NO_UPDATE_NOTIFIER=1 '${bin.replaceAll("'", `'\\''`)}'`));
    assert.match(agent.systemPrompt, /do not run playwright-cli from PATH, through `npx`, or via `playwright_cli\.sh`/);
    assert.equal(agent.systemPrompt.split('`npx`').length - 1, 1);
    assert.match(agent.systemPrompt, /--browser chromium; never use --headed/);
    assert.match(agent.systemPrompt, /snapshots and screenshots under artifacts\//);
  }
  assert.doesNotMatch(roleAgent('mix', 'task', { models: [] }).systemPrompt, /NO_UPDATE_NOTIFIER/);
});

test('QA reports a missing pinned CLI without offering a fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-team-no-playwright-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const isolated = join(dir, 'bundled-playwright.ts');
  copyFileSync(new URL('./bundled-playwright.ts', import.meta.url), isolated);
  const { bundledPlaywrightPaths, qaPlaywrightInstruction } = await import(pathToFileURL(isolated).href);
  assert.equal(bundledPlaywrightPaths(), null);
  const instruction = qaPlaywrightInstruction();
  assert.match(instruction, /Report the missing dependency and skip browser checks; do not substitute another CLI/);
  assert.match(instruction, /do not substitute another CLI or try `npx` or `playwright_cli\.sh`/);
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
  const local = loadSkills({ cwd: root, agentDir: getAgentDir(), skillPaths: [...repoSkills(root).dirs, roleSkillsDir], includeDefaults: false }).skills;
  for (const [i, name] of collisions.entries()) {
    assert.equal(local.find(s => s.name === name)?.filePath, paths[i]);
    assert.equal(skillCatalog(root).find(s => s.name === name)?.filePath, paths[i]);
  }
  assert.match(agent.systemPrompt, /Core skill blender-core:[\s\S]*Use the project workflow for blender-core\./);
  assert.ok(leadSkillArgs(undefined, root).every(arg => !inside(roleSkillsDir, arg) && arg !== roleSkillsDir));
  assert.ok(leadSkillArgs(collisions, root).includes(join(root, '.omp/skills', collisions[0])));
  assert.ok(leadSkillArgs(['blender-asset-qa'], root).every(arg => !inside(roleSkillsDir, arg) && arg !== roleSkillsDir));
});

test('repository preset restricts explicitly assigned skills and keeps unassigned skills shared', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-team-scoped-skills-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [folder, name] of [['.pi/skills', 'task-procedure'], ['.agents/skills', 'review-procedure'], ['.omp/skills', 'review-core'], ['.pi/skills', 'shared-workflow']]) {
    const dir = join(cwd, folder, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: A repository workflow.\n---\nUse ${name} for this role.\n`);
  }
  const dir = join(cwd, '.pi', 'teams');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'presets.json'), JSON.stringify({ version: 2, presets: {
    base: { roles: { task: { skills: ['task-procedure'] } } },
    mix: { roles: { reviewer: { optionalSkills: ['review-procedure'], core: ['review-core'] } } },
  } }));
  const catalog = presetCatalog(cwd);
  const roles = catalog.presets.mix;
  const assignments = catalog.repositorySkills.mix;
  assert.deepEqual({ ...assignments }, { task: ['task-procedure'], reviewer: ['review-procedure', 'review-core'] });
  const repo = repoSkills(cwd);
  for (const mode of ['main', 'team'] as const) {
    const agent = (role: string) => roleAgent('mix', role, roles[role], mode, repoSkillsForRole(repo, assignments, role));
    const task = agent('task');
    const reviewer = agent('reviewer');
    assert.ok(task.skills.includes('shared-workflow'));
    assert.ok(task.skills.includes('task-procedure'));
    assert.doesNotMatch(task.systemPrompt, /review-procedure|review-core/);
    assert.ok(!task.skills.some(name => name === 'review-procedure' || name === 'review-core'));
    assert.ok(reviewer.skills.includes('review-procedure'));
    assert.ok(reviewer.skills.includes('shared-workflow'));
    assert.ok(!reviewer.skills.includes('task-procedure'));
    assert.match(reviewer.systemPrompt, /Core skill review-core:/);
  }
  for (const wanted of [undefined, ['*']]) {
    const lead = leadSkillArgs(wanted, cwd, assignments);
    assert.ok(lead.includes(join(cwd, '.pi/skills/shared-workflow')));
    assert.ok(!lead.some(path => /task-procedure|review-procedure|review-core/.test(path)));
  }
});

test('real host skill directories and their symlink aliases are not repository skills', t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-team-home-skills-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const agent = join(home, 'agent');
  for (const [dir, name] of [[join(home, '.agents/skills'), 'user-skill'], [join(agent, 'skills'), 'agent-skill']]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Host skill.\n---\nUse this skill.\n`);
  }
  mkdirSync(join(home, '.pi'));
  symlinkSync(join(agent, 'skills'), join(home, '.pi/skills'), 'dir');
  const repo = repoSkills(home, agent);
  assert.deepEqual(repo.dirs, []);
  assert.deepEqual(repo.names, []);
  assert.deepEqual(repo.hostNames?.sort(), ['agent-skill', 'user-skill']);
  assert.ok(!isRepoSkill(home, join(home, '.agents/skills/user-skill/SKILL.md'), agent));
  assert.ok(!isRepoSkill(home, join(home, '.pi/skills/agent-skill/SKILL.md'), agent));
  assert.deepEqual(roleAgent('mix', 'reviewer', { models: [] }, 'main', repo).skills.sort(), ['agent-skill', 'user-skill']);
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
