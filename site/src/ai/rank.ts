// Ranking helpers for retrieval: reciprocal-rank fusion, mean vectors, per-channel diversity, essence priors, learning order.
// Nothing here looks at views or subscribers: what ranks is what the labels say about the talk.
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

/** Reciprocal-rank fusion of ranked id lists (best first): score = Σ w / (k + rank). */
export function rrf(lists: string[][], k = 60, weights?: number[]): Map<string, number> {
  const score = new Map<string, number>()
  lists.forEach((list, li) => {
    const w = weights?.[li] ?? 1
    const seen = new Set<string>()
    list.forEach((id, rank) => {
      if (seen.has(id)) return
      seen.add(id)
      score.set(id, (score.get(id) ?? 0) + w / (k + rank + 1))
    })
  })
  return score
}

/** Ids by descending score (ties keep first-seen order). */
export const byScore = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)

/** Hybrid retrieval merge (agent search_videos and the /search page): RRF k = 60, vector list weight 1, keyword list
 *  weight ftsWeight (0.8; the agent uses 0.3 when its keywords matched nothing and only filters were applied). */
export const fuseHybrid = (vec: string[], fts: string[], ftsWeight = 0.8) => byScore(rrf([vec, fts], 60, [1, ftsWeight]))

/** L2-normalized mean of vectors (for "more like these"); [] for no input. */
export function meanVector(vs: ArrayLike<number>[]): number[] {
  const valid = vs.filter((v) => v && v.length)
  if (!valid.length) return []
  const n = valid[0].length
  const out = new Array<number>(n).fill(0)
  for (const v of valid) {
    if (v.length !== n) continue
    let norm = 0
    for (let i = 0; i < n; i++) norm += v[i] * v[i]
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < n; i++) out[i] += v[i] / norm
  }
  let norm = 0
  for (let i = 0; i < n; i++) norm += out[i] * out[i]
  norm = Math.sqrt(norm) || 1
  return out.map((x) => x / norm)
}

/**
 * Keep order, but at most `perKey` items per key (e.g. channel) in the first pass; if that leaves fewer
 * than `limit`, the held-back items fill the remaining slots in their original order.
 */
export function diversify<T>(items: T[], key: (x: T) => string, perKey: number, limit: number): T[] {
  const count = new Map<string, number>()
  const out: T[] = []
  const held: T[] = []
  for (const it of items) {
    const k = key(it)
    const n = count.get(k) ?? 0
    if (n < perKey) {
      out.push(it)
      count.set(k, n + 1)
    } else held.push(it)
    if (out.length >= limit) return out
  }
  for (const it of held) {
    if (out.length >= limit) break
    out.push(it)
  }
  return out
}

/** a1 b1 a2 b2 … without duplicates. */
export function interleave(a: string[], b: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const id of [a[i], b[i]]) {
      if (id && !seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

export type RankSignals = {
  essence?: number | null
  evergreen?: number | null
  quality?: number | null
  band_rank?: number | null
  channel_id?: string
}

/**
 * How much a video's labels lift it, on the RRF scale (rank 1 ≈ 0.0164, rank 24 ≈ 0.0118). Essence decides: a 3 outranks a 0 from
 * about 25 places down, a step of 1 moves a video about five places. Unlabeled videos get nothing and stay findable by relevance.
 */
export function essencePrior(r: RankSignals): number {
  return 0.008 * ((r.essence ?? 0) / 3) + 0.002 * ((r.evergreen ?? 0) / 3) + 0.0015 * ((r.quality ?? 0) / 3) + (r.band_rank === 0 ? 0.001 : 0)
}

/** Relevance order + essence, plus a small lift for channels the viewer likes (weights by channel id). */
export function rerankByEssence<T extends RankSignals>(ids: string[], rows: Map<string, T>, liked?: Map<string, number>): T[] {
  const maxW = Math.max(1, ...(liked?.values() ?? []))
  return ids
    .map((id) => rows.get(id))
    .filter((r): r is T => !!r)
    .map((r, i) => {
      const w = r.channel_id ? liked?.get(r.channel_id) : undefined
      return { r, s: 1 / (61 + i) + essencePrior(r) + (w ? 0.004 * Math.min(1, w / maxW) : 0) }
    })
    .sort((a, b) => b.s - a.s)
    .map((x) => x.r)
}

/** Of every four places, three for the viewer's own language (`own`: a search filtered to the language they speak)
 *  and one for the rest (`all`: the same search unfiltered), so a list holds about 75% talks the viewer can follow when
 *  the library has them (audit 11-29: 45% did). Either list fills the other's places once it runs out; duplicates once.
 *  Lists best first; the result is best-first within each. */
export function ownFirst<T>(own: T[], all: T[], id: (x: T) => string, share = 0.75): T[] {
  const out: T[] = []
  const seen = new Set<string>()
  let i = 0
  let j = 0
  let mine = 0
  const next = (list: T[], at: number) => {
    while (at < list.length && seen.has(id(list[at]))) at++
    return at
  }
  while (true) {
    i = next(own, i)
    j = next(all, j)
    if (i >= own.length && j >= all.length) return out
    // own's turn while its part of what is placed is under `share`
    const ownTurn = i < own.length && (j >= all.length || mine < share * (out.length + 1))
    const x = ownTurn ? own[i++] : all[j++]
    if (ownTurn) mine++
    seen.add(id(x))
    out.push(x)
  }
}

/** Learning order: level 0 first. Unknown level sits with the foundations, after the true beginners. */
export const pathStage = (level: number | null | undefined) => (level == null ? 1 : level)

/** How far a learning path goes: level 3 needs transmission or a teacher's guidance. */
export const PATH_MAX_LEVEL = 2
