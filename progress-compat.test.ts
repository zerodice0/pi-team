import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createReporterGate, rejectedFileReporter } from './progress-compat.ts';

function fixture(run: (temp: string, write: (rel: string, contents: string, executable?: boolean) => string) => void) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-progress-gate-')));
  try {
    run(temp, (rel, contents, executable) => {
      const path = join(temp, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, { mode: executable ? 0o755 : 0o644 });
      return path;
    });
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

test('plain flutter follows the actual PATH executable and SDK metadata without running a shim', () => fixture((temp, write) => {
  const bin = write('sdk/bin/flutter', '#!/bin/sh\nexit 99\n', true);
  write('sdk/bin/cache/flutter.version.json', '{"frameworkVersion":"3.10.0"}');
  const shims = join(temp, 'shims');
  mkdirSync(shims);
  symlinkSync(bin, join(shims, 'flutter'));
  const env = { PATH: shims, HOME: temp };
  const gate = createReporterGate(0);
  const key = `flutter:${join(temp, 'sdk')}`;
  assert.equal(gate.lookup('flutter test', temp, env), key);
  assert.equal(gate.lookup('PATH=./shims flutter test 2>&1 | tail -3', temp, { PATH: '' }), key);
  assert.equal(gate.lookup(`${bin} test`, temp, {}), key);
  assert.equal(gate.lookup('flutter test', temp, { ...env, PI_TEAM_TEST_REPORTER: 'off' }), undefined);
  assert.equal(gate.lookup('PI_TEAM_TEST_REPORTER=off flutter test', temp, env), undefined);
  assert.equal(gate.lookup('echo ok; unset PATH; flutter test', temp, env), undefined);
  assert.equal(gate.lookup('flutter test', temp, { PATH: '/unknown' }), undefined);
  assert.equal(gate.lookup('flutter test --help', temp, env), undefined);
  write('sdk/version', '3.7.0');
  assert.equal(gate.lookup('flutter test', temp, env), undefined, 'a stale cache must not override a known old SDK');
  write('sdk/version', '3.10.0-0.1.pre');
  assert.equal(gate.lookup('flutter test', temp, env), undefined, 'threshold prerelease is older');
  write('sdk/version', '3.10.0+build');
  assert.equal(gate.lookup('flutter test', temp, env), key);
  const fake = write('other/flutter', '#!/bin/sh\nexit 99\n', true);
  assert.equal(gate.lookup(`${fake} test`, temp, env), undefined);
  write('other/version', '4.0.0');
  assert.equal(gate.lookup(`${fake} test`, temp, env), `flutter:${dirname(fake)}`);
  gate.reject(key);
  assert.equal(gate.lookup(`${bin} test`, temp, {}), undefined, 'PATH and absolute invocations share the rejection');
  assert.equal(gate.lookup(`${fake} test`, temp, env), `flutter:${dirname(fake)}`);
}));

test('FVM looks upward from the literal invocation directory, respecting pins and the global default', () => fixture((temp, write) => {
  const cache = join(temp, 'cache');
  write('cache/default/version', '3.19.0');
  write('modern/.fvmrc', '{"flutter":"3.10.0"}');
  write('legacy/.fvm/fvm_config.json', '{"flutterSdkVersion":"3.16.0"}');
  write('modern/older/.fvmrc', '{"flutter":"3.7.0"}');
  write('modern/named/.fvmrc', '{"flutter":"stable"}');
  mkdirSync(join(temp, 'modern', 'packages', 'a'), { recursive: true });
  const gate = createReporterGate(0), env = { HOME: temp, FVM_CACHE_PATH: cache };
  assert.equal(gate.lookup('fvm flutter test', temp, env), `flutter:${join(cache, 'default')}`);
  write('fvm/default/version', '3.15.0');
  assert.equal(gate.lookup('fvm flutter test', temp, { HOME: temp }), `flutter:${join(temp, 'fvm', 'default')}`);
  assert.equal(gate.lookup('cd "modern/packages/a" && fvm flutter test', temp, env), `flutter:${join(cache, 'versions', '3.10.0')}`);
  assert.equal(gate.lookup('cd legacy && fvm flutter test', temp, env), `flutter:${join(cache, 'versions', '3.16.0')}`);
  assert.equal(gate.lookup('cd modern/older && fvm flutter test', temp, env), undefined, 'old pin must not fall back to new global default');
  assert.equal(gate.lookup('cd modern/named && fvm flutter test', temp, env), undefined);
  assert.equal(gate.lookup('cd modern; fvm flutter test', temp, env), undefined, 'nonconditional cwd change is ambiguous');
  assert.equal(gate.lookup('true | cd modern && fvm flutter test', temp, env), undefined, 'a pipeline can isolate cd');
  assert.equal(gate.lookup('cd modern && false || fvm flutter test', temp, env), undefined, 'the conditional can bypass cd');
  assert.equal(gate.lookup('cd modern && fvm flutter test', temp, { ...env, CDPATH: '/tmp' }), undefined);
}));

test('Dart checks the manifest of the test package selected by the nearest package_config.json', () => fixture((temp, write) => {
  const conf = (rootUri: string) => JSON.stringify({ configVersion: 2, packages: [{ name: 'test', rootUri, packageUri: 'lib/' }] });
  const pub = write('resolved package/pubspec.yaml', 'name: test\nversion: "1.11.0" # Supported\n');
  write('project/.dart_tool/package_config.json', conf('../../resolved%20package'));
  write('project/old/.dart_tool/package_config.json', conf(pathToFileURL(join(temp, 'old-test')).href));
  write('old-test/pubspec.yaml', 'name: test\nversion: 1.10.1\n');
  write('project/unresolved/.dart_tool/package_config.json', '{"packages":[]}');
  const dir = join(temp, 'project');
  const gate = createReporterGate(0), env = { HOME: temp };
  assert.equal(gate.lookup('dart test', dir, env), `dart:${dir}`);
  assert.equal(gate.lookup('cd project && fvm dart test | tail -3', temp, env), `dart:${dir}`);
  assert.equal(gate.lookup('cd project/old && dart test', temp, env), undefined);
  assert.equal(gate.lookup('cd project/unresolved && dart test', temp, env), undefined);
  assert.equal(gate.lookup('dart test', temp, env), undefined);
  writeFileSync(pub, 'name: test\nversion: 1.11.0-dev.1\n');
  assert.equal(gate.lookup('dart test', dir, env), undefined);
}));

test('gate caches briefly and understands concrete rejected-option diagnostics', () => fixture((temp, write) => {
  write('flutter', '#!/bin/sh\nexit 99\n', true);
  write('version', '3.14.0');
  const env = { PATH: temp }, gate = createReporterGate(), key = `flutter:${temp}`;
  assert.equal(gate.lookup('flutter test', temp, env), key);
  write('version', '3.7.0');
  assert.equal(gate.lookup('flutter test', temp, env), key, 'do not reopen metadata on each bash call');
  assert.equal(gate.lookup('flutter test', temp, { ...env, PI_TEAM_TEST_REPORTER: 'off' }), undefined, 'opt-out bypasses a warm positive cache');
  assert.equal(gate.lookup('flutter test', temp, { ...env, BASH_ENV: '/tmp/unknown' }), undefined, 'startup code can change command resolution');
  for (const output of ['Could not find an option named "file-reporter".', 'error: unexpected argument \'--file-reporter\' found',
    '\x1b[31merror:\x1b[0m unrecognized option: --file-reporter', 'error: option \'--file-reporter\' is not recognized',
    'No such option: --file-reporter', 'Option --file-reporter is not supported']) {
    assert.equal(rejectedFileReporter(output), true, output);
  }
  for (const output of ['Usage: flutter test [--file-reporter]', 'Unknown option --file-reporter-something', 'Could not find an option named "reporter".']) {
    assert.equal(rejectedFileReporter(output), false, output);
  }
  gate.reject(key);
  assert.equal(gate.lookup('flutter test', temp, env), undefined, 'a warm positive cache cannot override a rejection');
}));
