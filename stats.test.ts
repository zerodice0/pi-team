import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { briefCheck, criteriaHeading, recordedBrief, reportCheck } from './brief-report.ts';
import { directCount, directWork, leadCheckMayRunLong } from './lead-bash.ts';
import { countTool, recordAccess, recordBrief, skillAccess, skillScriptAccess, toolAccess } from './run-record.ts';
import { listedSkills } from './skill-list.ts';
import { memberRunSignals, retroReport, roleSkills, statsReport, withModes } from './stats-report.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readJson, type Participant, type Team } from './registry.ts';
import { runPath, statsDir, trackRun, type RunStat } from './stats.ts';
import { blenderSkillsDir } from './skills.ts';
import { classifyLeadBash, leadBashBreakdown } from './lead-bash.ts';
import { join } from 'node:path';

test('retro shows sent checkpoint notices and suggests scoping only repository skills never read', () => {
  const members = Array.from({ length: 5 }, (_, i): RunStat => recordedRun(`task-${i + 1}`, 'task', {
    sessionId: `session-${i + 1}`,
    skills: { listed: ['unused', 'partly', 'reference', 'role-only'], listedChars: 0,
      sources: { unused: ['repository'], partly: ['repository'], reference: ['repository'], 'role-only': ['role'] },
      read: i ? [] : [{ name: 'partly', turn: 1, chars: 5, kind: 'partial', partial: true }],
      docs: i ? [] : [{ name: 'reference', turn: 1, file: 'references/a.md', kind: 'reference' }] },
    checkpoints: i ? undefined : [{ at: 1000, level: 1, mailId: 'm', compactions: 5, cost: 1, turns: 10 }],
  }));
  assert.deepEqual(memberRunSignals(members), [
    'task-1 (task) sent 1 checkpoint notice: level 1 at $1.00, 10 turns, 5 compactions.',
    'Repository skill unused was listed to 5 members and never read: consider assigning it to the roles that need it in .pi/teams/presets.json.',
  ]);
  assert.equal(memberRunSignals(members.slice(0, 4)).length, 1);
  assert.match(retroReport(members[0].team, members), /## Signals\n- task-1.*checkpoint notice.*\n- Repository skill unused/);
});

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

test('stats tell native runtime runs from earlier ones by their session id, and leave the lead out', () => {
  const base: RunStat = { v: 1, team: 'rt', preset: 'mix', repo: 'fixture', role: 'task', key: 'task-1', sessionId: '01a2b3c4-5d6e-7f80',
    startedAt: 0, endedAt: 1, state: 'done', resumed: false, models: [], turns: 1, maxContext: 0, cost: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, skills: { listed: [], listedChars: 0, read: [] } };
  const runs: RunStat[] = [base, { ...base, sessionId: 'r-mpq3k1x-a1b2c3' }, { ...base, sessionId: 'r-mpq3k1y-00ff00' }, { ...base, role: 'orchestrator', sessionId: 'r-mpq3k1z-00ff00' }];
  assert.match(statsReport(runs), /^member runs by runtime: 2 native, 1 earlier backends$/m);
  assert.doesNotMatch(statsReport([runs[3]]), /by runtime/);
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
  assert.match(report, /retire candidates \(listed 5\+ runs, never used\): unused$/m);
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
    'cat ~/.agents/skills/fluent-korean/SKILL.md', 'git status --short', 'git diff --cached', 'git log -1 --format=%B',
    'head -n 60 "$HOME/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/result.md"',
    'sed -n "35,60p" /home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/result.md',
  ]) assert.equal(bash(command), false, command);
  for (const command of [
    'git apply fix.patch', 'git apply --cached --check fix.patch',
    'git add --dry-run .', 'git push -n', 'git tag', 'git tag --list', 'git stash list', 'git worktree list',
    'git add a; npm test', 'echo "git add a"', 'git add "$(make)"', 'git commit -m ok >file',
    'python3 -m hamster status', 'python3 -c "print(1)" herdr_agent_messenger.py', 'make -n',
    'sed -i "1d" /home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/result.md',
  ]) assert.equal(bash(command), true, command);
  assert.equal(directWork('read', { path: '/file.ts' }), true);
  assert.equal(directWork('read', { path: '/skills/fluent-korean/SKILL.md' }), false);
  assert.equal(directWork('read', { path: '/home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/result.md' }), false);
  assert.equal(directWork('read', { path: '/home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/brief.md' }), true);
  assert.equal(directWork('read', { path: './artifacts/foo_output.md' }), true);
  assert.equal(directWork('edit', {}), true);
  assert.equal(directWork('write', {}), true);
  assert.equal(directCount({ tools: { bash: 7, read: 9, write: 2, edit: 1 }, coordinationBash: 4 }), 15);
});

test('coordination supports a cwd prefix, literal HAM bodies, script bindings and output trimming', () => {
  const script = '$HOME/.agents/skills/herdr-agent-messenger/scripts/herdr_agent_messenger.py';
  const body = '"$(cat <<\'TAG\'\nUpdate: $(these are literal bytes); `date`; > matter\nTAG\n)"';
  const cases: [string, ReturnType<typeof classifyLeadBash>][] = [
    [`cd '/some repo'; H="${script}"; python3 -u "$H" send --message ${body} 2>&1 | head -30`, 'ham'],
    [`cd /repo && H="python3 ${script}"; $H list | grep -Ei 'runner|status' | tail -n 2`, 'ham'],
    [`H="${script}"; "$H" list`, 'ham'],
    ['H="/some dir/herdr_agent_messenger.py"; python3 "$H" status', 'ham'],
    ['H="/some dir/herdr_agent_messenger.py"; python3 $H status', undefined],
    ['cd -- /repo; git commit -m "approved" 2>&1 | tail -n3 | cut -c 1-80', 'git'],
    ['python3 -m ham list | head; git add README.md', 'mixed'],
    ['cd /repo; pgrep -fl "emulator|xcodebuild"; date +%H:%M:%S; ps -axo pid,etime,command | grep -E build; tail -30 artifacts/notes.md', 'watch'],
    ['ls artifacts 2>/dev/null; sed -n "2,5p" notes.md | cut -c1-40; cat notes.md | wc -l; sleep 3', 'watch'],
    ['cat /home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/result.md src/index.ts', undefined],
    [`sleep 60; H="${script}"; python3 "$H" status`, 'mixed-activity'],
    ['cd /repo; git push | grep done status.log', 'mixed-activity'],
    ['cd /repo; git push | tee push.log', 'mixed-work'],
    ['cd /repo; git push; date', 'mixed-activity'],
    [`H="${script}"; git push`, undefined],
    [`H="${script}"; python3 '$H' status`, undefined],
    ['git commit -m "$(cat file)"', undefined],
    ['git commit -m "$(cat <<TAG\n$(date)\nTAG\n)"', undefined],
    ['git commit -m "$(cat <<\'TAG\'\nTAG\nmake\nTAG\n)"', undefined],
    ['git commit -m "${BODY:-$(date)}"', undefined],
    ['git commit -m "$(cat <<\'TAG\'\nmessage\nTAG\n)"; make', 'mixed-work'],
    ['date +%H:%M; tail log > output.txt', undefined],
    ['date -s now; ps', 'mixed-work'],
    ['sed -n "1p" -e "w out" log', undefined],
    ['ps | grep "$(date)"', undefined],
    ['ps & pgrep something', undefined],
  ];
  for (const [command, bucket] of cases) {
    assert.equal(classifyLeadBash(command), bucket, command);
    assert.equal(directWork('bash', { command }), bucket === undefined || bucket === 'watch' || bucket === 'mixed-work', command);
  }
});

test('watch calls inspect only processes, time, or member notes, logs and artifacts', () => {
  for (const command of [
    'cat notes-draft.md /tmp/member.log', 'tail -n 5 /tmp/*.log | grep -Ev debug',
    'grep -A2 -e warning -e failed artifacts/run.log notes.md', 'grep -rn missing artifacts/',
    'sed -n "1,20p" -- ~/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/events.jsonl',
    'wc -lc /home/user/.pi/agent/teams/t-1/runs/r-abc12345-0000ff/status.json',
    'ls -lt "$HOME/.pi/agent/teams/t-1/runs" | head -2',
    'date -u +%H:%M; pgrep -fl xcodebuild; ps aux | grep -v grep; sleep .5',
  ]) {
    assert.equal(classifyLeadBash(command), 'watch', command);
    assert.equal(directWork('bash', { command }), true, command);
  }
  for (const command of [
    'cat src/index.ts', 'grep -rn foo src/', 'ls -l src/', 'ls -lt', 'head -n3 notes.md script.py',
    'grep -e failed notes.md src/index.ts', 'grep -f src/patterns notes.md', 'ls artifacts src',
    'cat artifacts/../src/file.ts', 'cat "artifacts/$PATH_TO_FILE"',
    'ps -M src/core', 'pgrep -F src/pids worker',
  ]) {
    assert.equal(classifyLeadBash(command), undefined, command);
    assert.equal(directWork('bash', { command }), true, command);
  }
});

test('mixed commands are separate and a measured long test stays direct work', () => {
  const tests = [
    ['cat ~/.agents/skills/example/SKILL.md && npm test', 'mixed-work'],
    ['cat ~/.pi/agent/teams/example/lead.json', 'team'],
    ['git status --short && git diff --check && git log -1 --format=%B', 'acceptance'],
    ['npx tsc --noEmit -p .', 'build'], ['npm test', 'test'],
    ['node --test one.test.ts two.test.ts', 'test'],
    ['git status --short && cat source.ts', 'mixed-work'],
    ['date +%H:%M; grep -n foo src/index.ts; tail -3 notes.md', 'mixed-work'],
    ['ps | grep foo src/index.ts', 'mixed-work'], ['ps | grep -r foo', 'mixed-work'], ['ps | cut -f1 src/data.tsv', 'mixed-work'],
  ];
  for (const [command, category] of tests) assert.equal(classifyLeadBash(command), category, command);
  const check = { command: 'node --test one.test.ts' };
  assert.equal(leadCheckMayRunLong('bash', check), true);
  assert.equal(classifyLeadBash(check.command, 1200), 'acceptance');
  assert.equal(directWork('bash', check, 1200), false);
  assert.equal(classifyLeadBash(check.command, 30_001), 'test');
  assert.equal(directWork('bash', check, 30_001), true);
  const run = recordedRun('lead', 'orchestrator', { tools: { bash: 24 },
    leadBash: { build: 1, test: 1, acceptance: 2, 'mixed-work': 20 } });
  const result = retroReport(run.team, [run]);
  assert.match(result, /builds 1, tests 1.*acceptance checks 2.*mixed shell calls 20 with work/);
  assert.match(result, /20 mixed calls containing work.*acceptance calls/);
});

test('ANSI-C quotes are not classified, including after a line continuation', () => {
  const bypass = String.raw`git commit -m $'\'' ; rm -rf y ; git commit -m \'`;
  for (const command of [bypass, "git commit -m $\\\n'hello'", "cat $'notes.md'"]) {
    assert.equal(classifyLeadBash(command), undefined, command);
    assert.equal(directWork('bash', { command }), true, command);
  }
  assert.equal(classifyLeadBash(`git commit -m "literally $' inside double quotes"`), 'git');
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

test('watch calls are separate and only frequent watching triggers a retrospective signal', () => {
  const lead = recordedRun('lead', 'orchestrator', {
    tools: { bash: 23 }, coordination: { ham: { bash: 3 } }, watchBash: 10,
  });
  assert.equal(directCount(lead), 10);
  const retro = retroReport(lead.team, [lead]);
  assert.match(retro, /coordination \(HAM 3\); watch calls 10/);
  assert.match(retro, /wait for the member's completion notice, or check status once/);
  assert.doesNotMatch(retro, /direct work calls/);
  assert.doesNotMatch(retroReport(lead.team, [{ ...lead, watchBash: 9 }]), /instead of polling/);
});

test('cost ratio signals only flag runs at least twice their other-team role average', () => {
  const past = [1, 2, 3].map((cost, i) => recordedRun(`past-${i}`, 'scout', { team: `earlier-${i}`, cost }));
  const retro = (cost: number) => retroReport('retro-fixture', [recordedRun('mine', 'scout', { cost }), ...past]);
  assert.match(retro(4), /scout cost 2\.0x its average over 3 runs in other teams/);
  assert.doesNotMatch(retro(3.99), /scout cost .*x/);
  assert.doesNotMatch(retro(1), /scout cost .*x/);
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

test('Korean report headings accept qualified checks and findings without requiring files for read-only roles', () => {
  for (const heading of ['확인한 항목', '확인한 것', '확인하지 못한 항목', '확인하지 못한 것', '미확인', '못 본 것', '못 본 캡처', '확인한 것과 하지 않은 것']) {
    for (const findings of ['발견 사항', '발견 목록', '지적', '지적 목록']) {
      const report = `## 판정: 통과\n## ${findings}\n없음\n## ${heading}\n파일을 읽었습니다.`;
      assert.deepEqual(reportCheck(report, [], false).missing, []);
      assert.deepEqual(reportCheck(report).missing, ['Changed files', 'Artifacts']);
      for (const changed of ['바꾼 파일', '바뀐 파일']) {
        assert.deepEqual(reportCheck(`${report}\n## ${changed}: 없음\n## 산출물: 없음`).missing, []);
      }
    }
  }
  assert.deepEqual(reportCheck('## 판정: 통과\n## 확인한 항목: 코드\n## 확인하지 못한 항목: 실기기', [], false).missing, ['Open issues']);
});

test('the Task: prefix is removed without eating the first letters of the brief', () => {
  // Only the prefix goes: a leading t of the brief itself must stay, so "t.md" is still a file reference.
  assert.equal(briefCheck('Task: t.md').unchecked, 'file reference');
  assert.equal(briefCheck('Task:\tt.md').unchecked, 'file reference');
});

test('shared criteria appended to a task do not change its form or file-reference check', () => {
  const criteria = `${criteriaHeading}\n\n**Goal:** ship\n**Done when:** tests pass\n`;
  const withCriteria = (task: string) => `${task}\n\n${criteria}`;
  const ref = 'Task: Read `/never/exists/brief.md` in full and do the work it describes.';
  assert.deepEqual(briefCheck(withCriteria(ref)), { chars: withCriteria(ref).length, missing: [], unchecked: 'file reference' });
  // A criteria heading is not a task heading: the eight missing headings still show up.
  assert.deepEqual(briefCheck(withCriteria('Fix the bug.')).missing, briefCheck('Fix the bug.').missing);
  assert.equal(briefCheck(withCriteria('Fix the bug.')).missing.length, 8);
  const full = '## Goal\n## Background\n## Read first\n## Do\n## Do not\n## Done when\n## Limits\n## Report';
  assert.deepEqual(briefCheck(withCriteria(full)).missing, []);
});

test('Korean briefs and file-only references are measured separately without opening the file', () => {
  const inline = 'Task: ## 목표\n**배경:** 예시\n## 먼저 읽을 것\n## 할 일\n## 하지 말 것\n## 완료 조건\n## 제한 사항\n## 보고 형식';
  assert.deepEqual(briefCheck(inline).missing, []);
  const ref = 'Task: Read `/never/exists/brief.md` in full and do the work it describes. It is the complete scope.';
  assert.deepEqual(briefCheck(ref), { chars: ref.length, missing: [], unchecked: 'file reference' });
  assert.equal(briefCheck('Read /never/exists/brief.md').unchecked, 'file reference');
  assert.equal(briefCheck('Read /never/exists/brief.md and change the workflow.').unchecked, undefined);
  const run = recordedRun('task-1', 'task', { brief: briefCheck(ref) });
  const retro = retroReport(run.team, [run]);
  assert.match(retro, /brief unchecked \(file reference\)/);
  assert.doesNotMatch(retro, /not in the standard form/);
});

test('briefs are judged against the worktree form by mode: team records fill older records, and an unknown mode is not a failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-team-modes-'));
  try {
    const team = (id: string, kind?: 'main' | 'worktree', archived = false) => {
      const folder = join(dir, ...archived ? ['archive'] : [], id);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'team.json'), JSON.stringify({ id, preset: 'mix', ...kind ? { kind } : {} }));
    };
    team('solo', 'main');
    team('legacy-work'); // a team record from before the kind field is a worktree team
    team('closed', 'main', true);
    const short = briefCheck('Fix the bug in parser.ts.');
    const full = briefCheck('## Goal\n## Background\n## Read first\n## Do\n## Do not\n## Done when\n## Limits\n## Report');
    const file = briefCheck('Read /never/exists/brief.md');
    const run = (key: string, extra: Partial<RunStat>) => recordedRun(key, 'task', extra);
    const stored = run('stored', { team: 'solo', teamKind: 'main', brief: short });
    // Written before teamKind was stored: the mode comes from the team record.
    const oldMain = run('old-main', { team: 'solo', brief: short });
    const oldArchived = run('old-archived', { team: 'closed', brief: short });
    const oldWork = run('old-work', { team: 'legacy-work', brief: short });
    const worktree = run('worktree', { team: 'legacy-work', teamKind: 'worktree', brief: short });
    // No mode and no team record: neither a pass nor a failure unless the brief is complete or a file reference.
    const unknownShort = run('unknown-short', { team: 'gone', brief: short });
    const unknownFull = run('unknown-full', { team: 'gone', brief: full });
    const unknownFile = run('unknown-file', { team: 'gone', brief: file });
    assert.equal(recordedBrief(stored), undefined);
    assert.equal(recordedBrief(worktree), short);
    assert.equal(recordedBrief(oldMain), undefined, 'a record with no mode and a lacking brief is not judged');
    assert.equal(recordedBrief(run('old-full', { brief: full })), full, 'a complete brief of unknown mode is still a pass');
    assert.equal(stored.brief, short, 'the saved measurement is untouched');
    const withModesOf = withModes([stored, oldMain, oldArchived, oldWork, unknownShort], dir);
    assert.deepEqual(withModesOf.map(r => r.teamKind), ['main', 'main', 'main', 'worktree', undefined]);
    assert.equal(oldMain.teamKind, undefined, 'the input record is not modified');

    const only = (runs: RunStat[]) => statsReport(runs, 'task', dir);
    const mainOnly = only([stored, oldMain, oldArchived]);
    assert.doesNotMatch(mainOnly, /briefs in the standard form/);
    assert.match(mainOnly, /briefs of main-mode runs, not checked against the standard form: 3/);
    assert.doesNotMatch(retroReport('solo', [stored, oldMain], dir), /not in the standard form/);
    assert.match(retroReport('solo', [stored, oldMain], dir), /2 briefs of main-mode runs were not checked/);

    const mixed = only([stored, oldMain, oldWork, worktree, unknownShort, unknownFull, unknownFile]);
    // Judged: two worktree failures, one complete unknown-mode brief; the file reference is reported separately.
    assert.match(mixed, /briefs in the standard form: 1\/3/);
    assert.match(mixed, /briefs unchecked \(file reference\): 1/);
    assert.match(mixed, /main-mode runs, not checked against the standard form: 2/);
    assert.match(mixed, /unknown mode that lack standard headings, not counted as failures.*: 1/);
    assert.match(retroReport('legacy-work', [oldWork, worktree], dir), /2 of 2 briefs were not in the standard form/);

    const unknownOnly = only([unknownShort]);
    assert.doesNotMatch(unknownOnly, /briefs in the standard form/);
    const draft = retroReport('gone', [unknownShort, unknownFull], dir);
    assert.doesNotMatch(draft, /brief not in the standard form|briefs were not in the standard form/);
    assert.match(draft, /1 briefs lacking standard headings come from runs of unknown mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a final answer pointing to a full report leaves its contents unchecked and preserves structured failures', () => {
  const result = 'Request changes: P1 missing guard.\nFull report: `/never/exists/guide.md`';
  for (const ref of [result, '수정 필요.\n- **전체 보고서:** `artifacts/review report.md`']) {
    assert.deepEqual(reportCheck(ref, ['guide']), { chars: ref.length, missing: [], unchecked: 'file reference' });
  }
  assert.equal(reportCheck('Full report: none').unchecked, undefined);
  const evidence = { criteriaSatisfied: [{ id: 'criterion-1', status: 'not-satisfied', evidence: 'P1' }],
    commandsRun: [{ command: 'test', result: 'failed', summary: 'P1' }] };
  const report = reportCheck(`${result}\n\n\`\`\`acceptance-report\n${JSON.stringify(evidence)}\n\`\`\``);
  assert.deepEqual(report.structured, { failed: 1, notRun: 0, unmet: 1 });
  const run = recordedRun('task-1', 'task', { report });
  const retro = retroReport(run.team, [run]);
  assert.match(retro, /report unchecked \(file reference\)/);
  assert.doesNotMatch(retro, /reports? (were )?not in the standard form|no report/);
  assert.match(retro, /Failed checks in structured reports: task-1 \(1\)/);
});

test('valid structured report evidence fills sections without concealing failed or unrun checks', () => {
  const body = { criteriaSatisfied: [{ id: 'criterion-1', status: 'not-satisfied', evidence: 'Fixture mismatch' }],
    changedFiles: [], residualRisks: [], commandsRun: [
      { command: 'node --test', result: 'failed', summary: 'Fixture mismatch' },
      { command: 'npx tsc', result: 'not-run', summary: 'Dependency missing' },
    ] };
  const block = (value: object) => `\n\`\`\`acceptance-report\n${JSON.stringify(value)}\n\`\`\``;
  const report = reportCheck(`## 산출물: 없음${block(body)}`);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.structured, { failed: 1, notRun: 1, unmet: 1 });
  for (const invalid of [{ ...body, changedFiles: 'none' }, { ...body, commandsRun: [{ command: 'tsc', result: 'done', summary: 'fake' }] }]) {
    assert.equal(reportCheck(block(invalid)).structured, undefined);
    assert.ok(reportCheck(block(invalid)).missing.includes('Checks'));
  }
  for (const alias of ['검사', '확인 결과']) {
    assert.deepEqual(reportCheck(`결과: 완료\n## ${alias}\n코드를 읽었습니다.\n## 미해결 문제\n없음`, [], false).missing, []);
  }
  const run = recordedRun('task-1', 'task', { report });
  const retro = retroReport(run.team, [run]);
  assert.match(retro, /Failed checks in structured reports: task-1 \(1\)/);
  assert.match(retro, /Checks not run in structured reports: task-1 \(1\)/);
});

test('legacy main-team reports use a captured preset or the recorded repository, never the current directory', t => {
  const teams = mkdtempSync(join(tmpdir(), 'pi-team-report-preset-'));
  t.after(() => rmSync(teams, { recursive: true, force: true }));
  const team = 'main-legacy';
  const dir = join(teams, 'archive', team);
  const repo = join(teams, 'repo');
  const settings = join(repo, '.pi', 'teams');
  const model = { models: ['test/fixture:low'] };
  // The preset reuses a built-in name, so the repository's `task` is an existing role and keeps its tools.
  const preset = { mix: { orchestrator: model, auditor: { ...model, readOnly: true }, task: model } };
  mkdirSync(dir, { recursive: true });
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(dir, 'team.json'), JSON.stringify({ id: team, kind: 'main', repo, preset: 'mix' }));
  writeFileSync(join(settings, 'presets.json'), JSON.stringify(preset));
  const report = { chars: 150, missing: ['Changed files', 'Artifacts'] };
  const runs = ['auditor', 'task', 'unknown'].map(role => recordedRun(role, role, { team, preset: 'mix', report }));
  const retro = () => retroReport(team, runs, teams);
  assert.match(retro(), /2 of 3 reports were not in the standard form/);

  writeFileSync(join(dir, 'team.json'), JSON.stringify({ id: team, kind: 'main', preset: 'mix' }));
  assert.match(retro(), /3 of 3 reports were not in the standard form/);
  writeFileSync(join(dir, 'preset.json'), JSON.stringify(preset));
  assert.match(retro(), /2 of 3 reports were not in the standard form/);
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


test('lead telemetry preserves the work threshold and records mixed verification categories', () => {
  const command = 'git merge topic && node --test one.test.ts && cat source.ts';
  assert.deepEqual(leadBashBreakdown(command, 1000), { kind: 'mixed-work', parts: ['merge', 'short-test', 'work'] });
  assert.deepEqual(leadBashBreakdown(command, 30_001), { kind: 'mixed-work', parts: ['merge', 'test', 'work'] });
  const lead = recordedRun('lead', 'orchestrator');
  for (let i = 0; i < 19; i++) countTool(lead, 'grep', { pattern: 'feature' }, undefined, { turn: i + 1, line: i + 2 });
  countTool(lead, 'bash', { command: 'git status' });
  assert.equal(directCount(lead), 19);
  assert.doesNotMatch(retroReport(lead.team, [lead]), /ran 19 direct work calls/);
  countTool(lead, 'bash', { command }, 1000, { turn: 20, line: 43 });
  assert.equal(directCount(lead), 19);
  assert.deepEqual(lead.leadChecks, { merge: 1, shortTest: 1, acceptance: 1 });
  assert.deepEqual(lead.leadMixedParts, { merge: 1, 'short-test': 1, work: 1 });
  assert.equal(lead.leadWorkSamples?.length, 4);
  assert.match(retroReport(lead.team, [lead]), /ran 19 direct work calls .*1 mixed calls containing work.*Evidence: research line 2/);
});

test('skill accesses ignore placeholders, preserve archived collections, and measure reopens across resume', () => {
  const access = (path: string) => toolAccess('read', { path }, []);
  for (const path of ['/skills/*/SKILL.md', '/skills/**/SKILL.md', '/skills/<skill>/SKILL.md', '/skills/skill/SKILL.md']) {
    assert.deepEqual(access(path), { skills: [], docs: [], scripts: [] });
  }
  const base = '~/.pi/managed-skills.archived-123/guide';
  const script = toolAccess('bash', { command: `S=${base}; cat "$S/SKILL.md"; echo "$S/references/not-read.md"; grep foo "$S/references/setup.json"` }, []);
  assert.deepEqual(script.skills.map(s => s.name), ['guide']);
  assert.deepEqual(script.docs.map(s => s.file), ['references/setup.json']);
  const member = recordedRun('task', 'task');
  recordAccess(member, script, 1, 8, false);
  member.turns = 1;
  recordBrief(member, 'You are reviving a previous subagent conversation. Original run: task');
  recordAccess(member, script, 2, 8, false);
  recordAccess(member, access('/skills/new/SKILL.md'), 2, 12, false);
  recordAccess(member, access('/skills/new/SKILL.md'), 3, 12, false);
  assert.deepEqual(member.skills.read.map(s => [s.name, !!s.afterResume]), [['guide', false], ['guide', true], ['new', false], ['new', false]]);
  assert.equal(member.skills.docs?.[1].afterResume, true);
});


test('shell and Python skill readers preserve literal paths but ignore placeholders and mentions', () => {
  const access = (command: string) => skillAccess('bash', { command }, []);
  const path = '/home/test/.agents/skills/guide/SKILL.md';
  for (const command of [`nl -ba ${path} | head -40`, `python3 -c "print(open('${path}').read())"`,
    `python -c 'from pathlib import Path; print(Path("${path}").read_text())'`]) {
    assert.deepEqual(access(command).skills, [{ name: 'guide', partial: true, dir: undefined }], command);
  }
  for (const name of ['*', '**', '<skill>', 'skill']) {
    assert.deepEqual(access(`nl -ba '/tmp/skills/${name}/SKILL.md'`).skills, []);
    assert.deepEqual(access(`python3 -c "open('/tmp/skills/${name}/SKILL.md').read()"`).skills, []);
  }
  assert.deepEqual(access(`python3 -c "print('${path}')"`).skills, []);
  assert.deepEqual(access(`python3 -c "open('${path}', 'w')"`).skills, []);
});

test('repeated acceptance blocks count each adverse command outcome and criterion only once', () => {
  const block = (value: object) => `\n\`\`\`acceptance-report\n${JSON.stringify(value)}\n\`\`\``;
  const command = (command: string, result: string, summary = 'fixture') => ({ command, result, summary });
  const criterion = (status: string, evidence: string) => ({ id: 'one', status, evidence });
  const result = block({ commandsRun: [command('test a', 'failed'), command('test b', 'not-run')],
    criteriaSatisfied: [criterion('not-satisfied', 'first')] }) + block({
      commandsRun: [command('test a', 'failed', 'restated'), command(' test b ', 'not-run'), command('test c', 'failed')],
      criteriaSatisfied: [criterion('not-satisfied', 'restated')],
    }) + block({ commandsRun: [command('test a', 'passed'), command('test b', 'passed')], criteriaSatisfied: [criterion('satisfied', 'fixed')] });
  assert.deepEqual(reportCheck(result).structured, { failed: 2, notRun: 1, unmet: 1 });
});

test('live lead telemetry saves a timed bash call before completion and then reclassifies it once', t => {
  const events = new Map<string, (event: unknown, context?: unknown) => void>();
  const pi = { on: (name: string, cb: (event: unknown, context?: unknown) => void) => events.set(name, cb) } as unknown as ExtensionAPI;
  const team = { id: 'timed-check-stat', preset: 'mix', repo: '/tmp/repo', worktree: '/tmp/repo' } as Team;
  const lead = { key: 'lead', role: 'orchestrator', state: 'working' } as Participant;
  const sid = 'timed-session';
  const file = runPath(statsDir, team.id, lead.key, sid);
  t.after(() => rmSync(file, { force: true }));
  trackRun(pi, team, () => lead);
  const ctx = { cwd: team.worktree, sessionManager: { getSessionId: () => sid, getEntries: () => [] } };
  const fire = (name: string, event: object = {}) => events.get(name)!(event, ctx);
  const stat = () => readJson<RunStat>(file)!;
  const call = { toolCallId: 'first', toolName: 'bash', args: { command: 'node --test one.test.ts' } };
  fire('session_start');
  fire('tool_execution_start', call);
  assert.deepEqual(stat().tools, { bash: 1 });
  assert.deepEqual(stat().leadBash, { test: 1 });
  fire('agent_settled');
  assert.deepEqual(stat().tools, { bash: 1 });
  fire('tool_execution_end', { ...call, durationMs: 1000 });
  assert.deepEqual(stat().tools, { bash: 1 });
  assert.deepEqual(stat().leadBash, { acceptance: 1 });
  assert.equal(stat().leadChecks?.shortTest, 1);
  assert.equal(stat().leadWorkSamples, undefined);
  fire('tool_execution_start', { ...call, toolCallId: 'unfinished' });
  fire('session_shutdown');
  assert.deepEqual(stat().tools, { bash: 2 });
  assert.deepEqual(stat().leadBash, { acceptance: 1, test: 1 });
});
