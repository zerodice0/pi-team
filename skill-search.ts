import { createHash } from 'node:crypto';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { embedDocuments, embedQueries, embeddingStatus, embeddingStatusLine, loadEmbeddingConfig, topK } from './embedding.ts';

// Skill vectors computed in this session, so a repeated search embeds only the query. The key covers the
// model and the text, so a changed description or a server that switched models is embedded again.
export type SkillVectors = Map<string, Float32Array>;

export interface SkillSearch {
  /** The skills to show, best first, before the limit is applied. */
  skills: Skill[];
  /** What happened: the method used, or why the keyword filter was used instead. */
  method: string;
}

// A cold catalog is a few hundred documents, slower than one query; a short wait here would
// put the server into the shared backoff for every extension even though it only needed a moment.
const DOCUMENT_TIMEOUT_MS = 15_000;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const documentOf = (skill: Skill) => ({ title: skill.name, text: oneLine(skill.description) });
const keyOf = (model: string, doc: { title: string; text: string }) => createHash('sha256').update(`${model}\0${doc.title}\0${doc.text}`).digest('hex');

/** The current filter: every word of the query must appear in the name or the description. */
export function keywordMatches(catalog: Skill[], query: string): Skill[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.filter(s => words.every(w => `${s.name} ${s.description}`.toLowerCase().includes(w)));
}

function unavailable(): string {
  const status = embeddingStatus();
  if (status.state === 'off') return 'embedding search is turned off (change it with /team setup)';
  if (status.state === 'unset') return 'no embedding server is set (set one with /team setup)';
  if (status.state === 'ok' || status.state === 'unchecked') return 'the embedding server did not give usable vectors';
  return `embedding server unavailable: ${embeddingStatusLine(status)}`;
}

/**
 * Rank the catalog by meaning when an embedding server answers, and otherwise keep the keyword filter.
 * An empty query skips the server. This never throws: any failure ends in the keyword filter with its reason.
 */
export async function searchSkills(catalog: Skill[], query: string, cache: SkillVectors): Promise<SkillSearch> {
  const keyword = (reason: string): SkillSearch => ({ skills: keywordMatches(catalog, query), method: `keyword filter, every word must appear in the name or description (${reason})` });
  const text = oneLine(query);
  if (!text) return keyword('no query');
  if (!catalog.length) return keyword('no skills installed');
  try {
    const asked = await embedQueries([text]);
    if (!asked) return keyword(unavailable());
    const model = asked.info.model;
    const docs = catalog.map(documentOf);
    const keys = docs.map(doc => keyOf(model, doc));
    const missing = docs.map((_, i) => i).filter(i => !cache.has(keys[i]));
    if (missing.length) {
      const timeoutMs = Math.max(loadEmbeddingConfig().config.timeoutMs, DOCUMENT_TIMEOUT_MS);
      const embedded = await embedDocuments(missing.map(i => docs[i]), { timeoutMs });
      if (!embedded) return keyword(unavailable());
      // A server that changed models in between would mix vectors that cannot be compared.
      if (embedded.info.model !== model) return keyword('the embedding server changed models during the search');
      missing.forEach((index, n) => cache.set(keys[index], embedded.vectors[n]));
    }
    const vectors = keys.map(key => cache.get(key)!);
    const query = asked.vectors[0];
    const ranked = topK(query, vectors, vectors.length);
    return { skills: ranked.map(r => catalog[r.index]), method: `semantic ranking by embedding similarity, best match first (${model})` };
  } catch (e) {
    return keyword(`embedding search failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
