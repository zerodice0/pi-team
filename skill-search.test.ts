import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI, Skill } from '@earendil-works/pi-coding-agent';
import type { SkillVectors } from './skill-search.ts';

// Isolated home and agent directory: the real embedding.json and skills are never read or written.
const temp = mkdtempSync(join(tmpdir(), 'pi-team-skill-search-'));
const project = join(temp, 'project');
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
mkdirSync(project);

const servers: Server[] = [];
after(async () => {
  for (const server of servers) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { presetCatalog } = await import('./presets.ts');
const { registerTeamSkills } = await import('./index.ts');
const { searchSkills, pendingSkillIndex } = await import('./skill-search.ts');
const { resetEmbeddingState, embeddingConfigPath, embedDocuments, embedQueries, embeddingStatus } = await import('./embedding.ts');

// The fake server knows a few concepts; a text's vector has a 1 in the dimension of every concept it names,
// so "puppy" and "dog" are the same direction although they share no letters.
const concepts: Record<string, number> = { puppy: 0, dog: 0, hound: 0, cat: 1, kitten: 1, render: 2, mesh: 3, zebra: 4, owl: 5 };
function vectorOf(text: string): Buffer {
  const out = new Float32Array(768);
  for (const word of text.toLowerCase().split(/[^a-z]+/)) if (word in concepts) out[concepts[word]] += 1;
  return Buffer.from(out.buffer);
}
interface Fake { url: string; embeds: { kind: string; count: number }[]; mode: 'ok' | 'hang'; docDelayMs: number }
async function fakeServer(): Promise<Fake & { server: Server }> {
  const fake = { url: '', embeds: [] as { kind: string; count: number }[], mode: 'ok' as 'ok' | 'hang', docDelayMs: 0 };
  const server = createServer((req, res) => {
    if (fake.mode === 'hang') return; // never answers
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') return void res.end(JSON.stringify({ name: 'eg-embed', model: 'fake-model', dim: 768, doc_format: 'title: {title} | text: {text}', query_prompt: 'SearchQuery', ready: true }));
      const parsed = JSON.parse(body);
      const texts: string[] = parsed.kind === 'query' ? parsed.texts : parsed.docs.map((d: { title: string; text: string }) => `${d.title} ${d.text}`);
      fake.embeds.push({ kind: parsed.kind, count: texts.length });
      const answer = () => res.end(JSON.stringify({ encoding: 'f32-b64', dim: 768, model: 'fake-model', vectors: texts.map(t => vectorOf(t).toString('base64')) }));
      if (parsed.kind === 'document' && fake.docDelayMs) setTimeout(answer, fake.docDelayMs); else answer();
    });
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(fake, { server });
}
const configure = (config: object | undefined) => {
  resetEmbeddingState();
  const path = embeddingConfigPath();
  mkdirSync(join(temp, 'agent'), { recursive: true });
  if (config === undefined) rmSync(path, { force: true });
  else writeFileSync(path, JSON.stringify(config));
};

function skill(name: string, description: string) {
  const folder = join(temp, '.agents', 'skills', name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nFixture content.\n`);
}
skill('zz-dog-only', 'Teach a dog new commands.');
skill('zz-dog-and-cat', 'Teach a dog and a cat to share a home.');
skill('zz-cat-only', 'Feed a kitten.');
skill('zz-render', 'Speed up a render of a mesh.');
skill('zz-zebra', 'Paint stripes on a zebra.');

const { presets } = presetCatalog(project);
function tool(roles = presets.mix) {
  let execute!: (_id: string, params: { query?: string; role?: string; limit?: number }) => Promise<{ content: { text: string }[] }>;
  const pi = { registerTool: (t: { execute: typeof execute }) => { execute = t.execute; } } as unknown as ExtensionAPI;
  registerTeamSkills(pi, roles, project);
  return async (params: { query?: string; role?: string; limit?: number }) => (await execute('t', params)).content[0].text;
}
const names = (output: string) => output.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(' ')[0]);
const methodLine = (output: string) => output.split('\n').find(l => l.startsWith('Search method:')) ?? '';

test('a query without shared words is ranked by meaning when the server answers', async () => {
  const fake = await fakeServer();
  configure({ mode: 'on', url: fake.url });
  const search = tool();
  const output = await search({ query: 'puppy', limit: 3 });
  assert.match(methodLine(output), /^Search method: semantic ranking/);
  assert.match(output, /\d+ installed skills ranked \(showing 3\)\./);
  // The dog skill (cosine 1) comes before the dog-and-cat skill (cosine 0.71); the AND filter would find neither.
  assert.deepEqual(names(output).slice(0, 2), ['zz-dog-only', 'zz-dog-and-cat']);
  assert.equal(names(output).length, 3);
  assert.match(output, /- zz-dog-only \(0k chars\): Teach a dog new commands\./);
  assert.match(output, /To add skills for one member, pass member_run skills: \[extra skills...\]; they are added to the role defaults\./);
  const first = fake.embeds.filter(e => e.kind === 'document').length;
  assert.equal(fake.embeds.filter(e => e.kind === 'query').length, 1);
  // The second search reuses the skill vectors from this session and embeds only the query.
  assert.deepEqual(names(await search({ query: 'kitten', limit: 1 })), ['zz-cat-only']);
  assert.equal(fake.embeds.filter(e => e.kind === 'document').length, first);
  assert.equal(fake.embeds.filter(e => e.kind === 'query').length, 2);
});

test('a skill whose description changed is embedded again, the rest stay cached', async () => {
  const fake = await fakeServer();
  configure({ mode: 'on', url: fake.url });
  const entry = (name: string, description: string) => ({ name, description }) as Skill;
  const cache: SkillVectors = new Map();
  const docs = () => fake.embeds.filter(e => e.kind === 'document').map(e => e.count);
  const catalog = [entry('a', 'Feed a kitten.'), entry('b', 'Teach a dog.')];
  assert.deepEqual((await searchSkills(catalog, 'puppy', cache)).skills.map(s => s.name), ['b', 'a']);
  assert.deepEqual(docs(), [2]);
  assert.deepEqual((await searchSkills(catalog, 'puppy', cache)).skills.map(s => s.name), ['b', 'a']);
  assert.deepEqual(docs(), [2]);
  const edited = [entry('a', 'Feed an owl.'), catalog[1], entry('c', 'Ride a zebra.')];
  assert.deepEqual((await searchSkills(edited, 'owl', cache)).skills.map(s => s.name)[0], 'a');
  assert.deepEqual(docs(), [2, 2]);
});

test('the role filter and role lines stay in the semantic result', async () => {
  const fake = await fakeServer();
  configure({ mode: 'on', url: fake.url });
  const output = await tool()({ query: 'zebra', role: 'video-editor', limit: 2 });
  const lines = output.split('\n');
  assert.match(lines[0], /^video-editor default skills: /);
  assert.match(lines[1], /^Search method: semantic ranking/);
  assert.equal(names(output)[0], 'zz-zebra');
  await assert.rejects(tool()({ query: 'zebra', role: 'no-such-role' }), /Unknown role no-such-role/);
});

test('an empty query lists the catalog without asking the server', async () => {
  const fake = await fakeServer();
  configure({ mode: 'on', url: fake.url });
  const output = await tool()({ limit: 2 });
  assert.equal(methodLine(output), '');
  assert.match(output, /\d+ installed skills match \(showing 2\)\./);
  assert.deepEqual(fake.embeds, []);
});

const keywordFallback = /^Search method: keyword filter, every word must appear in the name or description \(/;
async function fallsBack(config: object | undefined, reason: RegExp) {
  configure(config);
  const output = await tool()({ query: 'teach dog', limit: 5 });
  assert.match(methodLine(output), keywordFallback);
  assert.match(methodLine(output), reason);
  // The word filter still runs unchanged: both words must be present.
  assert.deepEqual(names(output).sort(), ['zz-dog-and-cat', 'zz-dog-only']);
  assert.match(output, /2 installed skills match\./);
  return output;
}

test('embedding turned off falls back to the AND filter and says why', async () => {
  await fallsBack({ mode: 'off', url: 'http://127.0.0.1:1' }, /turned off/);
});

test('no server address falls back to the AND filter and says why', async () => {
  await fallsBack(undefined, /no embedding server is set/);
  await fallsBack({ mode: 'on', url: '' }, /no embedding server is set/);
});

test('a closed port falls back quickly', async () => {
  const fake = await fakeServer();
  fake.server.closeAllConnections();
  await new Promise(done => fake.server.close(done));
  const started = Date.now();
  await fallsBack({ mode: 'on', url: fake.url, timeoutMs: 1500 }, /embedding server unavailable/);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
});

test('a server that does not answer falls back after the configured timeout', async () => {
  const fake = await fakeServer();
  fake.mode = 'hang';
  const started = Date.now();
  await fallsBack({ mode: 'on', url: fake.url, timeoutMs: 400 }, /embedding server unavailable/);
  const took = Date.now() - started;
  assert.ok(took >= 350 && took < 2000, `took ${took}ms`);
  // The server is then left alone for a while, so the next search does not wait again.
  const again = Date.now();
  const output = await tool()({ query: 'teach dog' });
  assert.match(methodLine(output), keywordFallback);
  assert.ok(Date.now() - again < 300);
});

test('an invalid embedding.json falls back with the reason', async () => {
  configure(undefined);
  writeFileSync(embeddingConfigPath(), '{ not json');
  try {
    const output = await tool()({ query: 'teach dog' });
    assert.match(methodLine(output), keywordFallback);
    assert.match(methodLine(output), /embedding server unavailable/);
  } finally { rmSync(embeddingConfigPath(), { force: true }); }
});

// A server whose documents take longer than the whole budget: the call must still end near timeoutMs.
const entry = (name: string, description: string) => ({ name, description }) as Skill;
const slowCatalog = () => [entry('a', 'Feed a kitten.'), entry('b', 'Teach a dog.')];
const documentRequests = (fake: Fake) => fake.embeds.filter(e => e.kind === 'document').length;

test('slow skill vectors do not hold the call past timeoutMs; the next call after the background fill is semantic', async () => {
  const fake = await fakeServer();
  fake.docDelayMs = 1500;
  configure({ mode: 'on', url: fake.url, timeoutMs: 500 });
  const cache: SkillVectors = new Map();
  const started = Date.now();
  const first = await searchSkills(slowCatalog(), 'puppy', cache);
  const took = Date.now() - started;
  assert.ok(took >= 400 && took < 800, `took ${took}ms`);
  assert.match(first.method, /^keyword filter, every word must appear in the name or description \(building the skill index/);
  assert.ok(pendingSkillIndex(cache), 'a background fill started');
  await pendingSkillIndex(cache);
  assert.equal(pendingSkillIndex(cache), undefined);
  assert.equal(cache.size, 2);
  // The fill finished, so the next call embeds only the query and ranks by meaning.
  const before = documentRequests(fake);
  const again = Date.now();
  const second = await searchSkills(slowCatalog(), 'puppy', cache);
  assert.match(second.method, /^semantic ranking/);
  assert.deepEqual(second.skills.map(s => s.name), ['b', 'a']);
  assert.equal(documentRequests(fake), before);
  assert.ok(Date.now() - again < 300);
});

test('concurrent searches start one background fill', async () => {
  const fake = await fakeServer();
  fake.docDelayMs = 1500;
  configure({ mode: 'on', url: fake.url, timeoutMs: 400 });
  const cache: SkillVectors = new Map();
  const results = await Promise.all([1, 2, 3].map(() => searchSkills(slowCatalog(), 'puppy', cache)));
  for (const r of results) assert.match(r.method, /building the skill index/);
  const fill = pendingSkillIndex(cache);
  assert.ok(fill);
  await new Promise(done => setTimeout(done, 100)); // the fill's request reaches the server
  // Each of the three calls tried its own short attempt; the fill is the one request on top of those.
  assert.equal(documentRequests(fake), 3 + 1);
  // A call made while the fill runs does not ask for the documents again and does not start another fill.
  const during = await searchSkills(slowCatalog(), 'puppy', cache);
  assert.match(during.method, /building the skill index/);
  assert.equal(pendingSkillIndex(cache), fill);
  assert.equal(documentRequests(fake), 3 + 1);
  await fill;
  assert.equal(documentRequests(fake), 3 + 1);
  assert.match((await searchSkills(slowCatalog(), 'puppy', cache)).method, /^semantic ranking/);
});

test('while document embedding is paused the reason says so and no fill starts; a later call fills', async () => {
  const fake = await fakeServer();
  fake.docDelayMs = 700;
  configure({ mode: 'on', url: fake.url, timeoutMs: 400 });
  assert.ok(await embedQueries(['dog']));
  // A document request that exceeds its own timeout pauses document embedding only.
  assert.equal(await embedDocuments([{ title: 'x', text: 'dog' }], { timeoutMs: 150 }), undefined);
  assert.ok(embeddingStatus().docRetryAt! > Date.now());
  const cache: SkillVectors = new Map();
  const before = documentRequests(fake);
  const paused = await searchSkills(slowCatalog(), 'puppy', cache);
  assert.match(paused.method, /\(document embedding is paused, it retries in \d+ s\)$/);
  assert.doesNotMatch(paused.method, /building the skill index/);
  assert.equal(pendingSkillIndex(cache), undefined);
  assert.equal(documentRequests(fake), before);
  // Once the pause is over, the next call starts the fill again.
  resetEmbeddingState();
  fake.docDelayMs = 0;
  const retry = await searchSkills(slowCatalog(), 'puppy', cache);
  assert.match(retry.method, /^semantic ranking/);
});

test('the unavailable hint points at /team setup in a main session', async () => {
  configure({ mode: 'on', url: '', timeoutMs: 400 });
  const result = await searchSkills(slowCatalog(), 'puppy', new Map());
  assert.match(result.method, /no embedding server is set \(set one with \/team setup in a main session\)/);
});

// What the lead's run record keeps about each call: the method and the names in the order shown.
function toolDetails(roles = presets.mix) {
  let execute!: (_id: string, params: object) => Promise<{ details?: { skillSearch?: Record<string, unknown> } }>;
  const pi = { registerTool: (t: { execute: typeof execute }) => { execute = t.execute; } } as unknown as ExtensionAPI;
  registerTeamSkills(pi, roles, project);
  return async (params: object) => (await execute('t', params)).details?.skillSearch;
}

test('a call records the semantic order that was shown, with its query, role and limit', async () => {
  const fake = await fakeServer();
  configure({ mode: 'on', url: fake.url });
  const record = await toolDetails()({ query: 'puppy', role: 'video-editor', limit: 3 });
  assert.equal(record?.method, 'semantic');
  assert.deepEqual([record?.query, record?.role, record?.limit], ['puppy', 'video-editor', 3]);
  assert.deepEqual((record?.shown as string[]).slice(0, 2), ['zz-dog-only', 'zz-dog-and-cat']);
  assert.equal((record?.shown as string[]).length, 3);
  assert.equal(record?.reason, undefined);
});

test('a query that holds a secret is masked in the recorded details', async () => {
  configure({ mode: 'off', url: 'http://127.0.0.1:1' });
  // Assembled at run time so that secret scanners do not flag this fake token in the source.
  const fakeToken = 'sk-' + 'abc123DEF456' + 'ghi789JKL012' + 'mno345';
  const record = await toolDetails()({ query: `deploy token=${fakeToken} now` });
  assert.match(String(record?.query), /^deploy .* now$/);
  assert.doesNotMatch(JSON.stringify(record), /sk-abc123|DEF456/);
});

test('a fallback call records the reason and an empty query records no-query', async () => {
  configure({ mode: 'off', url: 'http://127.0.0.1:1' });
  const search = toolDetails();
  const fallback = await search({ query: 'teach dog', limit: 5 });
  assert.equal(fallback?.method, 'fallback');
  assert.match(String(fallback?.reason), /turned off/);
  assert.deepEqual([...(fallback?.shown as string[])].sort(), ['zz-dog-and-cat', 'zz-dog-only']);
  const listing = await search({ limit: 2 });
  assert.equal(listing?.method, 'no-query');
  assert.equal(listing?.query, undefined);
  assert.equal((listing?.shown as string[]).length, 2);
});
