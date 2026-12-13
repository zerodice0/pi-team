import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { teamCompletions } from './index.ts';
import { weeklyRetro } from './weekly-retro.ts';

test('weekly retro uses saved current and archived drafts and their local write dates', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-weekly-retro-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = (where: string, day: number, hour: number, summary: string, signal: string) => {
    const dir = join(root, where);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'retro.md');
    writeFileSync(file, `# Retrospective draft\n\n${summary}\n\n## Runs\n- run detail\n\n## Signals\n- ${signal}\n\n## Follow-up\n- not part of Signals\n`);
    const at = new Date(2026, 11, day, hour);
    utimesSync(file, at, at);
  };
  draft('archive/previous', 6, 23, '9 runs · $9.00 · 60 turns', 'older draft');
  draft('archive/older', 7, 0, '2 runs · $0.10 · 12 turns · cache read 51k', 'Monday draft');
  draft('archive/newer', 7, 14, '1 runs · $5.00 · 22 turns', 'old duplicate');
  draft('newer', 8, 20, '1 runs · $0.20 · 39 turns', 'current draft');
  draft('bad', 8, 21, 'old malformed header', 'skip malformed drafts');
  mkdirSync(join(root, 'no-retro'));

  const now = new Date(2026, 11, 13, 15); // Sunday; the week started on December 7 locally.
  const result = weeklyRetro('', root, now);
  assert.match(result, /^# Team retrospectives since 2026-12-07/);
  assert.match(result, /### newer\nSaved: [^\n]+\n1 runs · \$0\.20 · 39 turns\n\n#### Signals\n- current draft[\s\S]*### older\nSaved: [^\n]+\n2 runs · \$0\.10 · 12 turns · cache read 51k\n\n#### Signals\n- Monday draft/);
  assert.ok(result.includes(`Saved: ${new Date(2026, 11, 8, 20).toISOString()}`));
  assert.match(result, /Worktree draft total: 2 teams · 3 runs · \$0\.30/);
  assert.doesNotMatch(result, /previous|bad|old duplicate|run detail|not part of Signals/);
  assert.match(weeklyRetro('--since 2026-12-06', root, now), /Worktree draft total: 3 teams · 12 runs · \$9\.30/);
  assert.match(weeklyRetro('--since 2026-12-09', root, now), /Worktree draft total: 0 teams · 0 runs · \$0\.00/);
  assert.throws(() => weeklyRetro('--since 2026-02-30', root, now), /Invalid date/);
  assert.throws(() => weeklyRetro('--since 2026-12-06 extra', root, now), /Usage: \/team retro/);
  assert.throws(() => weeklyRetro('--all --all', root, now), /Usage: \/team retro/);
  assert.throws(() => weeklyRetro('--since', root, now), /Usage: \/team retro/);
});

test('weekly retro limits detail to the newest ten teams unless --all is given', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-weekly-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date(2026, 11, 8, 18);
  for (let i = 0; i < 12; i++) {
    const dir = join(root, 'archive', `team-${i}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'retro.md');
    writeFileSync(file, '# Retrospective draft\n\n1 runs · $0.25 · 2 turns\n\n## Signals\n- Nothing stands out.\n');
    const at = new Date(2026, 11, 8, i);
    utimesSync(file, at, at);
  }
  const limited = weeklyRetro('', root, now);
  assert.deepEqual([...limited.matchAll(/^### team-(\d+)$/gm)].map(m => Number(m[1])), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  assert.match(limited, /Showing the newest 10; 2 omitted\. Use --all/);
  assert.match(limited, /Worktree draft total: 12 teams · 12 runs · \$3\.00/);
  const all = weeklyRetro('--all --since 2026-12-07', root, now);
  assert.equal(all, weeklyRetro('--since 2026-12-07 --all', root, now));
  assert.equal([...all.matchAll(/^### team-/gm)].length, 12);
  assert.doesNotMatch(all, /omitted/);
  assert.match(all, /Worktree draft total: 12 teams · 12 runs · \$3\.00/);
});

test('weekly retro totals in-window member records separately by main team and role', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-weekly-main-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date(2026, 11, 8, 12);
  const midnight = new Date(2026, 11, 7).getTime();
  const path = join(root, 'archive', 'legacy');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'team.json'), JSON.stringify({ id: 'legacy', kind: 'main' }));
  const draft = join(path, 'retro.md');
  writeFileSync(draft, '# Retrospective draft\n\n1 runs · $50.00 · 2 turns\n\n## Signals\n- never a worktree draft\n');
  utimesSync(draft, now, now);
  const stats = join(root, 'stats');
  mkdirSync(stats);
  const write = (key: string, overrides: object) => writeFileSync(join(stats, `${key}.json`), JSON.stringify({
    v: 1, team: 'current', teamKind: 'main', role: 'task', key, sessionId: key, startedAt: midnight,
    turns: 3, cost: 1, state: 'done', ...overrides,
  }));
  write('first', {});
  write('second', { state: 'running', resumed: true, cost: 0.5,
    checkpoints: [{ at: midnight, level: 1, mailId: 'test', cost: 0.5, turns: 3, compactions: 5 }] });
  write('third', { role: 'scout', cost: 0.25, startedAt: now.getTime() });
  write('fourth', { team: 'legacy', teamKind: undefined, cost: 2 });
  write('old', { startedAt: midnight - 1, endedAt: midnight + 1, cost: 100 });
  write('future', { startedAt: now.getTime() + 1, cost: 100 });
  write('lead', { role: 'orchestrator', cost: 100 });
  write('work', { team: 'different', teamKind: 'worktree', cost: 100 });
  const result = weeklyRetro('', root, now);
  assert.match(result, /Worktree draft total: 0 teams · 0 runs/);
  assert.match(result, /saved in-progress snapshots \(1\).*original start and cumulative totals/);
  assert.match(result, /### current\n3 runs · \$1\.75 · 9 turns\n- scout: 1 runs · \$0\.25 · 3 turns\n- task: 2 runs · \$1\.50 · 6 turns/);
  assert.match(result, /- second \(task\) sent 1 checkpoint notice: level 1 at \$0\.50, 3 turns, 5 compactions\./);
  assert.match(result, /### legacy\n1 runs · \$2\.00 · 3 turns/);
  assert.match(result, /Main-mode total: 2 teams · 4 runs · \$3\.75 · 12 turns/);
  assert.doesNotMatch(result, /never a worktree draft|100\.00/);
});

test('weekly retro is discoverable in main and lead command completion', () => {
  for (const lead of [false, true]) {
    assert.deepEqual(teamCompletions('retro', lead, process.cwd()), [{ value: 'retro', label: 'retro' }]);
    assert.deepEqual(teamCompletions('retro --s', lead, process.cwd()), [{ value: 'retro --since', label: '--since' }]);
    assert.deepEqual(teamCompletions('retro --since 2026-12-07 --a', lead, process.cwd()), [{ value: 'retro --since 2026-12-07 --all', label: '--all' }]);
    assert.equal(teamCompletions('retro --since ', lead, process.cwd()), null);
  }
});

test('weekly retro reports team_skills calls and hits for the window, and says when there are none', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-team-weekly-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date(2026, 11, 8, 12);
  const midnight = new Date(2026, 11, 7).getTime();
  assert.match(weeklyRetro('', root, now), /## team_skills hits\nteam_skills calls: 0 \(semantic 0, keyword fallback 0, no query 0\)$/);
  const stats = join(root, 'stats');
  mkdirSync(stats);
  const write = (key: string, overrides: object) => writeFileSync(join(stats, `${key}.json`), JSON.stringify({
    v: 1, team: 'current', teamKind: 'worktree', role: 'task', key, sessionId: key, startedAt: midnight + 2000, endedAt: midnight + 3000,
    turns: 1, cost: 1, state: 'done', skills: { listed: [], listedChars: 0, read: [] }, ...overrides }));
  write('lead', { role: 'orchestrator', startedAt: midnight - 1000, skillSearches: [{ at: midnight + 1000, method: 'semantic', limit: 5, shown: ['a', 'b'] }] });
  write('member', { skills: { listed: ['b'], listedChars: 0, sources: { b: ['other'] }, read: [{ name: 'b', turn: 1, chars: 3 }] } });
  // A main-mode member has no team_skills to search with, so its skill use is not an unsearched use.
  write('main-member', { team: 'solo', teamKind: 'main', skills: { listed: ['c'], listedChars: 0, sources: { c: ['other'] }, read: [{ name: 'c', turn: 1, chars: 3 }] } });
  const result = weeklyRetro('', root, now);
  assert.match(result, /Uses matched to a call: 1; used skills beyond the role's defaults with no earlier call: 0\./);
  assert.match(result, /team_skills calls: 1 \(semantic 1, keyword fallback 0, no query 0\)/);
  assert.match(result, /- semantic: 1 calls, 1 uses; hit@1 0 \(0%\), hit@3 1 \(100%\), hit@limit 1 \(100%\), not shown 0 \(0%\)/);
  assert.match(result, /Too few uses to compare/);
});
