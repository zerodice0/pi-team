import assert from 'node:assert/strict';
import { maskSecrets, sessionTaskLabel, summarizeStep, taskLabel } from './step.ts';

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
];
for (const [raw, masked] of masks) assert.equal(maskSecrets(raw), masked, raw);

const home = '/home/tester';
const worktree = `${home}/workspace/development/worktrees/pi-team/team-panel`;
const command = (command: string) => summarizeStep('bash', { command }, worktree, home);
assert.equal(command(`cd ${worktree} && flutter test test/presentation -j 4`), 'cd ~/…/team-panel && flutter test test/presentation -j 4');
assert.equal(command(`cd "${home}/workspace/very long folder/team panel" && sleep 90`), 'cd "~/…/team panel" && sleep 90');
assert.equal(command('git status --short'), 'git status --short');
const padding = `run ${'x '.repeat(22)}--token=`;
assert.equal(command(`${padding}short-secret-value sleep 90`), `${padding}***…`);
assert.equal(summarizeStep('read', { path: `${worktree}/src/view.ts` }, worktree), 'read src/view.ts');
assert.equal(summarizeStep('edit', { filePath: `${worktree}-other/src/view.ts` }, worktree), 'edit /home/tester/workspace/development/worktrees/pi-team/t…');
assert.equal(summarizeStep('write', { path: 'src/new.ts', content: 'private content' }), 'write src/new.ts');
assert.equal(summarizeStep('grep', { path: 'src', pattern: '^function ' }), 'grep ^function');
assert.equal(summarizeStep('find', { pattern: '*.ts' }), 'find *.ts');
assert.equal(summarizeStep('ls', { path: 'src' }), 'ls src');
assert.equal(summarizeStep('subagent', { agent: 'pi-team.claude-task.team-panel', label: 'Cover margin patch', task: 'Full brief' }), 'pi-team.claude-task: Cover margin patch');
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
console.log(`Passed ${masks.length} masking cases and 21 step/label assertions.`);
