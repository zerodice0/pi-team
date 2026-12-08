import assert from 'node:assert/strict';
import { displayedTask, isRevivalNotice, maskSecrets, resumedTaskLabel, revivalFollowUp, sessionTaskLabel, summarizeStep, taskLabel } from './step.ts';

const masks: [string, string][] = [
  ['flutter run --dart-define=API_KEY=short-secret', 'flutter run --dart-define=API_KEY=***'],
  ['flutter run --dart-define="CONFIG=two words"', 'flutter run --dart-define="CONFIG=***"'],
  ['API_TOKEN=abc123secretvalue sleep 90', 'API_TOKEN=*** sleep 90'],
  // Markdown code spans are how briefs and reports quote a command.
  ['run `API_TOKEN=abc123secretvalue sleep 60; echo ok` once', 'run `API_TOKEN=*** sleep 60; echo ok` once'],
  ['`API_TOKEN=abc123secretvalue` only applies to sleep', '`API_TOKEN=***` only applies to sleep'],
  ['set `GITHUB_TOKEN=xyz` in env and run `make`', 'set `GITHUB_TOKEN=***` in env and run `make`'],
  ['set `GITHUB_TOKEN=` in env and run `make`', 'set `GITHUB_TOKEN=***` in env and run `make`'],
  ['set ``GITHUB_TOKEN=xyz`` in env and run ``make``', 'set ``GITHUB_TOKEN=***`` in env and run ``make``'],
  ['use `--api-key abc123` here', 'use `--api-key ***` here'],
  ["authCookie='two words' DEBUG=1 sleep 90", 'authCookie=*** DEBUG=1 sleep 90'],
  ['export PWD_FOR_APP=one\\ two; pwd', 'export PWD_FOR_APP=***; pwd'],
  ['do-it --Client-Secret=mypin --db-PaSsWoRd "two words" --ok 4', 'do-it --Client-Secret=*** --db-PaSsWoRd *** --ok 4'],
  ["do-it --db-passwd=foo'bar baz' --credential value --cookie=hello", 'do-it --db-passwd=*** --credential *** --cookie=***'],
  ['curl -H "Authorization: Basic short secret" "https://example.com"', 'curl -H "Authorization: ***" "https://example.com"'],
  ['Authorization: Basic "short secret"', 'Authorization: ***'],
  ['API_TOKEN=$(printf synthetic) sleep 90', 'API_TOKEN=*** sleep 90'],
  ['API_TOKEN=`printf synthetic` sleep 90', 'API_TOKEN=*** sleep 90'],
  ['API_TOKEN=prefix`printf synthetic` sleep 90', 'API_TOKEN=*** sleep 90'],
  ['Authorization: Bearer shorttoken\nnext line', 'Authorization: ***\nnext line'],
  ["curl -H 'X-Token: Bearer abc'", "curl -H 'X-Token: Bearer ***'"],
  ['curl "https://example.com?q=green&ToKeN=not-public&%61uth=hide#anchor"', 'curl "https://example.com?q=green&ToKeN=***&%61uth=***#anchor"'],
  ['curl https://alice:percent%40password@example.com/test', 'curl https://alice:***@example.com/test'],
  ['hex 0123456789abcdef0123456789abcdef.', 'hex ***.'],
  ['base64 aBCdef0123456789+/ABCDEFGHIJKLMNOPQRSTUVWXYZ==', 'base64 ***'],
  ['base64url 1234567890_abc-def_GHI_JKL_mnoPQR', 'base64url ***'],
  ['echo 0123456789abcdef0123456789abcde', 'echo 0123456789abcdef0123456789abcde'],
  ['run --verbose --access-token secret', 'run --verbose --access-token ***'],
  ['run "--api-token=two words"', 'run "--api-token=***"'],
  ['export "DB_PASSWORD=two words"', 'export "DB_PASSWORD=***"'],
  ['git status --short && flutter test -j 4', 'git status --short && flutter test -j 4'],
  ['DEBUG=1 run --format=json --color blue', 'DEBUG=1 run --format=json --color blue'],
  ['E=$HOME/workspace/development/worktrees/pi-team', 'E=$HOME/workspace/development/worktrees/pi-team'],
  ['E=${REPO_ROOT}/workspace/development/worktrees/pi-team', 'E=${REPO_ROOT}/workspace/development/worktrees/pi-team'],
  ['paths /home/tester/workspace/team/very_long_source_name.ts ~/workspace/development/worktrees/pi-team ./workspace/development/worktrees/pi-team',
    'paths /home/tester/workspace/team/very_long_source_name.ts ~/workspace/development/worktrees/pi-team ./workspace/development/worktrees/pi-team'],
  ['path workspace/development/worktrees/pi-team', 'path ***'],
  ['paths workspace/development/worktrees/pi-team/config.ts workspace/development/project.v2/fixture_file',
    'paths workspace/development/worktrees/pi-team/config.ts workspace/development/project.v2/fixture_file'],
  ['E=$HOME/workspace/edgedx/scratch/duo-1127/cover', 'E=$HOME/workspace/edgedx/scratch/duo-1127/cover'],
  ['aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'aws configure set aws_secret_access_key ***'],
  ['token ABCDEFGHIJKLMNOPQRSTUV/zyxwvutsrqponmlkjihg', 'token ***'],
  ['token abcd/abcdefghijklmnopqrstuvwxyz0123456789=', 'token ***'],
  ['token abcd/abcdefghijklmnop+qrstuvwxyz0123456789', 'token ***'],
  ['API_TOKEN=$HOME/workspace/development/worktrees/pi-team', 'API_TOKEN=***'],
];
for (const [raw, masked] of masks) assert.equal(maskSecrets(raw), masked, raw);

const home = '/home/tester';
const worktree = `${home}/workspace/development/worktrees/pi-team/team-panel`;
const command = (command: string) => summarizeStep('bash', { command }, worktree, home);
assert.equal(command(`cd ${worktree} && flutter test test/presentation -j 4`), 'cd ~/…/team-panel && flutter test test/presentation -j 4');
assert.equal(command(`cd "${home}/workspace/very long folder/team panel" && sleep 90`), 'cd "~/…/team panel" && sleep 90');
assert.equal(command('git status --short'), 'git status --short');
assert.equal(command(`cd ${worktree} && E=$HOME/workspace/development/worktrees/pi-team; C=4\nflutter test test/presentation -j 4`),
  'cd ~/…/team-panel && flutter test test/presentation -j 4');
assert.equal(command(`cd ${worktree} && echo 'quoted; code';\necho ready`), 'cd ~/…/team-panel && echo ready · 3 stmts');
assert.equal(command('one=1; two="a;b"; printf done'), 'printf done · 3 stmts');
assert.equal(command('while test -f flag; do sleep 3; done'), 'sleep 3 · +2 stmts');
assert.equal(command('flutter test first; flutter test second'), 'flutter test second · +1 stmts');
assert.equal(command('make -n; while test -f flag; do sleep 3; done'), 'make -n · +3 stmts');
assert.equal(command('echo "make -n"; echo ok'), 'echo ok · 2 stmts');
assert.equal(command('echo setup; pytest -k "test a or b"; echo end'), 'pytest -k "test a or b" · +2 stmts');
assert.equal(command('E=$HOME/workspace/development/worktrees/pi-team'), 'E=$HOME/workspace/development/worktrees/pi-team');
assert.equal(command('cat <<EOF\npretend script\nmake -n\nEOF'), 'cat <<EOF pretend script make -n EOF');
for (const heavy of ['flutter build apk', 'flutter run -d test', 'env CONFIG=yes xcodebuild -project app', './gradlew assemble',
  'gradle build', 'dart test unit', 'npm run test:integration', 'pnpm build', 'yarn test', 'cargo build --release',
  'cargo test unit', 'go test ./...', 'make -n all', 'docker build -t app .']) {
  const shown = heavy.replace(/^env CONFIG=yes /, '');
  assert.equal(command(`echo setup && ${heavy}`), `${shown} · +1 stmts`, heavy);
}
const padding = `run ${'x '.repeat(22)}--token=`;
assert.equal(command(`${padding}short-secret-value sleep 90`), `${padding}***…`);
assert.equal(summarizeStep('read', { path: `${worktree}/src/view.ts` }, worktree), 'read src/view.ts');
assert.equal(summarizeStep('edit', { filePath: `${worktree}-other/src/view.ts` }, worktree), 'edit /home/tester/workspace/development/worktrees/pi-team/t…');
assert.equal(summarizeStep('write', { path: 'src/new.ts', content: 'private content' }), 'write src/new.ts');
assert.equal(summarizeStep('grep', { path: 'src', pattern: '^function ' }), 'grep ^function');
assert.equal(summarizeStep('find', { pattern: '*.ts' }), 'find *.ts');
assert.equal(summarizeStep('ls', { path: 'src' }), 'ls src');
assert.equal(summarizeStep('member_run', { role: 'task', label: 'Cover margin patch', task: 'Full brief' }), 'task: Cover margin patch');
assert.equal(summarizeStep('member_run', { role: 'scout', task: 'Full brief' }), 'scout');
assert.equal(summarizeStep('mcp_search', { token: 'xyz', query: 'Cover thumbnails' }), 'mcp_search Cover thumbnails');
assert.equal(summarizeStep('mcp_login', { token: 'xyz' }), 'mcp_login ***');
assert.equal(summarizeStep('custom', null), 'custom');

assert.equal(sessionTaskLabel('pi-team.claude-task.team-panel: 커버 여백 패치', 'Task: Another brief'), '커버 여백 패치');
assert.equal(taskLabel(undefined, 'Task: ## Goal\n\n- Fix API_TOKEN=privatevalue now.\nSecond line.'), 'Fix API_TOKEN=*** now.');
assert.equal(sessionTaskLabel('pi-team.claude-task.team-panel: ## Goal Fix the new panel carefully...', 'Task: ## Goal\nFix the new panel carefully, including scope.'), undefined);
assert.equal(sessionTaskLabel('pi-team.claude-task.team-panel: Rotate 0123456789abcdef01...', 'Unrelated brief.'), 'Rotate');
assert.equal(taskLabel('Fix API_TOKEN=privatevalue first', 'Backup brief'), 'Fix API_TOKEN=*** first');
assert.equal(taskLabel(undefined, '# Goal\n\n## Scope'), undefined);
assert.equal([...taskLabel(undefined, '한'.repeat(150))!].length, 80);
const notice = 'You are reviving a previous subagent conversation.';
const followUp = '  Keep this indentation.\nFollow-up:\nSecond section.\n';
const header = `${notice}\n\nOriginal run: fixture\nOriginal agent: pi-team.claude-task\nOriginal session file: /tmp/original.jsonl\n\nUse the stored session context as background. Answer the orchestrator's follow-up below. Do not assume the original child session is still running.\n\nFollow-up:\n`;
assert.equal(revivalFollowUp(`Task: ${header}${followUp}`), followUp);
assert.equal(revivalFollowUp(`${header.replace('Original session file: /tmp/original.jsonl\n', '').replaceAll('\n', '\r\n')}${followUp}`), followUp);
assert.equal(revivalFollowUp(`Task: ${notice}\n\nFollow-up:\nnot the transport wrapper`), undefined);
assert.equal(isRevivalNotice(`${notice} Original run: fixture Original agent: task`), true);
assert.equal(isRevivalNotice(`${notice}\nThis is an ordinary task, not a revival wrapper.`), false);
assert.equal(taskLabel(undefined, `Task: ${header}${followUp}`), undefined);
assert.equal(displayedTask(notice, 'task'), 'task');
assert.equal(resumedTaskLabel('task', 'Previous row task', 'pi-team.claude-task: Original label', 'Original brief'), 'Previous row task');
assert.equal(resumedTaskLabel('task', notice, 'pi-team.claude-task: Original label', 'Original brief'), 'Original label');
assert.equal(resumedTaskLabel('task', undefined, undefined, '## Goal\nOriginal brief'), 'Original brief');
assert.equal(resumedTaskLabel('task', notice, undefined, '', `pi-team.claude-task: ${notice}`), 'task');
assert.equal(resumedTaskLabel('task', undefined, undefined, '', 'pi-team.claude-task: Keep this indentation.', followUp), 'task');
assert.equal(resumedTaskLabel('task', undefined, undefined, '', 'pi-team.claude-task: Original label', followUp), 'Original label');
console.log(`Passed ${masks.length} masking cases and all step/label assertions.`);
