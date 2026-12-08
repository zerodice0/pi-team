// A stand-in for `pi --mode json` in tests: reports to the run folder like the member extension would,
// without a model. The brief decides what it does: "SLEEP <ms>" waits, "FAIL" ends failed.
import { readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.PI_TEAM_RUN_DIR;
const status = (value) => writeFileSync(join(dir, 'status.json'), JSON.stringify({ v: 1, at: Date.now(), pid: process.pid, ...value }));
const startedAt = Date.now();
status({ state: 'running', startedAt, sessionFile: join(dir, 'session.jsonl') });
writeFileSync(join(dir, 'args.json'), JSON.stringify({ argv: process.argv.slice(2), env: { PI_TEAM_ID: process.env.PI_TEAM_ID, PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_TEAM_ROLE: process.env.PI_TEAM_ROLE, HERDR_PANE_ID: process.env.HERDR_PANE_ID, PI_TEAM_MAIN_KEY: process.env.PI_TEAM_MAIN_KEY } }));
const brief = readFileSync(0, 'utf8');
const sleep = Number(/SLEEP (\d+)/.exec(brief)?.[1] ?? 0);
const end = (state, text) => { writeFileSync(join(dir, 'result.md'), text); status({ state, startedAt, endedAt: Date.now(), sessionFile: join(dir, 'session.jsonl') }); process.exit(0); };
const control = join(dir, 'control');
const poll = setInterval(() => {
  for (const name of readdirSync(control).filter(n => n.endsWith('.json'))) {
    renameSync(join(control, name), join(control, `${name}.done`));
    const c = JSON.parse(readFileSync(join(control, `${name}.done`), 'utf8'));
    if (c.type === 'stop') end('stopped', '');
    if (c.type === 'interrupt') end('paused', 'interrupted');
  }
}, 50);
setTimeout(() => { clearInterval(poll); brief.includes('FAIL') ? end('failed', '') : end('done', `echo: ${brief.trim()}`); }, sleep);
