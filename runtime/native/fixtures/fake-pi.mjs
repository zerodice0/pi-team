// A stand-in for `pi --mode json` in tests: reports to the run folder like the member extension would,
// without a model. The brief decides what it does: "SLEEP <ms>" waits, "FAIL" ends failed,
// "WAITING" reports an open team_wait from its start on, "HANG_AFTER_STOP" records `stopped` on a stop command and then stays alive, "IGNORE_STOP" never reads control files, "IGNORE_TERM" survives SIGTERM (it leaves term-received.txt behind).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { processIdentity } from '../../../registry.ts';
import { dirname, join } from 'node:path';
const dir = process.env.PI_TEAM_RUN_DIR;
// Like the member extension: the launcher's record of this pid's start time stands in when `ps` fails.
let launched; try { launched = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')); } catch { /* none yet */ }
const identity = processIdentity(process.pid) ?? (launched?.pid === process.pid ? launched.identity : undefined);
// Written through a rename, like the member extension, so a reader never sees half a file.
const status = (value) => {
  writeFileSync(join(dir, '.status.tmp'), JSON.stringify({ v: 1, at: Date.now(), pid: process.pid, identity, ...value }));
  renameSync(join(dir, '.status.tmp'), join(dir, 'status.json'));
};
// Like pi: the session file is the given --session, or <session-dir>/<session-id>.jsonl, and it exists.
const flag = name => process.argv[process.argv.indexOf(name) + 1];
const sessionFile = process.argv.includes('--session') ? flag('--session') : join(flag('--session-dir'), `${flag('--session-id')}.jsonl`);
mkdirSync(dirname(sessionFile), { recursive: true });
appendFileSync(sessionFile, '');
const startedAt = Date.now();
const brief = readFileSync(0, 'utf8');
process.on('SIGTERM', () => {
  writeFileSync(join(dir, 'term-received.txt'), String(Date.now()));
  if (!brief.includes('IGNORE_TERM')) process.exit(143);
});
status({ state: 'running', startedAt, sessionFile: sessionFile, ...(brief.includes('WAITING') ? { waitingSince: [startedAt] } : {}) });
writeFileSync(join(dir, 'args.json'), JSON.stringify({ argv: process.argv.slice(2), env: { PI_TEAM_ID: process.env.PI_TEAM_ID, PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_TEAM_ROLE: process.env.PI_TEAM_ROLE, HERDR_PANE_ID: process.env.HERDR_PANE_ID, PI_TEAM_MAIN_KEY: process.env.PI_TEAM_MAIN_KEY } }));
// A real child prints its JSON events here; the launcher must not keep them.
process.stdout.write('{"type":"agent_start"}\n');
const sleep = Number(/SLEEP (\d+)/.exec(brief)?.[1] ?? 0);
const end = (state, text) => { writeFileSync(join(dir, 'result.md'), text); status({ state, startedAt, endedAt: Date.now(), sessionFile: sessionFile }); process.exit(0); };
const control = join(dir, 'control');
const poll = brief.includes('IGNORE_STOP') ? undefined : setInterval(() => {
  for (const name of readdirSync(control).filter(n => n.endsWith('.json'))) {
    renameSync(join(control, name), join(control, `${name}.done`));
    const c = JSON.parse(readFileSync(join(control, `${name}.done`), 'utf8'));
    if (c.type === 'stop' && brief.includes('HANG_AFTER_STOP')) { writeFileSync(join(dir, 'result.md'), ''); status({ state: 'stopped', startedAt, endedAt: Date.now(), sessionFile: sessionFile }); clearInterval(poll); continue; }
    if (c.type === 'stop') end('stopped', '');
    if (c.type === 'interrupt') end('paused', 'interrupted');
  }
}, 50);
setTimeout(() => { clearInterval(poll); brief.includes('FAIL') ? end('failed', '') : end('done', `echo: ${brief.trim()}${brief.includes('CWD') ? `\ncwd: ${process.cwd()}` : ''}`); }, sleep);
