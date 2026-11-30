import assert from 'node:assert/strict';
import test from 'node:test';
import { directCount, directWork, listedSkills, retroReport, roleSkills, skillAccess, skillScriptAccess, statsReport, type RunStat } from './stats.ts';
import { blenderSkillsDir } from './skills.ts';
import { join } from 'node:path';

test('global and project AGENTS paths and inlined core skills count as listed', () => {
  const prompt = [
    '<available_skills><skill><name>role-doc</name><location>/skills/role-doc/SKILL.md</location></skill></available_skills>',
    '<project_instructions path="/home/tester/.pi/agent/AGENTS.md">Read `~/.agents/skills/fluent-korean/SKILL.md` before writing in Korean.</project_instructions>',
    '<project_instructions path="/repo/AGENTS.md">Read ./skills/local/SKILL.md and `/repo/with a space/handbook/SKILL.md`.</project_instructions>',
    '<project_instructions path="/repo/guide.md">Read ./skills/not-agents/SKILL.md.</project_instructions>',
    'Core skill render: this is how you work in this role, so follow it. Its whole text is below; do not read its SKILL.md again. Its other files are in /skills/render; resolve its relative paths there.',
    'Example text outside instructions: /skills/not-listed/SKILL.md',
  ].join('\n');
  const found = listedSkills(prompt);
  assert.deepEqual(found.skills.map(s => s.name), ['role-doc', 'fluent-korean', 'local', 'handbook', 'render']);
  assert.deepEqual(found.core, ['render']);
  assert.equal(found.skills.find(s => s.name === 'fluent-korean')?.dir, `${process.env.HOME ?? '~'}/.agents/skills/fluent-korean`);
  const read = ['fluent-korean', 'local', 'render'].map(name => {
    const skill = found.skills.find(s => s.name === name)!;
    const [access] = skillAccess('read', { path: `${skill.dir}/SKILL.md` }, found.skills).skills;
    return { name: access.name, partial: access.partial, turn: 1, chars: 100 };
  });
  const run = { role: 'task', skills: { listed: found.skills.map(s => s.name), core: found.core, read } } as RunStat;
  const { uses } = roleSkills([run], 'task');
  for (const name of ['fluent-korean', 'local', 'render']) {
    assert.deepEqual(uses.find(use => use.name === name), { name, listed: 1, read: 1, used: 1, readChars: 100, unlisted: 0 });
  }
});

const qa = { name: 'blender-asset-qa', dir: join(blenderSkillsDir, 'blender-asset-qa') };
const runner = { name: 'blender-core', dir: join(blenderSkillsDir, 'blender-core') };
const check = { name: qa.name, file: 'qa_check.py' };
const run = { name: runner.name, file: 'run_in_blender.py' };

test('shell commands attribute the runner and target script, including quoted and variable paths', () => {
  const extract = (command: string) => skillScriptAccess('bash', { command }, [qa, runner]);
  assert.deepEqual(extract('blender -b scene.blend -P "/some skills/blender-asset-qa/scripts/qa_check.py" -- --profile game'), [check]);
  assert.deepEqual(extract('S="/some skills/blender-asset-qa"; blender -b scene.blend --python="$S/scripts/qa_check.py"'), [check]);
  assert.deepEqual(extract('D=/skills; S="$D/blender-asset-qa"; python3 "$D/blender-core/scripts/run_in_blender.py" --blend in.blend "${S}/scripts/qa_check.py"'), [run, check]);
  assert.deepEqual(extract('python3 -c \'import runpy; runpy.run_path("/skills/blender-asset-qa/scripts/qa_check.py")\''), [check]);
  assert.deepEqual(extract('env PYTHONDONTWRITEBYTECODE=1 /scripts/blender-asset-qa/scripts/qa_check.py'), [check]);
  assert.deepEqual(extract('python3 ./role-skills/unlisted/scripts/extra.py'), [{ name: 'unlisted', file: 'extra.py' }]);
  assert.deepEqual(extract('cat /skills/blender-asset-qa/scripts/qa_check.py; echo /skills/blender-asset-qa/scripts/qa_check.py; python3 /project/artifacts/crate/scripts/build.py'), []);
  assert.deepEqual(skillScriptAccess('read', { path: `${qa.dir}/scripts/qa_check.py` }, [qa]), []);
});

test('MCP Python attributes named paths and imports from a skill path installed earlier in the call', () => {
  const extract = (code: string) => skillScriptAccess('mcp__blender__execute_blender_code', { code }, [qa, runner]);
  assert.deepEqual(extract(`import sys, importlib; sys.path.insert(0, r"${qa.dir}/scripts")\nimport qa_check; importlib.reload(qa_check); print(qa_check.run())`), [check]);
  assert.deepEqual(extract(`import sys\nfolder = "${qa.dir}/scripts"\nsys.path.append(folder)\nfrom qa_check import run as check\nimport qa_check as qa, review_shots, os`), [check, { name: qa.name, file: 'review_shots.py' }]);
  assert.deepEqual(extract(`sys.path.append("${qa.dir}/scripts"); importlib.import_module('qa_check')`), [check]);
  assert.deepEqual(extract('import runpy; runpy.run_path("/skills/blender-asset-qa/scripts/qa_check.py")'), [check]);
  assert.deepEqual(extract(`import qa_check\nsys.path.append("${qa.dir}/scripts")\nimport os, unknown\n# import qa_check`), []);
});

test('runs use a skill when they read it whole or run its script, without changing the read count', () => {
  const base: RunStat = { v: 1, team: 'scripts', preset: 'mix', repo: 'fixture', role: 'modeler', key: 'modeler-1', sessionId: 'fixture',
    startedAt: 0, endedAt: 1, state: 'done', resumed: false, models: [], turns: 1, maxContext: 0, cost: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, skills: { listed: [qa.name, 'unused'], listedChars: 0, read: [] } };
  const script = { ...check, turn: 1 };
  const scripted: RunStat = { ...base, skills: { ...base.skills, scripts: [script] } };
  const both: RunStat = { ...base, skills: { ...base.skills, read: [{ name: qa.name, turn: 1, chars: 100 }], scripts: [script] } };
  const runs = [base, base, scripted, scripted, both];
  assert.deepEqual(roleSkills(runs, 'modeler').uses[0], { name: qa.name, listed: 5, read: 1, used: 3, readChars: 100, unlisted: 0 });
  const report = statsReport(runs, 'modeler');
  assert.match(report, /read \(runs read\/listed\): blender-asset-qa 1\/5/);
  assert.match(report, /scripts run: blender-asset-qa\/qa_check\.py ×3/);
  assert.match(report, /adopted \(used in half or more\): blender-asset-qa/);
  assert.match(report, /retire candidates \(listed 5\+ runs, never used\): unused\n?$/);
  const retro = retroReport('scripts', [{ ...scripted, report: { chars: 100, missing: [], skills: [qa.name] } }]);
  assert.match(retro, /skills read none; scripts run: blender-asset-qa\/qa_check\.py ×1; 1 listed never used/);
  assert.doesNotMatch(retro, /report names skills/);
});

test('lead direct work excludes only Git history/index actions and HAM coordination', () => {
  const bash = (command: string) => directWork('bash', { command });
  for (const command of [
    'git commit -m "fix: do this; then that"', 'git apply --cached fix.patch', 'git add .',
    'git -C /repo merge feature', 'git rebase --continue', 'git cherry-pick 123', 'git push origin branch',
    'git tag v2', 'git stash push', 'git worktree add /tmp/test', 'git worktree remove /tmp/test',
    'cd "/some repo" && git add README.md && git commit -m approved',
    'GIT_EDITOR=true /usr/bin/git --git-dir=.git rebase --continue',
    'python3 "$HOME/.agents/skills/herdr-agent-messenger/scripts/herdr_agent_messenger.py" status',
    'herdr_agent_messenger.py state', 'env -u PANE python3 -m ham status',
    'cat ~/.agents/skills/fluent-korean/SKILL.md',
  ]) assert.equal(bash(command), false, command);
  for (const command of [
    'git status --short', 'git diff --cached', 'git apply fix.patch', 'git apply --cached --check fix.patch',
    'git add --dry-run .', 'git push -n', 'git tag', 'git tag --list', 'git stash list', 'git worktree list',
    'git add a; npm test', 'echo "git add a"', 'git add "$(make)"', 'git commit -m ok >file',
    'python3 -m hamster status', 'python3 -c "print(1)" herdr_agent_messenger.py', 'make -n',
  ]) assert.equal(bash(command), true, command);
  assert.equal(directWork('read', { path: '/file.ts' }), true);
  assert.equal(directWork('read', { path: '/skills/fluent-korean/SKILL.md' }), false);
  assert.equal(directWork('edit', {}), true);
  assert.equal(directWork('write', {}), true);
  assert.equal(directCount({ tools: { bash: 7, read: 9, write: 2, edit: 1 }, coordinationBash: 4 }), 15);
});
