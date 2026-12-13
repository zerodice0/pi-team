import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// Isolated home and agent directory: the real teams are never touched.
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-launch-')));
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  HERDR_PANE_ID: process.env.HERDR_PANE_ID, PATH: process.env.PATH };
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
delete process.env.HERDR_PANE_ID;
after(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { launchScriptPath, portableQuote, resumeCommand, start } = await import('./lifecycle.ts');
const { teamDir } = await import('./registry.ts');

// A stand-in for pi that records every argument it receives, one per record, NUL separated.
const bin = join(temp, 'bin');
mkdirSync(bin);
const argsFile = join(temp, 'args');
writeFileSync(join(bin, 'pi'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > ${JSON.stringify(argsFile)}\n`);
chmodSync(join(bin, 'pi'), 0o755);

const payloads = [
  `x\\'; echo INJECTED > MARK #`,
  `a'b"c$d\\e\\\\f\`g\`h`,
  `$(echo INJECTED > MARK) ; echo INJECTED > MARK`,
  `multi\nline\ngoal with 'quotes'`,
  `'`, `\\`, `\\'`, `''`, `日本語 goal ~ * ? {a,b}`,
];
const shellAvailable = (name: string) => spawnSync(name, ['-c', 'true']).status === 0;
const shells = ['bash', 'zsh', 'fish', 'tcsh', 'sh'].filter(shellAvailable);

function repo() {
  const dir = join(temp, `repo-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  return dir;
}

test('portableQuote is read as one literal word by every available shell', () => {
  for (const shell of shells) for (const text of payloads.filter(p => !p.includes('\n'))) {
    const out = execFileSync(shell, ['-c', `printf %s ${portableQuote(text)}`], { cwd: temp, encoding: 'utf8' });
    assert.equal(out, text, `${shell}: ${JSON.stringify(text)}`);
  }
  assert.equal(existsSync(join(temp, 'MARK')), false);
});

test('portableQuote refuses text that would end the line or trigger history expansion', () => {
  for (const text of ['a\nb', 'a\rb', 'a\0b', 'a!b']) assert.throws(() => portableQuote(text), /safely/);
});

test('the lead start command holds no goal text and every shell passes the goal through intact', () => {
  assert.ok(shells.length > 0);
  let n = 0;
  for (const goal of payloads) {
    const output = start(repo(), { preset: 'mix', name: `launch-${n++}`, goal });
    const command = output.split('Launch the lead:\n')[1];
    assert.ok(command, output);
    assert.equal(command, `/bin/sh ${portableQuote(launchScriptPath(`launch-${n - 1}`))}`);
    assert.ok(goal.length < 4 || !command.includes(goal), command);
    assert.ok(readFileSync(launchScriptPath(`launch-${n - 1}`), 'utf8').includes('PI_TEAM_ROLE=lead'));
    for (const shell of shells) {
      rmSync(argsFile, { force: true });
      const result = spawnSync(shell, ['-c', command], { cwd: temp, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${original.PATH}` } });
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1);
      assert.deepEqual(args.slice(-2), ['--', goal], `${shell}: ${JSON.stringify(goal)}`);
    }
  }
  for (const where of [temp, process.cwd()]) assert.equal(existsSync(join(where, 'MARK')), false);
});

test('a team directory whose path holds quotes and backslashes still resolves to one script word', () => {
  for (const shell of shells) {
    const odd = join(temp, `it's a \\dir`);
    mkdirSync(odd, { recursive: true });
    writeFileSync(join(odd, 'run.sh'), '#!/bin/sh\nprintf ok\n');
    assert.equal(execFileSync(shell, ['-c', `/bin/sh ${portableQuote(join(odd, 'run.sh'))}`], { encoding: 'utf8' }), 'ok', shell);
  }
});

test('a resume never rewrites the script that an earlier start handed to a shell, and old scripts are cleaned up', () => {
  const output = start(repo(), { preset: 'mix', name: 'launch-race', goal: 'first goal' });
  const startCommand = output.split('Launch the lead:\n')[1];
  const startScript = launchScriptPath('launch-race');
  const before = readFileSync(startScript, 'utf8');
  assert.ok(before.includes('first goal'));
  const resumed = resumeCommand('launch-race').command;
  assert.notEqual(resumed, startCommand, 'a resume uses a script of its own');
  assert.equal(readFileSync(startScript, 'utf8'), before, 'the start script is untouched');
  assert.ok(resumed.includes(launchScriptPath('launch-race')));
  // Scripts from long ago are removed by the next run; recent ones stay.
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(startScript, old, old);
  writeFileSync(join(teamDir('launch-race'), 'launch.sh'), '#!/bin/sh\n');
  utimesSync(join(teamDir('launch-race'), 'launch.sh'), old, old);
  const third = resumeCommand('launch-race').command;
  const scripts = readdirSync(teamDir('launch-race')).filter(name => /^launch.*\.sh$/.test(name));
  assert.equal(scripts.length, 2, scripts.join(', '));
  assert.ok(!existsSync(startScript) && !existsSync(join(teamDir('launch-race'), 'launch.sh')));
  assert.ok(third.includes(launchScriptPath('launch-race')) && resumed !== third);
});
