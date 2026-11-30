import assert from 'node:assert/strict';
import test from 'node:test';
import { directCount, directWork, listedSkills, roleSkills, skillAccess, type RunStat } from './stats.ts';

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
    assert.deepEqual(uses.find(use => use.name === name), { name, listed: 1, read: 1, readChars: 100, unlisted: 0 });
  }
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
