import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI, Skill } from '@earendil-works/pi-coding-agent';
import { EMBEDDING_CONNECT, EMBEDDING_MISSING, type EmbeddingApi, type EmbeddingConnect, type EmbeddingStatus, type EmbedOptions } from './embedding-link.ts';
import { searchSkills, pendingSkillIndex, type SkillVectors } from './skill-search.ts';

// Do not load the user's skills or team registry.
const temp = mkdtempSync(join(tmpdir(), 'pi-team-skill-search-'));
const project = join(temp, 'project');
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
mkdirSync(project);
after(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { presetCatalog } = await import('./presets.ts');
const { registerTeamSkills } = await import('./index.ts');

// "Puppy" matches "dog" without sharing a keyword. A document with both a dog and a cat ranks lower.
const concepts = new Map([['puppy', 0], ['dog', 0], ['cat', 1], ['kitten', 1], ['zebra', 2], ['owl', 3]]);
function vectorOf(text: string): Float32Array {
  const out = new Float32Array(4);
  for (const word of text.toLowerCase().split(/[^a-z]+/)) {
    const index = concepts.get(word);
    if (index !== undefined) out[index] += 1;
  }
  return out;
}

function fakeApi(overrides: Partial<EmbeddingApi> = {}) {
  const queries: string[][] = [];
  const docs: { titles: string[]; options?: EmbedOptions }[] = [];
  const makeResult = (texts: string[], model = 'fake-model') => ({ vectors: texts.map(vectorOf), info: { model, dim: 4, docFormat: 'title: {title} | text: {text}', queryPrompt: 'SearchQuery' }, ms: 0 });
  const status = (): EmbeddingStatus => ({ state: 'ok' });
  const cosine: EmbeddingApi['cosine'] = (a, b) => {
    const vector = Array.from(a);
    const norm = Math.hypot(...vector) * Math.hypot(...Array.from(b));
    return norm ? vector.reduce((sum, v, i) => sum + v * b[i], 0) / norm : 0;
  };
  const api: EmbeddingApi = {
    version: 1, provider: 'test', dim: 4, maxBatch: 64,
    settings: () => ({ mode: 'on', url: 'fake', timeoutMs: 2_000 }),
    status,
    statusLine: st => st?.error ?? 'no details',
    async probe() { return this.status(); },
    async embedQueries(texts) { queries.push(texts); return makeResult(texts); },
    async embedDocuments(documents, options) {
      docs.push({ titles: documents.map(d => d.title), options });
      return makeResult(documents.map(d => `${d.title} ${d.text}`));
    },
    cosine,
    topK: (query, vectors, k) => vectors.map((v, index) => ({ index, score: cosine(query, v) }))
      .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, k),
    ...overrides,
  };
  return { api, queries, docs, makeResult };
}

function skill(name: string, description: string) {
  const folder = join(temp, '.agents', 'skills', name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nFixture content.\n`);
}
skill('zz-dog-only', 'Teach a dog new commands.');
skill('zz-dog-and-cat', 'Teach a dog and a cat to share a home.');
skill('zz-cat-only', 'Feed a kitten.');
skill('zz-zebra', 'Paint stripes on a zebra.');

const { presets } = presetCatalog(project);
type SearchParams = { query?: string; role?: string; limit?: number };
function tool(provider?: EmbeddingApi) {
  let execute!: (_id: string, params: SearchParams) => Promise<{
    content: { text: string }[];
    details: { skillSearch: Record<string, unknown> };
  }>;
  let connects = 0;
  const pi = {
    registerTool: (t: { execute: typeof execute }) => { execute = t.execute; },
    events: { emit(channel: string, data: EmbeddingConnect) {
      assert.equal(channel, EMBEDDING_CONNECT);
      assert.equal(data.want, 1);
      connects += 1;
      if (provider) data.reply(provider);
    } },
  } as unknown as ExtensionAPI;
  registerTeamSkills(pi, presets.mix, project);
  return {
    search: async (params: SearchParams) => {
      const result = await execute('t', params);
      return { output: result.content[0].text, record: result.details.skillSearch };
    },
    setProvider: (api?: EmbeddingApi) => { provider = api; },
    connections: () => connects,
  };
}
const names = (output: string) => output.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(' ')[0]);

const entry = (name: string, description: string) => ({ name, description }) as Skill;
const catalog = [entry('a', 'Feed a kitten.'), entry('b', 'Teach a dog.')];

test('team_skills ranks by meaning, records the shown order, and reuses its session cache', async () => {
  const { api, docs, queries } = fakeApi();
  const { search, connections } = tool(api);
  const { output, record } = await search({ query: 'puppy', role: 'video-editor', limit: 3 });
  assert.match(output, /^video-editor default skills: /);
  assert.match(output, /^Search method: semantic ranking/m);
  assert.match(output, /\d+ installed skills ranked \(showing 3\)\./);
  assert.deepEqual(names(output).slice(0, 2), ['zz-dog-only', 'zz-dog-and-cat']);
  assert.match(output, /- zz-dog-only \(0k chars\): Teach a dog new commands\./);
  assert.equal(record.method, 'semantic');
  assert.deepEqual([record.query, record.role, record.limit], ['puppy', 'video-editor', 3]);
  assert.deepEqual(record.shown, names(output));
  assert.equal(record.reason, undefined);
  assert.equal(docs.length, 1);
  assert.deepEqual(names((await search({ query: 'kitten', limit: 1 })).output), ['zz-cat-only']);
  assert.equal(docs.length, 1);
  assert.deepEqual(queries, [['puppy'], ['kitten']]);
  await assert.rejects(search({ query: 'zebra', role: 'no-such-role' }), /Unknown role no-such-role/);
  assert.equal(connections(), 2);
});

test('the tool reconnects on each search, falls back when the provider is absent, and skips the bus without a query', async () => {
  const { api } = fakeApi();
  const { search, setProvider, connections } = tool(api);
  const { output: listing, record: listed } = await search({ limit: 2 });
  assert.doesNotMatch(listing, /Search method:/);
  assert.match(listing, /\d+ installed skills match \(showing 2\)\./);
  assert.equal(listed.method, 'no-query');
  assert.equal(connections(), 0);

  assert.match((await search({ query: 'puppy' })).output, /semantic ranking/);
  setProvider(undefined);
  const { output, record } = await search({ query: 'teach dog', limit: 5 });
  assert.match(output, /Search method: keyword filter/);
  assert.ok(output.includes(EMBEDDING_MISSING));
  assert.deepEqual(names(output).sort(), ['zz-dog-and-cat', 'zz-dog-only']);
  assert.equal(record.method, 'fallback');
  assert.equal(record.reason, EMBEDDING_MISSING);
  assert.deepEqual(record.shown, names(output));
  setProvider(api);
  assert.match((await search({ query: 'puppy' })).output, /semantic ranking/);
  assert.equal(connections(), 3);
});

test('only changed skill text is embedded again, unless the model changes', async () => {
  const fake = fakeApi();
  const cache: SkillVectors = new Map();
  assert.deepEqual((await searchSkills(catalog, 'puppy', cache, fake.api)).skills.map(s => s.name), ['b', 'a']);
  const edited = [entry('a', 'Feed an owl.'), catalog[1]];
  assert.equal((await searchSkills(edited, 'owl', cache, fake.api)).skills[0].name, 'a');
  assert.deepEqual(fake.docs.map(call => call.titles), [['a', 'b'], ['a']]);

  const differentModel = fakeApi({
    async embedQueries(texts) { return fake.makeResult(texts, 'another-model'); },
    async embedDocuments(documents) {
      assert.deepEqual(documents.map(d => d.title), ['a', 'b']);
      return fake.makeResult(documents.map(d => d.text), 'another-model');
    },
  });
  assert.match((await searchSkills(edited, 'owl', cache, differentModel.api)).method, /semantic ranking.*another-model/);
  assert.equal(cache.size, 5);
});

test('provider status explains why the query fell back', async () => {
  const cases = [
    [{ state: 'off' }, /turned off \(change it with \/embedding setup\)/],
    [{ state: 'unset' }, /no embedding server is set \(set one with \/embedding setup\)/],
    [{ state: 'invalid', error: 'bad settings' }, /embedding server unavailable: bad settings/],
    [{ state: 'unreachable', error: 'timed out' }, /embedding server unavailable: timed out/],
    [{ state: 'ok' }, /did not give usable vectors/],
  ] as const;
  for (const [status, reason] of cases) {
    const { api } = fakeApi({ status: () => status, async embedQueries() { return undefined; } });
    const search = await searchSkills(catalog, 'teach dog', new Map(), api);
    assert.equal(search.semantic, false);
    assert.match(search.reason ?? '', reason);
    assert.deepEqual(search.skills.map(s => s.name), ['b']);
  }
});

test('the query and documents share one budget; overlapping searches share a background fill', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { api, docs, makeResult } = fakeApi({ maxBatch: 1, settings: () => ({ mode: 'on', url: 'fake', timeoutMs: 400 }) });
  const held = Promise.withResolvers<void>();
  api.embedQueries = async texts => { now += 150; return makeResult(texts); };
  api.embedDocuments = async (documents, options) => {
    docs.push({ titles: documents.map(d => d.title), options });
    if (options?.deadlineMs !== undefined) return undefined;
    await held.promise;
    return makeResult(documents.map(d => d.text));
  };
  const cache: SkillVectors = new Map();
  const first = await searchSkills(catalog, 'puppy', cache, api);
  assert.match(first.reason ?? '', /building the skill index/);
  const fill = pendingSkillIndex(cache);
  assert.ok(fill);
  try {
    assert.match((await searchSkills(catalog, 'puppy', cache, api)).reason ?? '', /building the skill index/);
    assert.equal(pendingSkillIndex(cache), fill);
    assert.deepEqual(docs, [
      { titles: ['a', 'b'], options: { deadlineMs: 250 } },
      { titles: ['a'], options: { timeoutMs: 15_000 } },
    ]);
  } finally {
    held.resolve();
    await fill;
  }
  assert.equal(pendingSkillIndex(cache), undefined);
  assert.deepEqual(docs[2], { titles: ['b'], options: { timeoutMs: 15_000 } });
  assert.equal(cache.size, 2);
  const ranked = await searchSkills(catalog, 'puppy', cache, api);
  assert.equal(ranked.semantic, true);
  assert.deepEqual(ranked.skills.map(s => s.name), ['b', 'a']);
  assert.equal(docs.length, 3);
});

test('paused documents do not start a background fill; a later call can rank again', async () => {
  const { api, docs } = fakeApi();
  const embedDocuments = api.embedDocuments;
  api.status = () => ({ state: 'ok', docRetryAt: Date.now() + 10_000 });
  api.embedDocuments = async () => undefined;
  const cache: SkillVectors = new Map();
  const paused = await searchSkills(catalog, 'puppy', cache, api);
  assert.match(paused.reason ?? '', /^document embedding is paused, it retries in \d+ s$/);
  assert.equal(pendingSkillIndex(cache), undefined);
  assert.equal(docs.length, 0);
  api.status = () => ({ state: 'ok' });
  api.embedDocuments = embedDocuments;
  assert.equal((await searchSkills(catalog, 'puppy', cache, api)).semantic, true);
  assert.equal(docs.length, 1);
});
