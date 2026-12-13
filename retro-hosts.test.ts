import './test-isolation.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { retroExport, retroSchemaVersion } from './retro-export.ts';
import { fetchRetroHost, mergeRetros } from './retro-hosts.ts';
import { checkRetroReport } from './retro-schema.ts';

const since = new Date('2026-12-07T00:00:00Z');
const until = new Date('2026-12-08T00:00:00Z');
const piArgs = [fileURLToPath(new URL('./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)),
  '--offline', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
  '-e', fileURLToPath(new URL('./index.ts', import.meta.url)), '-p', '/team retro --json --all'];
// Start the pause on the first output byte, not on process launch. A shell pipeline uses an OS pipe,
// unlike Node's child stdio, and the long report cannot fit while the reader is paused.
const slowReader = '(dd bs=1 count=1 2>/dev/null; sleep 1; cat)';

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-retro-hosts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function printFixture(t: TestContext) {
  const root = scratch(t);
  const home = join(root, 'home'), agent = join(root, 'agent');
  const stats = join(agent, 'teams', 'stats');
  mkdirSync(home);
  mkdirSync(stats, { recursive: true });
  for (let i = 0; i < 100; i++) {
    const id = `run-${i}`, role = `역할-${i}-${'가'.repeat(180)}`, skill = `스킬-${i}-${'나'.repeat(180)}`;
    writeFileSync(join(stats, `${id}.json`), JSON.stringify({ v: 1, team: 'fixture', teamKind: 'main', key: id, sessionId: id,
      role, state: 'done', startedAt: +since + 1, endedAt: +until - 1, turns: 1, cost: 1,
      skills: { listed: [skill], listedChars: 0, read: [] } }));
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent,
    PI_TEAM_RETRO_SINCE_MS: `${+since}`, PI_TEAM_RETRO_UNTIL_MS: `${+until}` };
  const run = (script: string) => {
    const result = spawnSync('/bin/sh', ['-c', script, 'retro-print-test', process.execPath, ...piArgs], { cwd: root, env, timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    return result;
  };
  return { root, env, run };
}

test('Pi print mode writes the entire multibyte report to a backed-up stdout pipe', t => {
  const { root, run } = printFixture(t);
  run('umask 077; "$@" </dev/null > reference.json');
  const expected = readFileSync(join(root, 'reference.json'));
  assert.ok(expected.length > 100 * 1024, `fixture is only ${expected.length} bytes`);
  const result = run(`("$@" </dev/null; echo "$?" > pi-status) | ${slowReader}`);
  assert.equal(readFileSync(join(root, 'pi-status'), 'utf8').trim(), '0', result.stderr.toString());
  assert.equal(result.stdout.length, expected.length, result.stderr.toString());
  assert.ok(result.stdout.equals(expected), 'piped output differs from file output');
  assert.equal(JSON.parse(result.stdout.toString()).window.since, since.toISOString());
});

test('Pi print mode exits nonzero when the stdout reader closes early', t => {
  const { root, run } = printFixture(t);
  const result = run('("$@" </dev/null; echo "$?" > pi-status) | dd bs=1 count=1 of=/dev/null 2>/dev/null');
  assert.notEqual(readFileSync(join(root, 'pi-status'), 'utf8').trim(), '0', result.stderr.toString());
  assert.match(result.stderr.toString(), /EPIPE/);
});

function fakeSsh(root: string, script: string, env = process.env) {
  writeFileSync(join(root, 'ssh'), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return { ...env, PATH: `${root}:${env.PATH}` };
}

test('host merge keeps the large Pi report sent through a slow SSH stand-in', async t => {
  const { root, env } = printFixture(t);
  const bin = join(env.HOME, '.pi', 'agent', 'bin');
  mkdirSync(bin, { recursive: true });
  const pi = [process.execPath, ...piArgs.slice(0, -2)].map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  writeFileSync(join(bin, 'pi'), `#!/bin/sh
(${pi} "$@"; echo "$?" > "$RETRO_TEST_STATUS") | ${slowReader}
exit "$(cat "$RETRO_TEST_STATUS")"
`, { mode: 0o700 });
  const sshEnv = fakeSsh(root, `for last; do :; done
printf 'SSH login banner'
exec /bin/sh -c "$last"`, { ...env, RETRO_TEST_STATUS: join(root, 'remote-status') });
  const local = await retroExport(since, true, root, until, 'local');
  const merged = await mergeRetros(local, ['fixture-box'], true, { env: sshEnv, timeout: 30_000 });
  const remote = merged.hosts[1];
  assert.ok('report' in remote, 'error' in remote ? remote.error : undefined);
  assert.equal(remote.report.roleTotals.items.length, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(remote.report)) > 100 * 1024);
});

test('JSON parser diagnostics detect truncation with or without line and column', t => {
  const text = '{"host":"partial';
  let message: string;
  t.mock.method(JSON, 'parse', () => { throw new SyntaxError(message); });
  for (const suffix of ['', ` (line 1 column ${text.length + 1})`]) {
    message = `Unterminated string in JSON at position ${text.length}${suffix}`;
    assert.deepEqual(checkRetroReport(text, since, until), { kind: 'truncated-json', detail: 'truncated retrospective JSON' });
  }
  message = `Bad escaped character in JSON at position ${text.length - 1}`;
  assert.deepEqual(checkRetroReport(text, since, until), { kind: 'invalid-json', detail: 'invalid retrospective JSON' });
});

test('host fetch separates framing, JSON, version, schema, time-window and size errors', async t => {
  const root = scratch(t);
  const env = fakeSsh(root, `exec cat "$RETRO_TEST_WIRE"`);
  const wirePath = join(root, 'wire');
  const frame = (version = retroSchemaVersion) => `\nPI_TEAM_RETRO_JSON_V${version}\n`;
  const report = await retroExport(since, false, root, until, 'fixture');
  const partial = Buffer.concat([Buffer.from('{"host":"한'), Buffer.from('글').subarray(0, 1)]);
  const cases = [
    ['no-frame', JSON.stringify(report), /missing retrospective JSON frame/],
    ['truncated-json', Buffer.concat([Buffer.from(frame()), partial]), new RegExp(`\\(${partial.length} bytes received; update pi-team`)],
    ['truncated-json', `${frame()}{"host":["}\\\"",tr`, /update pi-team/],
    ['truncated-json', `${frame()}{"host":"\\u1`, /update pi-team/],
    ['truncated-json', frame(), /0 bytes received/],
    ['invalid-json', `${frame()}{"host": nope`, /invalid retrospective JSON/],
    ['invalid-json', `${frame()}not valid JSON`, /invalid retrospective JSON/],
    ['schema-version', `${frame()}${frame(77)}${JSON.stringify(report)}`, /schema version mismatch in frame \(received 77, expected 1\)/],
    ['schema-version', `\nPI_TEAM_RETRO_JSON_V${'7'.repeat(100)}\n`, /schema version mismatch in frame \(received 7{20}\.\.\., expected 1\)/],
    ['schema-version', frame() + JSON.stringify({ ...report, schemaVersion: 77 }), /schema version mismatch \(received 77, expected 1\)/],
    ['schema', frame() + JSON.stringify({ ...report, host: null }), /schema mismatch at \/host/],
    ['schema', frame() + JSON.stringify({ ...report, roleTotals: { total: 1, omitted: 0, items: [] } }), /inconsistent table totals/],
    ['window', frame() + JSON.stringify({ ...report, window: { ...report.window, until: since.toISOString() } }), /time window mismatch/],
    ['too-large', Buffer.alloc(8 * 1024 * 1024 + 1, 'x'), /output exceeded the size limit/],
  ] as const;
  for (const [kind, wire, detail] of cases) {
    writeFileSync(wirePath, wire, { mode: 0o600 });
    const result = await fetchRetroHost('fixture-box', since, until, false, { env: { ...env, RETRO_TEST_WIRE: wirePath } });
    assert.ok('error' in result, `expected ${kind}`);
    assert.equal(result.kind, kind, result.error);
    assert.match(result.error, detail);
  }
});

const sshHost = process.env.PI_TEAM_TEST_SSH_HOST;
test('host fetch over configured SSH', { skip: !sshHost }, async () => {
  const result = await fetchRetroHost(sshHost!, since, until, true);
  assert.ok('report' in result, 'error' in result ? result.error : undefined);
});
