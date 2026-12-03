import assert from 'node:assert/strict';
import test from 'node:test';
import { directCount, directWork, listedSkills, reportCheck, retroReport, roleSkills, skillAccess, skillScriptAccess, statsReport, type RunStat } from './stats.ts';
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

test('lead direct work excludes Git history/index actions, HAM coordination and member report reads', () => {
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
    'head -n 60 "/sessions/x/subagent-artifacts/123_pi-team.task_output.md"',
    'sed -n "35,60p" .pi/subagents/artifacts/123_task_output.md',
  ]) assert.equal(bash(command), false, command);
  for (const command of [
    'git status --short', 'git diff --cached', 'git apply fix.patch', 'git apply --cached --check fix.patch',
    'git add --dry-run .', 'git push -n', 'git tag', 'git tag --list', 'git stash list', 'git worktree list',
    'git add a; npm test', 'echo "git add a"', 'git add "$(make)"', 'git commit -m ok >file',
    'python3 -m hamster status', 'python3 -c "print(1)" herdr_agent_messenger.py', 'make -n',
    'cat /sessions/x/subagent-artifacts/123_task_output.md src/index.ts', 'sed -i "1d" subagent-artifacts/123_task_output.md',
  ]) assert.equal(bash(command), true, command);
  assert.equal(directWork('read', { path: '/file.ts' }), true);
  assert.equal(directWork('read', { path: '/skills/fluent-korean/SKILL.md' }), false);
  assert.equal(directWork('read', { path: '/sessions/x/subagent-artifacts/123_task_output.md' }), false);
  assert.equal(directWork('read', { path: '/sessions/x/subagent-artifacts/123_task_input.md' }), true);
  assert.equal(directWork('read', { path: './artifacts/foo_output.md' }), true);
  assert.equal(directWork('edit', {}), true);
  assert.equal(directWork('write', {}), true);
  assert.equal(directCount({ tools: { bash: 7, read: 9, write: 2, edit: 1 }, coordinationBash: 4 }), 15);
});

const recordedRun = (key: string, role = 'scout', extra: Partial<RunStat> = {}): RunStat => ({
  v: 1, team: 'retro-fixture', preset: 'mix', repo: 'fixture', role, key, sessionId: key, startedAt: 0, endedAt: 1,
  state: 'done', resumed: false, models: [], turns: 10, cost: 0, maxContext: 100_000,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, skills: { listed: [], listedChars: 0, read: [] }, ...extra,
});

test('the retrospective counts lead coordination separately, including legacy HAM/Git counts', () => {
  const lead = recordedRun('lead', 'orchestrator', {
    tools: { read: 13, bash: 18 }, coordinationBash: 4,
    coordination: { reports: { read: 6, bash: 1 }, ham: { bash: 2 }, git: { bash: 2 } },
  });
  assert.equal(directCount(lead), 16);
  const retro = retroReport(lead.team, [lead]);
  assert.match(retro, /direct work 16 \(bash 9, read 7\)/);
  assert.match(retro, /coordination \(member report reads 7, HAM 2, Git 2, legacy HAM\/Git 4\)/);
  assert.doesNotMatch(retro, /direct work calls/);
});

test('review and scout reports can provide the required content in another order and format', () => {
  const review = `**Verification:** Read widget.ts:18–45 using review-skill; no tests executed.
## P0–P2 Findings
### P1: Unchecked selection
widget.ts:31 returns before validating the selection.
Artifact paths: none
### Verdict
Request changes.
- Files modified: none`;
  const scout = `## Answer
index.ts:240 dispatches the action.
## What I checked
Read index.ts and the linked command docs.
No risks identified.
No files changed.
No artifacts were produced.`;
  assert.deepEqual(reportCheck(review, ['review-skill']).missing, []);
  assert.deepEqual(reportCheck(review, ['review-skill']).skills, ['review-skill']);
  assert.deepEqual(reportCheck(scout).missing, []);
  const runs = [recordedRun('scout-1', 'scout', { report: reportCheck(scout) }), recordedRun('reviewer-1', 'reviewer', { report: reportCheck(review) })];
  assert.doesNotMatch(retroReport(runs[0].team, runs), /report not in the standard form/);
});

test('an empty section or a path citation alone does not provide required report content', () => {
  const report = `## Verdict
Request changes.
## Checks
## Context
Looked at the widget selection flow.
## Findings (P0–P2)
### P1: widget.ts:31 has an unchecked branch.
## Files inspected
widget.ts:18–45
\`\`\`md
## Artifacts
fake report section
\`\`\``;
  assert.deepEqual(reportCheck(report).missing, ['Checks', 'Changed files', 'Artifacts']);
  const short = reportCheck('Result: yes\nChecks: none\nOpen issues: none\nChanges: none\nArtifacts: none');
  assert.doesNotMatch(retroReport('retro-fixture', [recordedRun('scout-1', 'scout', { report: short })]), /no report/);
});

test('the scout re-spawn signal needs at least half the smaller read set, and ignores revivals', () => {
  const a = recordedRun('scout-1', 'scout', { startedAt: 0, endedAt: 1, readPaths: ['a', 'a', 'b', 'c', 'd', 'e', 'f'] });
  const disjoint = recordedRun('scout-2', 'scout', { startedAt: 2, endedAt: 3, readPaths: ['x', 'y'] });
  const below = recordedRun('scout-3', 'scout', { startedAt: 4, endedAt: 5, readPaths: ['a', 'g', 'h'] });
  const half = recordedRun('scout-4', 'scout', { startedAt: 6, endedAt: 7, readPaths: ['b', 'b', 'z'] });
  const resumed = recordedRun('scout-5', 'scout', { startedAt: 8, endedAt: 9, resumed: true, readPaths: ['a', 'b', 'c'] });
  const old = recordedRun('scout-6');
  assert.doesNotMatch(retroReport(a.team, [a, disjoint, below, resumed, old]), /resuming one would have avoided rereading/);
  const signal = retroReport(a.team, [a, disjoint, below, half, resumed, old]);
  assert.match(signal, /scout runs scout-1 and scout-4 overlapped on 1 of 2 distinct read paths in the smaller set \(threshold ≥50%\)/);
  assert.equal(signal.match(/overlapped on/g)?.length, 1);
});

test('a resumed original retains its one fresh launch, not another role spawn', () => {
  const original = recordedRun('task-1', 'task', { resumed: true, brief: { chars: 150, missing: [] } });
  const revival = recordedRun('task-2', 'task', { resumed: true });
  const fresh = recordedRun('task-3', 'task');
  const legacy = recordedRun('task-4', 'task', { task: 'You are reviving a previous subagent conversation. Original run: member-1' });
  assert.doesNotMatch(retroReport(original.team, [original, revival, legacy]), /avoided rereading/);
  // Without recorded reads, two fresh members of a role are not evidence of a missed resume.
  assert.doesNotMatch(retroReport(original.team, [original, revival, fresh, legacy]), /avoided rereading/);
});

test('fresh members of one role are flagged only when sequential and reading the same files', () => {
  const at = (start: number, end: number) => ({ startedAt: start, endedAt: end });
  const first = recordedRun('mobile-dev-1', 'mobile-dev', { ...at(0, 100), readPaths: ['a', 'b', 'c'] });
  const parallel = recordedRun('mobile-dev-2', 'mobile-dev', { ...at(50, 150), readPaths: ['a', 'b', 'c'] });
  const other = recordedRun('mobile-dev-3', 'mobile-dev', { ...at(200, 300), readPaths: ['x', 'y'] });
  assert.doesNotMatch(retroReport(first.team, [first, parallel, other]), /avoided rereading/);
  const again = recordedRun('mobile-dev-4', 'mobile-dev', { ...at(400, 500), readPaths: ['a', 'b', 'z'] });
  const signal = retroReport(first.team, [first, parallel, other, again]);
  assert.match(signal, /mobile-dev runs mobile-dev-1 and mobile-dev-4 overlapped on 2 of 3/);
  assert.match(signal, /mobile-dev runs mobile-dev-2 and mobile-dev-4 overlapped/);
  assert.doesNotMatch(signal, /mobile-dev-1 and mobile-dev-2/);
});
