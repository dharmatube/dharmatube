// Retrieval, keyword side: heuristic keywords -> FTS5 (title/description/summaries) with filters, and
// hydration of ids into rows. The agent (agent.ts) merges this with the vector side (vector.ts) by RRF.
import { FTS_WEIGHTS, SEARCH_SCORE_MAX, SEARCH_WINDOW, ftsQuery, ftsSample, ftsWindowSql, liveStatusSql } from '../lib/db'
import { thumb } from '../lib/format'
import { numToIso } from './embed-text'
import { queryVariants } from './glossary'
import { extractKeywords } from './text'
import { askKeywords } from './ask-terms'

/** OR of the keywords (each quoted; CJK split per char like the exporter), ranked by bm25 with title weighted up. */
export function askMatch(keywords: string[]): string | null {
  const parts = keywords.map((k) => ftsQuery(k)).filter((x): x is string => !!x)
  return parts.length ? parts.join(' OR ') : null
}

/** Card-sized thumbnail, same helper as the site's cards, so fixture videos get their local placeholder. */
export const thumbUrl = (r: { video_id: string }) => thumb(r.video_id)

// ---------------------------------------------------------------- agent retrieval (FTS side + hydration)
// The vector side lives in vector.ts; both return ranked video ids, hydrate() turns ids into rows.

/** Everything the agent shows the model or the viewer about one video. */
export type VideoRow = {
  video_id: string
  title: string | null
  title_zh: string | null
  title_en: string | null
  orig_lang: string | null
  published_at: string | null
  duration_sec: number | null
  school: string | null
  content: string | null
  band_rank: number | null
  tradition: string | null
  content_type: string | null
  essence: number | null
  level: number | null
  restricted: number | null // 1: needs empowerment or transmission
  evergreen: number | null
  quality: number | null
  sub_langs: string | null
  ai_langs?: string | null // what the site stored itself (migration 0011, lib/reader-first.ts aiLangs)
  summary_en: string | null
  summary_zh: string | null
  description: string | null
  live_status: string | null // live | upcoming | archive | none (migration 0002)
  scheduled_start: string | null
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
  /** the series this talk is a part of (lib/db series), when the pipeline found one */
  series_id?: string | null
  series_part?: number | null
}

/** Rows for ids (any number: one JSON parameter, so D1's 100-parameter limit does not apply). */
export async function hydrate(db: D1Database, ids: string[]): Promise<Map<string, VideoRow>> {
  const uniq = [...new Set(ids)].slice(0, 500)
  if (!uniq.length) return new Map()
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, v.title_zh, v.title_en, v.orig_lang, v.published_at, v.duration_sec, v.school, v.content, v.band_rank, v.tradition,
        v.content_type, v.essence, v.level, v.restricted, v.evergreen, v.quality, v.sub_langs, v.ai_langs,
        v.summary_en, v.summary_zh, substr(v.description, 1, 800) AS description,
        ${liveStatusSql('v.')} AS live_status, v.scheduled_start, v.channel_id, c.name AS channel_name, c.handle AS channel_handle,
        v.series_id, v.series_part
      FROM json_each(?1) j JOIN videos v ON v.video_id = j.value JOIN channels c ON c.channel_id = v.channel_id`,
    )
    .bind(JSON.stringify(uniq))
    .all<VideoRow>()
  return new Map((res.results ?? []).map((r) => [r.video_id, r]))
}

/** A series shown as one card (tools.ts collapseSeries). */
export type SeriesCard = { id: string; title: string; n: number }
/** Series the agent shows as one card: from 2 parts up to this many (a daily show of 2,000 parts is no course, and
 *  checking it for restricted parts would read every one). */
export const SERIES_CARD_MAX = 400

/** The series of these ids that can be one card: 2..SERIES_CARD_MAX parts and no part restricted (the agent never
 *  points to restricted practice, and the series page lists every part). One statement: the series by primary key, each
 *  one's restricted check an indexed EXISTS (idx_videos_series) bounded by its size. Never fails the caller. */
export async function seriesCards(db: D1Database, seriesIds: string[]): Promise<Map<string, SeriesCard>> {
  const ids = [...new Set(seriesIds.filter(Boolean))].slice(0, 40)
  const out = new Map<string, SeriesCard>()
  if (!ids.length) return out
  try {
    const r = await db
      .prepare(
        `SELECT s.series_id, s.title, s.n_videos FROM series s WHERE s.series_id IN (SELECT value FROM json_each(?1))
          AND s.n_videos BETWEEN 2 AND ${SERIES_CARD_MAX}
          AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.series_id = s.series_id AND v.restricted = 1)`,
      )
      .bind(JSON.stringify(ids))
      .all<{ series_id: string; title: string; n_videos: number }>()
    for (const x of r.results ?? []) if (x.series_id && x.title && x.n_videos >= 2) out.set(x.series_id, { id: x.series_id, title: x.title, n: x.n_videos })
  } catch (err) {
    console.error('series cards', String(err).slice(0, 160))
  }
  return out
}

export type Filters = {
  schools?: string[]
  contents?: string[]
  channelId?: string
  /** YYYYMMDD */
  since?: number
  tradition?: string
  /** spoken language, primary subtag as stored in videos.orig_lang */
  origLang?: string
  /** SQL only; the vector side leaves these to passesFilters() on the hydrated rows */
  maxLevel?: number
  noRestricted?: boolean
}

/** The filters Vectorize metadata cannot express, for rows that came from the vector side. Unknown level passes. */
export function passesFilters(r: Pick<VideoRow, 'level' | 'restricted'>, f: Pick<Filters, 'maxLevel' | 'noRestricted'>): boolean {
  if (f.noRestricted && r.restricted) return false
  if (f.maxLevel != null && r.level != null && r.level > f.maxLevel) return false
  return true
}

/** own: with AskOpts.own, the same search's best in that spoken language (the viewer's), best first.
 *  scores / floor: the meaning search's cosine for the ids it found (exact scale, vec-score.ts) and the relevance floor
 *  on that scale (embed-model.ts), for the relevance check (ask-terms.ts isRelevant); absent on the keyword index. */
export type SearchOut = { ids: string[]; note?: 'filters_only'; own?: string[]; scores?: Record<string, number>; floor?: number }

/** "See all N" under an answer: how many videos the keyword index matches for a search, counted from the doclist (no
 *  bm25, no join) up to `cap`; null when the words make no query or the read fails. */
export const LIBRARY_COUNT_CAP = 5000
export async function libraryCount(db: D1Database, query: string, cap = LIBRARY_COUNT_CAP): Promise<number | null> {
  const match = ftsQuery(query)
  if (!match) return null
  try {
    const r = await db.prepare(`SELECT count(*) AS n FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?1 LIMIT ?2)`).bind(match, cap).first<{ n: number }>()
    return r ? Number(r.n) || 0 : null
  } catch (err) {
    console.error('library count', String(err).slice(0, 160))
    return null
  }
}

/** How the agent asks (tools.ts).
 *   own      also return the best matches spoken in this language (SearchOut.own; audit 11-29 fix 1). The same bm25
 *            window gives both lists in one statement (a window function per language); only when the window holds
 *            fewer than `limit` in that language does a second, bounded statement look at every scored match for them.
 *   bounded  the bm25 windows only, never the channel-driven pass over every match. Every statement scores at most
 *            lib/db SEARCH_SCORE_MAX matches either way (12-08); unbounded, only a channel filter adds a pass over the
 *            matches among that channel's videos (not for a phrase lib/db ftsSample reads a share of).
 *   wide     start at the wide window (the second look for the own language).
 *   lang     the asker's language: the keywords are ask-terms.ts askKeywords (each glossary term in its own, Chinese and
 *            English spellings, long CJK runs cut into words) instead of every language's spelling (fix 4). */
export type AskOpts = { bounded?: boolean; own?: string; wide?: boolean; lang?: string }

/**
 * Keyword side: 2–5 keywords from the query plus the same terms in other languages (glossary), FTS5 OR query ranked by bm25
 * (title ×6) and rank_score, with school / content / channel / since / tradition / language / level filters in SQL. If the keywords match
 * nothing but filters were given, the best videos under the filters are returned instead (note: "filters_only").
 */
export async function ftsSearch(db: D1Database, query: string, f: Filters, limit: number, o: AskOpts = {}): Promise<SearchOut> {
  const match = askMatch(o.lang ? askKeywords(query, o.lang) : [...new Set([...extractKeywords(query, 5), ...queryVariants(query)])])
  const filters: string[] = []
  const binds: unknown[] = []
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  if (f.schools?.length) filters.push(`v.school IN (${f.schools.map(bind).join(', ')})`)
  if (f.contents?.length) filters.push(`v.content IN (${f.contents.map(bind).join(', ')})`)
  const channel = f.channelId ? bind(f.channelId) : null
  if (channel) filters.push(`v.channel_id = ${channel}`)
  if (f.since) filters.push(`v.published_at >= ${bind(numToIso(f.since))}`)
  if (f.tradition) filters.push(`v.tradition = ${bind(f.tradition)}`)
  if (f.origLang) filters.push(`v.orig_lang = ${bind(f.origLang)}`)
  if (f.maxLevel != null) filters.push(`(v.level IS NULL OR v.level <= ${bind(f.maxLevel)})`)
  if (f.noRestricted) filters.push('v.restricted = 0')
  const nFilterBinds = binds.length
  const best = async () => {
    const lim = `?${nFilterBinds + 1}`
    const r = await db
      .prepare(`SELECT v.video_id FROM videos v WHERE ${filters.join(' AND ')} ORDER BY v.rank_score DESC, v.published_at DESC LIMIT ${lim}`)
      .bind(...binds.slice(0, nFilterBinds), limit)
      .all<{ video_id: string }>()
    return (r.results ?? []).map((x) => x.video_id)
  }
  if (!match) return filters.length ? { ids: await best(), note: 'filters_only' } : { ids: [] }
  const m = bind(match)
  const lim = bind(limit)
  // a phrase of Thai, Lao, Burmese or Khmer letters: a share of the index, ranked without bm25 (lib/db ftsSample)
  const sample = ftsSample(match)
  // Same shape as searchVideos (lib/db.ts): rank the best text matches by bm25 alone (among at most SEARCH_SCORE_MAX of
  // them, lib/db ftsWindowSql), then join videos (on the contentless FTS rowid, migration 0008) for the filters and
  // rank_score; widen only when filters leave the list short. CROSS JOIN keeps the matches as the outer loop (see
  // searchVideos). The pass over every match (window null) is only for a channel, driven by the channel's own videos
  // (17,208 at most), as lib/db searchDriver: never every match of a common word joined to videos.
  const run = async (window: number | null) => {
    const sql = window
      ? `SELECT v.video_id FROM (${ftsWindowSql(m, Math.max(window, limit), sample)}) h CROSS JOIN videos v ON v.fts_rowid = h.r
        ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY h.b - v.rank_score / 100.0 LIMIT ${lim}`
      : `SELECT v.video_id FROM video_fts CROSS JOIN videos v ON v.fts_rowid = video_fts.rowid
        WHERE video_fts MATCH ${m} AND +video_fts.rowid IN (SELECT fts_rowid FROM videos WHERE channel_id = ${channel})${filters.length ? ' AND ' + filters.join(' AND ') : ''}
        ORDER BY bm25(video_fts, ${FTS_WEIGHTS}) - v.rank_score / 100.0 LIMIT ${lim}`
    const r = await db.prepare(sql).bind(...binds).all<{ video_id: string }>()
    return (r.results ?? []).map((x) => x.video_id)
  }
  /** The first window, both lists at once: the best `limit` in the own language and the best `limit` of the others,
   *  by the same score; everything's best `limit` is among them. */
  const runBoth = async (own: string) => {
    const ob = `?${binds.length + 1}`
    const sql = `SELECT video_id, own FROM (SELECT v.video_id, (v.orig_lang = ${ob}) AS own, h.b - v.rank_score / 100.0 AS s,
        ROW_NUMBER() OVER (PARTITION BY v.orig_lang = ${ob} ORDER BY h.b - v.rank_score / 100.0) AS rn
      FROM (${ftsWindowSql(m, Math.max(SEARCH_WINDOW, limit), sample)}) h CROSS JOIN videos v ON v.fts_rowid = h.r
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}) WHERE rn <= ${lim} ORDER BY s`
    const r = await db.prepare(sql).bind(...binds, own).all<{ video_id: string; own: number }>()
    const rows = r.results ?? []
    return { ids: rows.slice(0, limit).map((x) => x.video_id), own: rows.filter((x) => x.own).map((x) => x.video_id) }
  }
  let ids: string[]
  let own: string[] | undefined
  if (o.own && !o.wide) {
    const both = await runBoth(o.own)
    ids = both.ids
    own = both.own
  } else ids = await run(o.wide ? SEARCH_SCORE_MAX : SEARCH_WINDOW)
  if (filters.length && ids.length < limit && !o.wide) {
    ids = await run(SEARCH_SCORE_MAX)
    if (ids.length < limit && !o.bounded && channel && sample === 1) ids = await run(null)
  }
  // too few in their language within the first window: every scored match, for them alone, never the full join
  if (o.own && own && own.length < limit) {
    const more = await ftsSearch(db, query, { ...f, origLang: o.own }, limit, { bounded: true, wide: true, lang: o.lang }).catch(() => ({ ids: [] as string[] }))
    own = [...new Set([...own, ...more.ids])].slice(0, limit)
  }
  if (!ids.length && filters.length) return { ids: await best(), note: 'filters_only', ...(own?.length ? { own } : {}) }
  return { ids, ...(own ? { own } : {}) }
}

