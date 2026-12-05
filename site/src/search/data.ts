// Server data for the composed /search page. Every read is bounded and index-driven (statements and their query plans:
// src/lib/db.ts, "search page"); the pure ordering and picking is in ./logic.ts.
import * as q from '../lib/db'
import { isolateCache } from '../lib/isolate-cache'
import { swr, type SwrCtx } from '../lib/kv-swr'
import { packWalk, pickQueryEntity, rankTopics, unpackWalk, type Walk } from './logic'

// ---------------------------------------------------------------- the recent walk (search: date filters, "Newest")

/** The newest videos with their FTS rowids (search/logic.ts Walk): the same for every query, so read once per 10 minutes
 *  for everyone (KV, refreshed behind a response, at most one refresh a minute) and kept 5 minutes per isolate (settled
 *  values only). About 8,000 rows / 450 KB in 2026-11. */
export const WALK_KEY = 'sr:walk:v1'
const walkMemo = isolateCache<Walk>(5 * 60_000)

async function loadWalk(db: D1Database, now = Date.now()): Promise<Walk> {
  const floor = new Date(now - q.WALK_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const rows = (await q.recentWalkStmt(db, floor).all<{ video_id: string; channel_id: string; rid: string; published_at: string; duration_sec: number | null }>()).results ?? []
  // a full LIMIT may have cut the oldest upload time in two: the walk holds everything after it
  const from = rows.length >= q.WALK_MAX ? (rows[rows.length - 1]?.published_at ?? floor) : floor
  return { at: now, from, rows: rows.map((r) => ({ ...r, rid: String(r.rid) })) }
}

/** The recent walk, or null when it cannot be read (the caller searches without it). `scope` = the request. */
export function recentWalk(db: D1Database, cache: SwrCtx, scope: object): Promise<Walk | null> {
  return walkMemo
    .get(scope, async () => {
      const packed = await swr(cache, WALK_KEY, { freshS: 600, keepS: 86_400, spacing: { name: 'walk', everyS: 60 } }, async () => packWalk(await loadWalk(db)))
      const w = unpackWalk(packed)
      if (!w) throw new Error('walk: bad value')
      return w
    })
    .catch((err) => {
      console.error('search walk', String(err).slice(0, 200))
      return null
    })
}

// ---------------------------------------------------------------- the entity the query names, related names

export type RelatedEntity = q.Entity & { n: number }

/** The library entity the whole query names (any of its names, in any language), picked from the page's own entity
 *  matches (db.searchEntities, already read): no extra query. */
export const resolveQueryEntity = (query: string, matches: q.Entity[]): q.Entity | null => pickQueryEntity(query, matches)

/** What the search page says about the entity a query names: how its videos spread across traditions (the exporter's
 *  counts, one index read). */
export async function entityAbout(db: D1Database, e: q.Entity): Promise<{ traditions: { tradition: string; count: number }[] }> {
  return { traditions: await q.entityTraditions(db, e.type, e.slug).catch(() => []) }
}

/** Names most common among the top results (≤ 24 ids), minus `skip`. */
export async function searchTopics(db: D1Database, ids: string[], skip: Set<string>, max = 10): Promise<RelatedEntity[]> {
  if (!ids.length) return []
  const rows = (await q.topicsOfVideosStmt(db, ids).all<RelatedEntity>()).results ?? []
  return rankTopics(rows, { skip, max })
}
