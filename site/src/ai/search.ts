// Hybrid retrieval for the /search page (the header search box lands here). The page's keyword search (lib/db
// searchVideos: FTS5 bm25 over the best SEARCH_WINDOW = 4,000 text matches, re-ranked with rank_score) is fused with the
// Vectorize nearest neighbours of the query by the agent's merge (rank.ts fuseHybrid). The channel and entity lists
// beside the results stay keyword-only. Nothing here looks at YouTube view or like counts: ranks come from bm25,
// rank_score (labels) and cosine similarity only.
//   window      the first HYBRID_WINDOW (72 = 3 pages) keyword hits and up to 72 vector hits are fused; the route passes
//               `arrange` (src/search/logic.arrangeResults) to put the window in the page's order: duplicates collapsed,
//               very short clips held back, ≤ 2 per channel in the first 12. Pages slice the arranged window; past it the
//               remaining keyword hits follow in keyword order (minus anything placed above), so paging stays stable and
//               every keyword hit is still reachable.
//   filters     school, tradition, spoken language (orig_lang) and channel go to both sides (Vectorize metadata indexes).
//               Restricted and live videos are kept, as keyword search keeps them. The content type (?type=) is not in
//               the vector metadata: the keyword side filters it in SQL, vector hits are dropped after their rows load.
//   floor       vector hits under the floor (vector.ts vectorFloor: exact cosine, vec-score.ts) are dropped: a query about
//               nothing in the library still has 72 nearest neighbours.
//   late        when the vector branch timed out, the page asks GET /api/search/semantic (src/index.tsx), which waits
//               longer for the same cached query vector and returns the hits not in keywordWindowIds().
//   cost fence  the query vector is cached at the edge for 30 days (qvec.ts). Only cache misses call the model; they count
//               in KV searchvec:<ET day>:n against SEARCH_VECTOR_DAILY_MAX (default 5000, "0" = off), and past the cap
//               the page silently stays keyword-only. Each Vectorize query adds 256 queried dimensions.
//   latency     the vector branch (cache or cap read + embedding + Vectorize query) runs in parallel with the keyword
//               query and races SEARCH_VECTOR_TIMEOUT_MS. On timeout or error the page is keyword-only and is not
//               edge-cached (the route sets Cache-Control: no-store); a late embedding still lands in the cache.
//   off when    no VEC/AI binding, AI_VECTOR=off, the mock (AI_PROVIDER=mock, or auto on localhost), cap 0: then the page
//               runs the keyword query alone.
//   modes       ?sort=new, ?date=, ?len= (src/search/logic.ts SearchMode): the same keyword and vector halves, from
//               bounded sources (searchByMode below). The default mode is the hybrid window above.
import * as q from '../lib/db'
import { fitsFilters, isDefaultMode, lenRange, mergeNewest, type SearchMode, sinceDayNum, sinceIso, type Walk, walkCovers, walkPick } from '../search/logic'
import { restoreVietnamese } from './glossary'
import { normQuery, queryVector } from './qvec'
import { fuseHybrid } from './rank'
import type { Filters } from './retrieve'
import { numVar, type AiBindings } from './types'
import { getIndex, vectorFloor, VectorizeIndex } from './vector'

/** Keyword hits and vector hits fused per query (3 pages of 24). Vectorize topK max is 100. */
export const HYBRID_WINDOW = 72
/** First-time queries took 0.15-3.4 s (median 0.9 s); 1.5 s lost about 1 in 6. */
export const SEARCH_VECTOR_TIMEOUT_MS = 2000
export const DEFAULT_SEARCH_VECTOR_DAILY_MAX = 5000

/** ok = vector hits merged · empty = no match at or above the floor (or an empty index) · off = not configured or cap 0 ·
 *  cap = daily cap reached · timeout / error = vector branch failed (page not edge-cached). */
export type VectorState = 'ok' | 'empty' | 'off' | 'cap' | 'timeout' | 'error'

export type SearchCtx = { env: AiBindings; hostname: string; waitUntil(p: Promise<unknown>): void }

// The cached query vector (edge cache, daily cap) lives in qvec.ts, shared with the agent.
export { normQuery }

/** The vector side can run at all (bindings, kill switch, not the mock, daily cap above 0). */
export function vectorSearchOn(env: AiBindings, hostname: string): boolean {
  return getIndex(env, hostname) instanceof VectorizeIndex && numVar(env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX) > 0
}

/** Vector hits for a /search query (best first, ≤ n, over the floor), or [] with the reason. Never throws, never waits
 *  longer than the timeout. */
export async function searchVectorIds(ctx: SearchCtx, query: string, f: Filters, n: number): Promise<{ ids: string[]; state: VectorState }> {
  const index = getIndex(ctx.env, ctx.hostname)
  const max = numVar(ctx.env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX)
  // Vietnamese typed without accents gets them back where a glossary term is recognised (glossary restoreVietnamese,
  // finding F9): the embedding of "thiền hành" is about walking meditation, that of "thien hanh" is not
  const text = normQuery(restoreVietnamese(query) ?? query)
  if (!(index instanceof VectorizeIndex) || max <= 0 || !text) return { ids: [], state: 'off' }
  const work = (async () => {
    const got = await queryVector({ env: ctx.env, hostname: ctx.hostname, profile: index.profile }, text, max)
    if (got === 'cap') return { ids: [] as string[], state: 'cap' as VectorState }
    const min = vectorFloor(ctx.env, index.profile)
    const ids = (await index.queryScored(got.v, f, n)).filter((m) => m.score >= min).map((m) => m.id)
    return { ids, state: (ids.length ? 'ok' : 'empty') as VectorState, writes: got.writes }
  })()
  // keep the Worker alive for a late embedding (after a timeout) and the cache/counter writes
  try {
    ctx.waitUntil(work.then((r) => ('writes' in r ? r.writes : undefined)).catch(() => undefined))
  } catch {
    /* no execution context (tests) */
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), SEARCH_VECTOR_TIMEOUT_MS)
  })
  try {
    const r = await Promise.race([work, timeout])
    if (r === 'timeout') {
      console.error('search vector timeout', SEARCH_VECTOR_TIMEOUT_MS)
      return { ids: [], state: 'timeout' }
    }
    return { ids: r.ids, state: r.state }
  } catch (err) {
    console.error('search vector', String(err).slice(0, 200))
    return { ids: [], state: 'error' }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The page's own order for one result window (src/search/logic.arrangeResults). It must give the same order for the
 *  same window on every page, so paging stays stable. */
export type Arrange = (cards: q.VideoCard[]) => q.VideoCard[] | Promise<q.VideoCard[]>

/** The page's filters, as both halves read them. */
export type SearchFilterOpts = { school?: string; handle?: string; tradition?: string; origLang?: string; contentType?: string; typeShare?: number; sizes?: q.SearchOpts['sizes'] }

/** One page of results. hasNext: set when the mode knows it (otherwise a full page has a next one); partial: a filtered
 *  search ranked only the SEARCH_FILTER_CAP best matches and found less than a page (the page says so). */
/** keywordHits: how many full-text matches the plain search's window held (0: no video matches every term; the page
 *  then checks whether any term matches at all, finding F11). Unset for sorted and filtered modes. */
export type SearchResult = { videos: q.VideoCard[]; vector: VectorState; hasNext?: boolean; partial?: boolean; keywordHits?: number }
/** vecQuery: the text the vector half embeds when it differs from the keyword query (a long sentence searched by its
 *  rarest words, lib/db keywordQuery): the meaning of the whole question, not of two of its words. */
export type SearchPageOpts = SearchFilterOpts & { page: number; size: number; arrange?: Arrange; vecQuery?: string }

/** Where a window's keyword hits come from: the first n as cards in keyword order, and the ids after an offset. */
type KwSource = { top(n: number): Promise<q.VideoCard[]>; after(offset: number, limit: number): Promise<string[]> }
/** What the vector half keeps: upload date (Vectorize filters by day, cards are checked again) and length (not in
 *  Vectorize metadata: checked on the cards); n = how many nearest neighbours to ask for. */
type VecRule = { since: string | null; len: SearchMode['len']; n: number }
/** Vectorize's topK limit: a length filter asks for more, as it drops some after hydration. */
const VECTOR_TOPK_MAX = 100

const kwOpts = (o: SearchFilterOpts) => ({ school: o.school, handle: o.handle, tradition: o.tradition, origLang: o.origLang, contentType: o.contentType, typeShare: o.typeShare, sizes: o.sizes })

/** The vector half's filters (the content type is checked on the cards). An unknown handle: null (nothing matches). */
async function vectorFilters(db: D1Database, o: SearchFilterOpts, since: string | null): Promise<Filters | null> {
  const f: Filters = {}
  if (o.school) f.schools = [o.school]
  if (o.tradition) f.tradition = o.tradition
  if (o.origLang) f.origLang = o.origLang
  if (since) f.since = sinceDayNum(since)
  if (o.handle) {
    const ch = await q.channelByHandle(db, o.handle).catch(() => null)
    if (!ch) return null
    f.channelId = ch.channel_id
  }
  return f
}

/**
 * One page of /search results: keyword hits, fused with vector hits when available, then `arrange`d. `mode` other than
 * the default: searchByMode.
 */
export async function searchVideosHybrid(ctx: SearchCtx, query: string, o: SearchPageOpts & { mode?: SearchMode; walk?: () => Promise<Walk | null> }): Promise<SearchResult> {
  if (o.mode && !isDefaultMode(o.mode)) return searchByMode(ctx, query, { ...o, mode: o.mode })
  const db = ctx.env.DB
  const opts = kwOpts(o)
  const start = (o.page - 1) * o.size
  // A page past the hybrid window (page 4 on) needs the window's cards and the keyword hits after it: two full-text
  // statements, each scoring the matches (bm25 is most of a search's cost; at most lib/db SEARCH_SCORE_MAX of them).
  // Unfiltered, both read the same 4,000-match
  // window in the same order, so one statement for the ids up to the page (plus the window's worth of slack for the
  // vector hits and duplicates placed above) answers both, and the window's cards come by primary key.
  const unfiltered = !o.school && !o.handle && !o.tradition && !o.origLang && !o.contentType
  if (unfiltered && start + o.size > HYBRID_WINDOW) {
    const n = start + o.size + HYBRID_WINDOW
    let idsP: Promise<string[]> | null = null // this request's only: never kept across requests
    const ids = () => (idsP ??= q.searchVideoIds(db, query, { ...opts, limit: n, offset: 0 }).catch((err) => {
      console.error('fts error', String(err))
      return [] as string[]
    }))
    const one: KwSource = {
      top: async (k) => q.videosByIds(db, (await ids()).slice(0, k)).catch(() => [] as q.VideoCard[]),
      after: async (offset, limit) => {
        const all = await ids()
        return offset + limit <= all.length || all.length < n ? all.slice(offset, offset + limit) : q.searchVideoIds(db, query, { ...opts, limit, offset }).catch(() => [] as string[])
      },
    }
    const vectorOn = vectorSearchOn(ctx.env, ctx.hostname) && !!normQuery(o.vecQuery ?? query)
    if (vectorOn || o.arrange) return windowed(ctx, query, o, one, { since: null, len: 'any', n: vectorOn ? HYBRID_WINDOW : 0 }, vectorOn ? undefined : 'off')
  }
  const kw: KwSource = {
    // the window's keyword hits; a filtered search widens its 4,000-match window only when this page would come up short
    // (lib/db searchRows), so a narrow filter on a common word stays as fast as a one-page query
    top: (n) =>
      q.searchVideos(db, query, { ...opts, limit: n, offset: 0, enough: Math.min(n, start + o.size) }).catch((err) => {
        console.error('fts error', String(err))
        return [] as q.VideoCard[]
      }),
    after: (offset, limit) => q.searchVideoIds(db, query, { ...opts, limit, offset }).catch(() => [] as string[]),
  }
  // vector side off: the keyword query alone, one page
  if (!vectorSearchOn(ctx.env, ctx.hostname) || !normQuery(o.vecQuery ?? query)) {
    if (!o.arrange) {
      const videos = await q.searchVideos(db, query, { ...opts, limit: o.size, offset: start }).catch(() => [] as q.VideoCard[])
      return { videos, vector: 'off', ...(start === 0 ? { keywordHits: videos.length } : {}) }
    }
    return windowed(ctx, query, o, kw, { since: null, len: 'any', n: 0 }, 'off')
  }
  return windowed(ctx, query, o, kw, { since: null, len: 'any', n: HYBRID_WINDOW })
}

/** The hybrid window: the first HYBRID_WINDOW keyword hits fused with the vector hits, arranged, then sliced. `off`: no
 *  vector half (the state to report). */
async function windowed(ctx: SearchCtx, query: string, o: SearchPageOpts, kw: KwSource, rule: VecRule, off?: VectorState): Promise<SearchResult> {
  const db = ctx.env.DB
  const start = (o.page - 1) * o.size
  const vectorSide = async (): Promise<{ ids: string[]; state: VectorState }> => {
    if (off) return { ids: [], state: off }
    const f = await vectorFilters(db, o, rule.since)
    if (!f) return { ids: [], state: 'off' } // unknown handle: the keyword side finds nothing either
    return searchVectorIds(ctx, o.vecQuery ?? query, f, rule.n)
  }
  const [vec, top] = await Promise.all([vectorSide(), kw.top(HYBRID_WINDOW)])

  // the window: keyword hits alone, or fused with the vector hits
  let windowCards = top
  if (vec.ids.length) {
    const inTop = new Set(top.map((v) => v.video_id))
    const extra = (await q.videosByIds(db, vec.ids.filter((id) => !inTop.has(id))).catch(() => [] as q.VideoCard[])).filter(
      (v) => fitsFilters(v, rule.since, rule.len) && (!o.contentType || v.content_type === o.contentType),
    )
    const cards = new Map<string, q.VideoCard>([...top, ...extra].map((v) => [v.video_id, v]))
    windowCards = fuseHybrid(
      vec.ids.filter((id) => cards.has(id)),
      top.map((v) => v.video_id),
    ).map((id) => cards.get(id)!)
  }
  const placed = new Set(windowCards.map((v) => v.video_id))
  const ordered = o.arrange ? await o.arrange(windowCards) : windowCards
  const videos = ordered.slice(start, start + o.size)
  if (videos.length < o.size && top.length === HYBRID_WINDOW) {
    // past the window: the remaining keyword hits in keyword order, minus the vector hits already placed above
    const t = Math.max(0, start - ordered.length)
    const need = o.size - videos.length
    const ids = await kw.after(HYBRID_WINDOW, t + need + (placed.size - top.length))
    videos.push(...(await q.videosByIds(db, ids.filter((id) => !placed.has(id)).slice(t, t + need)).catch(() => [] as q.VideoCard[])))
  }
  return { videos, vector: vec.state, keywordHits: top.length }
}

/** The query's matches among the recent walk's videos inside the filters (ranked: keyword rank order; otherwise in no
 *  particular order). One D1 query over the query's doclist (db.ftsAmongStmt). */
async function walkMatches(db: D1Database, query: string, walk: Walk, f: Parameters<typeof walkPick>[1], ranked: boolean) {
  const rows = walkPick(walk, f)
  const stmt = q.ftsAmongStmt(db, query, rows.map((r) => r.rid), ranked)
  if (!stmt) return []
  const by = new Map(rows.map((r) => [r.rid, r]))
  const res = (await stmt.all<{ rid: string | number }>()).results ?? []
  return res.map((x) => by.get(String(x.rid))).filter((r): r is NonNullable<typeof r> => !!r)
}

/** The walk carries no taxonomy: with one of these filters the capped keyword search answers instead. */
const walkFits = (o: SearchFilterOpts) => !o.school && !o.tradition && !o.origLang && !o.contentType

/**
 * /search with ?sort=new, ?date= or ?len= (search/logic.ts SearchMode). Never YouTube view or like counts.
 *   relevance + this week / this month   the walk's videos in the window that match, in keyword rank order (exact: the
 *                                        walk holds every video of its span), fused with vector hits from the same
 *                                        window and arranged as usual
 *   relevance + this year and/or length  the keyword search with the filters in SQL over its SEARCH_FILTER_CAP best
 *                                        matches, fused and arranged as usual; `partial` when that cap may have hidden
 *                                        matches and page 1 is not full
 *   newest (any filters)                 newestVideos
 * The walk missing (KV and D1 both failed), not reaching back to the window, or a taxonomy filter: the capped keyword
 * search instead.
 */
async function searchByMode(ctx: SearchCtx, query: string, o: SearchPageOpts & { mode: SearchMode; walk?: () => Promise<Walk | null> }): Promise<SearchResult> {
  const db = ctx.env.DB
  const m = o.mode
  const since = sinceIso(m.date)
  // the channel filter by id (the walk); an unknown handle finds nothing, as the keyword side
  let channelId: string | undefined
  if (o.handle) {
    const ch = await q.channelByHandle(db, o.handle).catch(() => null)
    if (!ch) return { videos: [], vector: 'off', hasNext: false }
    channelId = ch.channel_id
  }
  if (m.sort === 'new') return newestVideos(ctx, query, o, since, channelId)
  let kw: KwSource | null = null
  if (since && m.date !== 'year' && o.walk && walkFits(o)) {
    const walk = await o.walk()
    if (walk && walkCovers(walk, since)) {
      const ranked = (await walkMatches(db, query, walk, { since, len: m.len, channelId }, true).catch((err) => {
        console.error('search walk fts', String(err).slice(0, 200))
        return null
      }))?.map((r) => r.video_id)
      if (ranked)
        kw = {
          top: (n) => q.videosByIds(db, ranked.slice(0, Math.min(n, 100))).catch(() => [] as q.VideoCard[]),
          after: async (offset, limit) => ranked.slice(offset, offset + limit),
        }
    }
  }
  const capped = !kw
  if (!kw) {
    const opts = { ...kwOpts(o), since: since ?? undefined, len: lenRange(m.len) }
    kw = {
      top: (n) =>
        q.searchVideos(db, query, { ...opts, limit: n, offset: 0 }).catch((err) => {
          console.error('fts error', String(err))
          return [] as q.VideoCard[]
        }),
      after: (offset, limit) => q.searchVideoIds(db, query, { ...opts, limit, offset }).catch(() => [] as string[]),
    }
  }
  const off = vectorSearchOn(ctx.env, ctx.hostname) && normQuery(o.vecQuery ?? query) ? undefined : 'off'
  const r = await windowed(ctx, query, o, kw, { since, len: m.len, n: m.len === 'any' ? HYBRID_WINDOW : VECTOR_TOPK_MAX }, off)
  const partial = capped && o.page === 1 && r.videos.length < o.size && (await q.matchesMoreThan(db, query, q.SEARCH_FILTER_CAP).catch(() => false))
  return partial ? { ...r, partial } : r
}

/**
 * "Newest": candidates newest first, then one page of cards by primary key.
 *   recent   the walk's videos inside the filters that match the query (exact for the walk's span)
 *   vector   the nearest neighbours inside the filters (upload day in Vectorize, length and type on the cards)
 *   older    when the walk does not hold the whole date window and the page needs more: the query's SEARCH_POOL_MAX
 *            best keyword matches inside the filters, older than the walk (exact for queries with fewer matches)
 * Stable across pages: the older part only ever follows everything the walk holds.
 */
async function newestVideos(ctx: SearchCtx, query: string, o: SearchPageOpts & { mode: SearchMode; walk?: () => Promise<Walk | null> }, since: string | null, channelId?: string): Promise<SearchResult> {
  const db = ctx.env.DB
  const m = o.mode
  const start = (o.page - 1) * o.size
  const need = start + o.size + 1 // one more than the page: is there a next one?
  const useWalk = !!o.walk && walkFits(o)
  const vecF = await vectorFilters(db, o, since)
  const [vec, walk] = await Promise.all([
    vecF && vectorSearchOn(ctx.env, ctx.hostname) ? searchVectorIds(ctx, o.vecQuery ?? query, vecF, m.len === 'any' ? HYBRID_WINDOW : VECTOR_TOPK_MAX) : Promise.resolve({ ids: [] as string[], state: 'off' as VectorState }),
    useWalk ? o.walk!() : Promise.resolve(null),
  ])
  const [recent, vecCards] = await Promise.all([
    walk
      ? walkMatches(db, query, walk, { since, len: m.len, channelId }, false).catch((err) => {
          console.error('search walk fts', String(err).slice(0, 200))
          return null
        })
      : Promise.resolve(null),
    vec.ids.length
      ? q
          .videosByIds(db, vec.ids)
          .then((cs) => cs.filter((v) => fitsFilters(v, since, m.len) && (!o.contentType || v.content_type === o.contentType)))
          .catch(() => [] as q.VideoCard[])
      : Promise.resolve([] as q.VideoCard[]),
  ])
  let list = mergeNewest<{ video_id: string; published_at: string | null }>(recent ?? [], vecCards)
  // the walk (when it was read) is exact back to its `from`; the pool fills in what is older
  const from = recent && walk ? walk.from : ''
  if (!(recent && walk && walkCovers(walk, since))) {
    const newer = from ? list.filter((x) => (x.published_at ?? '') >= from).length : 0
    if (newer < need) {
      const pool = await q.searchPool(db, query, { ...kwOpts(o), since: since ?? undefined, len: lenRange(m.len) }).catch((err) => {
        console.error('search pool', String(err).slice(0, 200))
        return []
      })
      list = mergeNewest(list, from ? pool.filter((x) => (x.published_at ?? '') < from) : pool)
    }
  }
  const pageIds = list.slice(start, start + o.size).map((x) => x.video_id)
  const cards = new Map(vecCards.map((v) => [v.video_id, v]))
  const missing = pageIds.filter((id) => !cards.has(id))
  if (missing.length) for (const c of await q.videosByIds(db, missing).catch(() => [] as q.VideoCard[])) cards.set(c.video_id, c)
  return { videos: pageIds.map((id) => cards.get(id)).filter((v): v is q.VideoCard => !!v), vector: vec.state, hasNext: list.length > start + o.size }
}

/** The keyword hits of a query's result window (ids only, keyword order): what a /search page shows as cards. The
 *  late vector results (GET /api/search/semantic) leave these out. */
export const keywordWindowIds = (db: D1Database, query: string, o: SearchFilterOpts) =>
  q.searchVideoIds(db, query, { ...kwOpts(o), limit: HYBRID_WINDOW, offset: 0 })
