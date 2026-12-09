import { createHash } from 'node:crypto';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { EMBEDDING_MISSING, type EmbeddingApi } from './embedding-link.ts';

// Skill vectors computed in this session, so a repeated search embeds only the query. The key covers the
// model and the text, so a changed description or a server that switched models is embedded again.
export type SkillVectors = Map<string, Float32Array>;

export interface SkillSearch {
  /** The skills to show, best first, before the limit is applied. */
  skills: Skill[];
  /** What happened: the method used, or why the keyword filter was used instead. */
  method: string;
  /** True when the order is a ranking by meaning, false for the keyword filter. */
  semantic: boolean;
  /** Why the keyword filter ran instead of the ranking; absent for a semantic result. */
  reason?: string;
}

// A cold catalog is a few hundred documents, slower than one query, so the background fill gives each
// request longer than a query gets; nobody waits for it, and a document timeout pauses only documents.
const FILL_TIMEOUT_MS = 15_000;
// Skill vectors being computed in the background, one fill per cache, so concurrent searches never start a second one.
const fills = new WeakMap<SkillVectors, Promise<void>>();

/** The background fill that is running for this cache, if any. */
export function pendingSkillIndex(cache: SkillVectors): Promise<void> | undefined {
  return fills.get(cache);
}

type Doc = { title: string; text: string };
function fillInBackground(api: EmbeddingApi, cache: SkillVectors, model: string, wanted: { key: string; doc: Doc }[]): void {
  if (fills.has(cache)) return;
  const timeoutMs = Math.max(api.settings().timeoutMs, FILL_TIMEOUT_MS);
  const run = (async () => {
    // Batch by batch, so what is already computed stays when a later batch fails.
    for (let i = 0; i < wanted.length; i += api.maxBatch) {
      const part = wanted.slice(i, i + api.maxBatch);
      const embedded = await api.embedDocuments(part.map(w => w.doc), { timeoutMs });
      if (!embedded || embedded.info.model !== model) return;
      part.forEach((w, n) => cache.set(w.key, embedded.vectors[n]));
    }
  })().catch(() => {}).finally(() => { fills.delete(cache); });
  fills.set(cache, run);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const documentOf = (skill: Skill) => ({ title: skill.name, text: oneLine(skill.description) });
const keyOf = (model: string, doc: { title: string; text: string }) => createHash('sha256').update(`${model}\0${doc.title}\0${doc.text}`).digest('hex');

/** The current filter: every word of the query must appear in the name or the description. */
export function keywordMatches(catalog: Skill[], query: string): Skill[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.filter(s => words.every(w => `${s.name} ${s.description}`.toLowerCase().includes(w)));
}

function unavailable(api: EmbeddingApi, status = api.status()): string {
  if (status.state === 'off') return 'embedding search is turned off (change it with /embedding setup)';
  if (status.state === 'unset') return 'no embedding server is set (set one with /embedding setup)';
  if (status.state === 'ok' || status.state === 'unchecked') return 'the embedding server did not give usable vectors';
  return `embedding server unavailable: ${api.statusLine(status)}`;
}

/**
 * Rank the catalog by meaning when an embedding server answers, and otherwise keep the keyword filter.
 * An empty query skips the server. This never throws: any failure ends in the keyword filter with its reason.
 */
export async function searchSkills(catalog: Skill[], query: string, cache: SkillVectors, api: EmbeddingApi | undefined): Promise<SkillSearch> {
  const keyword = (reason: string): SkillSearch => ({ skills: keywordMatches(catalog, query), method: `keyword filter, every word must appear in the name or description (${reason})`, semantic: false, reason });
  const text = oneLine(query);
  if (!text) return keyword('no query');
  if (!catalog.length) return keyword('no skills installed');
  if (!api) return keyword(EMBEDDING_MISSING);
  try {
    // One budget for the whole call: the query and then the missing skill vectors share timeoutMs.
    const started = Date.now();
    const { timeoutMs } = api.settings();
    const asked = await api.embedQueries([text]);
    if (!asked) return keyword(unavailable(api));
    const model = asked.info.model;
    const docs = catalog.map(documentOf);
    const keys = docs.map(doc => keyOf(model, doc));
    const missing = docs.map((_, i) => i).filter(i => !cache.has(keys[i]));
    if (missing.length) {
      const wanted = missing.map(i => ({ key: keys[i], doc: docs[i] }));
      const left = timeoutMs - (Date.now() - started);
      // While a fill is already running, asking again would only repeat its work.
      const embedded = !fills.has(cache) && left > 0 ? await api.embedDocuments(wanted.map(w => w.doc), { deadlineMs: left }) : undefined;
      if (!embedded) {
        // A server that is off or down was handled above or by its state now; otherwise the vectors only need more time.
        const status = api.status();
        if (status.state !== 'ok' && status.state !== 'unchecked') return keyword(unavailable(api, status));
        // While document embedding is paused a fill would only be refused; a later call starts it again.
        const paused = status.docRetryAt;
        if (paused) return keyword(`document embedding is paused, it retries in ${Math.max(1, Math.ceil((paused - Date.now()) / 1000))} s`);
        fillInBackground(api, cache, model, wanted);
        return keyword('building the skill index, later searches rank by meaning');
      }
      // A server that changed models in between would mix vectors that cannot be compared.
      if (embedded.info.model !== model) return keyword('the embedding server changed models during the search');
      wanted.forEach((w, n) => cache.set(w.key, embedded.vectors[n]));
    }
    const vectors = keys.map(key => cache.get(key)!);
    const query = asked.vectors[0];
    const ranked = api.topK(query, vectors, vectors.length);
    return { skills: ranked.map(r => catalog[r.index]), method: `semantic ranking by embedding similarity, best match first (${model})`, semantic: true };
  } catch (e) {
    return keyword(`embedding search failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
