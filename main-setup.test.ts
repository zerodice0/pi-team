import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

// registry.ts fixes its folder when it loads, so point it at a temporary agent directory first.
const temp = mkdtempSync(join(tmpdir(), 'pi-team-setup-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { mainConfigPath, root, setHostPreset, updateMainConfig } = await import('./registry.ts');
const { runSetup, setupHostOnly, setupSummary, setupVerb } = await import('./main-setup.ts');
const { teamCompletions } = await import('./index.ts');

let counter = 0;
const folder = () => { const dir = join(temp, `case-${++counter}`); mkdirSync(dir, { recursive: true }); return dir; };
const text = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(text(path)) as Record<string, unknown>;

test('the isolated agent directory is in use, not the real one', () => {
  assert.ok(mainConfigPath.startsWith(temp));
  assert.equal(mainConfigPath, join(root, 'main.json'));
});

test('updateMainConfig keeps indentation, line endings, key order and unknown keys', () => {
  const dir = folder();
  const path = join(dir, 'main.json');
  writeFileSync(path, '{\n    "extra": {"a": 1},\n    "preset": "old"\n}\n');
  updateMainConfig(c => { c.preset = 'new'; c.retroHosts = ['box']; }, undefined, path);
  assert.equal(text(path), '{\n    "extra": {\n        "a": 1\n    },\n    "preset": "new",\n    "retroHosts": [\n        "box"\n    ]\n}\n');

  writeFileSync(path, '{\n\t"keep": true,\n\t"preset": "old"\n}');
  updateMainConfig(c => { delete c.preset; }, undefined, path);
  assert.equal(text(path), '{\n\t"keep": true\n}\n');

  writeFileSync(path, '{\r\n  "keep": 1,\r\n  "preset": "old"\r\n}\r\n');
  updateMainConfig(c => ({ ...c, preset: 'crlf' }), undefined, path);
  assert.equal(text(path), '{\r\n  "keep": 1,\r\n  "preset": "crlf"\r\n}\r\n');

  writeFileSync(path, '{"keep":1,"preset":"old"}\n');
  updateMainConfig(c => { c.preset = 'compact'; }, undefined, path);
  assert.equal(text(path), '{"keep":1,"preset":"compact"}\n');
  assert.deepEqual(readdirSync(dir).sort(), ['main.json']);
});

test('updateMainConfig edits the target of a symlink and leaves the link in place', () => {
  const dir = folder();
  const target = join(dir, 'dotfiles', 'main.json');
  mkdirSync(join(dir, 'dotfiles'));
  writeFileSync(target, '{\n  "unknown": [1],\n  "preset": "old"\n}\n');
  const link = join(dir, 'main.json');
  symlinkSync(target, link);
  updateMainConfig(c => { c.preset = 'linked'; }, undefined, link);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(json(target), { unknown: [1], preset: 'linked' });
  assert.equal(text(target).startsWith('{\n  "unknown"'), true);

  // A link whose target does not exist yet creates the target.
  const missing = join(dir, 'dotfiles', 'later.json');
  const dangling = join(dir, 'dangling.json');
  symlinkSync(missing, dangling);
  updateMainConfig(c => { c.preset = 'fresh'; }, undefined, dangling);
  assert.ok(lstatSync(dangling).isSymbolicLink());
  assert.deepEqual(json(missing), { preset: 'fresh' });
});

test('updateMainConfig follows a chain of dangling links to the end and keeps every link', () => {
  const dir = folder();
  mkdirSync(join(dir, 'dotfiles'));
  const end = join(dir, 'dotfiles', 'main.json');
  const middle = join(dir, 'middle.json');
  const link = join(dir, 'main.json');
  symlinkSync(end, middle);
  symlinkSync(middle, link);
  updateMainConfig(c => { c.preset = 'chained'; }, undefined, link);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(lstatSync(middle).isSymbolicLink());
  assert.equal(readlinkSync(link), middle);
  assert.equal(readlinkSync(middle), end);
  assert.deepEqual(json(end), { preset: 'chained' });
  // A loop of links is refused instead of replacing one of them.
  const a = join(dir, 'a.json'), b = join(dir, 'b.json');
  symlinkSync(b, a);
  symlinkSync(a, b);
  assert.throws(() => updateMainConfig(c => { c.preset = 'x'; }, undefined, a));
  assert.ok(lstatSync(a).isSymbolicLink() && lstatSync(b).isSymbolicLink());
});

test('updateMainConfig resolves a relative dangling target from the real directory of a symlinked parent', () => {
  const dir = folder();
  mkdirSync(join(dir, 'real', 'sub'), { recursive: true });
  // dir/linked is a symlink to dir/real/sub, so `..` from inside it means dir/real, not dir.
  symlinkSync(join(dir, 'real', 'sub'), join(dir, 'linked'));
  const link = join(dir, 'linked', 'main.json');
  symlinkSync('../later.json', link);
  updateMainConfig(c => { c.preset = 'viaParent'; }, undefined, link);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), '../later.json');
  assert.deepEqual(json(join(dir, 'real', 'later.json')), { preset: 'viaParent' });
  assert.equal(existsSync(join(dir, 'later.json')), false);
});

test('updateMainConfig rejects invalid results and unreadable files without writing', () => {
  const dir = folder();
  const path = join(dir, 'main.json');
  const original = '{\n  "preset": "keep",\n  "other": 1\n}\n';
  writeFileSync(path, original);
  assert.throws(() => updateMainConfig(c => { c.retroHosts = 'not a list'; }, c => { if (!Array.isArray(c.retroHosts)) throw new Error('bad hosts'); }, path), /bad hosts/);
  assert.throws(() => updateMainConfig(() => { throw new Error('change failed'); }, undefined, path), /change failed/);
  assert.equal(text(path), original);

  for (const broken of ['{ "preset": ', '[]', 'null']) {
    writeFileSync(path, broken);
    assert.throws(() => updateMainConfig(c => { c.preset = 'x'; }, undefined, path));
    assert.equal(text(path), broken);
  }
  assert.deepEqual(readdirSync(dir).sort(), ['main.json']);

  const absent = join(dir, 'absent.json');
  updateMainConfig(() => {}, undefined, absent);
  assert.equal(existsSync(absent), false);
  updateMainConfig(c => { c.preset = 'made'; }, undefined, absent);
  assert.equal(text(absent), '{\n  "preset": "made"\n}\n');
});

test('setHostPreset uses the shared writer and keeps other keys and the symlink', () => {
  const real = join(folder(), 'real-main.json');
  writeFileSync(real, '{\n  "cacheRetention": "long",\n  "future": {"x": true}\n}\n');
  mkdirSync(root, { recursive: true });
  symlinkSync(real, mainConfigPath);
  try {
    setHostPreset('advanced');
    assert.ok(lstatSync(mainConfigPath).isSymbolicLink());
    assert.deepEqual(json(real), { cacheRetention: 'long', future: { x: true }, preset: 'advanced' });
    setHostPreset(undefined);
    assert.deepEqual(json(real), { cacheRetention: 'long', future: { x: true } });
  } finally { rmSync(mainConfigPath, { force: true }); }
});

type Step = ['select', string | undefined] | ['input', string | undefined];
function fakeContext(steps: Step[], hasUI = true) {
  const queue = [...steps];
  const seen: { kind: string; title: string; options?: string[]; placeholder?: string }[] = [];
  const notices: { text: string; kind?: string }[] = [];
  const next = (kind: 'select' | 'input', title: string, options?: string[], placeholder?: string) => {
    seen.push({ kind, title, options, placeholder });
    const step = queue.shift();
    assert.ok(step, `Unexpected ${kind}: ${title}`);
    assert.equal(step[0], kind, `Expected ${step[0]} but got ${kind}: ${title}`);
    if (kind === 'input' || step[1] === undefined) return step[1];
    const choice = options!.find(o => o === step[1] || o.startsWith(step[1]!));
    assert.ok(choice, `No option starting with ${step[1]} in ${options!.join(' | ')}`);
    return choice;
  };
  const ctx = { hasUI, ui: {
    select: async (title: string, options: string[]) => next('select', title, options),
    input: async (title: string, placeholder?: string) => next('input', title, undefined, placeholder),
    notify: (message: string, kind?: string) => { notices.push({ text: message, kind }); },
  } } as unknown as ExtensionContext;
  return { ctx, seen, notices, left: () => queue.length };
}
const presetNames = () => ['alpha', 'beta'];
function setup(initial: object | string | undefined, steps: Step[], extra: Partial<Pick<import('./main-setup.ts').SetupOptions, 'decisionSetup' | 'agyReason' | 'agyNeeded'>> = {}) {
  const path = join(folder(), 'main.json');
  if (initial !== undefined) writeFileSync(path, typeof initial === 'string' ? initial : JSON.stringify(initial, null, 2) + '\n');
  const fake = fakeContext(steps);
  const run = () => runSetup(fake.ctx, { path, presetNames, ...extra });
  return { path, fake, run, config: () => json(path) };
}

test('the first screen lists every item with its current value and closes without writing', async () => {
  const s = setup({ preset: 'alpha', cacheRetention: 'long', retroHosts: ['box', 'me@other'], checkpoint: { cost: 3, compactions: 2 }, keep: 1 }, [['select', '닫기']]);
  await s.run();
  assert.deepEqual(s.fake.seen[0].options, [
    '기본 preset: alpha',
    '캐시 보존: 메인 세션 long, 구성원 지정 안 함 (cacheRetention이 있어 short)',
    'Antigravity(agy) 역할: 켬',
    '회고 호스트: box, me@other',
    '장기 실행 알림: 비용 $3, 압축 2회',
    '결정 페이지: 127.0.0.1:47831',
    '임베딩 검색: 제공 확장에서 /embedding setup을 실행하세요.',
    '닫기',
  ]);
  assert.equal(s.fake.left(), 0);
  const empty = setup(undefined, [['select', undefined]]);
  await empty.run();
  assert.equal(empty.fake.seen[0].options?.[0], '기본 preset: 없음');
  assert.equal(empty.fake.seen[0].options?.[4], '장기 실행 알림: 기본값, 비용 $20, 압축 5회');
  assert.equal(existsSync(empty.path), false);
});

test('default preset: pick one, return to the list, clear it, or go back', async () => {
  const s = setup({ keep: { deep: [1] }, preset: 'beta' }, [
    ['select', '기본 preset'], ['select', 'alpha'],
    ['select', '기본 preset'], ['select', '← 뒤로'],
    ['select', '기본 preset'], ['select', undefined],
    ['select', '기본 preset'], ['select', '기본 preset 지우기'],
    ['select', '닫기'],
  ]);
  await s.run();
  assert.deepEqual(s.fake.seen[1].options, ['alpha', 'beta', '기본 preset 지우기', '← 뒤로']);
  assert.equal(s.fake.seen[2].options?.[0], '기본 preset: alpha');
  assert.deepEqual(s.config(), { keep: { deep: [1] } });
  assert.match(s.fake.notices[0].text, /alpha.*\/team start와 team_start에는 바로 적용.*메인 모드는 새로 시작하는 세션부터/);
  assert.match(s.fake.notices[1].text, /지웠습니다.*바로 적용.*메인 모드는 새로 시작하는 세션부터/);
  assert.equal(s.fake.left(), 0);
});

test('cache retention sets main and member values separately and can unset them', async () => {
  const s = setup({ keep: true }, [
    ['select', '캐시 보존'], ['select', '메인 세션'], ['select', 'long'],
    ['select', '구성원'], ['select', 'none'],
    ['select', '← 뒤로'],
    ['select', '캐시 보존'], ['select', '메인 세션'], ['select', '지정 안 함'],
    ['select', '구성원'], ['select', '← 뒤로'],
    ['select', '← 뒤로'],
    ['select', '닫기'],
  ]);
  await s.run();
  assert.deepEqual(s.fake.seen[2].options, ['long', 'short', 'none', '지정 안 함', '← 뒤로']);
  assert.equal(s.fake.seen[3].options?.[0], '메인 세션: long');
  assert.deepEqual(s.config(), { keep: true, memberCacheRetention: 'none' });
  assert.match(s.fake.notices[0].text, /메인 세션 캐시 보존을 long.*새로 시작하는 세션부터 적용.*PI_CACHE_RETENTION/);
  assert.match(s.fake.notices[1].text, /PI_TEAM_MEMBER_CACHE_RETENTION/);
  assert.equal(s.fake.left(), 0);
});

test('retro hosts: invalid input keeps the prompt, valid input saves, empty input clears, cancel changes nothing', async () => {
  const s = setup({ keep: 1 }, [
    ['select', '회고 호스트'], ['input', 'bad host?'], ['input', 'a, a'], ['input', 'review-box  reader@other-box,third'],
    ['select', '회고 호스트'], ['input', undefined],
    ['select', '회고 호스트'], ['input', '   '],
    ['select', '닫기'],
  ]);
  await s.run();
  assert.deepEqual(s.fake.seen.filter(x => x.kind === 'input').slice(0, 3).map(x => x.title === s.fake.seen[1].title), [true, true, true]);
  assert.equal(s.fake.notices.filter(n => n.kind === 'warning').length, 2);
  assert.match(s.fake.notices[0].text, /retroHosts\[1\]/);
  assert.match(s.fake.notices[1].text, /duplicates/);
  assert.match(s.fake.notices[2].text, /review-box, reader@other-box, third.*\/team retro --hosts를 실행할 때만 읽으므로/);
  assert.equal(s.fake.seen[5].title.includes('review-box, reader@other-box, third'), true);
  assert.deepEqual(s.config(), { keep: 1 });
  assert.equal(s.fake.left(), 0);
});

test('retro hosts are written only after the whole list validates', async () => {
  const s = setup({ retroHosts: ['old'] }, [['select', '회고 호스트'], ['input', 'one -oProxyCommand=x'], ['input', undefined], ['select', '닫기']]);
  await s.run();
  assert.deepEqual(s.config(), { retroHosts: ['old'] });
  assert.equal(s.fake.notices.length, 1);
});

test('long-run notifications: off, defaults, and custom values with validation', async () => {
  const s = setup({ keep: 1 }, [
    ['select', '장기 실행 알림'], ['select', '끄기'],
    ['select', '장기 실행 알림'], ['select', '직접 입력'], ['input', 'abc'], ['input', '-1'], ['input', ''], ['input', '2.5'], ['input', '1.5'], ['input', '0'], ['input', '3'],
    ['select', '장기 실행 알림'], ['select', '직접 입력'], ['input', '4'], ['input', undefined],
    ['select', '장기 실행 알림'], ['select', '기본값'],
    ['select', '닫기'],
  ]);
  await s.run();
  const labels = s.fake.seen.filter(x => x.kind === 'select' && x.title === 'pi-team 설정').map(x => x.options![4]);
  assert.deepEqual(labels, ['장기 실행 알림: 기본값, 비용 $20, 압축 5회', '장기 실행 알림: 끔', '장기 실행 알림: 비용 $2.5, 압축 3회', '장기 실행 알림: 비용 $2.5, 압축 3회', '장기 실행 알림: 기본값, 비용 $20, 압축 5회']);
  assert.deepEqual(s.fake.notices.filter(n => n.kind === 'warning').map(n => n.text), [
    '비용은 0보다 큰 숫자여야 합니다.', '비용은 0보다 큰 숫자여야 합니다.', '비용을 입력하세요.',
    '압축 횟수는 0보다 큰 정수여야 합니다.', '압축 횟수는 0보다 큰 정수여야 합니다.',
  ]);
  assert.ok(s.fake.notices.every(n => n.kind === 'warning' || /시작하거나 재개할 때.*적용/.test(n.text)));
  assert.deepEqual(s.config(), { keep: 1 });
  assert.equal(s.fake.left(), 0);
});

test('long-run notifications: a stored value the reader rejects can still be repaired by typing new limits', async () => {
  const s = setup({ checkpoint: { bogus: 1 }, keep: 1 }, [
    ['select', '장기 실행 알림'], ['select', '직접 입력'], ['input', '6'], ['input', '4'], ['select', '닫기'],
  ]);
  await s.run();
  const [list, menu] = s.fake.seen;
  assert.equal(list.options![4], '장기 실행 알림: 올바르지 않은 값');
  assert.match(menu.title, /올바르지 않은 값/);
  // The prompts start from the defaults and the user is told the stored value was invalid.
  assert.deepEqual(s.fake.seen.filter(x => x.kind === 'input').map(x => x.placeholder), ['20', '5']);
  assert.ok(s.fake.notices.some(n => n.kind === 'warning' && /저장된 장기 실행 알림 값이 올바르지 않아/.test(n.text)));
  assert.deepEqual(s.config(), { checkpoint: { cost: 6, compactions: 4 }, keep: 1 });
  assert.equal(s.fake.left(), 0);
});

test('save messages say when each setting takes effect', async () => {
  const s = setup({}, [
    ['select', '회고 호스트'], ['input', 'box'],
    ['select', '장기 실행 알림'], ['select', '끄기'],
    ['select', '닫기'],
  ]);
  await s.run();
  assert.match(s.fake.notices[0].text, /\/team retro --hosts를 실행할 때만 읽으므로/);
  assert.match(s.fake.notices[1].text, /새로 시작하거나 재개할 때 읽으므로.*이미 실행 중인 세션은 이전 값/);
});

test('agy turn-off and turn-on preserve other keys, warn without blocking defaults, and repair invalid values', async () => {
  const s = setup({ agy: 'false', preset: 'beta', keep: { x: 1 } }, [
    ['select', 'Antigravity(agy) 역할'], ['select', '끄기'],
    ['select', '기본 preset'], ['select', 'alpha'],
    ['select', 'Antigravity(agy) 역할'], ['select', '켜기'],
    ['select', '기본 preset'], ['select', 'beta'], ['select', '닫기'],
  ], { agyNeeded: () => ['task'], agyReason: () => 'bridge rejected hello' });
  assert.match(setupSummary(s.path), /Antigravity\(agy\) 역할: 올바르지 않은 값/);
  await s.run();
  assert.deepEqual(s.config(), { preset: 'beta', keep: { x: 1 } });
  const labels = s.fake.seen.filter(x => x.title === 'pi-team 설정').map(x => x.options![2]);
  assert.deepEqual(labels, ['Antigravity(agy) 역할: 올바르지 않은 값', 'Antigravity(agy) 역할: 끔', 'Antigravity(agy) 역할: 끔',
    'Antigravity(agy) 역할: 켬 (사용할 수 없음: bridge rejected hello)', 'Antigravity(agy) 역할: 켬 (사용할 수 없음: bridge rejected hello)']);
  assert.match(s.fake.notices[0].text, /이미 실행 중인 agy 구성원은 계속 실행되며.*member_resume.*재개할 수는 없습니다/);
  assert.deepEqual(s.fake.notices.filter(n => n.kind === 'warning').map(n => n.text.match(/Preset (alpha|beta)/)?.[1]), ['beta', 'alpha', 'beta']);
  assert.match(s.fake.notices.at(-1)!.text, /bridge rejected hello/);
  assert.equal(s.fake.left(), 0);
});

test('cache retention shows the member value that cacheRetention implies', async () => {
  const s = setup({ cacheRetention: 'long' }, [
    ['select', '캐시 보존'], ['select', '구성원'], ['select', '지정 안 함'], ['select', '← 뒤로'],
    ['select', '캐시 보존'], ['select', '구성원'], ['select', 'none'], ['select', '← 뒤로'],
    ['select', '캐시 보존'], ['select', '메인 세션'], ['select', '지정 안 함'], ['select', '← 뒤로'],
    ['select', '닫기'],
  ]);
  await s.run();
  const implied = '구성원: 지정 안 함 (cacheRetention이 있어 short)';
  assert.equal(s.fake.seen[0].options![1], `캐시 보존: 메인 세션 long, ${implied.replace(': ', ' ')}`);
  assert.equal(s.fake.seen[1].options![1], implied);
  assert.match(s.fake.seen[2].title, /현재: 지정 안 함 \(cacheRetention이 있어 short\)/);
  assert.match(s.fake.notices[0].text, /cacheRetention이 있어 구성원은 short를 씁니다/);
  // An explicit member value needs no such note, and without cacheRetention the value is plainly unset.
  assert.doesNotMatch(s.fake.notices[1].text, /short를 씁니다/);
  assert.doesNotMatch(s.fake.notices[2].text, /short를 씁니다/);
  assert.equal(s.fake.seen.at(-1)!.options![1], '캐시 보존: 메인 세션 지정 안 함, 구성원 none');
  assert.deepEqual(s.config(), { memberCacheRetention: 'none' });
  assert.equal(s.fake.left(), 0);
});

test('long-run notifications saved as off or custom reach main.json in the shape the reader accepts', async () => {
  const off = setup({}, [['select', '장기 실행 알림'], ['select', '끄기'], ['select', '닫기']]);
  await off.run();
  assert.deepEqual(off.config(), { checkpoint: false });
  const custom = setup({}, [['select', '장기 실행 알림'], ['select', '직접 입력'], ['input', '7'], ['input', '9'], ['select', '닫기']]);
  await custom.run();
  assert.deepEqual(custom.config(), { checkpoint: { cost: 7, compactions: 9 } });
  const { readCheckpointLimits } = await import('./checkpoint.ts');
  assert.deepEqual(readCheckpointLimits(custom.path), { cost: 7, compactions: 9 });
  assert.equal(readCheckpointLimits(off.path), false);
});

test('decision pages run the shared access setup, or point to the command when it is unavailable', async () => {
  let calls = 0;
  const ran = setup({ keep: 1 }, [['select', '결정 페이지'], ['select', '닫기']], { decisionSetup: async () => { calls++; } });
  await ran.run();
  assert.equal(calls, 1);
  assert.deepEqual(ran.config(), { keep: 1 });
  const without = setup({}, [['select', '결정 페이지'], ['select', '닫기']]);
  await without.run();
  assert.match(without.fake.notices[0].text, /\/team decision setup/);
  assert.equal(without.fake.notices[0].kind, 'warning');
  const shown = setup({ decisionPages: { bind: '127.0.0.1', port: 9000, publicUrl: 'https://box.example:9000' } }, [['select', undefined]]);
  await shown.run();
  assert.equal(shown.fake.seen[0].options?.[5], '결정 페이지: 공개 주소 https://box.example:9000');
  const external = setup({ decisionPages: { publishCommand: ['pub', '{dir}', '{slug}'], answersUrl: 'https://x.example/{slug}' } }, [['select', undefined]]);
  await external.run();
  assert.equal(external.fake.seen[0].options?.[5], '결정 페이지: 외부 게시 명령');
});

test('a failing item does not end the menu', async () => {
  const s = setup({}, [['select', '결정 페이지'], ['select', '닫기']], { decisionSetup: async () => { throw new Error('boom'); } });
  await s.run();
  assert.match(s.fake.notices[0].text, /boom/);
  assert.equal(s.fake.left(), 0);
});

test('the embedding line only points to the provider setup', async () => {
  const s = setup(undefined, [['select', '임베딩 검색'], ['select', '닫기']]);
  await s.run();
  assert.equal(s.fake.left(), 0);
  assert.deepEqual(s.fake.seen.map(screen => screen.title), ['pi-team 설정', 'pi-team 설정']);
  assert.equal(existsSync(s.path), false);
  assert.match(setupSummary(s.path), /- 임베딩 검색: 제공 확장에서 \/embedding setup을 실행하세요\./);
});

test('an unreadable main.json is reported and left untouched', async () => {
  const s = setup('{ "preset": ', []);
  await s.run();
  assert.equal(s.fake.notices[0].kind, 'error');
  assert.equal(text(s.path), '{ "preset": ');
  const saving = setup('{"a":1}', [['select', '기본 preset'], ['select', 'alpha'], ['select', '닫기']]);
  writeFileSync(saving.path, '[]');
  await saving.run();
  assert.equal(saving.fake.notices[0].kind, 'error');
  assert.equal(text(saving.path), '[]');
});

test('/team setup in a lead explains it, without a screen prints values, and with a screen opens the menu', async () => {
  const path = join(folder(), 'main.json');
  writeFileSync(path, JSON.stringify({ preset: 'alpha', retroHosts: ['box'], checkpoint: false }));
  const lead = fakeContext([]);
  assert.equal(await setupVerb(lead.ctx, { lead: true, path, presetNames }), setupHostOnly);
  assert.match(setupHostOnly, /메인 세션에서 실행/);
  assert.equal(lead.seen.length, 0);

  const headless = fakeContext([], false);
  const summary = await setupVerb(headless.ctx, { lead: false, path, presetNames });
  assert.match(summary!, /기본 preset: alpha/);
  assert.match(summary!, /Antigravity\(agy\) 역할: 켬/);
  assert.match(summary!, /회고 호스트: box/);
  assert.match(summary!, /장기 실행 알림: 끔/);
  assert.match(summary!, /\/team setup/);
  assert.equal(summary, setupSummary(path));
  assert.equal(headless.seen.length, 0);
  assert.equal(headless.notices.length, 0);

  const interactive = fakeContext([['select', '닫기']]);
  assert.equal(await setupVerb(interactive.ctx, { lead: false, path, presetNames }), undefined);
  assert.equal(interactive.seen.length, 1);
  assert.match(setupSummary(join(folder(), 'none.json')), /기본 preset: 없음/);
});

test('/team completes setup in main and lead sessions', () => {
  for (const lead of [false, true]) {
    assert.deepEqual(teamCompletions('set', lead, temp), [{ value: 'setup', label: 'setup' }]);
    assert.ok(teamCompletions('', lead, temp)?.some(item => item.value === 'setup'));
    assert.equal(teamCompletions('setup ', lead, temp), null);
  }
});

test('/team close completes --gone with only the lead confirmation flag', () => {
  assert.ok(teamCompletions('close --g', false, temp)?.some(item => item.value === 'close --gone'));
  assert.deepEqual(teamCompletions('close --gone ', false, temp)?.map(item => item.label), ['--confirm-lead']);
});

test('/team setup without a screen reaches the original stdout even when pi routes process.stdout to stderr', () => {
  const home = folder();
  const script = join(home, 'run-setup.ts');
  // Print mode in pi sends writes to process.stdout to stderr; the command output must still go to descriptor 1.
  writeFileSync(script, `
    process.stdout.write = (chunk: any, ...rest: any[]) => process.stderr.write(chunk, ...rest);
    const { default: piTeam } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL('./index.ts', import.meta.url))).href)});
    let command: any;
    const noop = () => {};
    const base: any = { registerCommand(name: string, c: any) { if (name === 'team') command = c; }, getActiveTools: () => [], getAllTools: () => [], events: { on: () => noop, emit: noop } };
    await piTeam(new Proxy(base, { get: (t: any, k) => k in t ? t[k] : noop }));
    await command.handler('setup', { hasUI: false, cwd: process.cwd(), ui: { notify() { throw new Error('notify used'); } } });
  `);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, 'agent') };
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_TEAM_ROLE;
  const run = spawnSync(process.execPath, ['--experimental-strip-types', script], { cwd: home, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /기본 preset: 없음/);
  assert.match(run.stdout, /\/team setup/);
  assert.doesNotMatch(run.stderr, /기본 preset/);
});
