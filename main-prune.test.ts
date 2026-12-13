import './test-isolation.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { Participant } from './registry.ts';
import { assertTempRegistry } from './test-agent-dir.ts';

// Prune scans every team in its registry, so this file must not share other tests' fixtures.
const agentDir = mkdtempSync(join(tmpdir(), 'pi-team-prune-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));
const { mainLeadLive, mainRecord, pruneMainTeams, recoverMainTeam, saveMainTeam } = await import('./main-team.ts');
const { getLead, getTeam, members, pidLive, root, teamDir, writeJson, writeTeam } = await import('./registry.ts');
assertTempRegistry(root, agentDir);
const actor = 'other-session';
const audit = join(root, '.prune.log');
function fixture(t: TestContext, session: string, age = 0) {
  const team = { ...mainRecord(session, process.cwd(), 'test'), createdAt: Date.now() - age };
  const dir = teamDir(team.id);
  const claim: Participant = { key: 'lead', role: 'orchestrator', pid: process.pid, sessionId: session, startedAt: team.createdAt,
    at: team.createdAt, state: 'idle', tokens: 0, sideEffects: false };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { team, claim, dir, ledger: join(dir, 'ledger.jsonl'), lead: join(dir, 'lead.json') };
}

// The old ps path compares the raw lstart text. Its empty-team branch treats any ledger as mail.
// Keep those two legacy checks here so this regression test does not require an old Git checkout.
test('the ledger shields a fresh main team with a ps1 lead from the legacy empty-team prune', t => {
  const f = fixture(t, 'mixed-version');
  const lstart = (tz: string) => execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: tz } }).trim();
  f.claim.processIdentity = `ps1:${lstart('UTC').replace(/\s+/g, ' ')}`;
  writeTeam(f.team);
  writeJson(f.lead, f.claim);
  assert.ok(pidLive(f.claim.pid));
  assert.equal(mainLeadLive(f.claim, f.team.session), true);
  const oldLstart = lstart('Asia/Seoul');
  const legacyEmptyPrune = () => oldLstart !== getLead(f.team.id)!.processIdentity && !members(f.team.id).length && !existsSync(f.ledger);
  assert.equal(legacyEmptyPrune(), true, 'the incompatible fingerprint would let the old code delete this empty team');
  pruneMainTeams(actor);
  assert.ok(getTeam(f.team.id), 'the current pruner recognizes the live lead without a marker');
  saveMainTeam(f.team);
  assert.equal(statSync(f.ledger).size, 0);
  assert.equal(legacyEmptyPrune(), false);
  writeFileSync(f.ledger, '{"event":"sent","at":1}\n');
  saveMainTeam(f.team);
  assert.equal(readFileSync(f.ledger, 'utf8'), '{"event":"sent","at":1}\n');
});

test('a previous claim cannot recover a team over someone else’s surviving record', t => {
  const f = fixture(t, 'stale-claim');
  const incoming = { ...f.claim, startedAt: f.claim.startedAt! + 1 };
  writeJson(f.lead, incoming);
  assert.equal(recoverMainTeam(f.team, f.claim), 'superseded');
  assert.equal(getTeam(f.team.id), undefined);
  assert.deepEqual(getLead(f.team.id), incoming);

  rmSync(f.lead);
  const collision = { ...f.team, session: 'other-owner' };
  writeTeam(collision);
  assert.equal(recoverMainTeam(f.team, f.claim), 'superseded');
  assert.equal(getTeam(f.team.id)?.session, collision.session);
  assert.equal(getLead(f.team.id), undefined);
});

const readAudit = () => readFileSync(audit, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));

test('prune audits the actor and decisions, and an empty ledger expires under retention', t => {
  t.after(() => rmSync(audit, { force: true }));
  const fresh = fixture(t, 'fresh-ledger');
  saveMainTeam(fresh.team);
  const expired = fixture(t, 'old-ledger', 15 * 86_400_000);
  saveMainTeam(expired.team);
  writeJson(expired.lead, { ...expired.claim, pid: 0 });
  const empty = fixture(t, 'empty-legacy-team');
  writeTeam(empty.team);
  const from = Date.now();
  pruneMainTeams(actor);
  assert.ok(getTeam(fresh.team.id));
  assert.equal(existsSync(expired.dir), false);
  assert.equal(existsSync(empty.dir), false);
  const entries = readAudit();
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(entry.pid, process.pid);
    assert.equal(entry.session, actor);
    assert.equal(entry.action, 'prune-attempt');
    assert.ok(entry.at >= from && entry.at <= Date.now());
  }
  const old = entries.find(entry => entry.team === expired.team.id);
  assert.equal(old.teamSession, expired.team.session);
  assert.equal(old.leadPid, 0);
  assert.equal(old.leadReason, 'pid-not-live');
  assert.equal(old.reason, 'retention-expired');
  assert.equal(old.hasLedger, true);
  const gone = entries.find(entry => entry.team === empty.team.id);
  assert.equal(gone.leadReason, 'missing-lead');
  assert.equal(gone.reason, 'empty-team');
  assert.equal(gone.hasLedger, false);
});

test('the prune audit drops old complete lines at the size limit and keeps recent decisions', t => {
  const f = fixture(t, 'rotate-prune-log');
  writeTeam(f.team);
  t.after(() => rmSync(audit, { force: true }));
  const max = 256 * 1024;
  const seeded = Array.from({ length: max / 256 }, (_, i) => JSON.stringify({ id: String(i).padStart(4, '0'), pad: 'x'.repeat(233) }) + '\n');
  writeFileSync(audit, seeded.join(''));
  assert.equal(statSync(audit).size, max);
  pruneMainTeams(actor);
  assert.equal(existsSync(f.dir), false);
  assert.ok(statSync(audit).size <= max);
  const entries = readAudit();
  assert.equal(entries.some(entry => entry.id === '0000'), false);
  assert.equal(entries.at(-2)?.id, '1023');
  assert.equal(entries.at(-1)?.team, f.team.id);
});

test('an oversized session value is shortened in the audit without blocking prune', t => {
  const f = fixture(t, 'long-session-audit');
  const oversized = '\0'.repeat(150_000);
  writeTeam({ ...f.team, session: `target:${oversized}` });
  t.after(() => rmSync(audit, { force: true }));
  pruneMainTeams(`actor:${oversized}`);
  assert.equal(existsSync(f.dir), false);
  const [entry] = readAudit();
  assert.equal(entry.session, `actor:${oversized}`.slice(0, 128));
  assert.equal(entry.teamSession, `target:${oversized}`.slice(0, 128));
});

test('prune keeps a team when its decision cannot be logged', t => {
  const f = fixture(t, 'unwritable-prune-log');
  writeTeam(f.team);
  mkdirSync(audit);
  t.after(() => rmSync(audit, { recursive: true, force: true }));
  pruneMainTeams(actor);
  assert.ok(getTeam(f.team.id));
});
