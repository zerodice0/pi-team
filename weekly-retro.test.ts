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
  assert.match(result, /## newer\n1 runs · \$0\.20 · 39 turns\n\n### Signals\n- current draft[\s\S]*## older\n2 runs · \$0\.10 · 12 turns · cache read 51k\n\n### Signals\n- Monday draft/);
  assert.match(result, /Total: 2 teams · 3 runs · \$0\.30$/);
  assert.doesNotMatch(result, /previous|bad|old duplicate|run detail|not part of Signals/);
  assert.match(weeklyRetro('--since 2026-12-06', root, now), /Total: 3 teams · 12 runs · \$9\.30$/);
  assert.match(weeklyRetro('--since 2026-12-09', root, now), /Total: 0 teams · 0 runs · \$0\.00$/);
  assert.throws(() => weeklyRetro('--since 2026-02-30', root, now), /Invalid date/);
  assert.throws(() => weeklyRetro('--since 2026-12-06 extra', root, now), /Usage: \/team retro/);
});

test('weekly retro is discoverable in main and lead command completion', () => {
  for (const lead of [false, true]) {
    assert.deepEqual(teamCompletions('retro', lead, process.cwd()), [{ value: 'retro', label: 'retro' }]);
    assert.deepEqual(teamCompletions('retro --s', lead, process.cwd()), [{ value: 'retro --since', label: '--since' }]);
  }
});
