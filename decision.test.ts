import './test-isolation.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { decideTool, decisionMessage, registerDecisionSession, type DecisionLink } from './decision.ts';
import { checkedAnswers, copyVisual, preparePage, renderDecisionPage } from './decision-page.ts';
import { decisionServer, ensureDecisionServer } from './decision-server.ts';
import { createTailscaleRunner, type TailscaleRunner } from './decision-setup.ts';
import { mainHerdrState } from './herdr-status.ts';
import { teamCompletions } from './index.ts';
import { decisionConfig, decisionLifetime, defaultDecisionPort, formName, makeSlug, mkdir, pageDir, pageSlugs, publicDir, readOutcome, readPage, retired, saveOutcome, savePage, type Owner, type Pending } from './decision-store.ts';

const run = promisify(execFile);
const loopback = '127.0.0.1';
const repo = fileURLToPath(new URL('.', import.meta.url));
const tracked = async () => (await run('git', ['ls-files', '-z'], { cwd: repo })).stdout.split('\0').filter(Boolean);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const sample = (visuals: { path: string; caption: string }[] = []) => ({ title: '이미지 비교 <안전>', intro: '두 가지를 골라 주세요.', language: 'ko', decisions: [
  { id: 'layout', title: '배치', context: '첫 번째 후보를 살펴보세요.', visuals, options: [{ value: 'A', label: '위로', detail: '권고 이유', recommended: true }, { value: 'B', label: '아래로' }] },
  { id: 'wording', title: '문구', context: '사용할 문구를 적어 주세요.', freeText: true, note: true },
] });
const form = (slug: string, extra = '') => `_form=${formName(slug)}&q1=B&q2=Use+this+caption&q2_note=Local+note&note=Additional+comment${extra}`;
const delay = async (ok: () => boolean | Promise<boolean>, timeout = 1500) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await ok()) return; await sleep(20); }
  assert.fail('Timed out waiting for the expected state');
};
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-decision-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(server: ReturnType<typeof createNetServer> | ReturnType<typeof createServer>) {
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}
async function availablePort() {
  const reserve = createNetServer();
  const port = await listen(reserve);
  const closed = once(reserve, 'close'); reserve.close(); await closed;
  return port;
}
function connected(port: number) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: loopback, port });
    const finish = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.once('connect', () => finish(true)).once('error', () => finish(false));
  });
}
function raw(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: Buffer; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ hostname: loopback, port, path, method: options.method, headers: options.headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

function checkGalleryPolicy(html: string) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][1], '', 'the gallery uses an inline script, not a script URL');
  const policy = `script-src 'sha256-${createHash('sha256').update(scripts[0][2]).digest('base64')}'`;
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${policy}">`));
  return policy;
}

test('renders numbered cards with their own images and video above the answer, and keeps the portal form convention', t => {
  const dir = temporary(t);
  writeFileSync(join(dir, 'frame.png'), png);
  writeFileSync(join(dir, 'video.mp4'), mp4);
  const { page, assets } = preparePage(sample([{ path: 'frame.png', caption: '확인 <장면>' }, { path: 'video.mp4', caption: '동영상' }]), dir);
  const slug = makeSlug();
  const html = renderDecisionPage(page, formName(slug));
  const cards = html.match(/<fieldset>[\s\S]*?<\/fieldset>/g)!;
  assert.equal(cards.length, 2);
  assert.match(cards[0], /<legend>1\. 배치<\/legend>[\s\S]*?<img src="media-1.png"[\s\S]*?<video src="media-2.mp4" controls[\s\S]*?name="q1" value="A" required checked/);
  assert.match(cards[0], /확인 &lt;장면&gt;/);
  assert.doesNotMatch(cards[1], /media-1|media-2/);
  assert.match(cards[1], /<legend>2\. 문구<\/legend>[\s\S]*?name="q2"[\s\S]*?name="q2_note"/);
  assert.match(html, /<html lang="ko"[\s\S]*?name="referrer" content="same-origin"[\s\S]*?이미지 비교 &lt;안전&gt;[\s\S]*?<form method="post" action="answers">/);
  assert.ok(html.includes(`name="_form" value="${['pi-team', 'decision', 'v1', slug].join('-')}"`));
  assert.match(html, /name="note"[\s\S]*?답변 제출/);
  assert.equal(html.match(/type="submit"/g)?.length, 1);
  assert.match(html, /min-height:44px/);
  assert.doesNotMatch(html, /<iframe\b/);
  assert.deepEqual([...assets.keys()], ['media-1.png', 'media-2.mp4']);
});

test('links every thumbnail to one gallery slide across decisions, skipping video', t => {
  const dir = temporary(t);
  writeFileSync(join(dir, 'frame.png'), png);
  writeFileSync(join(dir, 'video.mp4'), mp4);
  const input = sample([
    { path: 'frame.png', caption: '첫 <시안>' }, { path: 'video.mp4', caption: '영상' }, { path: 'frame.png', caption: '두 번째 시안' },
  ]);
  const wording = { ...input.decisions[1], title: '문구 & 설명', visuals: [{ path: 'frame.png', caption: '세 번째 시안' }] };
  const html = renderDecisionPage(preparePage({ ...input, decisions: [input.decisions[0], wording] }, dir).page, 'form');
  const thumbnails = [...html.matchAll(/<a class="gallery-thumb" id="([^"]+)" href="([^"]+)" aria-haspopup="dialog" aria-label="([^"]+)"><img src="([^"]+)"/g)];
  assert.deepEqual(thumbnails.map(m => m.slice(1)), [
    ['gallery-thumb-1', '#gallery-1', '이미지 크게 보기: 배치 / 첫 &lt;시안&gt;', 'media-1.png'],
    ['gallery-thumb-2', '#gallery-2', '이미지 크게 보기: 배치 / 두 번째 시안', 'media-3.png'],
    ['gallery-thumb-3', '#gallery-3', '이미지 크게 보기: 문구 &amp; 설명 / 세 번째 시안', 'media-4.png'],
  ]);
  assert.match(html, /<\/form><\/main>\s*<section class="gallery" role="dialog" aria-modal="true" aria-label="이미지 갤러리">/);
  assert.doesNotMatch(html.match(/<form\b[\s\S]*?<\/form>/)![0], /gallery-zoom/);
  const slides = [...html.matchAll(/<figure class="gallery-slide" id="([^"]+)"[\s\S]*?<\/figure>/g)];
  assert.deepEqual(slides.map(m => '#' + m[1]), thumbnails.map(m => m[2]));
  const links = (slide: string) => [...slide.matchAll(/class="gallery-control gallery-(prev|next)" href="([^"]+)"/g)].map(m => m.slice(1));
  assert.deepEqual(slides.map(m => links(m[0])), [
    [['next', '#gallery-2']], [['prev', '#gallery-1'], ['next', '#gallery-3']], [['prev', '#gallery-2']],
  ]);
  for (const [i, [slide, id]] of slides.entries()) {
    assert.ok(slide.includes(`class="gallery-zoom-point" id="${id}-zoom"`));
    const header = slide.match(/<div class="gallery-header">([\s\S]*?)<\/div>/)![1];
    const image = slide.match(/<div class="gallery-image">([\s\S]*?)<\/div>/)![1];
    const zoomLinks = [...header.matchAll(/class="gallery-control gallery-zoom-action gallery-zoom-(in|out)" href="([^"]+)">([^<]+)<\/a>/g)];
    const imageLinks = [...image.matchAll(/class="gallery-zoom-hit gallery-zoom-action gallery-zoom-(in|out)" href="([^"]+)" aria-label="([^"]+)" tabindex="-1" draggable="false"><\/a>/g)];
    const zoomActions = [['in', `#${id}-zoom`, '확대'], ['out', `#${id}`, '맞춤']];
    assert.deepEqual(zoomLinks.map(m => m.slice(1)), zoomActions);
    assert.deepEqual(imageLinks.map(m => m.slice(1)), zoomActions);
    assert.doesNotMatch(image, /gallery-control/);
    assert.ok(slide.includes(`class="gallery-control gallery-close" href="#${thumbnails[i][1]}">닫기</a>`));
    assert.ok(slide.includes(`class="gallery-source" href="${thumbnails[i][4]}" target="_blank" rel="noopener"`));
    const [title, caption] = thumbnails[i][3].split(': ')[1].split(' / ');
    assert.ok(slide.includes(`-title" dir="auto">${title}</h2>`));
    assert.ok(slide.includes(`-caption" dir="auto">${caption}</div>`));
  }
  assert.doesNotMatch(slides.map(m => m[0]).join(''), /media-2\.mp4/);
  checkGalleryPolicy(html);
  assert.doesNotMatch(renderDecisionPage(preparePage(sample([{ path: 'video.mp4', caption: 'Video' }]), dir).page, 'form'), /gallery|<script\b/);
});

test('shows one gallery slide with position 1 / 1 and no previous or next link', t => {
  const dir = temporary(t);
  writeFileSync(join(dir, 'frame.png'), png);
  const { page } = preparePage(sample([{ path: 'frame.png', caption: 'Only image' }]), dir);
  const html = renderDecisionPage(page, 'form');
  assert.equal([...html.matchAll(/<figure class="gallery-slide"/g)].length, 1);
  assert.match(html, /<div class="gallery-nav"><span class="gallery-position" id="gallery-1-position">1 \/ 1<\/span><\/div>/);
});

test('validates visual files, unique decision IDs and option values, and allowed answer fields', t => {
  const dir = temporary(t);
  assert.throws(() => preparePage(sample([{ path: 'missing.png', caption: 'Missing' }]), dir), /regular file/);
  assert.throws(() => preparePage(sample([{ path: 'drawing.svg', caption: 'Unsupported' }]), dir), /unsupported/);
  const [initial] = sample().decisions;
  assert.throws(() => preparePage({ ...sample(), decisions: [initial, initial] }, dir), /repeated decision/);
  assert.throws(() => preparePage({ ...sample(), decisions: [{ ...initial, freeText: true }] }, dir), /not both/);
  assert.throws(() => preparePage({ ...sample(), decisions: [{ ...initial, options: [] }] }, dir), /needs options or freeText/);
  assert.throws(() => preparePage({ ...sample(), decisions: [{ ...initial, options: initial.options!.map(o => ({ ...o, recommended: true })) }] }, dir), /multiple recommendations/);
  assert.throws(() => preparePage({ ...sample(), decisions: [{ ...initial, options: initial.options!.map(o => ({ ...o, value: 'A' })) }] }, dir), /repeated option/);
  const { page } = preparePage(sample(), dir);
  const id = formName(makeSlug());
  assert.throws(() => checkedAnswers(page, id, Date.now(), { page: id, saved_at: new Date().toISOString(), answers: { q1: ['A', 'B'], q2: 'text' } }), /invalid answer/);
  assert.throws(() => checkedAnswers(page, id, Date.now(), { page: id, saved_at: '2020-01-01', answers: { q1: 'A', q2: 'text' } }), /do not belong/);
});

test('visuals must be regular files of the type their extension names, and are copied without following links', t => {
  const dir = temporary(t);
  const secret = join(dir, 'secret.txt');
  writeFileSync(secret, 'private key material');
  writeFileSync(join(dir, 'real.png'), png);
  symlinkSync(secret, join(dir, 'shot.png'));
  symlinkSync(join(dir, 'real.png'), join(dir, 'alias.png'));
  writeFileSync(join(dir, 'fake.png'), 'private key material');
  writeFileSync(join(dir, 'fake.mp4'), 'private key material');
  mkdirSync(join(dir, 'folder.png'));
  const visuals = (path: string) => sample([{ path, caption: 'x' }]);
  assert.throws(() => preparePage(visuals('shot.png'), dir), /symbolic link/);
  assert.throws(() => preparePage(visuals('alias.png'), dir), /symbolic link/, 'a link to an image is refused too');
  assert.throws(() => preparePage(visuals('fake.png'), dir), /does not match its \.png/);
  assert.throws(() => preparePage(visuals('fake.mp4'), dir), /does not match its \.mp4/);
  assert.throws(() => preparePage(visuals('folder.png'), dir), /regular file/);
  assert.throws(() => preparePage(visuals(join(dir, 'shot.png')), dir), /symbolic link/, 'absolute paths are checked the same way');
  // A path outside the working directory stays allowed when it is a real image.
  const outside = temporary(t);
  writeFileSync(join(outside, 'far.png'), png);
  const { assets } = preparePage(visuals(join(outside, 'far.png')), dir);
  assert.deepEqual([...assets.values()], [join(outside, 'far.png')]);
  // The copy refuses a path that became a link, or other content, after the check.
  const stage = join(dir, 'stage');
  mkdirSync(stage);
  const { assets: checked } = preparePage(visuals('real.png'), dir);
  const [[name, source]] = [...checked];
  copyVisual(source, join(stage, name));
  assert.deepEqual(readFileSync(join(stage, name)), png);
  rmSync(source);
  symlinkSync(secret, source);
  assert.throws(() => copyVisual(source, join(stage, 'again.png')), /symbolic link/);
  rmSync(source);
  writeFileSync(source, 'private key material');
  assert.throws(() => copyVisual(source, join(stage, 'again.png')), /does not match/);
  assert.equal(existsSync(join(stage, 'again.png')), false);
});

test('validates transport configuration and uses only generic example hosts in the feature documentation', () => {
  assert.deepEqual(decisionConfig(undefined), { bind: loopback, port: defaultDecisionPort });
  assert.deepEqual(decisionConfig({ bind: '::1', port: 48899, publicUrl: 'https://decisions.example.com/review/' }), { bind: '::1', port: 48899, publicUrl: 'https://decisions.example.com/review' });
  assert.deepEqual(decisionConfig({ publishCommand: ['publish', '{dir}', '{slug}'], answersUrl: 'https://reviews.example.com/{slug}/answers.json' }), { publishCommand: ['publish', '{dir}', '{slug}'], answersUrl: 'https://reviews.example.com/{slug}/answers.json' });
  for (const invalid of [null, [], { port: '47831' }, { port: 0 }, { port: 47832 }, { bind: '0.0.0.0' }, { publicURL: 'https://example.com' }, { bind: 'localhost' }, { publicUrl: 'file:///tmp/page' }, { publicUrl: 'https://user:pass@example.com/' }, { publishCommand: 'publish {dir} {slug}' }, { publishCommand: ['publish', '{slug}'], answersUrl: 'https://example.com/{slug}/answers.json' }]) assert.throws(() => decisionConfig(invalid), /decisionPages/);
  const docs = readFileSync(new URL('./docs/decision-pages.md', import.meta.url), 'utf8');
  assert.ok(docs?.includes('answers.json'));
  for (const url of docs.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) assert.match(url[1], /^(?:127\.0\.0\.1|localhost|(?:[a-z0-9-]+\.)*example\.(?:com|org|net|test))$/);
});

test('the tracked repository does not name the maintainer’s devices or personal launchers', async () => {
  // Split the names so this test does not itself reintroduce them.
  const names = [['mac', 'book'], ['mac', ' studio'], ['win', 'mini'], ['rog', 'allyx'], ['red-', 'camel'],
    ['kidori-', 'incense-', 'alchemist'], ['opentoonz-', 'local']].map(parts => parts.join(''));
  for (const path of await tracked()) {
    const text = `${path}\n${readFileSync(join(repo, path), 'utf8')}`.toLowerCase();
    for (const name of names) assert.ok(!text.includes(name), `${path}: contains ${name}`);
  }
});

test('server handles form POST, unknown and finished slugs, size limits, media, traversal and idle stop', async t => {
  const dir = temporary(t);
  const slug = makeSlug();
  writeFileSync(join(dir, 'frame.png'), png);
  writeFileSync(join(dir, 'sample.mp4'), mp4);
  const { page } = preparePage(sample([{ path: 'frame.png', caption: 'Frame' }, { path: 'sample.mp4', caption: 'Video' }, { path: 'frame.png', caption: 'Symlink test' }]), dir);
  const localConfig = { bind: loopback, port: defaultDecisionPort };
  const cfg = { ...localConfig, publicUrl: 'https://decisions.example.com/review' };
  const base = `/review/${slug}/`;
  const folder = publicDir(dir, slug);
  mkdir(folder);
  writeFileSync(join(folder, 'index.html'), renderDecisionPage(page, formName(slug)));
  writeFileSync(join(folder, 'media-1.png'), png);
  writeFileSync(join(folder, 'media-2.mp4'), 'abcdef');
  writeFileSync(join(folder, 'media-4.png'), 'not in manifest');
  symlinkSync(join(pageDir(dir, slug), 'page.json'), join(folder, 'media-3.png'));
  savePage(dir, { slug, owner: 'lead:example', page, published: Date.now(), url: `${cfg.publicUrl}/${slug}/`, transport: { builtIn: cfg } });
  const localSlug = makeSlug();
  savePage(dir, { slug: localSlug, owner: 'main:local', page, published: Date.now(), url: `http://${loopback}:${localConfig.port}/${localSlug}/`, transport: { builtIn: localConfig } });
  // A server started for a local page must also accept later pages using a configured public URL.
  const server = decisionServer(dir, localConfig, 240, 20);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const port = await listen(server);
  const get = (path: string, headers?: Record<string, string>) => raw(port, path, { headers });
  const post = (body: string, headers: Record<string, string> = {}, path = `${base}answers`) => raw(port, path, { method: 'POST', body, headers: {
    origin: 'https://decisions.example.com', 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)), ...headers,
  } });
  await sleep(260);
  const served = await get(base);
  assert.equal(served.status, 200, 'a pending page keeps the server alive');
  const scriptPolicy = checkGalleryPolicy(served.body.toString());
  assert.equal(served.headers['content-security-policy'],
    `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; ${scriptPolicy}`);
  assert.equal((await get(`/${slug}/`)).status, 200, 'proxies may strip the prefix');
  assert.equal((await get(base.slice(0, -1))).headers.location, base);
  assert.equal((await get(`${base}answers.json`)).status, 404);
  assert.equal((await get(`${base}media-1.png`)).headers['content-type'], 'image/png');
  assert.deepEqual((await get(`${base}media-1.png`)).body, png);
  const video = await get(`${base}media-2.mp4`, { range: 'bytes=1-3' });
  assert.equal(video.status, 206);
  assert.equal(video.body.toString(), 'bcd');
  for (const path of ['../page.json', '%2e%2e%2fpage.json', '%2e%2e/page.json', '/page.json', 'page.json', 'media-3.png', 'media-4.png']) assert.equal((await get(base + path)).status, 404, path);
  assert.equal((await post(form(slug), {}, `/review/${makeSlug()}/answers`)).status, 404);
  assert.equal((await post(form(slug), { origin: 'https://other.example.com' })).status, 403);
  assert.equal((await post(form(localSlug), {}, `/review/${localSlug}/answers`)).status, 404);
  assert.equal((await post(form(localSlug), {}, `/${localSlug}/answers`)).status, 403);
  assert.equal((await post(form(localSlug), { origin: `http://${loopback}:${localConfig.port}` }, `/${localSlug}/answers`)).status, 200);
  assert.equal((await post(form(slug), { 'content-type': 'application/json' })).status, 415);
  assert.equal((await post(form(slug, `&extra=${'x'.repeat(32769)}`))).status, 413);
  const chunked = await raw(port, `${base}answers`, { method: 'POST', headers: { origin: 'https://decisions.example.com', 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'chunked' }, body: 'x'.repeat(32769) });
  assert.equal(chunked.status, 413);
  assert.equal((await post(form(slug, '&q1=A'))).status, 400);
  assert.equal((await post(form(slug).replace('q1=B', 'q1=Z'))).status, 400);
  const attempts = await Promise.all([post(form(slug)), post(form(slug))]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 410]);
  const stored = readOutcome(dir, slug)!;
  assert.deepEqual(stored.answers, { q1: 'B', q2: 'Use this caption', q2_note: 'Local note', note: 'Additional comment' });
  assert.deepEqual(JSON.parse((await get(`${base}answers.json`)).body.toString()), stored);
  assert.equal((await get(base)).status, 410);
  await once(server, 'close');
  assert.equal(server.listening, false);
});

test('abandoned decisions expire without traffic and do not keep an idle server alive', async t => {
  const dir = temporary(t);
  const cfg = { bind: loopback, port: defaultDecisionPort };
  const { page } = preparePage(sample(), dir);
  const expired: Pending[] = ['main:abandoned', 'lead:abandoned', 'main:answered'].map(owner => {
    const slug = makeSlug();
    return { slug, owner: owner as Owner, page, published: Date.now() - decisionLifetime - 1000, url: `http://${loopback}:${cfg.port}/${slug}/`, transport: { builtIn: cfg } };
  });
  for (const pg of expired) {
    mkdir(publicDir(dir, pg.slug));
    savePage(dir, pg);
  }
  const [visited, abandoned, answered] = expired;
  const saved = { page: formName(answered.slug), saved_at: new Date(answered.published + 1000).toISOString(), answers: { q1: 'A', q2: 'Saved before expiry' } };
  assert.ok(saveOutcome(dir, answered.slug, saved));
  const server = decisionServer(dir, cfg, 250, 15);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const port = await listen(server);
  const stopped = once(server, 'close');
  assert.equal((await raw(port, `/${visited.slug}/`)).status, 410);
  await stopped;
  assert.equal(readOutcome(dir, abandoned.slug), null);
  assert.ok(retired(dir, abandoned.slug));
  assert.ok(!existsSync(publicDir(dir, abandoned.slug)));
  assert.deepEqual(readOutcome(dir, answered.slug), saved);
  assert.equal(retired(dir, answered.slug), undefined);
});

test('the daemon serves a git checkout copy without node_modules and logs real bind failures', { timeout: 10_000 }, async t => {
  const dir = temporary(t);
  const copy = join(dir, 'repo');
  for (const path of new Set([...(await tracked()), 'decision-daemon.ts'])) {
    const to = join(copy, path);
    mkdir(dirname(to));
    cpSync(join(repo, path), to);
  }
  assert.ok(!existsSync(join(copy, 'node_modules')));
  const root = join(dir, 'data');
  const reserve = createServer();
  const port = await listen(reserve);
  t.after(() => { reserve.close(); });
  const cfg = { bind: loopback, port };
  const lockPort = await availablePort();
  const args = ['--input-type=module', '-e', `import { ensureDecisionServer } from './decision-server.ts'; await ensureDecisionServer(${JSON.stringify(root)}, ${JSON.stringify(cfg)}, ${lockPort});`];
  await assert.rejects(run(process.execPath, args, { cwd: copy, timeout: 6000 }), /Decision server did not start\. See .*daemon\.log/);
  assert.match(readFileSync(join(root, 'daemon.log'), 'utf8'), new RegExp(`EADDRINUSE.*${port}`));
  const released = once(reserve, 'close'); reserve.close(); await released;

  // Keep the subprocess handle so the test can always stop its own daemon.
  const child = spawn(process.execPath, ['decision-daemon.ts', root, JSON.stringify(cfg), String(lockPort)], { cwd: copy, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  t.after(async () => { child.kill(); await exited; });
  await delay(async () => {
    assert.equal(child.exitCode, null, stderr);
    try { return (await raw(port, '/')).status === 404; } catch { return false; }
  });
});

test('an embedded runtime without a Node CLI falls back to a server that does not keep Pi alive', { timeout: 6000 }, async t => {
  const dir = temporary(t);
  const reserve = createServer();
  const port = await listen(reserve);
  const lockPort = await availablePort();
  const released = once(reserve, 'close'); reserve.close(); await released;
  const cfg = { bind: loopback, port };
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', `
    import { ensureDecisionServer } from './decision-server.ts';
    Object.defineProperty(process.versions, 'bun', { value: 'test' });
    await ensureDecisionServer(${JSON.stringify(dir)}, ${JSON.stringify(cfg)}, ${lockPort});
    console.log((await fetch('http://${loopback}:${port}/')).status);
  `], { cwd: repo, env: { ...process.env, PATH: '' }, timeout: 5000 });
  assert.equal(stdout.trim(), '404');
  await assert.rejects(raw(port, '/'), { code: 'ECONNREFUSED' });
});

test('a process that holds the control port cannot pass as the decision server by echoing public settings', async t => {
  const dir = temporary(t);
  const squatter = createNetServer(socket => socket.end(createHash('sha256').update(JSON.stringify([['pi-team', 'decision'].join('-') + '-v2', realpathSync(dir), loopback, 47999])).digest('hex')));
  const lockPort = await listen(squatter);
  t.after(() => { squatter.close(); });
  await assert.rejects(ensureDecisionServer(dir, { bind: loopback, port: 47999 }, lockPort), /different configuration or data directory/);
  assert.match(readFileSync(join(dir, 'control.key'), 'utf8'), /^"[a-f0-9]{32}"\n$/);
});

function session(dir: string, owner: Owner | undefined, config: () => unknown, ensureServer?: Parameters<typeof registerDecisionSession>[1]['ensureServer'], access?: {
  hasUI?: boolean;
  run: TailscaleRunner;
  select?: (title: string, options: string[], dialog: { timeout: number; signal: AbortSignal }) => Promise<string | undefined>;
  confirm?: (title: string, message: string) => Promise<boolean>;
}) {
  const configPath = join(dir, 'main.json');
  const initial = config();
  if (initial !== undefined) writeFileSync(configPath, JSON.stringify({ decisionPages: initial }));
  type Message = { customType: string; content: string; details: { slug: string } };
  type Tool = { execute(id: string, input: unknown, signal: undefined, update: undefined, context: unknown): Promise<{ details: { slug: string; url: string }; content: { text: string }[] }> };
  let tool: Tool | undefined;
  const hooks = new Map<string, (_event: unknown, ctx: unknown) => void>();
  const sent: Message[] = [];
  const entries: (Message & { type: 'custom_message' })[] = [];
  const notices: string[] = [];
  const transitions: (DecisionLink | undefined)[] = [];
  const blocked: { active: boolean; label?: string }[] = [];
  let idle = true;
  const ctx = { cwd: dir, isIdle: () => idle, hasUI: access?.hasUI ?? true, ui: {
    notify: (message: string) => notices.push(message),
    select: access?.select ?? (() => assert.fail('Unexpected decision-page setup dialog')),
    confirm: access?.confirm ?? (() => assert.fail('Unexpected Serve removal dialog')),
  }, sessionManager: { getEntries: () => entries } };
  const pi = {
    events: { emit: (name: string, value: (typeof blocked)[number]) => { if (name === 'herdr:blocked') blocked.push(value); } },
    on: (name: string, callback: (_event: unknown, ctx: unknown) => void) => hooks.set(name, callback),
    registerTool: (value: Tool & { name: string }) => { assert.equal(value.name, decideTool); tool = value; },
    registerCommand: () => assert.fail('Decision sessions must not register their own slash command'),
    sendMessage: (value: Message, options: object) => {
      assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
      sent.push(value);
      entries.push({ ...value, type: 'custom_message' });
    },
  };
  const api = pi as unknown as ExtensionAPI;
  const herdr = mainHerdrState(api, () => {});
  const runtime = registerDecisionSession(api, { storage: dir, owner: () => owner, configPath,
    runTailscale: access?.run ?? (async () => { throw new Error('tailscale is not installed in this test'); }),
    interval: 25, ensureServer, changed: link => {
      transitions.push(link);
      herdr(link && { phase: 'needs-you', question: { summary: link.title, options: [], url: link.url } });
    } });
  return { start: () => hooks.get('session_start')?.({}, ctx), stop: () => hooks.get('session_shutdown')?.({}, ctx), sent, transitions, blocked, notices, refresh: runtime.refresh,
    idle: (v: boolean) => { idle = v; }, publish: (input: unknown) => tool!.execute('call', input, undefined, undefined, ctx), command: (text: string) => runtime.command(text, ctx as unknown as ExtensionContext), configure: () => runtime.configure(ctx as unknown as ExtensionContext) };
}

test('/team decision completes the verb and actions in main and lead sessions', () => {
  for (const lead of [false, true]) {
    assert.deepEqual(teamCompletions('dec', lead, repo), [{ value: 'decision', label: 'decision' }]);
    assert.deepEqual(teamCompletions('decision ', lead, repo), ['show', 'cancel', 'republish', 'setup'].map(label => ({ value: `decision ${label}`, label })));
    assert.deepEqual(teamCompletions('decision se', lead, repo), [{ value: 'decision setup', label: 'setup' }]);
    assert.equal(teamCompletions('decision show ', lead, repo), null);
  }
});

test('decision show presents the pending URL and invalid actions show the command syntax', async t => {
  const dir = temporary(t);
  const waiting = session(dir, 'main:show', () => undefined, async () => {});
  waiting.start();
  t.after(() => waiting.stop());
  await waiting.command('show');
  assert.equal(waiting.notices.at(-1), 'No pending decision page.');
  await waiting.command('');
  assert.equal(waiting.notices.at(-1), 'Use /team decision <show|cancel|republish|setup>.');
  const { details } = await waiting.publish(sample());
  await waiting.command('show');
  assert.equal(waiting.notices.at(-1), `${sample().title}: ${details.url}`);
});

const accessHost = 'device.example.ts.net';
const accessPort = 8443;
const accessOrigin = `https://${accessHost}:${accessPort}`;
const accessTarget = `http://${loopback}:${accessPort}`;
const configFile = (dir: string) => join(dir, 'main.json');
const accessFile = (dir: string) => join(dir, 'decision-access.json');
const savedJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const tailnet = 'Open on my tailnet with Tailscale (tailnet only)';
const local = 'This machine only';
const switchToLocal = 'Change to this machine only';
const later = 'Ask me later';
const accessTitle = 'Open pi-team decision pages on other devices?';
const detector = ['status', '--json', '--peers=false'];
const inspect = ['serve', 'status', '--json'];
const addRule = ['serve', '--bg', `--https=${accessPort}`, accessTarget];
const removeRule = ['serve', `--https=${accessPort}`, '--set-path=/', 'off'];
function fakeTailscale(settings: { missing?: boolean; loggedOut?: boolean; statusFailure?: boolean; failure?: boolean; unconfirmed?: boolean; partial?: boolean } = {}) {
  const calls: string[][] = [];
  const rule = { TCP: { [accessPort]: { HTTPS: true } }, Web: { [`${accessHost}:${accessPort}`]: { Handlers: { '/': { Proxy: accessTarget } } } } };
  let status: object | null = null;
  const run: TailscaleRunner = async args => {
    calls.push(args);
    switch (JSON.stringify(args)) {
      case JSON.stringify(detector):
        if (settings.missing) throw Object.assign(new Error('tailscale not found'), { code: 'ENOENT' });
        return JSON.stringify(settings.loggedOut ? { BackendState: 'NeedsLogin' } : { BackendState: 'Running', Self: { DNSName: `${accessHost}.` } });
      case JSON.stringify(inspect):
        if (settings.statusFailure) throw new Error('Serve status permission denied');
        return JSON.stringify(status);
      case JSON.stringify(addRule):
        if (settings.failure) throw new Error('operator permission denied');
        if (!settings.unconfirmed) {
          const existing = status as Partial<typeof rule> | null;
          status = { ...status, TCP: { ...existing?.TCP, ...rule.TCP }, Web: { ...existing?.Web, ...rule.Web } };
        }
        if (settings.partial) throw new Error('CLI timed out after applying the rule');
        return '';
      case JSON.stringify(removeRule): status = null; return '';
      default: return assert.fail(`Unexpected Tailscale command: ${args.join(' ')}`);
    }
  };
  return { run, calls, rule, status: () => status, setStatus: (value: object | null) => { status = value; } };
}

function accessSession(t: TestContext, dir: string, access: NonNullable<Parameters<typeof session>[4]>, owner: Owner = 'main:access', ensure = async () => {}) {
  const waiting = session(dir, owner, () => undefined, ensure, access);
  waiting.start();
  t.after(() => waiting.stop());
  return waiting;
}

test('CLI runner uses the macOS app only when the PATH executable is missing', async () => {
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  const missing = Object.assign(new Error('tailscale not found'), { code: 'ENOENT' });
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const signal = new AbortController().signal;
  const calls: string[] = [];
  let failure = missing;
  const execute = async (file: string, args: string[], passedSignal?: AbortSignal) => {
    calls.push(file);
    assert.deepEqual(args, detector);
    assert.equal(passedSignal, signal);
    if (file === 'tailscale') throw failure;
    assert.equal(file, app);
    return 'app status';
  };
  const available = () => true;
  assert.equal(await createTailscaleRunner('darwin', execute, available)(detector, signal), 'app status');
  assert.deepEqual(calls.splice(0), ['tailscale', app]);
  await assert.rejects(createTailscaleRunner('darwin', execute, () => false)(detector, signal), { code: 'ENOENT' });
  await assert.rejects(createTailscaleRunner('linux', execute, available)(detector, signal), { code: 'ENOENT' });
  failure = denied;
  await assert.rejects(createTailscaleRunner('darwin', execute, available)(detector, signal), { code: 'EACCES' });
  assert.deepEqual(calls, ['tailscale', 'tailscale', 'tailscale']);
});

test('publishing waits for Tailscale consent, verifies Serve and preserves the symlink and indentation of main.json', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const main = { preset: 'sample', arbitrary: { keep: true }, decisionPages: { bind: loopback, port: accessPort } };
  const destination = 'dotfile.json';
  writeFileSync(join(dir, destination), JSON.stringify(main, null, '\t') + '\n');
  symlinkSync(destination, configFile(dir));
  let selected = false;
  const waiting = accessSession(t, dir, { run: fake.run, select: async (title, choices) => {
    assert.equal(title, accessTitle);
    assert.deepEqual(choices, [tailnet, local, later]);
    assert.deepEqual(fake.calls, [detector]);
    assert.deepEqual(pageSlugs(dir), []);
    selected = true;
    return tailnet;
  } }, 'main:access', async () => { assert.ok(selected); });
  const { details } = await waiting.publish(sample());
  assert.equal(details.url, `${accessOrigin}/${details.slug}/`);
  assert.deepEqual(fake.calls, [detector, detector, inspect, addRule, inspect]);
  const expected = { ...main, decisionPages: { ...main.decisionPages, publicUrl: accessOrigin } };
  assert.equal(readlinkSync(configFile(dir)), destination);
  assert.equal(readFileSync(configFile(dir), 'utf8'), JSON.stringify(expected, null, '\t') + '\n');
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'tailscale', rule: { host: accessHost, port: accessPort } });
});

for (const absent of ['missing', 'loggedOut'] as const) test(`Tailscale ${absent} shows the proxy note once across sessions`, async t => {
  const dir = temporary(t);
  const settings = { [absent]: true };
  const fake = fakeTailscale(settings);
  const first = accessSession(t, dir, { run: fake.run });
  assert.match((await first.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:/);
  assert.match(first.notices.join('\n'), /sign in, then run \/team decision setup.*proxy or tunnel.*decisionPages\.publicUrl/);
  first.stop();
  const next = accessSession(t, dir, { run: fake.run, select: async () => local }, 'lead:access');
  await next.publish(sample());
  assert.deepEqual(fake.calls, [detector]);
  assert.deepEqual(next.notices, []);
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'unavailable' });
  assert.equal(existsSync(configFile(dir)), false);
  settings[absent] = false;
  await next.command('setup');
  assert.deepEqual(fake.calls, [detector, detector]);
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
});

test('publishing reports its access dialog as one Herdr blocked span; /team decision setup does not', async t => {
  const saved = { ...process.env };
  t.after(() => { for (const key of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  Object.assign(process.env, { HERDR_ENV: '1', HERDR_PANE_ID: 'decision-pane', HERDR_SOCKET_PATH: join(temporary(t), 'herdr.sock') });
  const dir = temporary(t);
  const fake = fakeTailscale();
  let outcome: 'later' | 'throw' = 'later';
  const select = async (title: string) => {
    assert.equal(title, accessTitle);
    assert.deepEqual(first.blocked, [{ active: true, label: accessTitle }]);
    if (outcome === 'throw') throw new Error('dialog broke');
    return later;
  };
  const first = accessSession(t, dir, { run: fake.run, select });
  await first.publish(sample());
  assert.deepEqual(first.blocked.slice(0, 2), [{ active: true, label: accessTitle }, { active: false }]);
  await first.command('cancel');
  first.blocked.length = 0;
  outcome = 'throw';
  // A failing dialog is reported as a setup warning; the publication continues and the span is closed.
  await first.publish(sample());
  assert.deepEqual(first.blocked.slice(0, 2), [{ active: true, label: accessTitle }, { active: false }]);
  assert.ok(first.notices.some(note => note.includes('dialog broke')));
  await first.command('cancel');

  // The slash command waits for the user, not an agent turn.
  first.blocked.length = 0;
  outcome = 'later';
  const before = first.blocked.length;
  await first.command('setup');
  assert.equal(first.blocked.length, before);
  first.stop();

  // The session ends while the dialog is open: the span closes then, and the late answer closes nothing.
  const gate = Promise.withResolvers<string | undefined>();
  const waiting = accessSession(t, temporary(t), { run: fake.run, select: () => gate.promise }, 'lead:access');
  const publishing = waiting.publish(sample());
  await delay(() => waiting.blocked.length === 1);
  waiting.stop();
  assert.deepEqual(waiting.blocked, [{ active: true, label: accessTitle }, { active: false }]);
  waiting.blocked.push({ active: true, label: 'Next session asks' });
  gate.resolve(later);
  await assert.rejects(publishing, /Session stopped/);
  assert.deepEqual(waiting.blocked.map(b => b.active), [true, false, true]);
});

test('ask later retries on the next publish, local is remembered, and setup reopens the question', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const answers = [later, local, later, local];
  const select = async () => answers.shift();
  const first = accessSession(t, dir, { run: fake.run, select });
  await first.publish(sample());
  assert.deepEqual(savedJson(accessFile(dir)), {});
  await first.command('cancel');
  await first.publish(sample());
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
  first.stop();
  const next = accessSession(t, dir, { run: fake.run, select }, 'lead:access');
  await next.publish(sample());
  assert.equal(answers.length, 2);
  await next.command('cancel');
  await next.command('setup');
  assert.deepEqual(savedJson(accessFile(dir)), {});
  await next.publish(sample());
  assert.deepEqual(answers, []);
  assert.deepEqual(fake.calls, [detector, detector, detector, detector]);
});

for (const failure of ['statusFailure', 'failure', 'unconfirmed', 'partial'] as const) test(`Tailscale ${failure} keeps the page local and shows exact manual setup`, async t => {
  const dir = temporary(t);
  const fake = fakeTailscale({ [failure]: true });
  writeFileSync(configFile(dir), JSON.stringify({ decisionPages: { port: accessPort } }));
  const waiting = accessSession(t, dir, { run: fake.run, select: async () => tailnet });
  assert.match((await waiting.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:8443\//);
  assert.deepEqual(savedJson(configFile(dir)), { decisionPages: { port: accessPort } });
  assert.ok(waiting.notices.some(note => note.includes(`tailscale ${addRule.join(' ')}`) && note.includes(`"publicUrl": "${accessOrigin}"`)));
  const reason = { statusFailure: 'Serve status permission denied', failure: 'operator permission denied', unconfirmed: 'did not confirm', partial: 'CLI timed out' }[failure];
  assert.ok(waiting.notices.some(note => note.includes(reason) && note.includes('/team decision setup')));
  if (failure === 'statusFailure') assert.deepEqual(fake.calls, [detector, detector, inspect]);
  assert.equal(fake.calls.some(call => call.includes('off')), failure === 'partial');
  await waiting.command('cancel');
  const total = fake.calls.length;
  await waiting.publish(sample());
  assert.equal(fake.calls.length, total, 'retry must be explicitly requested after a failed setup');
});

test('concurrent sessions do not open duplicate access prompts', { timeout: 2500 }, async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const opened = Promise.withResolvers<void>();
  const choice = Promise.withResolvers<string>();
  const first = accessSession(t, dir, { run: fake.run, select: async () => { opened.resolve(); return choice.promise; } });
  const other = accessSession(t, dir, { run: fake.run }, 'lead:access');
  const publishing = first.publish(sample());
  try {
    await opened.promise;
    assert.match((await other.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:/);
    assert.deepEqual(fake.calls, [detector]);
  } finally { choice.resolve(local); await publishing; }
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
});

test('a timed-out access dialog leaves the choice open for the next publication', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  let dialogs = 0;
  const waiting = accessSession(t, dir, { run: fake.run, select: async (_title, _choices, dialog) => {
    assert.equal(dialog.timeout, 60_000);
    assert.equal(dialog.signal.aborted, false);
    return ++dialogs === 1 ? undefined : local;
  } });
  await waiting.publish(sample());
  assert.deepEqual(savedJson(accessFile(dir)), {});
  await waiting.command('cancel');
  await waiting.publish(sample());
  assert.equal(dialogs, 2);
  assert.deepEqual(fake.calls, [detector, detector]);
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
});

test('the first local choice records a preference without rewriting the existing config', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const text = '{   "decisionPages" : { "bind": "::1" }, "preset": "sample" }';
  writeFileSync(configFile(dir), text);
  const waiting = accessSession(t, dir, { run: fake.run, select: async () => local });
  assert.match((await waiting.publish(sample())).details.url, /^http:\/\/\[::1\]:/);
  assert.equal(readFileSync(configFile(dir), 'utf8'), text);
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
});

test('headless and configured proxy publications do not probe for Tailscale or remember an answer', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const first = accessSession(t, dir, { run: fake.run, hasUI: false });
  assert.match((await first.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(existsSync(accessFile(dir)), false);
  writeFileSync(configFile(dir), JSON.stringify({ decisionPages: { publicUrl: 'https://decisions.example.com/review' } }));
  const next = accessSession(t, dir, { run: fake.run }, 'lead:access');
  assert.match((await next.publish(sample())).details.url, /^https:\/\/decisions\.example\.com\/review\//);
  assert.deepEqual(fake.calls, []);
  assert.equal(existsSync(accessFile(dir)), false);
});

for (const [bind, host] of [['192.0.2.25', '192.0.2.25'], ['2001:db8::1', '[2001:db8::1]']]) {
  test(`existing bind ${bind} skips the first-run prompt and changes only via explicit setup`, async t => {
    const dir = temporary(t);
    const fake = fakeTailscale();
    const main = { preset: 'sample', decisionPages: { bind, port: accessPort } };
    const text = JSON.stringify(main, null, 4) + '\n';
    writeFileSync(configFile(dir), text);
    let dialogs = 0;
    const waiting = accessSession(t, dir, { run: fake.run, select: async (title, options) => {
      assert.match(title, /changes a non-loopback bind to 127\.0\.0\.1/);
      assert.deepEqual(options, ['Keep current access', switchToLocal]);
      return ++dialogs === 1 ? options[0] : switchToLocal;
    } });
    const { details } = await waiting.publish(sample());
    assert.equal(details.url, `http://${host}:${accessPort}/${details.slug}/`);
    assert.equal(dialogs, 0);
    assert.equal(existsSync(accessFile(dir)), false);
    await waiting.command('setup');
    assert.equal(readFileSync(configFile(dir), 'utf8'), text);
    await waiting.command('setup');
    assert.deepEqual(savedJson(configFile(dir)), { ...main, decisionPages: { bind: loopback, port: accessPort } });
    assert.deepEqual(fake.calls, []);
    assert.equal(dialogs, 2);
  });
}

test('explicitly switching from external publishing discloses the removed settings and restores the built-in publisher', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const main = { preset: 'sample', decisionPages: { publishCommand: ['not-run', '{dir}', '{slug}'], answersUrl: 'https://decisions.example.com/{slug}/answers.json' } };
  writeFileSync(configFile(dir), JSON.stringify(main));
  let dialogs = 0;
  const waiting = accessSession(t, dir, { run: fake.run, select: async (title, options) => {
    assert.match(title, /removes decisionPages, including publishCommand and answersUrl/);
    assert.deepEqual(options, ['Keep current access', switchToLocal]);
    return ++dialogs === 1 ? options[0] : switchToLocal;
  } });
  await waiting.command('setup');
  assert.deepEqual(savedJson(configFile(dir)), main);
  await waiting.command('setup');
  assert.deepEqual(savedJson(configFile(dir)), { preset: 'sample' });
  assert.match((await waiting.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:/);
  assert.deepEqual(fake.calls, []);
});

test('setup and publication report malformed main.json without replacing it', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const text = '{ "preset": "sample", "decisionPages": ';
  writeFileSync(configFile(dir), text);
  const waiting = accessSession(t, dir, { run: fake.run });
  await waiting.command('setup');
  assert.match(waiting.notices.at(-1) ?? '', /SyntaxError/);
  await assert.rejects(waiting.publish(sample()), SyntaxError);
  assert.equal(readFileSync(configFile(dir), 'utf8'), text);
  assert.equal(existsSync(accessFile(dir)), false);
  assert.deepEqual(fake.calls, []);
});

test('access setup can run from /team setup without a decision owner, while /team decision setup still needs one', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const asked: string[] = [];
  const waiting = session(dir, undefined, () => ({}), async () => {}, { run: fake.run, select: async (title, choices) => {
    asked.push(title);
    assert.deepEqual(choices, [tailnet, local, later]);
    return local;
  } });
  const before = readFileSync(configFile(dir), 'utf8');
  await waiting.command('setup');
  assert.equal(waiting.notices.at(-1), 'Decision page setup requires an active main session or team lead.');
  assert.deepEqual(asked, []);
  waiting.start();
  t.after(() => waiting.stop());
  await waiting.command('setup');
  assert.deepEqual(asked, []);
  await waiting.configure();
  assert.deepEqual(asked, [accessTitle]);
  assert.equal(savedJson(accessFile(dir)).answer, 'local');
  assert.equal(readFileSync(configFile(dir), 'utf8'), before);
});

test('setup switches links to local and removes only the confirmed rule pi-team added', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const main = { unrelated: 'keep', decisionPages: { port: accessPort } };
  writeFileSync(configFile(dir), JSON.stringify(main));
  let agreed = false;
  let remove = false;
  const waiting = accessSession(t, dir, { run: fake.run, select: async (_title, choices) => {
    if (!agreed) { agreed = true; return tailnet; }
    return choices.includes(switchToLocal) ? switchToLocal : local;
  }, confirm: async (title, message) => {
    assert.equal(title, 'Remove the Tailscale Serve rule added by pi-team?');
    assert.equal(message, `Stop forwarding ${accessHost}:${accessPort} to ${accessTarget}.`);
    return remove;
  } });
  await waiting.command('setup');
  await waiting.command('setup');
  assert.deepEqual(savedJson(configFile(dir)), main);
  assert.ok(!fake.calls.some(call => call.includes('off')));
  assert.ok(waiting.notices.at(-1)?.includes('left in place'));
  // An explicit setup may also clean up a retained rule without re-enabling it first.
  remove = true;
  await waiting.command('setup');
  assert.deepEqual(fake.calls.slice(-4), [detector, inspect, removeRule, inspect]);
  assert.deepEqual(savedJson(configFile(dir)), main);
  assert.deepEqual(savedJson(accessFile(dir)), { answer: 'local' });
  assert.match((await waiting.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:8443\//);
});

test('setup adds its own rule beside an existing rule on another port', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  const key = `${accessHost}:443`;
  const other = { TCP: { 443: { HTTPS: true } }, Web: { [key]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9090' } } } }, AllowFunnel: { [key]: true } };
  fake.setStatus(other);
  writeFileSync(configFile(dir), JSON.stringify({ decisionPages: { port: accessPort } }));
  const waiting = accessSession(t, dir, { run: fake.run, select: async () => tailnet });
  const { details } = await waiting.publish(sample());
  assert.equal(details.url, `${accessOrigin}/${details.slug}/`);
  assert.deepEqual(fake.calls, [detector, detector, inspect, addRule, inspect]);
  assert.deepEqual(fake.status(), { ...other, TCP: { ...other.TCP, ...fake.rule.TCP }, Web: { ...other.Web, ...fake.rule.Web } });
});

test('setup never overwrites existing Serve or Funnel rules or removes an unowned rule', async t => {
  const dir = temporary(t);
  const fake = fakeTailscale();
  fake.setStatus({ ...fake.rule, AllowFunnel: { [`${accessHost}:${accessPort}`]: true } });
  writeFileSync(configFile(dir), JSON.stringify({ decisionPages: { port: accessPort } }));
  const waiting = accessSession(t, dir, { run: fake.run, select: async (_title, choices) => choices.includes(tailnet) ? tailnet : switchToLocal });
  assert.match((await waiting.publish(sample())).details.url, /^http:\/\/127\.0\.0\.1:8443\//);
  assert.deepEqual(fake.calls, [detector, detector, inspect]);
  assert.ok(waiting.notices.some(note => note.includes('already has a Serve or Funnel rule') && note.includes('has no Serve or Funnel rule')));
  writeFileSync(configFile(dir), JSON.stringify({ decisionPages: { port: accessPort, publicUrl: accessOrigin } }));
  await waiting.command('setup');
  assert.deepEqual(fake.calls, [detector, detector, inspect]);
  assert.deepEqual(savedJson(configFile(dir)), { decisionPages: { port: accessPort } });
});

test('persists a page before ensuring the server and withdraws it if startup fails', async t => {
  const dir = temporary(t);
  let attempt = 0;
  let slug: string | undefined;
  const waiting = session(dir, 'main:example', () => undefined, async () => {
    const pending = pageSlugs(dir).map(s => readPage(dir, s)!).filter(pg => readOutcome(dir, pg.slug) === undefined);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].owner, 'main:example');
    slug = pending[0].slug;
    assert.ok(existsSync(join(publicDir(dir, slug), 'index.html')));
    if (++attempt === 1) throw new Error('Could not start the server');
  });
  waiting.start();
  t.after(() => waiting.stop());
  await assert.rejects(waiting.publish(sample()), /Could not start the server/);
  assert.ok(slug && retired(dir, slug));
  assert.equal(readOutcome(dir, slug), null);
  assert.equal(waiting.transitions.length, 0);
  await waiting.publish(sample());
  assert.ok(waiting.transitions.at(-1));
});

test('the model can cancel or replace only its own unanswered page', async t => {
  const dir = temporary(t);
  const ensure = async () => {};
  const first = session(dir, 'main:example', () => undefined, ensure);
  const other = session(dir, 'lead:example', () => undefined, ensure);
  first.start(); other.start();
  t.after(() => { first.stop(); other.stop(); });
  const { details } = await first.publish(sample());
  const { details: otherPage } = await other.publish(sample());
  await first.publish({ action: 'cancel', slug: otherPage.slug });
  assert.equal(first.transitions.at(-1), undefined);
  assert.equal(readOutcome(dir, details.slug), null);
  assert.equal(readOutcome(dir, otherPage.slug), undefined);
  assert.equal(other.transitions.at(-1)?.url, otherPage.url);
  const { details: replacement } = await first.publish(sample());
  assert.notEqual(replacement.slug, details.slug);
  assert.equal(first.transitions.at(-1)?.url, replacement.url);
  first.idle(false);
  const answer = { page: formName(replacement.slug), saved_at: new Date().toISOString(), answers: { q1: 'B', q2: 'Keep this answer' } };
  assert.ok(saveOutcome(dir, replacement.slug, answer));
  await assert.rejects(first.publish({ action: 'cancel' }), /Submitted answers are kept/);
  assert.deepEqual(readOutcome(dir, replacement.slug), answer);
});

test('delivers durable answers after resume, waits for idle and unblocks on delivery or cancellation', async t => {
  const dir = temporary(t);
  const ensure = async () => {};
  const first = session(dir, 'main:example', () => undefined, ensure);
  const next = session(dir, 'main:example', () => undefined, ensure);
  const other = session(dir, 'lead:example', () => undefined, ensure);
  t.after(() => { first.stop(); next.stop(); other.stop(); });
  first.start(); other.start();
  const { details, content } = await first.publish(sample());
  assert.ok(content[0].text.includes('end your turn'));
  assert.equal(first.transitions.at(-1)?.url, details.url);
  await assert.rejects(first.publish(sample()), /already has a decision page/);
  await first.command('republish');
  assert.ok(first.notices.at(-1)?.includes(details.url));
  first.stop();
  saveOutcome(dir, details.slug, {
    page: formName(details.slug), saved_at: new Date().toISOString(), answers: { q1: 'B', q2: 'A free answer', q2_note: 'Per-question note' },
  });
  next.idle(false);
  next.start();
  await delay(() => next.transitions.at(-1)?.url === details.url);
  assert.equal(next.sent.length, 0);
  assert.equal(other.sent.length, 0);
  next.idle(true);
  await delay(() => next.sent.length === 1 && next.transitions.at(-1) === undefined);
  assert.equal(next.sent[0].customType, decisionMessage);
  assert.match(next.sent[0].content, /"id": "layout"[\s\S]*?"value": "B"[\s\S]*?"label": "아래로"[\s\S]*?"id": "wording"[\s\S]*?"value": "A free answer"[\s\S]*?Per-question note/);
  assert.ok(retired(dir, details.slug));
  assert.ok(readOutcome(dir, details.slug));
  assert.ok(!existsSync(publicDir(dir, details.slug)));
  const { details: cancelled } = await next.publish(sample());
  await next.command('cancel');
  assert.equal(readOutcome(dir, cancelled.slug), null);
  assert.equal(next.transitions.at(-1), undefined);
  assert.equal(next.sent.length, 1);
});

test('external argv publisher is used without a built-in server and portal polling stops after delivery', async t => {
  const dir = temporary(t);
  let answer: object | undefined;
  const seen: string[] = [];
  const portal = createServer((req, res) => {
    seen.push(req.url!);
    if (!answer) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(answer));
  });
  t.after(() => { portal.close(); portal.closeAllConnections(); });
  const port = await listen(portal);
  const script = join(dir, 'publisher.mjs');
  const portalHtml = join(dir, 'portal.html');
  writeFileSync(join(dir, 'frame.png'), png);
  writeFileSync(script, `import {copyFileSync} from 'node:fs'; const [dir, slug, html] = process.argv.slice(2); copyFileSync(dir + '/index.html', html); console.log('https://preview.example.com/' + slug + '/');`);
  const fake = fakeTailscale();
  const waiting = session(dir, 'lead:example', () => ({ publishCommand: [process.execPath, script, '{dir}', '{slug}', portalHtml], answersUrl: `http://${loopback}:${port}/{slug}/answers.json` }), async () => { assert.fail('External publication must not launch the built-in server.'); }, { run: fake.run });
  t.after(() => waiting.stop());
  waiting.start();
  const { details } = await waiting.publish(sample([{ path: 'frame.png', caption: 'Portal image' }]));
  const html = readFileSync(portalHtml, 'utf8');
  checkGalleryPolicy(html);
  assert.match(html, /href="#gallery-1"[\s\S]*?src="media-1.png"[\s\S]*?href="media-1.png" target="_blank"/);
  assert.deepEqual(fake.calls, []);
  assert.equal(existsSync(accessFile(dir)), false);
  assert.equal(details.url, `https://preview.example.com/${details.slug}/`);
  answer = { page: formName(details.slug), saved_at: new Date().toISOString(), answers: { q1: 'A', q2: 'Portal answer' }, user: 'portal user' };
  await delay(() => waiting.sent.length === 1 && waiting.transitions.at(-1) === undefined, 3500);
  assert.deepEqual(seen, [`/${details.slug}/answers.json`]);
  waiting.refresh();
  await sleep(80);
  assert.equal(seen.length, 1);
  assert.match(waiting.sent[0].content, /Portal answer/);
});

test('real shared daemon, browser-like curl submission and Pi extension delivery', { skip: process.env.PI_TEAM_DECISION_E2E !== '1', timeout: 42_000 }, async t => {
  const env = { HERDR_ENV: '1', HERDR_PANE_ID: 'test-pane', HERDR_SOCKET_PATH: '/tmp/unused-herdr.sock' };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const dir = mkdtempSync(join(tmpdir(), 'pi-decision-e2e-'));
  const reserve = createServer();
  const port = await listen(reserve);
  const lockPort = await availablePort();
  const closed = once(reserve, 'close'); reserve.close(); await closed;
  const config = () => ({ bind: loopback, port });
  const ensure: typeof ensureDecisionServer = (root, cfg) => ensureDecisionServer(root, cfg, lockPort);
  const first = session(dir, 'main:e2e', config, ensure);
  const second = session(dir, 'lead:e2e', config, ensure);
  try {
    writeFileSync(join(dir, 'frame.png'), png);
    first.start(); second.start();
    const [a, b] = await Promise.all([first.publish(sample([{ path: 'frame.png', caption: 'Example frame' }])), second.publish(sample())]);
    assert.ok(a.details.url.startsWith(`http://${loopback}:${port}/`));
    assert.ok(b.details.url.startsWith(`http://${loopback}:${port}/`));
    assert.equal(first.transitions.at(-1)?.url, a.details.url);
    assert.deepEqual(first.blocked, [{ active: true, label: sample().title }]);
    await second.command('cancel');
    assert.deepEqual(second.blocked, [{ active: true, label: sample().title }, { active: false }]);
    assert.equal((await raw(port, `/${b.details.slug}/`)).status, 410);
    const html = await run('curl', ['--noproxy', '*', '-fsS', a.details.url]);
    assert.equal(html.stdout.match(/<fieldset>/g)?.length, 2);
    assert.match(html.stdout, /<img src="media-1.png"/);
    assert.deepEqual((await raw(port, `/${a.details.slug}/media-1.png`)).body, png);
    const submitted = await run('curl', ['--noproxy', '*', '-fsS', '-H', `Origin: ${new URL(a.details.url).origin}`, '-H', 'Content-Type: application/x-www-form-urlencoded', '--data', form(a.details.slug), `${a.details.url}answers`]);
    assert.match(submitted.stdout, /답변을 저장했습니다/);
    await delay(() => first.sent.length === 1 && first.transitions.at(-1) === undefined);
    assert.match(first.sent[0].content, /"value": "B"[\s\S]*?Use this caption/);
    assert.deepEqual(first.blocked, [{ active: true, label: sample().title }, { active: false }]);
    assert.equal(second.sent.length, 0);
    assert.deepEqual(readOutcome(dir, a.details.slug)?.answers, { q1: 'B', q2: 'Use this caption', q2_note: 'Local note', note: 'Additional comment' });
  } finally {
    await Promise.all([first.command('cancel'), second.command('cancel')]);
    first.stop(); second.stop();
    rmSync(dir, { recursive: true, force: true });
    // The detached daemon owns the lock and shuts itself down when its last page finishes.
    await delay(async () => !await connected(port) && !await connected(lockPort), 34_000);
  }
});
