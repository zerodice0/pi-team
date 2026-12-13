import './test-isolation.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { standalonePresetShow, standaloneRetro } from './index.ts';
import { presetCatalog, roleAgent } from './presets.ts';
import { retroExport } from './retro-export.ts';
import { mergeRetros, readRetroHosts, remoteRetroWindow, retroSshTimeout, saveRetroJson, validateRetroHosts } from './retro-hosts.ts';
import { validateBaselineRetroReport } from './tests/retro-schema-baseline.ts';
import { validateRetroReport } from './retro-schema.ts';
import { roleSkillCatalog } from './skills.ts';
import { retroOptions } from './weekly-retro.ts';

const since = new Date('2026-12-05T00:00:00Z');
const at = (hour: number) => +since + hour * 3_600_000;
const now = new Date(at(12));
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-retro-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (relative: string, value: unknown) => {
    const path = join(root, relative);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  const draft = (id: string, signals: string[], hour = 3) => {
    const path = write(`archive/${id}/retro.md`, `# Retrospective draft\n\n1 runs · $9.00 · 12 turns\n\n## Signals\n${signals.map(s => `- ${s}`).join('\n')}\n`);
    utimesSync(path, at(hour) / 1000, at(hour) / 1000);
  };
  const exportJson = (all = false) => retroExport(since, all, root, now, 'test-host');
  return { root, write, draft, exportJson };
}
const entry = (hour: number, message: object) => ({ type: 'message', timestamp: new Date(at(hour)).toISOString(), message });
const user = (hour: number, content: string) => entry(hour, { role: 'user', content });
const turn = (hour: number, cost: number, stopReason = 'stop') => entry(hour, { role: 'assistant', content: [{ type: 'text', text: 'Finished.' }], stopReason, usage: { cost: { total: cost } } });
const error = (hour: number, toolName: string, content: string) => entry(hour, { role: 'toolResult', toolName, isError: true, content });
const compact = (hour: number) => ({ type: 'compaction', timestamp: new Date(at(hour)).toISOString() });
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('retro export leaves referenced reports unavailable but keeps final-answer acceptance evidence', async t => {
  const { write, exportJson } = fixture(t);
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const evidence = { commandsRun: [{ command: 'test', result: 'failed', summary: 'fixture' }] };
  const result = `Blocked.\nFull report: \`/never/open/private.md\`\n\n\`\`\`acceptance-report\n${JSON.stringify(evidence)}\n\`\`\``;
  const sessionFile = write('task.jsonl', jsonl([{ ...turn(1, 1), message: { ...turn(1, 1).message, content: result } }]));
  write('main/members/task.json', { sessionId: 'task', key: 'task', role: 'task', startedAt: at(1), at: at(2), state: 'done', sessionFile, result });
  write('stats/task.json', { v: 1, team: 'main', teamKind: 'main', sessionId: 'task', key: 'task', role: 'task', state: 'done', startedAt: at(1), endedAt: at(2), turns: 1, cost: 1 });
  const d = await exportJson();
  assert.equal(d.checks.report.unavailable, 1);
  assert.equal(d.checks.report.complete + d.checks.report.incomplete + d.checks.report.silent, 0);
  assert.equal(d.checks.report.failed, 1);
  assert.ok(d.checks.examples.items.some(example => example.kind === 'report:fileReference'));
  assert.doesNotMatch(JSON.stringify(d), /private\.md/);
});

test('main-mode briefs are counted apart from the worktree form, and unknown-mode briefs lacking headings are not counted as failures', async t => {
  const { write, exportJson } = fixture(t);
  write('solo/team.json', { id: 'solo', kind: 'main', preset: 'mix' });
  write('work/team.json', { id: 'work', kind: 'worktree', preset: 'mix' });
  const headings = ['Goal', 'Background', 'Read first', 'Do', 'Do not', 'Done when', 'Limits', 'Report'];
  const stat = (team: string, key: string, brief: object, extra: object = {}) => write(`stats/${key}.json`, { v: 1, team, role: 'task', sessionId: key, key, state: 'done',
    startedAt: at(1), endedAt: at(2), turns: 1, cost: 1, brief, ...extra });
  const short = { chars: 30, missing: headings };
  stat('solo', 'saved-mode', short, { teamKind: 'main' });
  stat('solo', 'team-mode', { chars: 30, missing: ['Limits'] });
  stat('solo', 'file', { chars: 30, missing: [], unchecked: 'file reference' }, { teamKind: 'main' });
  stat('work', 'worktree', short);
  stat('orphan', 'unknown', short);
  // No mode and no team record: a lacking brief is not a worktree failure, a complete one is still a pass.
  stat('orphan', 'unknown-partial', { chars: 30, missing: ['Limits'] });
  stat('orphan', 'unknown-complete', { chars: 30, missing: [] });
  const d = await exportJson();
  assert.equal(d.checks.brief.mainMode, 2);
  assert.equal(d.checks.brief.fileReference, 1);
  assert.equal(d.checks.brief.notStandard, 1);
  assert.equal(d.checks.brief.modeUnknown, 2);
  assert.equal(d.checks.brief.complete, 1);
  assert.equal(d.checks.brief.partial, 0);
  assert.equal(d.checks.brief.missing.Limits, 0);
  assert.equal(d.checks.brief.mainMode + d.checks.brief.notStandard + d.checks.brief.fileReference + d.checks.brief.modeUnknown + d.checks.brief.complete, 7);
  const wire = JSON.parse(JSON.stringify(d));
  assert.deepEqual(validateRetroReport(JSON.stringify(wire), since, now), wire);
  // A report from a host that predates these counts has neither key; it still validates.
  delete wire.checks.brief.mainMode;
  delete wire.checks.brief.modeUnknown;
  assert.deepEqual(validateRetroReport(JSON.stringify(wire), since, now), wire);
});

test('retro joins saved drafts, current measurements, run snapshots and local session evidence without sharing raw messages', async t => {
  const { write, draft, exportJson } = fixture(t);
  draft('work', ['Old signal.']);
  write('archive/work/team.json', { id: 'work', kind: 'worktree', preset: 'mix', repo: '/test/repo', worktree: '/test/repo' });
  write('main/team.json', { id: 'main', kind: 'main', preset: 'mix' });
  const leadPath = write('lead.jsonl', jsonl([turn(-1, 50), turn(1, 1), error(2, 'team_send', 'Invalid replyTo; PRIVATE MESSAGE'), turn(4, 2)]));
  write('archive/work/lead.json', { sessionId: 'lead', key: 'lead', role: 'orchestrator', startedAt: at(-1), at: at(5), state: 'done', sessionFile: leadPath });
  const taskPath = write('first.jsonl', jsonl([user(-1, 'Read the brief at `/tmp/brief.md`.'), turn(1, 4), compact(1.5), error(2, 'subagent', 'Unknown team agent undefined; PRIVATE MESSAGE')]));
  write('main/members/first.json', { sessionId: 'one', key: 'first', role: 'task', startedAt: at(-1), at: at(2), state: 'done', sessionFile: taskPath });
  const memberPath = write('second.jsonl', jsonl([user(3, 'Goal: implement'), turn(4, 2), error(4.5, 'bash', 'PRIVATE MESSAGE')]));
  write('main/members/second.json', { sessionId: 'two', key: 'second', role: 'task', startedAt: at(3), at: at(5), state: 'done', sessionFile: memberPath });
  const common = { v: 1, team: 'main', teamKind: 'main', role: 'task', state: 'done', readPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] };
  write('stats/one.json', { ...common, sessionId: 'one', key: 'first', startedAt: at(-1), endedAt: at(2), turns: 2, cost: 7, compactions: 1,
    checkpoints: [{ at: at(1), level: 1, mailId: 'notice', cost: 4, turns: 1, compactions: 1 }],
    skills: { listed: ['guide'], listedChars: 0, sources: { guide: ['repository'] }, read: [{ name: 'guide', kind: 'partial', partial: true }, { name: 'guide', kind: 'full' }],
      docs: [{ name: 'guide', kind: 'reference', partial: true }], scripts: [{ name: 'extra' }] } });
  write('stats/two.json', { ...common, sessionId: 'two', key: 'second', startedAt: at(3), endedAt: at(5), turns: 1, cost: 2 });
  const d = await exportJson();
  assert.equal(d.schemaVersion, 1);
  assert.equal(d.host, 'test-host');
  assert.equal(d.window.since, since.toISOString());
  assert.equal(d.window.until, now.toISOString());
  assert.deepEqual(d.worktreeDrafts.items[0].saved.signals.items, ['Old signal.']);
  assert.equal(d.worktreeDrafts.items[0].saved.cost, 9);
  assert.equal(d.worktreeDrafts.items[0].current.measuredSessions, 1);
  assert.equal(d.worktreeDrafts.items[0].current.cost, 51); // Includes before the window; excludes after the draft.
  assert.equal(d.mainActivity.startedInWindow.cost, 2);
  assert.equal(d.mainActivity.overlappingWindow.cost, 9);
  assert.deepEqual(d.roleTotals.items[0], { role: 'task', turns: 3, cost: 9, compactions: 1, runs: 2, runsWithCompactionCount: 1 });
  assert.equal(d.expensiveRuns.items[0].path, taskPath);
  assert.deepEqual(d.sessionTotals.lead, { turns: 2, cost: 3, compactions: 0 });
  assert.deepEqual(d.sessionTotals.member, { turns: 2, cost: 6, compactions: 1 });
  assert.equal(d.checkpointNotices.items[0].mailId, 'notice');
  assert.equal(d.toolErrors.count, 3);
  assert.deepEqual(d.toolErrors.bySide, { lead: 1, member: 2 });
  assert.deepEqual(d.toolErrors.kinds.items.find(r => r.kind === 'mail:invalid-reply')?.examples.items[0],
    { team: 'work', role: 'orchestrator', member: 'lead', path: leadPath, line: 3 });
  assert.equal(d.toolErrors.kinds.items.find(r => r.kind === 'delegation:unknown-agent')?.examples.items[0].line, 4);
  assert.equal(d.checks.brief.remeasured, 2);
  assert.equal(d.checks.report.remeasured, 2);
  assert.deepEqual(d.skillUse.items.find(r => r.name === 'guide')?.sources, { repository: 1 });
  assert.deepEqual(d.skillUse.items.find(r => r.name === 'guide')?.reads, { full: 1, partial: 1, reference: 1, partialReference: 1, scripts: 0, rereadAfterResume: 0 });
  assert.equal(d.skillUse.items.find(r => r.name === 'extra')?.unlistedUseRuns, 1);
  assert.equal(d.sequentialReadOverlap.items[0]?.shared, 3);
  assert.doesNotMatch(JSON.stringify(d), /PRIVATE MESSAGE|Finished\.|Goal: implement/);
  const wire = JSON.parse(JSON.stringify(d));
  assert.deepEqual(validateRetroReport(JSON.stringify(wire), since, now), wire);
  const extra = structuredClone(wire);
  extra.rawTranscript = 'PRIVATE MESSAGE';
  extra.worktreeDrafts.items[0].current.rawTranscript = 'PRIVATE MESSAGE';
  extra.skillUse.items[0].sources.rawTranscript = 'PRIVATE MESSAGE';
  assert.deepEqual(validateRetroReport(JSON.stringify(extra), since, now), wire);
  const old = validateBaselineRetroReport(JSON.stringify(wire), since, now);
  assert.ok(old);
  const withoutNew = structuredClone(wire);
  delete withoutNew.reviews;
  delete withoutNew.requests;
  for (const field of ['sessionsResolvedViaArchive', 'sessionsNotFound', 'sessionReadErrors', 'sessionsWithoutReference']) delete withoutNew.coverage[field];
  for (const row of withoutNew.coverage.missingSessions.items) delete row.reason;
  for (const row of withoutNew.worktreeDrafts.items) { delete row.current.leadWork; delete row.current.signals.basis; }
  delete withoutNew.checks.brief.content;
  delete withoutNew.checks.brief.missingInForm;
  delete withoutNew.checks.brief.mainMode;
  delete withoutNew.checks.brief.modeUnknown;
  delete withoutNew.checks.report.format;
  for (const row of withoutNew.checks.examples.items) { delete row.briefContent; delete row.proseMissing; }
  delete withoutNew.skillUse.unresolvedNames;
  for (const row of withoutNew.skillUse.items) delete row.reads.rereadAfterResume;
  assert.deepEqual(old, withoutNew);
  assert.deepEqual(validateRetroReport(JSON.stringify(old), since, now), old);
  const invalid = (edit: (copy: typeof wire) => void) => {
    const copy = structuredClone(wire);
    edit(copy);
    assert.equal(validateRetroReport(JSON.stringify(copy), since, now), undefined);
  };
  invalid(copy => { copy.schemaVersion = 77; });
  invalid(copy => { copy.window.until = since.toISOString(); });
  invalid(copy => { copy.sessionTotals.lead.cost = '3'; });
  invalid(copy => { copy.toolErrors.kinds.items[0].examples.items[0].line = 0; });
  invalid(copy => { copy.worktreeDrafts.items[0].saved.signals.items = ['a'.repeat(401)]; });
  invalid(copy => { copy.worktreeDrafts.items = Array(101).fill(copy.worktreeDrafts.items[0]); copy.worktreeDrafts.total = 101; });
  invalid(copy => { copy.mainActivity.teams.omitted = 1; });
});

test('retro JSON counts team_skills calls and hits by method inside the window and validates with or without them', async t => {
  const { write, exportJson } = fixture(t);
  const common = { v: 1, team: 'work', teamKind: 'worktree', preset: 'mix', state: 'done', turns: 1, cost: 1 };
  const search = (hour: number, method: string, shown: string[]) => ({ at: at(hour), method, limit: 5, shown, query: 'PRIVATE QUERY', reason: method === 'fallback' ? 'PRIVATE HOST' : undefined });
  write('stats/lead.json', { ...common, role: 'orchestrator', key: 'lead', sessionId: 'lead', startedAt: at(-30), endedAt: at(8), skills: { listed: [], listedChars: 0, read: [] },
    skillSearches: [search(-20, 'semantic', ['old']), search(1, 'semantic', ['alpha', 'beta']), search(4, 'fallback', ['beta']), search(5, 'no-query', ['alpha'])] });
  const used = (key: string, hour: number, name: string) => write(`stats/${key}.json`, { ...common, role: 'task', key, sessionId: key, startedAt: at(hour), endedAt: at(hour + 1),
    skills: { listed: [name], listedChars: 0, sources: { [name]: ['other'] }, read: [{ name, turn: 1, chars: 5 }] } });
  used('early', -25, 'alpha');   // Outside the window: not counted.
  used('one', 2, 'beta');        // Rank 2 in the semantic call at hour 1.
  used('two', 4.5, 'alpha');     // Not shown by the fallback call at hour 4.
  // A main-mode member could not have used team_skills, so it is not counted as an unsearched use.
  write('stats/main-member.json', { ...common, team: 'solo', teamKind: 'main', role: 'task', key: 'main-member', sessionId: 'main-member', startedAt: at(3), endedAt: at(4),
    skills: { listed: ['zeta'], listedChars: 0, sources: { zeta: ['other'] }, read: [{ name: 'zeta', turn: 1, chars: 5 }] } });
  const d = await exportJson();
  assert.deepEqual(d.skillSearch?.groups, [
    { method: 'semantic', calls: 1, uses: 1, hit1: 0, hit3: 1, hitLimit: 1, notShown: 0 },
    { method: 'fallback', calls: 1, uses: 1, hit1: 0, hit3: 0, hitLimit: 0, notShown: 1 },
    { method: 'no-query', calls: 1, uses: 0, hit1: 0, hit3: 0, hitLimit: 0, notShown: 0 },
  ]);
  assert.deepEqual([d.skillSearch?.calls, d.skillSearch?.uses, d.skillSearch?.unsearched, d.skillSearch?.comparable], [3, 2, 0, false]);
  assert.doesNotMatch(JSON.stringify(d.skillSearch), /PRIVATE/);
  const wire = JSON.parse(JSON.stringify(d));
  assert.deepEqual(validateRetroReport(JSON.stringify(wire), since, now), wire);
  const old = structuredClone(wire);
  delete old.skillSearch;
  assert.deepEqual(validateRetroReport(JSON.stringify(old), since, now), old);
  const bad = structuredClone(wire);
  bad.skillSearch.groups[0].method = 'guess';
  assert.equal(validateRetroReport(JSON.stringify(bad), since, now), undefined);
});

test('session scan stops at the first newer append and still measures the final in-window report', async t => {
  const { write, exportJson } = fixture(t);
  write('work/team.json', { id: 'work', kind: 'worktree', preset: 'mix' });
  const path = write('task.jsonl', jsonl([user(1, 'Goal: implement'), turn(1, 2), turn(2, 3), turn(13, 90)]) + 'malformed newer tail\n'.repeat(50));
  write('work/members/task.json', { sessionId: 'one', key: 'task-1', role: 'task', startedAt: at(1), at: at(3), state: 'done', sessionFile: path });
  write('stats/task.json', { v: 1, team: 'work', role: 'task', sessionId: 'one', key: 'task-1', startedAt: at(1), endedAt: at(3), state: 'done', turns: 2, cost: 5 });
  const report = await exportJson();
  assert.deepEqual(report.sessionTotals.member, { cost: 5, turns: 2, compactions: 0 });
  assert.equal(report.coverage.malformedLines, 0);
  assert.equal(report.checks.examples.items.find(example => example.kind === 'report:silent')?.line, 3);
});

test('retro JSON caps details and signal lengths without limiting totals, including --all', async t => {
  const { draft, exportJson } = fixture(t);
  for (let i = 0; i < 103; i++) draft(`team-${i}`, Array.from({ length: 22 }, () => 'ordinary words '.repeat(50)));
  const limited = (await exportJson()).worktreeDrafts;
  assert.equal(limited.items.length, 10);
  assert.equal(limited.omitted, 93);
  assert.equal(limited.total, 103);
  assert.equal(limited.savedTotals.cost, 927);
  const all = (await exportJson(true)).worktreeDrafts;
  assert.equal(all.items.length, 100);
  assert.equal(all.omitted, 3);
  assert.equal(all.items[0].saved.signals.omitted, 2);
  assert.equal(all.items[0].saved.signals.items[0].length, 400);
  assert.equal(retroOptions('--json --all', now).mode, 'json');
  assert.throws(() => retroOptions('--hosts --json', now), /Usage/);
  assert.ok(standaloneRetro(['--offline', '--no-session', '-p', '/team retro --json']));
  assert.ok(!standaloneRetro(['-p', '/team retro --json']));
  assert.ok(standalonePresetShow(['--no-session', '-p', '/team preset show mix']));
  assert.ok(!standalonePresetShow(['--no-session', '-p', '/team preset use mix']));
  assert.ok(!standalonePresetShow(['-p', '/team preset show mix']));
});

test('retroHosts rejects malformed config and remote boundaries', t => {
  const { root, write } = fixture(t);
  assert.deepEqual(readRetroHosts(join(root, 'absent.json')), []);
  assert.throws(() => readRetroHosts(write('bad-main.json', [])), /retroHosts/);
  assert.deepEqual(readRetroHosts(write('main.json', { retroHosts: ['review-box', 'reader@box.example', 'reader@[::1]'] })), ['review-box', 'reader@box.example', 'reader@[::1]']);
  for (const input of [null, 'box', ['box', 'box'], ['-box'], ['a@-box'], ['foo; ls'], ['foo:2222'], ['x y'], ['x\nx'], [5], Array.from({ length: 17 }, (_, i) => `box${i}`)]) {
    assert.throws(() => validateRetroHosts(input), /retroHosts/);
  }
  assert.deepEqual(remoteRetroWindow({ PI_TEAM_RETRO_SINCE_MS: `${+since}`, PI_TEAM_RETRO_UNTIL_MS: `${+now}` }), { since, now });
  assert.throws(() => remoteRetroWindow({ PI_TEAM_RETRO_SINCE_MS: '1; ls', PI_TEAM_RETRO_UNTIL_MS: `${+now}` }), /Invalid/);
  assert.equal(retroSshTimeout({}), 180_000);
  assert.equal(retroSshTimeout({ PI_TEAM_RETRO_SSH_TIMEOUT_MS: '240000' }), 240_000);
  for (const value of ['0', '999', '3600001', '1e5', '1; ls']) {
    assert.throws(() => retroSshTimeout({ PI_TEAM_RETRO_SSH_TIMEOUT_MS: value }), /PI_TEAM_RETRO_SSH_TIMEOUT_MS/);
  }
});

test('ssh on PATH receives separate arguments, isolates failures and saves a private merge', async t => {
  const { root, write, exportJson } = fixture(t);
  const local = await exportJson();
  const remote = write('remote.json', { ...local, host: 'remote-host', window: { ...local.window, unrecognized: 'private' }, rawTranscript: 'private' });
  const wrong = write('wrong.json', { ...local, host: 'wrong-host', sessionTotals: { ...local.sessionTotals, lead: null } });
  const shell = spawnSync('fish', ['--version'], { stdio: 'ignore' }).status === 0 ? 'fish' : '/bin/sh';
  mkdirSync(join(root, '.pi', 'agent', 'bin'), { recursive: true });
  writeFileSync(join(root, '.pi', 'agent', 'bin', 'pi'), `#!/bin/sh
[ -z "\${PI_SUBAGENT_CHILD+x}" ] && [ "$PWD" = /tmp ] || exit 96
[ "$#" = 4 ] && [ "$1" = --offline ] && [ "$2" = --no-session ] && [ "$3" = -p ] && [ "$4" = '/team retro --json --all' ] || exit 97
[ "$PI_TEAM_RETRO_SINCE_MS" = '${+since}' ] && [ "$PI_TEAM_RETRO_UNTIL_MS" = '${+now}' ] || exit 98
exec cat "$RETRO_TEST_REMOTE"
`, { mode: 0o700 });
  const ssh = join(root, 'ssh');
  writeFileSync(ssh, `#!/bin/sh
[ "$1" = -T ] || exit 92
while [ "$1" != -- ]; do [ "$#" -gt 1 ] || exit 93; shift; done
shift
[ "$#" = 2 ] || exit 94
case "$2" in 'exec /bin/sh -c '*"'"*'${+since}'*'${+now}'*'/team retro --json --all'*) ;; *) exit 95;; esac
case "$1" in
  ok-box) printf 'startup banner without newline'; exec "$RETRO_TEST_SHELL" -c "$2";;
  bad-box) exit 12;;
  wrong-box) RETRO_TEST_REMOTE="$RETRO_TEST_WRONG" exec "$RETRO_TEST_SHELL" -c "$2";;
  slow-box) exec sleep 30;;
esac
`, { mode: 0o700 });
  assert.deepEqual((await mergeRetros(local, [], true)).hosts, [{ report: local }]);
  const merged = await mergeRetros(local, ['ok-box', 'bad-box', 'wrong-box', 'slow-box'], true,
    { timeout: 4000, env: { ...process.env, HOME: root, PI_SUBAGENT_CHILD: '1', PATH: `${root}:${process.env.PATH}`,
      RETRO_TEST_REMOTE: remote, RETRO_TEST_WRONG: wrong, RETRO_TEST_SHELL: shell } });
  assert.deepEqual(merged.hosts.map(h => 'report' in h ? h.report.host : h.error),
    ['test-host', 'remote-host', 'ssh or remote pi failed (exit 12)', 'retrospective schema mismatch at /sessionTotals/lead',
      'timed out after 4000 ms (raise PI_TEAM_RETRO_SSH_TIMEOUT_MS or use a shorter window)']);
  assert.deepEqual(merged.hosts.flatMap(h => 'kind' in h ? [h.kind] : []), ['ssh-failed', 'schema', 'timeout']);
  assert.doesNotMatch(JSON.stringify(merged), /rawTranscript|unrecognized|private/);
  const path = saveRetroJson(merged);
  t.after(() => rmSync(join(path, '..'), { recursive: true, force: true }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(JSON.stringify(merged)));
});

test('each built-in preset lists the bundled retro review skill for both roles in both modes', t => {
  const { root } = fixture(t);
  const builtIn = JSON.parse(readFileSync(new URL('./presets.default.json', import.meta.url), 'utf8')).presets;
  const catalog = presetCatalog(root);
  const list = roleSkillCatalog(root);
  assert.ok(list().some(skill => skill.name === 'team-retro-review' && !skill.disableModelInvocation));
  for (const name of Object.keys(builtIn).filter(name => !builtIn[name].abstract)) for (const role of ['task', 'tech-writer']) {
    for (const mode of ['team', 'main'] as const) {
      const agent = roleAgent(name, role, catalog.presets[name][role], mode, undefined, list);
      assert.ok(agent.skills.includes('team-retro-review'), `${name}/${role}/${mode}`);
      assert.doesNotMatch(agent.systemPrompt, /Core skill team-retro-review/);
    }
  }
});


test('an archive recovers only the registered team session without following links', async t => {
  const { root, write, draft, exportJson } = fixture(t);
  draft('work', ['Old signal.']);
  draft('unregistered', []);
  write('archive/work/team.json', { id: 'work', kind: 'worktree', preset: 'mix' });
  const recorded = (name: string, sessionFile?: string, team = 'work') => write(`archive/${team}/members/${name}.json`, {
    sessionId: name, key: name, role: 'task', at: at(2), state: 'done', sessionFile,
  });
  const stat = (name: string) => write(`stats/${name}.json`, { v: 1, team: 'work', role: 'task', sessionId: name, key: name,
    state: 'done', startedAt: at(1), endedAt: at(2), turns: 1, cost: 1, checkpoints: [{ at: at(1), level: 1, mailId: name, cost: 1, turns: 1, compactions: 1 }] });
  const good = write('archive/work/sessions/good.jsonl', jsonl([turn(1, 1)]));
  recorded('good', join(root, 'work/sessions/good.jsonl'));
  recorded('link', join(root, 'work/sessions/link.jsonl'));
  symlinkSync(good, join(root, 'archive/work/sessions/link.jsonl'));
  for (const [key, path] of [['other', `${root}/other/sessions/good.jsonl`], ['traversal', `${root}/work/../work/sessions/good.jsonl`],
    ['missing', `${root}/work/sessions/missing.jsonl`]]) recorded(key, path);
  recorded('empty');
  stat('good'); stat('missing');
  write('archive/unregistered/sessions/good.jsonl', jsonl([turn(1, 1)]));
  recorded('unregistered', join(root, 'unregistered/sessions/good.jsonl'), 'unregistered');
  write('archive/linked/team.json', { id: 'linked', kind: 'worktree', preset: 'mix' });
  symlinkSync(join(root, 'archive/work/sessions'), join(root, 'archive/linked/sessions'));
  recorded('linked-dir', join(root, 'linked/sessions/good.jsonl'), 'linked');
  const d = await exportJson();
  assert.deepEqual([d.coverage.sessionsResolvedViaArchive, d.coverage.sessionsNotFound, d.coverage.sessionReadErrors, d.coverage.sessionsWithoutReference], [1, 4, 2, 1]);
  const current = d.worktreeDrafts.items.find(row => row.team === 'work')!.current;
  assert.equal(current.measuredSessions, 1);
  assert.equal(current.savedStatsFallback, 1);
  assert.equal(current.signals.basis[current.signals.items.findIndex(s => s.startsWith('missing (task) sent'))], 'saved');
  assert.equal(d.expensiveRuns.items.find(row => row.member === 'good')?.path, good);
});

test('a linked archive is inventoried without re-resolving lost sessions through it', async t => {
  const { root, write, draft, exportJson } = fixture(t);
  write('storage/archived/team.json', { id: 'archived', preset: 'mix' });
  const path = write('storage/archived/sessions/recorded.jsonl', jsonl([turn(1, 1)]));
  const lost = write('storage/archived/sessions/lost.jsonl', jsonl([turn(1, 1)]));
  for (const [key, sessionFile] of [['recorded', path], ['lost', join(root, 'archived/sessions/lost.jsonl')]]) {
    write(`storage/archived/members/${key}.json`, { sessionId: key, key, role: 'task', at: at(2), state: 'done', sessionFile });
  }
  symlinkSync(join(root, 'storage'), join(root, 'archive'));
  draft('archived', []);
  const d = await exportJson();
  assert.ok(statSync(lost).isFile());
  assert.equal(d.worktreeDrafts.total, 1);
  assert.equal(d.worktreeDrafts.items[0].team, 'archived');
  assert.equal(d.coverage.sessionsRead, 1);
  assert.equal(d.coverage.sessionsResolvedViaArchive, 0);
  assert.equal(d.coverage.sessionsNotFound, 1);
  assert.equal(d.coverage.missingSessions.items[0].member, 'lost');
});

test('review state requires role, call pairing, and run evidence', async t => {
  const { write, exportJson } = fixture(t);
  const lead = (team: string, entries: object[]) => {
    write(`${team}/team.json`, { id: team, kind: 'main', preset: 'mix' });
    const sessionFile = write(`${team}.jsonl`, jsonl(entries));
    write(`${team}/lead.json`, { sessionId: 'lead', key: 'lead', role: 'orchestrator', at: at(3), state: 'working', sessionFile });
  };
  const call = (role: string, name = 'member_run') => entry(1, { role: 'assistant', content: [{ type: 'toolCall', name, id: 'call', arguments: { role } }] });
  const err = (toolCallId: string) => entry(2, { role: 'toolResult', toolName: 'member_run', toolCallId, isError: true });
  lead('ordinary', [call('task'), err('call')]);
  lead('refused', [call('ux-reviewer'), err('call')]);
  lead('unpaired', [call('reviewer'), err('other')]);
  lead('legacy', [call('reviewer', 'subagent')]);
  for (const [team, state, result] of [['ended', 'failed', ''], ['working', 'working', ''], ['complete', 'done', '## Result: Reviewed.']]) {
    lead(team, [call('reviewer'), err('call')]);
    write(`${team}/members/review.json`, { sessionId: 'review', key: 'review', role: 'reviewer', at: at(3), state, result });
  }
  const d = await exportJson();
  const rows = Object.fromEntries(d.reviews.items.map(row => [row.team, row]));
  assert.equal(rows.ordinary.state, 'notRequested');
  assert.equal(rows.refused.state, 'startFailed');
  assert.equal(rows.unpaired.state, 'unknown');
  assert.equal(rows.legacy.state, 'unknown');
  assert.equal(rows.ended.state, 'unknown');
  assert.equal(rows.ended.endedWithoutReport, 1);
  assert.equal(rows.working.state, 'unknown');
  assert.equal(rows.working.inProgress, 1);
  assert.equal(rows.complete.state, 'completed');
  const wire = JSON.parse(JSON.stringify(d));
  assert.equal(wire.reviews.counts.intentionallySkipped, 0);
  wire.reviews.items[0].state = 'intentionallySkipped';
  assert.ok(validateRetroReport(JSON.stringify(wire), since, now));
  wire.reviews.omitted++;
  assert.equal(validateRetroReport(JSON.stringify(wire), since, now), undefined);
});

test('brief format and prose checks do not change reported structured outcomes', async t => {
  const { write, exportJson } = fixture(t);
  write('work/team.json', { id: 'work', kind: 'worktree', preset: 'mix' });
  const block = (result: string) => `\n\n\`\`\`acceptance-report\n${JSON.stringify({ commandsRun: [{ command: 'test', result, summary: 'fixture' }], diffSummary: 'fixture' })}\n\`\`\``;
  const result = '## Result\nFinished.\n## Checks\nRecorded.\n## Open issues\nNone.\n## Changed files\nNone.\n## Artifacts\nNone.' + block('failed') + block('not-run') + block('passed') + '\n\n```acceptance-report\ninvalid\n```';
  const sessionFile = write('format.jsonl', jsonl([user(1, 'Please update the test. This is not a standard brief.'),
    entry(2, { role: 'assistant', content: result, stopReason: 'stop' })]));
  write('work/members/format.json', { sessionId: 'format', key: 'format', role: 'task', at: at(2), state: 'done', sessionFile, result });
  write('stats/format.json', { v: 1, team: 'work', role: 'task', sessionId: 'format', key: 'format', state: 'done', startedAt: at(1), endedAt: at(2), turns: 1, cost: 1 });
  const d = await exportJson();
  assert.equal(d.checks.brief.missing.Limits, 0);
  assert.deepEqual(d.checks.examples.items.find(e => e.kind === 'brief:notStandard')?.missing, []);
  assert.equal(d.checks.brief.content.notAssessed, 1);
  assert.equal(d.checks.report.format.proseComplete, 1);
  assert.equal(d.checks.report.format.structuredInvalid, 1);
  assert.equal(d.checks.report.failed, 1);
  assert.equal(d.checks.report.notRun, 1);
  assert.ok(d.checks.examples.items.some(row => row.kind === 'report:structured-open'));
});
