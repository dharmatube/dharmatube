// Exact cosine scores for every Vectorize read (search page, /api/search/semantic, the agent, admin debug). Vectorize's
// default query scores and ranks with compressed vectors (product quantization): the scores it returns are approximate
// (on a 256-dim index 0.02-0.07 under the true cosine, and the order of close matches changes). With returnValues it
// refines its candidates with the original vectors and the scores are exact (equal to our own cosine of the returned
// values, to 1e-5).
// Limits (developers.cloudflare.com/vectorize/platform/limits/): topK ≤ 100 without values and metadata, ≤ 50 with
// returnValues (51 = error); getByIds ≤ 20 ids per call. Cloudflare counts queried dimensions per query (256 here), the
// same with or without values; getByIds is not listed as counted.
//   n ≤ 50   one approximate query (topK n: the fallback) and one exact query (returnValues, topK 50: the refinement
//            pool grows with topK, so the top n is better than with topK n), side by side; the exact one is used.
//   n > 50   the same, and the approximate query takes topK 100: its candidates outside the exact 50 are read back with
//            getByIds (≤ 20 per call, in parallel) and scored here (256 floats each), so the first n are exact too.
// A budget of 0 switches the exact stage off: only the approximate query is sent.
// The exact stage (query, and the tail for n > 50) has its own budget (AI_VECTOR_EXACT_MS, default 1000 ms from the
// start). Late or failed = the approximate order, its scores lifted by floor − approxFloor of the profile, so that
// every caller compares one floor (the exact one) and the approximate floor applies: never no floor. A late tail (n > 50)
// keeps the exact 50 alone. similar() (related2) stays approximate: it compares stored vectors with their own mean.
// Only a type import and erasable TypeScript, so node runs it directly (tests).
import type { EmbedProfile } from './embed-model'

/** topK with returnValues (Vectorize limit). */
export const EXACT_TOPK = 50
/** topK without values or metadata (Vectorize limit). */
export const APPROX_TOPK_MAX = 100
/** ids per getByIds call (Vectorize limit). */
export const GET_BY_IDS_MAX = 20
/** The exact stage's budget when AI_VECTOR_EXACT_MS is unset. */
export const DEFAULT_EXACT_MS = 1000

export type Scored = { id: string; score: number }
/** The two Vectorize calls this needs (the binding, or a fake in tests). */
export type VecLike = Pick<Vectorize, 'query' | 'getByIds'>

export type ScoredResult = {
  /** best first, ≤ n; scores on the profile's exact scale (the approximate fallback lifted by floor − approxFloor) */
  matches: Scored[]
  /** which stage produced the order */
  stage: 'exact' | 'approx'
  /** why the exact stage was not used */
  fallback?: 'timeout' | 'error' | 'off'
  /** n > 50: the approximate candidates outside the exact 50, scored here */
  tail?: 'ok' | 'timeout' | 'error'
  /** ms from the start: when the approximate query, the exact query and the tail were back; total = when this returned */
  ms: { approx?: number; exact?: number; tail?: number; total: number }
  /** keep: true (admin debug): Vectorize's approximate list as it came (its own scores) and every exact score */
  approx?: Scored[]
  exact?: Scored[]
}

/** Cosine similarity; NaN when the lengths differ or a vector is zero. */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a || !b || a.length !== b.length || !a.length) return NaN
  let d = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : NaN
}

const byScore = (x: Scored, y: Scored) => y.score - x.score

/**
 * The n nearest vectors to `v`, scored exactly when the exact stage makes its budget (see the header). Throws only when
 * the approximate query fails too (callers already treat that as "no vector side").
 */
export async function scoredQuery(
  vec: VecLike,
  v: number[],
  o: { n: number; profile: EmbedProfile; filter?: VectorizeVectorMetadataFilter; exactMs?: number; keep?: boolean },
): Promise<ScoredResult> {
  const t0 = Date.now()
  const n = Math.max(1, Math.min(APPROX_TOPK_MAX, Math.floor(o.n) || 1))
  const tailWanted = n > EXACT_TOPK
  const base = { returnMetadata: 'none' as const, ...(o.filter ? { filter: o.filter } : {}) }
  const ms: ScoredResult['ms'] = { total: 0 }
  const approxP = vec.query(v, { ...base, topK: tailWanted ? APPROX_TOPK_MAX : n, returnValues: false }).then((r) => {
    ms.approx = Date.now() - t0
    return r.matches.map((m) => ({ id: m.id, score: m.score }))
  })
  approxP.catch(() => undefined) // awaited below only when needed
  // budget 0 = the exact stage is switched off (AI_VECTOR_EXACT_MS "0"): no exact query is sent at all
  const off = (o.exactMs ?? DEFAULT_EXACT_MS) <= 0
  const exactP = off ? Promise.reject<Scored[]>(new Error('exact stage off')) : vec.query(v, { ...base, topK: EXACT_TOPK, returnValues: true }).then((r) => {
    ms.exact = Date.now() - t0
    return r.matches.map((m) => {
      const c = m.values?.length ? cosine(v, m.values as ArrayLike<number>) : NaN
      return { id: m.id, score: Number.isFinite(c) ? c : m.score }
    })
  })
  exactP.catch(() => undefined)

  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), Math.max(0, o.exactMs ?? DEFAULT_EXACT_MS))
  })
  const out: ScoredResult = { matches: [], stage: 'exact', ms }
  try {
    let exact: Scored[] | 'late'
    try {
      exact = await Promise.race([exactP, late])
    } catch {
      exact = 'late'
      out.fallback = off ? 'off' : 'error'
    }
    if (exact !== 'late') {
      let all = exact
      if (tailWanted) {
        const have = new Set(exact.map((m) => m.id))
        const tail = (async () => {
          const ids = (await approxP).map((m) => m.id).filter((id) => !have.has(id))
          const chunks: string[][] = []
          for (let i = 0; i < ids.length; i += GET_BY_IDS_MAX) chunks.push(ids.slice(i, i + GET_BY_IDS_MAX))
          const got = (await Promise.all(chunks.map((c) => vec.getByIds(c)))).flat()
          ms.tail = Date.now() - t0
          return got.map((x) => ({ id: x.id, score: cosine(v, (x.values ?? []) as ArrayLike<number>) })).filter((m) => Number.isFinite(m.score))
        })()
        const t = await Promise.race([tail, late]).catch(() => 'error' as const)
        if (t === 'late' || t === 'error') out.tail = t === 'late' ? 'timeout' : 'error'
        else {
          out.tail = 'ok'
          all = exact.concat(t)
        }
      }
      if (o.keep) out.exact = [...all].sort(byScore)
      out.matches = [...all].sort(byScore).slice(0, n)
    } else {
      out.fallback ??= 'timeout'
      out.stage = 'approx'
      const approx = await approxP // throws when both failed
      const lift = o.profile.floor - o.profile.approxFloor
      out.matches = approx.slice(0, n).map((m) => ({ id: m.id, score: m.score + lift }))
    }
    if (o.keep) {
      out.approx = await approxP.catch(() => undefined)
      if (!out.exact) out.exact = await exactP.then((e) => e.sort(byScore)).catch(() => undefined)
    }
    return out
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    ms.total = Date.now() - t0
  }
}

/** One match in the admin debug view: its exact cosine and Vectorize's approximate score (null when that list did not
 *  have it), rounded to 3 places. */
export type DebugRow = { id: string; exact: number | null; approx: number | null }

/**
 * POST /admin/search-debug's view of one scoredQuery(…, {keep: true}): the order the read used (`order`: which stage
 * produced it) and the order Vectorize's default scoring gives (`approx_order`), each match with both scores; how many
 * of the first n clear each floor (exact scores against `floor`, approximate ones against `approxFloor`); whether the
 * exact stage (and the tail, n > 50) would have made the production budget.
 */
export function debugView(r: ScoredResult, o: { n: number; floor: number; approxFloor: number; budgetMs: number }) {
  const exact = new Map((r.exact ?? []).map((m) => [m.id, m.score]))
  const approx = new Map((r.approx ?? []).map((m) => [m.id, m.score]))
  const r3 = (x: number | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000)
  const row = (id: string): DebugRow => ({ id, exact: r3(exact.get(id)), approx: r3(approx.get(id)) })
  const exactTop = (r.exact ?? []).slice(0, o.n)
  const approxTop = (r.approx ?? []).slice(0, o.n)
  const done = Math.max(r.ms.exact ?? Infinity, r.tail ? (r.ms.tail ?? Infinity) : 0)
  return {
    order: r.stage,
    ...(r.fallback ? { fallback: r.fallback } : {}),
    ...(r.tail ? { tail: r.tail } : {}),
    kept: { exact: exactTop.filter((m) => m.score >= o.floor).length, approx: approxTop.filter((m) => m.score >= o.approxFloor).length },
    budget_ms: o.budgetMs,
    exact_in_budget: done <= o.budgetMs,
    ms: { approx: r.ms.approx ?? null, exact: r.ms.exact ?? null, ...(r.tail ? { tail: r.ms.tail ?? null } : {}), total: r.ms.total },
    matches: r.matches.map((m) => row(m.id)),
    approx_order: approxTop.map((m) => row(m.id)),
  }
}
