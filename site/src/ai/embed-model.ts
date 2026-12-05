// The embedding model contract, in one place for the indexing job (embed.ts), query embeddings (vector.ts) and the
// /search page (search.ts): which Workers AI model, how documents and queries are sent to it, and how its output becomes
// the stored vector. Ported from FashionTube (its src/ai/embed-model.ts, in production since 11-13).
// No imports and only erasable TypeScript, so node runs it directly (src/ai/vector.test.mjs).
//
// @cf/qwen/qwen3-embedding-0.6b (developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/, schema-input.json):
//   input   {documents: string[]} (alias {text}) or {queries: string[], instruction?: string}; at most 32 strings per
//           call, each non-empty; 8,192-token context. One call cannot mix queries and documents (400).
//           Queries are instruction-aware: Workers AI itself formats each one as "Instruct: <instruction>\nQuery:<q>"
//           (FashionTube checked 11-13: identical vectors). So never add that prefix to the text, and never send
//           documents as queries.
//   output  {data: number[][], shape: [n, 1024], usage: {prompt_tokens}}; vectors are unit length. There is no
//           dimensions parameter (it is ignored), so the Matryoshka cut happens here.
//   price   $0.0118 per M input tokens.
// Stored vectors: the first EMBED_DIMS components, L2-normalized again (truncateNormalize), in the Vectorize index
// dharmatube-videos-q256 (256 dims, cosine). Changing the model, EMBED_DIMS or QUERY_INSTRUCTION means a new index
// and a full re-embed (reset videos.embedded_at): vectors from different settings are not comparable.
// Why this model at 256 dims and not bge-m3 at 1024: on 2,500 real DharmaTube videos and 24 queries in 12 languages
// (11-15) it was at least as good, and Vectorize bills stored and queried dimensions, so it costs about a quarter.
import type { AiBinding } from './types'

export const EMBED_MODEL = '@cf/qwen/qwen3-embedding-0.6b'
/** What the model returns. */
export const EMBED_MODEL_DIMS = 1024
/** What Vectorize stores (Matryoshka prefix). Must equal the index's --dimensions. */
export const EMBED_DIMS = 256
/** schema-input.json: documents / queries maxItems 32. */
export const EMBED_BATCH = 32
/** Task line for queries (Qwen3 recommends one per task, written in English, whatever the query language). */
export const QUERY_INSTRUCTION = 'Given a Buddhist teaching video search query, retrieve videos whose title and description match it'
/** Query text sent to the model is cut to this many characters. */
export const QUERY_MAX_CHARS = 500

/**
 * The one embedding profile: which model and how many dimensions, the query instruction, and where the relevance floor
 * sits on exact cosine (`floor`, vec-score.ts) and on Vectorize's approximate scores (`approxFloor`, the fallback when the
 * exact stage misses its budget). The index holds this model's vectors only (dharmatube-videos-q256): a new model needs
 * a new index and a full re-embed. The floors are first values (the 11-15 test on 2,500 videos, 24 queries in 12
 * languages: unrelated queries peaked at 0.48, relevant hits 0.57 and up); SEARCH_VECTOR_MIN_SCORE (exact) and
 * SEARCH_VECTOR_APPROX_MIN_SCORE override them once measured on the live index with POST /admin/search-debug.
 */
export type EmbedProfile = { name: 'q256'; model: string; dims: number; queryPrompt: string; floor: number; approxFloor: number }
export const PROFILES: Record<'q256', EmbedProfile> = {
  q256: { name: 'q256', model: EMBED_MODEL, dims: EMBED_DIMS, queryPrompt: QUERY_INSTRUCTION, floor: 0.52, approxFloor: 0.5 },
}
/** The profile every read uses. */
export const readProfile = (_env?: unknown): EmbedProfile => PROFILES.q256

/** First `dims` components, scaled back to unit length. Throws on a short, non-numeric or zero vector. */
export function truncateNormalize(v: ArrayLike<number>, dims = EMBED_DIMS): number[] {
  if (!v || v.length < dims) throw new Error(`embedding: expected at least ${dims} numbers, got ${v?.length ?? 0}`)
  const out = new Array<number>(dims)
  let sum = 0
  for (let i = 0; i < dims; i++) {
    const x = v[i]
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`embedding: component ${i} is not a finite number`)
    out[i] = x
    sum += x * x
  }
  const norm = Math.sqrt(sum)
  if (!(norm > 0)) throw new Error('embedding: zero vector')
  for (let i = 0; i < dims; i++) out[i] /= norm
  return out
}

/** Unpaired UTF-16 surrogates (same rule as embed-text.ts wellFormed): the model answers "3043: Internal server error"
 *  for the whole call when one text holds half an emoji. Last gate for documents and queries. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
/** Well-formed and never empty (the model rejects empty strings; a document always has a title or channel, but stay safe). */
const sendable = (t: string) => {
  const s = (t ?? '').replace(LONE_SURROGATE, '')
  return s.trim() ? s : '-'
}

/** Model input for documents (the videos): plain text, no instruction. */
export function documentInput(texts: string[]): { documents: string[] } {
  return { documents: texts.map(sendable) }
}

/** Model input for search queries: the instruction goes in its own field; Workers AI adds the Qwen3 prefix. */
export function queryInput(queries: string[], instruction = QUERY_INSTRUCTION): { queries: string[]; instruction: string } {
  return { queries: queries.map((q) => sendable((q ?? '').slice(0, QUERY_MAX_CHARS))), instruction }
}

export type Embedded = { vectors: number[][]; tokens: number | null }

/** Model output -> n stored vectors (truncated + normalized) and the billed input tokens when reported. */
export function parseEmbeddings(out: unknown, n: number): Embedded {
  const o = out as { data?: unknown; response?: unknown; usage?: { prompt_tokens?: unknown } } | null
  const rows = Array.isArray(o?.data) ? o!.data : Array.isArray(o?.response) ? o!.response : null
  if (!rows || rows.length !== n) throw new Error(`embedding: expected ${n} vectors, got ${Array.isArray(rows) ? rows.length : 'none'}`)
  const vectors = rows.map((r, i) => {
    if (!Array.isArray(r)) throw new Error(`embedding ${i}: not an array`)
    return truncateNormalize(r as number[])
  })
  const t = Number(o?.usage?.prompt_tokens)
  return { vectors, tokens: o?.usage?.prompt_tokens != null && Number.isFinite(t) && t >= 0 ? t : null }
}

/** Embed up to EMBED_BATCH videos' texts as DOCUMENTS (no instruction). Vectors are cut to EMBED_DIMS and normalized. */
export async function embedDocuments(ai: AiBinding, texts: string[]): Promise<Embedded> {
  if (!texts.length) return { vectors: [], tokens: 0 }
  if (texts.length > EMBED_BATCH) throw new Error(`embedDocuments: at most ${EMBED_BATCH} per call`)
  return parseEmbeddings(await ai.run(EMBED_MODEL, documentInput(texts)), texts.length)
}

/** Embed search QUERIES (instruction-aware; Workers AI adds the "Instruct: …\nQuery:" prefix). Same cut + normalize. */
export async function embedQueries(ai: AiBinding, queries: string[]): Promise<Embedded> {
  if (!queries.length) return { vectors: [], tokens: 0 }
  if (queries.length > EMBED_BATCH) throw new Error(`embedQueries: at most ${EMBED_BATCH} per call`)
  return parseEmbeddings(await ai.run(EMBED_MODEL, queryInput(queries)), queries.length)
}
