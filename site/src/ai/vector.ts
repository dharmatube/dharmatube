// Retrieval behind one small interface, so the agent and /api/related2 do not care what is bound:
//   VectorizeIndex  env.VEC (index dharmatube-videos-q256: @cf/qwen/qwen3-embedding-0.6b cut to 256 dims, cosine;
//                   embed-model.ts) + env.AI for query embeddings. search() is HYBRID: vector topK and FTS5 keywords,
//                   fused by RRF (rank.ts fuseHybrid), so exact names (Ajahn Chah, MN 10) and meaning ("what to do when
//                   the mind will not settle") both land, and videos not embedded yet are still found by keywords during
//                   the backfill.
//   FtsIndex        dev fallback and kill switch (AI_VECTOR=off): keywords only; similar() = channel +
//                   shared-entity overlap (lib/db related()).
// Selection: VEC and AI bound, AI_VECTOR != off, and not the mock (AI_PROVIDER=mock, or auto on localhost).
// Vectorize metadata per vector: {channel_id, school, content, published_at: YYYYMMDD, lang, tradition, orig_lang}. Filters need metadata
// indexes on those properties, created BEFORE the first upsert (scripts/provision.sh). level and restricted are not in the
// metadata: tools.ts filters those on the hydrated rows.
// The /search page uses the same pieces with a cache, a daily cap, a minimum score and a timeout (src/ai/search.ts).
// getIndex(env, host, { waitUntil }) gives the same hybrid search with the query vector taken through qvec.ts (edge cache,
// the daily cap SEARCH_VECTOR_DAILY_MAX shared with /search, QVEC_TIMEOUT_MS): the agent access (src/access/data.ts).
// Capped or late, that search is keyword-only, as the /search page is; `vectorState` says which.
import * as q from '../lib/db'
import { embedQueries, type EmbedProfile, readProfile } from './embed-model'
import { queryVectorWithin } from './qvec'
import { DEFAULT_EXACT_MS, scoredQuery } from './vec-score'
import { isLocalHost } from './provider'
import { fuseHybrid, interleave, meanVector } from './rank'
import { ftsSearch, hydrate, type AskOpts, type Filters, type SearchOut } from './retrieve'
import { estTokens } from './text'
import { numVar, type AiBinding, type AiBindings } from './types'

export type Usage = { embedTokens: number }

/** Query vectors through qvec.ts instead of a direct embedding call (getIndex's third argument). */
export type QvecOpts = { env: AiBindings; hostname: string; max: number; timeoutMs: number; waitUntil?(p: Promise<unknown>): void }
/** The wait for a query vector on that path: the /search page's (search.ts SEARCH_VECTOR_TIMEOUT_MS). */
export const QVEC_TIMEOUT_MS = 2000
/** SEARCH_VECTOR_DAILY_MAX when unset (search.ts DEFAULT_SEARCH_VECTOR_DAILY_MAX). */
const QVEC_DAILY_MAX = 5000

export interface VectorIndex {
  readonly kind: 'vectorize' | 'fts'
  /** Ranked ids for a text query (best first), within the filters. */
  search(query: string, f: Filters, k: number, usage?: Usage, o?: AskOpts): Promise<SearchOut>
  /** Ranked ids similar to the given videos (they are excluded); [] when none of them is indexed yet. */
  similar(ids: string[], f: Filters, k: number): Promise<string[]>
  /** Write vectors (embedding job). The FTS fallback cannot store vectors and throws. */
  upsert(vectors: VectorizeVector[]): Promise<void>
}

// The two embedding calls live in embed-model.ts (qvec.ts uses them too, without an import cycle); re-exported here.
export { embedDocuments, embedQueries } from './embed-model'

function vecFilter(f: Filters): VectorizeVectorMetadataFilter | undefined {
  const flt: VectorizeVectorMetadataFilter = {}
  if (f.schools?.length === 1) flt.school = f.schools[0]
  else if (f.schools?.length) flt.school = { $in: f.schools }
  if (f.contents?.length === 1) flt.content = f.contents[0]
  else if (f.contents?.length) flt.content = { $in: f.contents }
  if (f.channelId) flt.channel_id = f.channelId
  if (f.since) flt.published_at = { $gte: f.since }
  if (f.tradition) flt.tradition = f.tradition
  if (f.origLang) flt.orig_lang = f.origLang
  return Object.keys(flt).length ? flt : undefined
}

const TOPK_MAX = 100 // Vectorize: topK <= 100 with returnValues false and returnMetadata "none"

export class VectorizeIndex implements VectorIndex {
  readonly kind = 'vectorize' as const
  // plain fields, not constructor parameter properties: node's type stripping runs this file in tests (vector.test.mjs)
  private vec: Vectorize
  private ai: AiBinding
  private db: D1Database
  /** the embedding profile this index holds (model, dims, floors) */
  readonly profile: EmbedProfile
  /** the exact stage's budget (vec-score.ts; AI_VECTOR_EXACT_MS, 0 = approximate scores only) */
  private exactMs: number
  /** set: query vectors come through qvec.ts (cache, daily cap, time budget) */
  private qv?: QvecOpts
  /** with qv: how the last query vector went (ok, cap, timeout, error); unset before the first search */
  vectorState?: 'ok' | 'cap' | 'timeout' | 'error'
  constructor(vec: Vectorize, ai: AiBinding, db: D1Database, profile: EmbedProfile = readProfile(), exactMs = DEFAULT_EXACT_MS, qv?: QvecOpts) {
    this.vec = vec
    this.ai = ai
    this.db = db
    this.profile = profile
    this.exactMs = exactMs
    this.qv = qv
  }

  /** Ranked ids nearest to a query vector (EMBED_DIMS long), within the filters. */
  async queryIds(v: number[], f: Filters, n: number): Promise<string[]> {
    return (await this.queryScored(v, f, n)).map((m) => m.id)
  }

  /** Same, with the cosine similarity of each match (best first): exact cosine when the exact stage makes its budget,
   *  else Vectorize's approximate scores lifted onto the exact scale (vec-score.ts), so one floor (vectorFloor) applies. */
  async queryScored(v: number[], f: Filters, n: number): Promise<{ id: string; score: number }[]> {
    const filter = vecFilter(f)
    return (await scoredQuery(this.vec, v, { n: Math.min(TOPK_MAX, n), profile: this.profile, filter, exactMs: this.exactMs })).matches
  }

  /** The same read with every score kept, for POST /admin/search-debug (vec-score.ts debugView). */
  queryDebug(v: number[], f: Filters, n: number) {
    return scoredQuery(this.vec, v, { n: Math.min(TOPK_MAX, n), profile: this.profile, filter: vecFilter(f), exactMs: this.exactMs, keep: true })
  }

  /** One embedding per query text for this index's life (one request): the agent searches the same words twice, once
   *  in the viewer's language. Settled vectors only would be the rule across requests; this instance is per request. */
  private vecs = new Map<string, Promise<number[]>>()
  private embed(query: string, usage?: Usage): Promise<number[]> {
    let p = this.vecs.get(query)
    if (!p && this.qv) {
      const qv = this.qv
      p = queryVectorWithin({ env: qv.env, hostname: qv.hostname, profile: this.profile }, query, { max: qv.max, timeoutMs: qv.timeoutMs, waitUntil: qv.waitUntil }).then((r) => {
        this.vectorState = r.state
        if (!r.v) throw new Error(`query vector ${r.state}`)
        if (usage && r.tokens) usage.embedTokens += r.tokens
        return r.v
      })
      p.catch(() => this.vecs.delete(query))
      this.vecs.set(query, p)
    }
    if (!p) {
      p = embedQueries(this.ai, [query]).then(({ vectors, tokens }) => {
        if (usage) usage.embedTokens += tokens ?? estTokens(query)
        return vectors[0]
      })
      p.catch(() => this.vecs.delete(query))
      this.vecs.set(query, p)
    }
    return p
  }

  private async vectorScored(query: string, f: Filters, n: number, usage?: Usage): Promise<{ id: string; score: number }[]> {
    return this.queryScored(await this.embed(query, usage), f, n)
  }

  async search(query: string, f: Filters, k: number, usage?: Usage, o: AskOpts = {}): Promise<SearchOut> {
    const n = Math.max(k * 3, 24)
    const vecOf = (flt: Filters) =>
      this.vectorScored(query, flt, n, usage).catch((err) => {
        console.error('vectorize search', String(err).slice(0, 200))
        return [] as { id: string; score: number }[]
      })
    // with o.own the viewer's language is a second vector query (one embedding: embed()) and the same keyword statement
    const [vec, vecOwn, fts] = await Promise.all([
      vecOf(f),
      o.own ? vecOf({ ...f, origLang: o.own }) : Promise.resolve([] as { id: string; score: number }[]),
      ftsSearch(this.db, query, f, n, o).catch((err) => {
        console.error('fts search', String(err).slice(0, 200))
        return { ids: [] } as SearchOut
      }),
    ])
    if (!vec.length) return fts // no index, empty index, embedding or query error: keywords only, as before
    // keyword hits that only matched the filters are weak evidence: weight them down
    const w = fts.note ? 0.3 : 0.8
    const scores: Record<string, number> = {}
    for (const m of [...vec, ...vecOwn]) scores[m.id] = Math.max(scores[m.id] ?? -1, m.score)
    const ids = (l: { id: string }[]) => l.map((m) => m.id)
    return { ids: fuseHybrid(ids(vec), fts.ids, w), ...(o.own ? { own: fuseHybrid(ids(vecOwn), fts.own ?? [], w) } : {}), scores, floor: this.profile.floor }
  }

  async similar(ids: string[], f: Filters, k: number): Promise<string[]> {
    const seeds = [...new Set(ids)].slice(0, 10)
    if (!seeds.length) return []
    const got = await this.vec.getByIds(seeds)
    const v = meanVector(got.map((x) => x.values as ArrayLike<number>))
    if (!v.length) return []
    const res = await this.vec.query(v, { topK: Math.min(TOPK_MAX, k + seeds.length + 4), returnValues: false, returnMetadata: 'none', filter: vecFilter(f) })
    const skip = new Set(seeds)
    return res.matches.map((m) => m.id).filter((id) => !skip.has(id))
  }

  async upsert(vectors: VectorizeVector[]): Promise<void> {
    for (let i = 0; i < vectors.length; i += 500) await this.vec.upsert(vectors.slice(i, i + 500))
  }
}

export class FtsIndex implements VectorIndex {
  readonly kind = 'fts' as const
  private db: D1Database
  constructor(db: D1Database) {
    this.db = db
  }

  search(query: string, f: Filters, k: number, _usage?: Usage, o: AskOpts = {}): Promise<SearchOut> {
    return ftsSearch(this.db, query, f, Math.max(k * 3, 24), o)
  }

  /** Same channel + shared rarest entities (lib/db related()), interleaved across up to 3 seeds. */
  async similar(ids: string[], _f: Filters, k: number): Promise<string[]> {
    const seeds = [...new Set(ids)].slice(0, 3)
    const rows = await hydrate(this.db, seeds)
    const lists = await Promise.all(
      seeds
        .map((id) => rows.get(id))
        .filter((r) => !!r)
        .map((r) => q.related(this.db, r!.video_id, r!.channel_id, k).then((cards) => cards.map((c) => c.video_id))),
    )
    const skip = new Set(seeds)
    return lists.reduce((acc, l) => interleave(acc, l), [] as string[]).filter((id) => !skip.has(id))
  }

  async upsert(): Promise<void> {
    throw new Error('vector index not configured (no VEC binding)')
  }
}

/** True when the AI layer runs on the mock (no real model or embedding calls). */
export function isMockMode(env: AiBindings, hostname: string): boolean {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  return mode === 'mock' || (mode === 'auto' && isLocalHost(hostname))
}

/** The relevance floor on exact cosine: SEARCH_VECTOR_MIN_SCORE when set, else the profile's. */
export const vectorFloor = (env: AiBindings, p: EmbedProfile = readProfile()) => numVar(env.SEARCH_VECTOR_MIN_SCORE, p.floor)
/** The floor on Vectorize's approximate scores (the fallback): SEARCH_VECTOR_APPROX_MIN_SCORE when set, else the profile's. */
export const vectorApproxFloor = (env: AiBindings, p: EmbedProfile = readProfile()) => numVar(env.SEARCH_VECTOR_APPROX_MIN_SCORE, p.approxFloor)

/** `capped`: query vectors through qvec.ts (edge cache, SEARCH_VECTOR_DAILY_MAX, QVEC_TIMEOUT_MS), for callers that answer
 *  the public without a daily AI allowance of their own (the agent access). */
export function getIndex(env: AiBindings, hostname = '', capped?: { waitUntil?(p: Promise<unknown>): void }): VectorIndex {
  const off = (env.AI_VECTOR || 'auto').trim().toLowerCase() === 'off'
  if (!off && env.VEC && env.AI && !isMockMode(env, hostname)) {
    // both floors from config: the approximate one is the exact one minus the profile's gap unless set on its own
    const p = readProfile()
    const floor = vectorFloor(env, p)
    const profile = { ...p, floor, approxFloor: vectorApproxFloor(env, { ...p, approxFloor: floor - (p.floor - p.approxFloor) }) }
    const qv: QvecOpts | undefined = capped ? { env, hostname, max: numVar(env.SEARCH_VECTOR_DAILY_MAX, QVEC_DAILY_MAX), timeoutMs: QVEC_TIMEOUT_MS, waitUntil: capped.waitUntil } : undefined
    return new VectorizeIndex(env.VEC, env.AI, env.DB, profile, numVar(env.AI_VECTOR_EXACT_MS, DEFAULT_EXACT_MS), qv)
  }
  return new FtsIndex(env.DB)
}
