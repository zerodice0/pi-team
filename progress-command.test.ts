import './test-isolation.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findTestCommand, normalizeTestCommand, rewriteReporterCommand } from './progress-command.ts';
import { testHistory, testHistoryKey, testHistoryKeyAt } from './progress-history.ts';

const cases = [
  ['fvm flutter test -j 4 2>&1 | tail -4', 'fvm flutter test --file-reporter json:/tmp/reporter.jsonl -j 4 2>&1 | tail -4'],
  ['cd somewhere && DART_VM_OPTIONS=foo fvm dart test -n "a; b" > out.log; echo done', 'cd somewhere && DART_VM_OPTIONS=foo fvm dart test --file-reporter json:/tmp/reporter.jsonl -n "a; b" > out.log; echo done'],
  ['setup; /sdk/bin/flutter test>out 2>&1 && cleanup', 'setup; /sdk/bin/flutter test --file-reporter json:/tmp/reporter.jsonl>out 2>&1 && cleanup'],
  ['DART_CONFIG=foo env -i CI=1 dart test test/widgets_test.dart', 'DART_CONFIG=foo env -i CI=1 dart test --file-reporter json:/tmp/reporter.jsonl test/widgets_test.dart'],
  ['echo "flutter test"; time flutter test # comment', 'echo "flutter test"; time flutter test --file-reporter json:/tmp/reporter.jsonl # comment'],
  ['command dart test\necho ok', 'command dart test --file-reporter json:/tmp/reporter.jsonl\necho ok'],
  ['>/tmp/console dart "test" && echo ok', '>/tmp/console dart "test" --file-reporter json:/tmp/reporter.jsonl && echo ok'],
  ['flutter 2>/dev/null test&>log', 'flutter 2>/dev/null test --file-reporter json:/tmp/reporter.jsonl&>log'],
  ['FOO="a b" fvm flutter test', 'FOO="a b" fvm flutter test --file-reporter json:/tmp/reporter.jsonl'],
  ['env --unset=SHOW flutter test', 'env --unset=SHOW flutter test --file-reporter json:/tmp/reporter.jsonl'],
];

test('only insert reporter arguments in the literal invocation, retaining exact shell spelling', () => {
  for (const [command, rewritten] of cases) assert.equal(rewriteReporterCommand(command, '/tmp/reporter.jsonl'), rewritten, command);
  assert.equal(rewriteReporterCommand('flutter test', "/tmp/a'b c/report.jsonl"), "flutter test --file-reporter 'json:/tmp/a'\\''b c/report.jsonl'");
});

test('never rewrite commands with existing special options, multiple calls, or ambiguous placement', () => {
  for (const command of [
    'flutter test --file-reporter json:/tmp/own', 'dart test --file-reporter=expanded:own',
    'flutter test --reporter json', 'dart test --reporter=json', 'fvm dart test -r json', 'fvm dart test -rjson', 'fvm dart test -r=json',
    "flutter test --reporter 'json'", "dart test '--machine'", 'flutter test --machine',
    'flutter test -h', 'dart test --help', 'fvm dart test -vh', 'dart test -hv',
    'dart test && flutter test', 'dart test; dart test', 'fvm flutter test | tee out; dart test --machine',
    'env -S "fvm flutter test"; dart test', 'dart test; npx fvm flutter test', 'flutter test &',
    'RUNNER=flutter; $RUNNER test', 'flutter $TEST', 'dart test "$OPTIONS"', '[[ -n x ]] && dart test',
    'bash -c "flutter test"', "sh -c 'dart test'; flutter test", "python -c 'print(\"flutter test\")'",
    'echo "flutter test"', "echo 'dart test'", '"flutter test"', 'make test',
    '$(flutter test)', 'echo `flutter test`', '(dart test) && true', 'dart test | bash',
    "env -S 'flutter test'", 'dart test "partially quoted', 'flutter test <<EOF\nbody\nEOF',
    'flutter test <<< test', 'dart test; eval "$OTHER"', 'flutter test -n $(value)',
    'if true; then flutter test; fi', 'dart() { true; }; dart test', 'echo flutter test',
  ]) assert.equal(rewriteReporterCommand(command, '/tmp/file'), undefined, command);
});

test('classify supported test executables, wrappers, redirections and cd; do not guess package scripts', () => {
  const cases = [
    ['cd /other/repo && fvm flutter test 2>&1 | tail -4', 'flutter test', '/other/repo'],
    ['cd "folder with spaces" && dart test>log', 'dart test', '/repo/folder with spaces'],
    ['env CI=1 uv run --with pytest pytest test_thing.py', 'pytest', '/repo'],
    ['python3.13 -m pytest', 'pytest', '/repo'],
    ['cargo +stable test --workspace', 'cargo test', '/repo'],
    ['npx --yes jest --runInBand', 'jest', '/repo'],
    ['pnpm exec vitest run', 'vitest', '/repo'],
    ['CI=1 ./gradlew :app:test --console=plain', 'Gradle test', '/repo'],
    ['xcodebuild -scheme Example test', 'xcodebuild test', '/repo'],
    ['flutter test; cargo test', 'flutter test', '/repo'],
    ['xcodebuild build', undefined, undefined], ['npm test', undefined, undefined], ['flutter build apk', undefined, undefined],
  ];
  for (const [command, runner, cwd] of cases) {
    assert.deepEqual(findTestCommand(command!, '/repo'), runner ? { runner, cwd } : undefined, command);
  }
});

test('history normalizes whitespace, preserves quoted filters and uses the same repo and command only', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-progress-history-'));
  try {
    const path = join(directory, 'history.json');
    const history = testHistory(path);
    const input = '  cd /repo  &&  fvm  flutter test -n "a  b" | tail -4';
    const cmd = 'cd /repo && fvm flutter test -n "a  b"|tail -4';
    const file = '/tmp/a space.jsonl';
    assert.equal(normalizeTestCommand(input), normalizeTestCommand(cmd));
    const key = testHistoryKey('/repo', cmd);
    assert.equal(testHistoryKey('/repo', rewriteReporterCommand(input, file)!, '', file), key);
    assert.equal(history.lookup(key), undefined);
    history.record(key, 10);
    history.record(key, 12);
    assert.equal(history.lookup(key), 12);
    assert.equal(history.lookup(testHistoryKey('/other', input)), undefined);
    assert.equal(history.lookup(testHistoryKey('/repo', cmd.replace('a  b', 'a b'))), undefined);
    assert.equal(history.lookup(testHistoryKey('/repo', cmd.replace('-4', '-3'))), undefined);
    assert.doesNotMatch(readFileSync(path, 'utf8'), /\/repo|flutter/);
    for (let i = 0; i < 200; i++) history.record(testHistoryKey('/repo', `cargo test n${i}`), 3);
    assert.equal(history.lookup(key), undefined);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).length, 200);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('do not track attempts to find help, lists, versions or other tests that are not run', () => {
  for (const command of [
    'flutter test -h', 'fvm flutter test --help 2>&1 | tail -3', 'fvm dart test --version',
    'dart test --list', 'cargo test --no-run', 'cargo +stable test -- --list', 'cargo test --version', 'cargo test -V',
    'pytest --collect-only', 'uv run --with pytest pytest --collectonly', 'python -m pytest --co',
    'pytest --fixtures', 'pytest --version', 'npx jest --listTests', 'jest --version',
    'vitest list test/example.js', 'vitest -v', './gradlew test --dry-run', 'gradle test -m',
    'gradle test --version', './gradlew help --task test', 'xcodebuild test -list', 'xcodebuild test -enumerate-tests',
    'xcodebuild test -version', 'dart --version', 'flutter --version',
  ]) {
    assert.equal(findTestCommand(command, '/repo'), undefined, command);
    assert.equal(rewriteReporterCommand(command, '/tmp/report.jsonl'), undefined, command);
  }
  assert.equal(findTestCommand('pytest -v -- test.py', '/repo')?.runner, 'pytest');
  assert.equal(findTestCommand('jest list', '/repo')?.runner, 'jest');
  assert.equal(findTestCommand('cargo test --no-run && pytest -q', '/repo')?.runner, 'pytest');
});

test('history separates sibling working folders but shares a folder across linked worktrees', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-progress-worktrees-')));
  const repo = join(dir, 'repo'), linked = join(dir, 'linked');
  const given = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  try {
    mkdirSync(join(repo, 'packages', 'a'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'b'));
    given(repo, 'init');
    given(repo, 'worktree', 'add', '--orphan', '-b', 'fixture-linked', linked);
    const a = join(repo, 'packages', 'a'), alias = join(linked, 'packages', 'a');
    mkdirSync(alias, { recursive: true });
    const command = 'dart test';
    assert.equal(testHistoryKeyAt(a, command), testHistoryKey(repo, command, 'packages/a'));
    assert.equal(testHistoryKeyAt(a, command), testHistoryKeyAt(alias, command));
    assert.notEqual(testHistoryKeyAt(a, command), testHistoryKeyAt(join(repo, 'packages', 'b'), command));
    assert.notEqual(testHistoryKeyAt(a, command), testHistoryKeyAt(repo, command));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
