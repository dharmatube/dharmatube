// D1 queries. Every list query has a LIMIT. Field names follow docs/BUILD-PLAN.md.
//
// Ranking: lists are ordered by videos.rank_score (essence*100 + evergreen*30 + quality*20 + band bonus, written by
// pipeline/export_d1.py), never by view count. Lists pinned to one tradition or school order by videos.rank_trad instead:
// rank_score plus the channel layer's boost (core +100, major +40, listed 0, watch -40). Layers are only compared within
// one tradition, so cross-tradition lists (content pages, search, the mixed home shelves) keep rank_score.
// ranked() adds per-channel diversity: each further video from the same
// channel loses DIVERSITY_PENALTY points per `perChannel` already shown, so one prolific channel cannot fill a list
// while a truly essential third video still beats an ordinary first one.
// Feeds leave out `restricted` videos (they need empowerment or transmission) and live/upcoming streams; entity pages,
// series, channel pages and search keep restricted videos, and the card carries the flag for the gentle notice.

import { TYPE_SCAN_CAP, VIDEO_TYPES } from './ctype'
import { type DayKey, dayKey, LANG_GROUPS, mixByTurn, normTitle, spokenGroup, spokenGroupSql, stringKey, tieKeySql } from './home-mix'
import { hasTranscript, readerFirst, understands } from './reader-first'
import { toHant } from './zh-hant'
import { foldSpoken } from './format'

export const TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan'] as const
export type Tradition = (typeof TRADITIONS)[number]
export const isTradition = (v: unknown): v is Tradition => typeof v === 'string' && (TRADITIONS as readonly string[]).includes(v)

export const ENTITY_TYPES = ['teacher', 'text', 'topic', 'practice'] as const
export type EntityType = (typeof ENTITY_TYPES)[number]
export const isEntityType = (v: unknown): v is EntityType => typeof v === 'string' && (ENTITY_TYPES as readonly string[]).includes(v)

export type VideoCard = {
  video_id: string
  title: string | null // original title
  title_zh: string | null
  title_en: string | null
  orig_lang: string | null // spoken language: "原声 缅甸语"
  sub_langs: string | null // subtitle tracks in R2 subs/, comma list, original first (lib/reader-first.ts reads them)
  ai_langs: string | null // what the site stored itself (migration 0011): "subs:th,tr:zh" (lib/reader-first.ts aiLangs)
  published_at: string | null
  duration_sec: number | null
  view_count: number | null // display only; never used to rank
  school: string | null // channel's school (NULL = general within its tradition)
  content: string | null // channel's content type
  layer: string | null // channel's layer: core | major | listed | watch
  tradition: string | null
  content_type: string | null
  essence: number | null
  level: number | null
  restricted: number // 1: show the gentle notice
  rank_score: number
  summary_zh: string | null
  summary_en: string | null
  series: string | null
  series_part: number | null
  series_id: string | null
  live_status: string | null // live | upcoming | archive | none
  scheduled_start: string | null
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
  channel_thumbnail: string | null
  channel_category: string | null
}

export type VideoFull = VideoCard & {
  description: string | null
  has_caption: number | null
  dharma_relevance: number | null
  evergreen: number | null
  quality: number | null
  channel_language: string | null
  channel_band_rank: number | null
  made_for_kids: number | null // 1 made for kids (the page collects nothing), 0 not, null not looked up (migration 0007)
}

export type Channel = {
  channel_id: string
  handle: string | null
  name: string | null
  school: string | null
  content: string | null
  layer: string | null
  category: string | null
  language: string | null
  region: string | null
  tradition: string | null
  kind: string | null
  dharma: string | null
  band: string | null
  band_rank: number
  score: number | null
  subscribers: number | null
  video_count: number | null
  site_videos: number
  api_thumbnail: string | null
  why: string | null
}

export type Entity = {
  type: string // EntityType
  slug: string
  name: string
  names: string | null // JSON {lang: name}; use entityName()
  gloss_zh: string | null
  gloss_en: string | null
  note: string | null
  tradition: string | null
  school: string | null
  years: string | null
  count: number
  n_traditions: number
}

export type Series = {
  series_id: string
  channel_id: string
  title: string
  n_videos: number
  rank_score: number
  tradition: string | null
  orig_lang: string | null
  cover_video_id: string | null
  first_published: string | null
  last_published: string | null
  total_sec: number | null
  playlist_id: string | null
  channel_name: string | null
  channel_handle: string | null
}

export type Playlist = {
  playlist_id: string
  channel_id: string
  title: string | null
  description: string | null
  item_count: number | null
  published_at: string | null
  thumbnail: string | null
}

export type VideoI18n = { video_id: string; lang: string; title: string | null; summary: string | null; model: string | null; created_at: string | null }

/** What ranked() and newest() can filter on. */
export type FeedFilter = {
  school?: string
  schools?: string[]
  content?: string
  contents?: string[]
  tradition?: string
  origLang?: string
  channelId?: string
  contentType?: string
  bandRank?: number
  minEssence?: number
  maxLevel?: number
  /** Keep restricted videos; default false (feeds never recommend them to newcomers). */
  includeRestricted?: boolean
}
export type RankedOpts = FeedFilter & {
  limit: number
  offset?: number
  /** With contentType and another filter: which index range drives the read (lib/ctype scanPlan), at most
   *  TYPE_SCAN_CAP rows of it. Without it the planner chooses, which is right only for contentType alone (/c/<type>).
   *  With a spoken language and a tradition or school (no type): 'lang' (idx_videos_lang_rank) or 'own' (the default;
   *  lib/ctype spokenScanPlan), always a bounded read of one range (scanCandSql). */
  scan?: 'own' | 'type' | 'lang'
  /** Soft diversity: every `perChannel` videos from one channel cost the next ones a penalty. Default 2. */
  perChannel?: number
  /** Hard cap per channel, for shelves. Lists that page should stay soft so every video stays reachable. */
  maxPerChannel?: number
  /** Order equal scores by the day's key instead of newest first (home shelves, see home-mix.ts). The candidate window
   *  then holds the whole top tie group, however large (a sort of it, not an index walk): shelves only, never pages. */
  tie?: DayKey
}

/** A video still marked "upcoming" whose scheduled start is more than this long ago, or that has none, is not upcoming
 *  (2,575 were marked so in the 11-26 export, 2,388 of them stale: 1,490 scheduled over a day ago, 898 with no time).
 *  It is shown as an ordinary video: in feeds, without the upcoming badge or countdown, its view recorded at once. */
export const STALE_UPCOMING_S = 86_400
/** The cut-off as SQL, in the export's form of scheduled_start ("2026-11-28T08:00:00Z", which compares as text). */
const STALE_BEFORE = `strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-${STALE_UPCOMING_S} seconds')`
/** live_status as the site reads it (`p`: the table's alias with its dot): a stale "upcoming" is "none". */
export const liveStatusSql = (p = '') =>
  `CASE WHEN ${p}live_status = 'upcoming' AND (${p}scheduled_start IS NULL OR ${p}scheduled_start < ${STALE_BEFORE}) THEN 'none' ELSE ${p}live_status END`
/** Feeds show published videos (and finished stream replays, and stale "upcoming" ones); live and upcoming streams have
 *  their own shelf and /live. A filter on the rows the list's own index brings, never an index of its own: NOT IN and
 *  the OR cannot use idx_videos_live, so the planner keeps the rank and recency indexes (EXPLAIN on the 1.6M-row local
 *  copy, 11-28: the same plans as with NOT IN alone). */
export const feedSql = (p = '') =>
  `(${p}live_status NOT IN ('live','upcoming') OR (${p}live_status = 'upcoming' AND (${p}scheduled_start IS NULL OR ${p}scheduled_start < ${STALE_BEFORE})))`

const CARD_COLS = `v.video_id, v.title, v.title_zh, v.title_en, v.orig_lang, v.sub_langs, v.ai_langs, v.published_at, v.duration_sec, v.view_count, v.school, v.content, v.layer, v.tradition,
  v.content_type, v.essence, v.level, v.restricted, v.rank_score, v.summary_zh, v.summary_en, v.series, v.series_part, v.series_id,
  ${liveStatusSql('v.')} AS live_status, v.scheduled_start,
  v.channel_id, c.name AS channel_name, c.handle AS channel_handle, c.api_thumbnail AS channel_thumbnail, c.category AS channel_category`
const CARD_FROM = `FROM videos v JOIN channels c ON c.channel_id = v.channel_id`
const ENTITY_COLS = `type, slug, name, names, gloss_zh, gloss_en, note, tradition, school, years, count, n_traditions`
const E_ENTITY_COLS = ENTITY_COLS.split(', ').map((c) => `e.${c}`).join(', ')
const FEED = feedSql()
const V_FEED = feedSql('v.')
const DIVERSITY_PENALTY = 60
const WINDOW_MIN = 1500
const WINDOW_MAX = 20000
const DAY = 86_400_000

const all = async <T>(stmt: D1PreparedStatement): Promise<T[]> => (await stmt.all<T>()).results ?? []

/**
 * The same database, telling `onFail` about every read that fails (and still failing it). For a page that answers
 * with what it has when a read fails (the /search page's side reads each fall back to "none"): it learns that its
 * answer is incomplete and must not be stored. The statements stay D1's own objects (batch() takes them), with their
 * read methods wrapped.
 */
export function watchD1(db: D1Database, onFail: (err: unknown) => void): D1Database {
  const fail = (err: unknown): never => {
    onFail(err)
    throw err
  }
  const watch = (s: D1PreparedStatement): D1PreparedStatement => {
    const o = s as unknown as Record<string, (...a: unknown[]) => unknown>
    const bind = o.bind.bind(s)
    o.bind = (...a: unknown[]) => watch(bind(...a) as D1PreparedStatement)
    for (const k of ['all', 'first', 'raw', 'run']) {
      const f = o[k]
      if (typeof f === 'function') o[k] = (...a: unknown[]) => (f.apply(s, a) as Promise<unknown>).catch(fail)
    }
    return s
  }
  return {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: (stmts: D1PreparedStatement[]) => db.batch(stmts).catch(fail),
    exec: (sql: string) => db.exec(sql).catch(fail),
    dump: () => db.dump(),
    withSession: (c?: string) => (db as D1Database & { withSession: (c?: string) => unknown }).withSession(c),
  } as unknown as D1Database
}
const isoAgo = (ms: number, now = Date.now()) => new Date(now - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** Run statements in one D1 round trip; results in order. */
export async function batchCards(db: D1Database, stmts: D1PreparedStatement[]): Promise<VideoCard[][]> {
  if (!stmts.length) return []
  const res = await db.batch<VideoCard>(stmts)
  return res.map((r) => r.results ?? [])
}

// ------------------------------------------------------------------ ranked feeds

function feedWhere(f: FeedFilter, binds: unknown[], p = ''): string {
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  const w = [feedSql(p)]
  if (!f.includeRestricted) w.push(`${p}restricted = 0`)
  if (f.school) w.push(`${p}school = ${bind(f.school)}`)
  if (f.schools?.length) w.push(`${p}school IN (${f.schools.map(bind).join(',')})`)
  if (f.content) w.push(`${p}content = ${bind(f.content)}`)
  if (f.contents?.length) w.push(`${p}content IN (${f.contents.map(bind).join(',')})`)
  if (f.tradition) w.push(`${p}tradition = ${bind(f.tradition)}`)
  if (f.origLang) w.push(`${p}orig_lang = ${bind(f.origLang)}`)
  if (f.channelId) w.push(`${p}channel_id = ${bind(f.channelId)}`)
  if (f.contentType) w.push(`${p}content_type = ${bind(f.contentType)}`)
  if (f.bandRank != null) w.push(`${p}band_rank = ${bind(f.bandRank)}`)
  if (f.minEssence != null) w.push(`${p}essence >= ${bind(f.minEssence)}`)
  if (f.maxLevel != null) w.push(`${p}level <= ${bind(f.maxLevel)}`)
  return w.join(' AND ')
}

/**
 * The candidate rows of a list filtered two ways where no index holds both: a type with a tradition, school, spoken
 * language or channel, or a spoken language with a tradition or school. Read from one index range of at most
 * TYPE_SCAN_CAP rows (lib/ctype scanPlan / spokenScanPlan say which):
 *   own   the page's own index in the list's order (tradition / school: rank_trad, spoken language / channel:
 *         rank_score). A covering read of rowids; the rows are looked up one by one and the read stops as soon as the
 *         window is full, so a common type reads little and a rare one at most the cap.
 *   type  idx_videos_type_rank (rank_score order). Same early stop when the list is in rank_score order; on a rank_trad
 *         list the type's best (up to the cap) are read and sorted by rank_trad (see scanPlan for how exact that is).
 *   lang  idx_videos_lang_rank (rank_score order), for a spoken language with a tradition or school: the language's best
 *         (up to the cap) sorted by rank_trad, as `type` is.
 * The outer ORDER BY names the subquery's own columns, so SQLite keeps its order instead of sorting (EXPLAIN shows no
 * temp b-tree on the `own` side).
 * Why the language pairs (12-08): /language/<code>?tradition=<t> walked the tradition's whole rank_trad range looking
 * for its window of a language rare in it, 307k rows and 3.1 s a read on live (7.5 s at worst), and held D1 meanwhile.
 * Bounded, a pair whose smaller side fits under the cap (149 of the 179 pairs in the local copy, 11-20) is read whole and
 * is exact; of the others, page 1 is full in 24 and short in 6 (pairs of 3 to 352 videos, e.g. Thai Mahayana: 8 of 119).
 */
function scanCandSql(o: RankedOpts, rank: 'rank_trad' | 'rank_score', binds: unknown[], window: number): string {
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  const cap = bind(TYPE_SCAN_CAP)
  // the other range, in rank_score order: the type's (a type filter), or the spoken language's (a language pair)
  const alt: [column: string, key: keyof FeedFilter] | null =
    o.contentType && o.scan === 'type' ? ['content_type', 'contentType'] : !o.contentType && o.scan === 'lang' && o.origLang ? ['orig_lang', 'origLang'] : null
  if (alt) {
    const inner = `SELECT rowid AS r, rank_score AS rs, published_at FROM videos WHERE ${alt[0]} = ${bind(o[alt[1]])}
      ORDER BY rank_score DESC, published_at DESC LIMIT ${cap}`
    const rest = feedWhere({ ...o, [alt[1]]: undefined }, binds, 'v.')
    const sameOrder = rank === 'rank_score'
    return `SELECT v.video_id, v.channel_id, ${sameOrder ? 's.rs' : 'v.rank_trad'} AS rs, ${sameOrder ? 's' : 'v'}.published_at AS published_at, NULL AS tk
      FROM (${inner}) s CROSS JOIN videos v ON v.rowid = s.r WHERE ${rest}
      ORDER BY ${sameOrder ? 's.rs DESC, s.published_at DESC' : 'v.rank_trad DESC, v.published_at DESC'} LIMIT ${bind(window)}`
  }
  // own: the driving column, matching `rank` (rank_trad lists are pinned to a school or tradition)
  const by: [keyof FeedFilter, string] | null = o.school
    ? ['school', 'school']
    : o.tradition
      ? ['tradition', 'tradition']
      : o.origLang
        ? ['origLang', 'orig_lang']
        : o.channelId
          ? ['channelId', 'channel_id']
          : null
  if (!by) throw new Error('scan: no filter to drive the read')
  const inner = `SELECT rowid AS r, ${rank} AS rs, published_at FROM videos WHERE ${by[1]} = ${bind(o[by[0]])}
    ORDER BY ${rank} DESC, published_at DESC LIMIT ${cap}`
  const rest = feedWhere({ ...o, [by[0]]: undefined }, binds, 'v.')
  return `SELECT v.video_id, v.channel_id, s.rs AS rs, s.published_at AS published_at, NULL AS tk
    FROM (${inner}) s CROSS JOIN videos v ON v.rowid = s.r WHERE ${rest}
    ORDER BY s.rs DESC, s.published_at DESC LIMIT ${bind(window)}`
}

/** Best first with per-channel diversity. For D1 batches; ranked() runs it directly. Within one tradition or school the
 *  layer boost applies (rank_trad); across traditions it does not (rank_score). */
export function rankedStmt(db: D1Database, o: RankedOpts): D1PreparedStatement {
  const rank = o.tradition || o.school || o.schools?.length ? 'rank_trad' : 'rank_score'
  const binds: unknown[] = []
  const offset = o.offset ?? 0
  const perChannel = Math.max(1, o.perChannel ?? 2)
  const window = Math.min(WINDOW_MAX, Math.max(WINDOW_MIN, (offset + o.limit) * 10))
  const cap = o.maxPerChannel ? `WHERE r.rn <= ${Math.max(1, Math.floor(o.maxPerChannel))}` : ''
  // a spoken language with a tradition or school is always a bounded read of one range (scanCandSql): no index holds both
  const langPair = !o.contentType && !!o.origLang && !!(o.tradition || o.school)
  const scanned = !o.tie && (!!(o.scan && o.contentType && (o.school || o.tradition || o.origLang || o.channelId)) || langPair)
  const where = scanned ? '' : feedWhere(o, binds)
  const n0 = binds.length
  // tie-break among equal scores: newest first, or the day's key (tk, ascending). With the key, the index no longer gives
  // the whole order, and SQLite would sort every matching row (school IN (...): 0.6-0.8M rows). So the score of the
  // window's last row is found first the indexed way (floor), and the key only orders the rows at or above it: the top
  // tie group plus whatever ranks above it, read as index ranges.
  const tk = o.tie ? tieKeySql(o.tie) : 'NULL'
  const tb = o.tie ? 'tk' : 'published_at DESC'
  const floor = o.tie
    ? `floor AS (SELECT MIN(rs) AS m FROM (SELECT ${rank} AS rs FROM videos WHERE ${where} ORDER BY ${rank} DESC, published_at DESC LIMIT ?${n0 + 1})),`
    : ''
  const candSql = scanned
    ? scanCandSql(o, rank, binds, window)
    : `SELECT video_id, channel_id, ${rank} AS rs, published_at, ${tk} AS tk FROM videos WHERE ${where}
        ${o.tie ? `AND ${rank} >= (SELECT m FROM floor)` : ''}
        ORDER BY ${rank} DESC, ${tb} LIMIT ?${n0 + 1}`
  if (!scanned) binds.push(window)
  const n = binds.length - 1 // the statement's own parameters follow the window's (as before: ?n+1 is the window)
  // The page is taken from the window first (ids and scores only), and only its rows are joined to their card columns
  // (pg, then videos and channels by primary key): joining the whole window (up to 20,000 rows) before LIMIT read every
  // candidate's full row and channel (finding B4: /tradition/mahayana?page=50 59 -> 21 ms). Same rows, same order: the
  // outer ORDER BY repeats pg's, whose last key (video_id) is unique.
  const order = `r.rs - ((r.rn - 1) / ?${n + 2}) * ${DIVERSITY_PENALTY} DESC, r.${tb}, r.video_id`
  return db
    .prepare(`WITH ${floor} cand AS (${candSql}),
      ord AS (SELECT video_id, rs, published_at, tk,
        ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY rs DESC, ${tb}) AS rn FROM cand),
      pg AS (SELECT * FROM ord r ${cap} ORDER BY ${order} LIMIT ?${n + 3} OFFSET ?${n + 4})
      SELECT ${CARD_COLS} FROM pg r CROSS JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
      ORDER BY ${order}`)
    .bind(...binds, perChannel, o.limit, offset)
}
export const ranked = (db: D1Database, o: RankedOpts) => all<VideoCard>(rankedStmt(db, o))

/** Newest first under the same filters, no diversity. */
export function newestStmt(db: D1Database, o: FeedFilter & { limit: number; offset?: number }): D1PreparedStatement {
  const binds: unknown[] = []
  const where = feedWhere(o, binds, 'v.')
  const n = binds.length
  return db
    .prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE ${where} ORDER BY v.published_at DESC LIMIT ?${n + 1} OFFSET ?${n + 2}`)
    .bind(...binds, o.limit, o.offset ?? 0)
}
export const newest = (db: D1Database, o: FeedFilter & { limit: number; offset?: number }) => all<VideoCard>(newestStmt(db, o))

/** Tradition diversity: the best of each tradition, taken in turn, so no tradition crowds out another. */
export async function essentials(db: D1Database, limit: number, maxPerChannel = 1): Promise<VideoCard[]> {
  const per = Math.ceil(limit / TRADITIONS.length) + 2
  const lists = await batchCards(db, TRADITIONS.map((t) => rankedStmt(db, { tradition: t, limit: per, maxPerChannel, perChannel: maxPerChannel })))
  const out: VideoCard[] = []
  for (let i = 0; out.length < limit && lists.some((l) => l[i]); i++) {
    for (const l of lists) if (l[i] && out.length < limit) out.push(l[i])
  }
  return out
}

export const latestFeatured = (db: D1Database, limit: number, offset = 0) => newest(db, { bandRank: 0, limit, offset })

/** Newest featured uploads, at most `perChannel` per channel (window over the newest 2000). */
export const latestFeaturedDiverseStmt = (db: D1Database, limit: number, perChannel = 2) =>
  db.prepare(`WITH recent AS (
      SELECT video_id, channel_id, published_at FROM videos WHERE band_rank = 0 AND restricted = 0 AND ${FEED} ORDER BY published_at DESC LIMIT 2000),
    ord AS (SELECT video_id, published_at, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC) AS rn FROM recent),
    pg AS (SELECT video_id, published_at FROM ord WHERE rn <= ?2 ORDER BY published_at DESC LIMIT ?1)
    SELECT ${CARD_COLS} FROM pg r CROSS JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
    ORDER BY r.published_at DESC`).bind(limit, perChannel)
export const latestFeaturedDiverse = (db: D1Database, limit: number, perChannel = 2) => all<VideoCard>(latestFeaturedDiverseStmt(db, limit, perChannel))

// ------------------------------------------------------------------ curated home sections

export type HomeSectionSpec = {
  key: string // i18n home.sec.<key>
  schools?: string[]
  contents?: string[]
  tradition?: string
  href: string // "More" link
}

/** The home shelves, in page order. Each shelf is a ranked() list, at most one video per channel. */
export const HOME_SECTIONS: HomeSectionSpec[] = [
  { key: 'theravada', tradition: 'theravada', href: '/tradition/theravada' },
  { key: 'mahayana', schools: ['chan', 'pure-land', 'chinese-doctrinal', 'humanistic'], href: '/tradition/mahayana' },
  { key: 'vajrayana', tradition: 'vajrayana', href: '/tradition/vajrayana' },
  { key: 'east_asia', schools: ['japanese-zen', 'japanese-pure-land', 'shingon-tendai', 'nichiren', 'korean', 'won', 'plum-village', 'vietnamese'], href: '/browse' },
  { key: 'secular', tradition: 'secular', href: '/tradition/secular' },
  { key: 'study', contents: ['academic', 'canon'], href: '/c/lecture' }, // the shelf is channel-level; More opens the per-video line
]

export const homeSectionStmt = (db: D1Database, s: HomeSectionSpec, limit: number, tie?: DayKey) =>
  rankedStmt(db, { schools: s.schools, contents: s.contents, tradition: s.tradition, limit, perChannel: 1, maxPerChannel: 1, tie })

// ------------------------------------------------------------------ the home page's daily part (see home-mix.ts)

/**
 * One tradition's top tie group (its highest rank_trad among feed videos, unrestricted), read once: for each spoken-
 * language group (home-mix LANG_GROUPS, '' = every other language) its first `perGroup` videos in the day's order, at
 * most one per channel within a group. Rows carry `g` (the group) and `tk` (the key); ordered by tk.
 * Reads the whole tie group (mahayana 13.7k rows at 565, 11-20), so it runs once a day (homeDaily), not per request.
 */
export const essentialsPoolStmt = (db: D1Database, tradition: string, k: DayKey, perGroup: number) =>
  db.prepare(`WITH top AS (SELECT rank_trad AS s FROM videos WHERE tradition = ?1 AND restricted = 0 AND ${FEED} ORDER BY rank_trad DESC LIMIT 1),
      t AS (SELECT video_id, channel_id, ${tieKeySql(k)} AS tk, ${spokenGroupSql('orig_lang')} AS g FROM videos
        WHERE tradition = ?1 AND rank_trad = (SELECT s FROM top) AND restricted = 0 AND ${FEED}),
      c AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY g, channel_id ORDER BY tk) AS crn FROM t),
      r AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY g ORDER BY tk) AS grn FROM c WHERE crn = 1)
    SELECT ${CARD_COLS}, r.g AS g, r.tk AS tk FROM r JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
    WHERE r.grn <= ?2 ORDER BY r.tk LIMIT 200`).bind(tradition, perGroup)

/** Course-sized series for the home shelf: a daily show (1,919 parts) or a lone talk is not what this shelf is for. */
export const HOME_SERIES_PARTS = { min: 5, max: 200 } as const
const HOME_SERIES_POOL = 4000

export type HomeDaily = {
  /** America/New_York day these were picked for */
  day: string
  /** essentials per language group (home-mix LANG_GROUPS): traditions in turn, at least half in that language */
  essentials: Record<string, VideoCard[]>
  /** candidates for each of HOME_SECTIONS, best first, one per channel (more than a shelf shows: room to drop repeats) */
  sections: VideoCard[][]
  /** the series shelf per language group */
  series: Record<string, Series[]>
}

/**
 * The parts of the home page that change once a day: equal scores in the day's order. Every UI language's essentials
 * and series come out of the same reads (one tie group per tradition, one series pool). Heavy (tens of thousands of
 * rows), so it is stored per day and computed by the first refresh of the day (index.tsx homeDailyCached).
 */
export async function homeDaily(db: D1Database, day: string, o: { shelf: number; sectionCands: number; series: number }): Promise<HomeDaily> {
  const k = dayKey(day)
  const kShelf = dayKey(day, 'shelf')
  const kSeries = dayKey(day, 'series')
  type Pool = VideoCard & { g: string; tk: number }
  const stmts = [...TRADITIONS.map((t) => essentialsPoolStmt(db, t, k, o.shelf)), ...HOME_SECTIONS.map((s) => homeSectionStmt(db, s, o.sectionCands, kShelf))]
  // one statement at a time, not one batch: about 245k rows in all (11-20), and a batch would hold D1 for all of it,
  // while single statements let visitors' queries in between
  const rows: Pool[][] = []
  for (const s of stmts) rows.push(await all<Pool>(s))
  const seriesPool = await all<Pick<Series, 'series_id' | 'channel_id' | 'title' | 'orig_lang' | 'rank_score'>>(
    db
      .prepare(`SELECT series_id, channel_id, title, orig_lang, rank_score FROM series WHERE n_videos BETWEEN ?1 AND ?2 ORDER BY rank_score DESC LIMIT ?3`)
      .bind(HOME_SERIES_PARTS.min, HOME_SERIES_PARTS.max, HOME_SERIES_POOL),
  )
  const pools = rows.slice(0, TRADITIONS.length) as Pool[][]
  const sections = rows.slice(TRADITIONS.length) as VideoCard[][]
  const card = ({ g: _g, tk: _tk, ...v }: Pool): VideoCard => v
  const essentials = Object.fromEntries(
    LANG_GROUPS.map((g) => [g, mixByTurn(pools, { n: o.shelf, own: (x) => x.g === g, id: (x) => x.video_id, channel: (x) => x.channel_id }).map(card)]),
  )
  // series: best score first, then the day's order; per language the same mix, one per channel and per title
  const sk = new Map(seriesPool.map((s) => [s.series_id, stringKey(kSeries, s.series_id)]))
  const ordered = [...seriesPool].sort((a, b) => b.rank_score - a.rank_score || sk.get(a.series_id)! - sk.get(b.series_id)!)
  const picks = Object.fromEntries(
    LANG_GROUPS.map((g) => [g, mixByTurn([ordered], { n: o.series, own: (s) => spokenGroup(s.orig_lang) === g, id: (s) => normTitle(s.title), channel: (s) => s.channel_id })]),
  )
  const ids = [...new Set(Object.values(picks).flatMap((l) => l.map((s) => s.series_id)))]
  const full = ids.length
    ? await all<Series>(db.prepare(`SELECT ${SERIES_COLS} ${SERIES_FROM} WHERE s.series_id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})`).bind(...ids))
    : []
  const byId = new Map(full.map((s) => [s.series_id, s]))
  const series = Object.fromEntries(Object.entries(picks).map(([g, l]) => [g, l.map((s) => byId.get(s.series_id)).filter((s): s is Series => !!s)]))
  return { day, essentials, sections, series }
}

// ------------------------------------------------------------------ live (index idx_videos_live)

/** Live now. A stream whose start is more than 7 days old is treated as stale (export not refreshed). */
export const liveNowStmt = (db: D1Database, limit: number, now = Date.now(), maxAgeMs = 7 * DAY) =>
  db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.live_status = 'live' AND COALESCE(v.actual_start, v.published_at) >= ?1
    ORDER BY c.score DESC, COALESCE(v.actual_start, v.published_at) DESC LIMIT ?2`).bind(isoAgo(maxAgeMs, now), limit)

/** How far ahead of its start a stream can have been created (its published_at): the longest lead among the upcoming
 *  streams in the 11-26 export was 17 months. Bounds the shelf's read of idx_videos_live (live_status, published_at):
 *  1,313 of the 2,575 rows marked upcoming instead of all of them, the same 181 on the shelf (local copy, 11-28). */
export const UPCOMING_LEAD_DAYS = 730
/** Upcoming, soonest first: a scheduled start no more than 6 h ago (the shelf's own rule, inside STALE_UPCOMING_S). No
 *  scheduled start = not upcoming (a stale one is an ordinary video: feedSql, liveStatusSql). */
export const upcomingStmt = (db: D1Database, limit: number, now = Date.now()) =>
  db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.live_status = 'upcoming' AND v.published_at >= ?3 AND v.scheduled_start >= ?1
    ORDER BY v.scheduled_start ASC LIMIT ?2`).bind(isoAgo(6 * 3_600_000, now), limit, isoAgo(UPCOMING_LEAD_DAYS * DAY, now))

/** Finished streams (UULV archive) of the last `days`, newest first, at most 2 per channel. */
export const streamArchiveStmt = (db: D1Database, days: number, limit: number, now = Date.now()) =>
  db.prepare(`WITH a AS (SELECT video_id, published_at, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC) AS rn
      FROM videos WHERE live_status = 'archive' AND published_at >= ?1 ORDER BY published_at DESC LIMIT 1000)
    SELECT ${CARD_COLS} FROM a JOIN videos v ON v.video_id = a.video_id JOIN channels c ON c.channel_id = v.channel_id
    WHERE a.rn <= 2 ORDER BY a.published_at DESC LIMIT ?2`).bind(isoAgo(days * DAY, now), limit)

// ------------------------------------------------------------------ schools, content types and channels

/** Channel order within any list: layer (core, major, listed, watch), then score. */
const LAYER_ORDER = `CASE layer WHEN 'core' THEN 0 WHEN 'major' THEN 1 WHEN 'listed' THEN 2 WHEN 'watch' THEN 3 ELSE 4 END, score DESC, subscribers DESC`

/** Channels and exported videos (channels.site_videos) per school, per content type, and per tradition for channels with
 *  no single school (综合). One GROUP BY over channels, cached 10 min. */
export type TaxStat = { channels: number; videos: number }
export type TaxStats = { school: Record<string, TaxStat>; content: Record<string, TaxStat>; general: Record<string, TaxStat>; channels: number }
/** Finished results only, like metaCache: a pending promise must not outlive the request that started it. */
let statsCache: { at: number; value: TaxStats } | null = null
export async function taxonomyStats(db: D1Database): Promise<TaxStats> {
  if (statsCache && Date.now() - statsCache.at < 600_000) return statsCache.value
  const rows = await all<{ tradition: string | null; school: string | null; content: string | null; n: number; v: number | null }>(
    db.prepare(`SELECT tradition, school, content, COUNT(*) AS n, SUM(site_videos) AS v FROM channels GROUP BY tradition, school, content LIMIT 1000`),
  )
  const out: TaxStats = { school: {}, content: {}, general: {}, channels: 0 }
  const add = (m: Record<string, TaxStat>, k: string, r: { n: number; v: number | null }) => {
    const x = (m[k] ??= { channels: 0, videos: 0 })
    x.channels += r.n
    x.videos += r.v ?? 0
  }
  for (const r of rows) {
    if (r.school) add(out.school, r.school, r)
    else add(out.general, r.tradition ?? 'pan', r)
    add(out.content, r.content ?? 'teaching', r)
    out.channels += r.n
  }
  statsCache = { at: Date.now(), value: out }
  return out
}

/** Channels of one school (best layer first: a school sits in one tradition) or one content type (across traditions,
 *  so band and score only, no layer). */
export const channelsOf = (db: D1Database, by: 'school' | 'content', value: string, limit: number, offset = 0) =>
  all<Channel>(db.prepare(`SELECT * FROM channels WHERE ${by === 'school' ? `school = ?1 ORDER BY ${LAYER_ORDER}` : 'content = ?1 ORDER BY band_rank, score DESC, subscribers DESC'}
    LIMIT ?2 OFFSET ?3`).bind(value, limit, offset))

export const channelByHandle = (db: D1Database, handle: string) => {
  const h = handle.startsWith('@') ? handle : '@' + handle
  return db.prepare(`SELECT * FROM channels WHERE handle = ?1 LIMIT 1`).bind(h).first<Channel>()
}

export const channelById = (db: D1Database, id: string) =>
  db.prepare(`SELECT * FROM channels WHERE channel_id = ?1`).bind(id).first<Channel>()

/** A channel's videos, newest first (restricted ones included, this is the channel's own page). With a content type,
 *  one index range of at most TYPE_SCAN_CAP rows drives the read (lib/ctype scanPlan): the channel's newest first (no
 *  channel has more than the cap: 17,208 at most, 11-22), or the type's range when that is smaller, sorted. */
export const channelVideos = (db: D1Database, channelId: string, limit: number, offset = 0, type?: { contentType: string; scan: 'own' | 'type' }) =>
  all<VideoCard>(
    !type
      ? db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.channel_id = ?1
    ORDER BY v.published_at DESC LIMIT ?2 OFFSET ?3`).bind(channelId, limit, offset)
      : type.scan === 'type'
        ? db.prepare(`SELECT ${CARD_COLS} FROM (SELECT rowid AS r FROM videos WHERE content_type = ?2 ORDER BY rank_score DESC, published_at DESC LIMIT ?5) s
    CROSS JOIN videos v ON v.rowid = s.r JOIN channels c ON c.channel_id = v.channel_id WHERE v.channel_id = ?1
    ORDER BY v.published_at DESC LIMIT ?3 OFFSET ?4`).bind(channelId, type.contentType, limit, offset, TYPE_SCAN_CAP)
        : db.prepare(`SELECT ${CARD_COLS} FROM (SELECT rowid AS r, published_at FROM videos WHERE channel_id = ?1 ORDER BY published_at DESC LIMIT ?5) s
    CROSS JOIN videos v ON v.rowid = s.r JOIN channels c ON c.channel_id = v.channel_id WHERE v.content_type = ?2
    ORDER BY s.published_at DESC LIMIT ?3 OFFSET ?4`).bind(channelId, type.contentType, limit, offset, TYPE_SCAN_CAP),
  )

/** A channel's best videos: for a "start here" row on the channel page. */
export const channelBest = (db: D1Database, channelId: string, limit: number) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.channel_id = ?1 AND v.restricted = 0 AND ${V_FEED}
    ORDER BY v.rank_score DESC, v.published_at DESC LIMIT ?2`).bind(channelId, limit))

export const channelsByTradition = (db: D1Database, tradition: string, limit: number, offset = 0) =>
  all<Channel>(db.prepare(`SELECT * FROM channels WHERE tradition = ?1 ORDER BY ${LAYER_ORDER} LIMIT ?2 OFFSET ?3`).bind(tradition, limit, offset))

/** zh also matches zh-Hant channels: spoken language is what people choose by. */
export const channelsByLanguage = (db: D1Database, lang: string, limit: number, offset = 0) =>
  all<Channel>(db.prepare(`SELECT * FROM channels WHERE language = ?1 OR language LIKE ?1 || '-%'
    ORDER BY band_rank, score DESC LIMIT ?2 OFFSET ?3`).bind(lang, limit, offset))

// ------------------------------------------------------------------ entities: teacher · text · topic · practice

/** Display name in the viewer's language: names[lang], then its base language, then the stored fallback. */
export function entityName(e: Pick<Entity, 'name' | 'names'>, lang: string): string {
  if (!e.names) return e.name
  try {
    const m = JSON.parse(e.names) as Record<string, string>
    return m[lang] ?? m[lang.split('-')[0]] ?? e.name
  } catch {
    return e.name
  }
}

export const entity = (db: D1Database, type: string, slug: string) =>
  db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE type = ?1 AND slug = ?2`).bind(type, slug).first<Entity>()

/** By slug alone: the type with the most videos. For old links that do not say which type. */
export const entityBySlug = (db: D1Database, slug: string) =>
  db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE slug = ?1 ORDER BY count DESC LIMIT 1`).bind(slug).first<Entity>()

export const topEntities = (db: D1Database, type: string, limit: number) =>
  all<Entity>(db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE type = ?1 ORDER BY count DESC LIMIT ?2`).bind(type, limit))

export const topEntitiesOfTypes = (db: D1Database, types: string[], limit: number) =>
  all<Entity>(db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE type IN (${types.map((_, i) => `?${i + 2}`).join(',')})
    ORDER BY count DESC LIMIT ?1`).bind(limit, ...types))

/** The largest names of one type (the home page's name shelves, lib/home-names.ts): `limit` rows of idx_entities_type,
 *  already in count order. */
export const topEntitiesStmt = (db: D1Database, type: string, limit: number) =>
  db.prepare(`SELECT type, slug, name, names, count FROM entities WHERE type = ?1 ORDER BY count DESC LIMIT ?2`).bind(type, limit)

/** A bounded sample of one name's videos for its home tile (lib/home-names.ts pickCover): its best `limit` links by
 *  rank (idx_video_entities_rank), their video rows by primary key, unrestricted and published. At most 2 × `limit`
 *  rows. */
export const nameSampleStmt = (db: D1Database, type: string, slug: string, limit: number) =>
  db.prepare(`SELECT v.video_id, v.channel_id, v.title, v.title_en, v.title_zh, v.published_at, v.duration_sec, v.content_type, v.rank_score,
      v.orig_lang, v.layer
    FROM (SELECT video_id FROM video_entities WHERE type = ?1 AND slug = ?2 ORDER BY rank_score DESC LIMIT ?3) l
    CROSS JOIN videos v ON v.video_id = l.video_id WHERE v.restricted = 0 AND ${V_FEED}`).bind(type, slug, limit)

/** Most taught across traditions: "the same text, as each tradition teaches it". */
export const crossTraditionEntities = (db: D1Database, type: string, limit: number, minTraditions = 2) =>
  all<Entity>(db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE type = ?1 AND n_traditions >= ?2
    ORDER BY n_traditions DESC, count DESC LIMIT ?3`).bind(type, minTraditions, limit))

/** Videos per tradition for one entity, in TRADITIONS order, without the query cost of grouping videos. */
export const entityTraditions = async (db: D1Database, type: string, slug: string) => {
  const rows = await all<{ tradition: string; count: number }>(
    db.prepare(`SELECT tradition, count FROM entity_traditions WHERE type = ?1 AND slug = ?2 LIMIT 16`).bind(type, slug),
  )
  return rows.sort((a, b) => traditionOrder(a.tradition) - traditionOrder(b.tradition))
}

/** Top teachers / texts / topics / practices within one tradition. */
export const entitiesOfTradition = (db: D1Database, tradition: string, type: string, limit: number) =>
  all<Entity & { tradition_count: number }>(db.prepare(`SELECT ${E_ENTITY_COLS}, et.count AS tradition_count FROM entity_traditions et
    JOIN entities e ON e.type = et.type AND e.slug = et.slug
    WHERE et.tradition = ?1 AND et.type = ?2 ORDER BY et.count DESC LIMIT ?3`).bind(tradition, type, limit))

/** One entity's videos, best first, per-channel diversity. Restricted videos stay: this page is sought out. */
export function entityVideos(
  db: D1Database,
  type: string,
  slug: string,
  o: { limit: number; offset?: number; perChannel?: number; tradition?: string; origLang?: string; contentType?: string },
): Promise<VideoCard[]> {
  const binds: unknown[] = [type, slug]
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  const extra = [
    o.tradition ? `v.tradition = ${bind(o.tradition)}` : '',
    o.origLang ? `v.orig_lang = ${bind(o.origLang)}` : '',
    o.contentType ? `v.content_type = ${bind(o.contentType)}` : '',
  ].filter(Boolean)
  // A filter (content type, spoken language, tradition) reads at most TYPE_SCAN_CAP of the entity's best videos (the 22
  // largest have 20k-195k): a rare type or language in a large entity then shows the best of them rather than every one,
  // at a bounded cost. (A spoken language or tradition walked the entity's whole range until 5,000 matched, up to every
  // link of a 192k-video topic and its video rows; ?spoken= views were the fifth largest D1 cost on live, 12-08.)
  const from = o.contentType || o.origLang || o.tradition
    ? `(SELECT video_id, rank_score FROM video_entities WHERE type = ?1 AND slug = ?2 ORDER BY rank_score DESC LIMIT ${bind(TYPE_SCAN_CAP)}) ve
          CROSS JOIN videos v ON v.video_id = ve.video_id WHERE ${V_FEED}`
    : `video_entities ve JOIN videos v ON v.video_id = ve.video_id
          WHERE ve.type = ?1 AND ve.slug = ?2 AND ${V_FEED}`
  const perChannel = bind(Math.max(1, o.perChannel ?? 3))
  const limit = bind(o.limit)
  const offset = bind(o.offset ?? 0)
  // the page first, then card columns for its rows only (as rankedStmt; finding B4)
  const order = `r.rank_score - ((r.rn - 1) / ${perChannel}) * ${DIVERSITY_PENALTY} DESC, r.published_at DESC, r.video_id`
  return all<VideoCard>(
    db
      .prepare(`WITH m AS (
          SELECT v.video_id, v.channel_id, v.rank_score, v.published_at FROM ${from}${extra.length ? ' AND ' + extra.join(' AND ') : ''}
          ORDER BY ve.rank_score DESC LIMIT 5000),
        ord AS (SELECT video_id, rank_score, published_at,
          ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY rank_score DESC, published_at DESC) AS rn FROM m),
        pg AS (SELECT * FROM ord r ORDER BY ${order} LIMIT ${limit} OFFSET ${offset})
        SELECT ${CARD_COLS} FROM pg r CROSS JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
        ORDER BY ${order}`)
      .bind(...binds),
  )
}

export type TraditionGroup = { tradition: string; total: number; videos: VideoCard[] }

/**
 * The core page: one text, topic, teacher or practice, grouped by tradition (南传 / 大乘 / 藏传 / 世俗 / 跨传承), each group
 * best first with per-channel diversity. Traditions with no videos are left out; `total` counts the whole group.
 */
export async function entityByTradition(db: D1Database, type: string, slug: string, perTradition = 12, perChannel = 2): Promise<TraditionGroup[]> {
  const rows = await all<VideoCard & { group_total: number }>(
    db
      .prepare(`WITH m AS (
          SELECT v.video_id, COALESCE(v.tradition, 'pan') AS trad, v.channel_id, v.rank_score, v.published_at
          FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
          WHERE ve.type = ?1 AND ve.slug = ?2 AND ${V_FEED} ORDER BY ve.rank_score DESC LIMIT 5000),
        c1 AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY trad, channel_id ORDER BY rank_score DESC, published_at DESC) AS crn,
          COUNT(*) OVER (PARTITION BY trad) AS group_total FROM m),
        c2 AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY trad
          ORDER BY rank_score - ((crn - 1) / ?3) * ${DIVERSITY_PENALTY} DESC, published_at DESC, video_id) AS trn FROM c1)
        SELECT ${CARD_COLS}, r.group_total, r.trad AS group_tradition FROM c2 r
        JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
        WHERE r.trn <= ?4 ORDER BY r.trad, r.trn LIMIT 200`)
      .bind(type, slug, Math.max(1, perChannel), perTradition),
  )
  const groups = new Map<string, TraditionGroup>()
  for (const row of rows as (VideoCard & { group_total: number; group_tradition: string })[]) {
    const { group_total, group_tradition, ...card } = row
    let g = groups.get(group_tradition)
    if (!g) groups.set(group_tradition, (g = { tradition: group_tradition, total: group_total, videos: [] }))
    g.videos.push(card)
  }
  return [...groups.values()].sort((a, b) => traditionOrder(a.tradition) - traditionOrder(b.tradition))
}

const traditionOrder = (t: string) => {
  const i = (TRADITIONS as readonly string[]).indexOf(t)
  return i < 0 ? TRADITIONS.length : i
}

/** Candidates read per tradition by traditionPicks: enough for the best `per` after the per-channel penalty in all but
 *  rare cases (the first candidate of a second channel is always among them, see traditionPicks). */
export const PICK_CANDIDATES = 8
/** The most rows one tradition's read of traditionPicks walks, whichever index drives it. */
export const PICK_WALK_CAP = 150
/** An entity with at most this many videos is read whole by traditionPicks (one walk for every tradition). */
export const PICK_FULL = 300

/**
 * The best `per` videos of one entity in each tradition (the watch page's "how other traditions teach this"), with
 * the per-channel penalty of entityByTradition, read per tradition instead of through a window of the entity's best
 * 5,000 videos (5,000 row lookups, 250 ms and 43.6k rows read on live per new entity, 11-26).
 *   which      entity_traditions (primary key, <= 5 rows) says which traditions have videos and how many: those are the
 *              totals shown (the window's own counts stopped at 5,000). `except` (the video's own tradition) is not read.
 *   each one   the first PICK_CANDIDATES of the entity's videos in that tradition, best first, read from the smaller of
 *              two index ranges, the entity's (idx_video_entities_rank, then the video row) or the tradition's
 *              (idx_videos_tradition_rank, then a primary-key probe of video_entities), and stopping at the candidates or
 *              `cap` rows (default PICK_WALK_CAP). Expected rows: candidates x min(entity size, tradition size) / the
 *              entity's videos in it, so a tradition rare in both (8 Theravada videos of a 4,763-video sutra) can take more
 *              than the cap: a bounded read leaves it out, a deep one (cap 5,000, the watch page's stored copy) finds it.
 *   small      an entity of at most PICK_FULL videos is read whole in one walk: the rows the old window held.
 *   order      the candidates are ranked as entityByTradition ranks its window (rank_score minus DIVERSITY_PENALTY per
 *              `perChannel` earlier videos of the same channel, then newest, then id). Exact whenever the candidates hold
 *              a video of a second channel (the best `per` can only come from the candidates then) or all of the
 *              entity's videos in that tradition. Where the old window held few or none of a tradition's videos (an
 *              entity of more than 5,000 videos), this reads that tradition's real best.
 * Measured on 400 watch pages' entities (11-27): bounded p50 656 / p95 972 / max 1,213 rows read (the window: 6,828 /
 * 10,020); deep p50 2,193 / p95 11,174. Deep against the window: no tradition lost, 42 of 400 boxes gain one, and where
 * the videos differ they have the same scores (ties in a large top group) in 373 of 397 cases, higher in 22, lower in 2.
 */
export async function traditionPicks(db: D1Database, type: string, slug: string, o: { per: number; perChannel: number; except?: string; cap?: number; candidates?: number; full?: number }): Promise<TraditionGroup[]> {
  const [counts, sizes] = await Promise.all([entityTraditions(db, type, slug), traditionStats(db)])
  const want = counts.filter((r) => r.count > 0 && r.tradition !== o.except && isTradition(r.tradition))
  if (!want.length) return []
  const size = counts.reduce((a, r) => a + r.count, 0)
  const binds: unknown[] = [type, slug, o.candidates ?? PICK_CANDIDATES, o.cap ?? PICK_WALK_CAP]
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  // an entity this small is read whole, once: the same rows the 5,000-video window held, so the same picks
  const parts = size <= (o.full ?? PICK_FULL)
    ? [`SELECT v.video_id, v.channel_id, v.rank_score, v.published_at, v.tradition AS trad
          FROM video_entities ve CROSS JOIN videos v ON v.video_id = ve.video_id
          WHERE ve.type = ?1 AND ve.slug = ?2 AND ${V_FEED} AND v.tradition IN (${want.map((r) => bind(r.tradition)).join(', ')})`]
    : want.map((r) => {
    const t = bind(r.tradition)
    // the outer ORDER BY names the walk's own columns, so SQLite keeps the walk's order and stops at the LIMIT
    return (sizes[r.tradition]?.videos ?? Infinity) < size
      ? `SELECT * FROM (SELECT v.video_id, v.channel_id, s.rs AS rank_score, s.pa AS published_at, ${t} AS trad
          FROM (SELECT rowid AS r, rank_score AS rs, published_at AS pa FROM videos WHERE tradition = ${t}
            ORDER BY rank_score DESC, published_at DESC LIMIT ?4) s CROSS JOIN videos v ON v.rowid = s.r
          WHERE ${V_FEED} AND EXISTS (SELECT 1 FROM video_entities x WHERE x.type = ?1 AND x.slug = ?2 AND x.video_id = v.video_id)
          ORDER BY s.rs DESC, s.pa DESC LIMIT ?3)`
      : `SELECT * FROM (SELECT v.video_id, v.channel_id, v.rank_score, v.published_at, ${t} AS trad
          FROM (SELECT video_id, rank_score AS rs FROM video_entities WHERE type = ?1 AND slug = ?2 ORDER BY rank_score DESC LIMIT ?4) ve
          CROSS JOIN videos v ON v.video_id = ve.video_id
          WHERE v.tradition = ${t} AND ${V_FEED} ORDER BY ve.rs DESC LIMIT ?3)`
  })
  const pc = bind(Math.max(1, o.perChannel))
  const per = bind(o.per)
  const rows = await all<VideoCard & { group_tradition: string }>(
    db
      .prepare(`WITH m AS (${parts.join('\n        UNION ALL ')}),
        c1 AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY trad, channel_id ORDER BY rank_score DESC, published_at DESC) AS crn FROM m),
        c2 AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY trad
          ORDER BY rank_score - ((crn - 1) / ${pc}) * ${DIVERSITY_PENALTY} DESC, published_at DESC, video_id) AS trn FROM c1)
        SELECT ${CARD_COLS}, r.trad AS group_tradition FROM c2 r
        CROSS JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
        WHERE r.trn <= ${per} ORDER BY r.trad, r.trn LIMIT 200`)
      .bind(...binds),
  )
  const total = new Map(counts.map((r) => [r.tradition, r.count] as const))
  const groups = new Map<string, TraditionGroup>()
  for (const { group_tradition, ...card } of rows) {
    let g = groups.get(group_tradition)
    if (!g) groups.set(group_tradition, (g = { tradition: group_tradition, total: total.get(group_tradition) ?? 0, videos: [] }))
    g.videos.push(card)
  }
  return [...groups.values()].sort((a, b) => traditionOrder(a.tradition) - traditionOrder(b.tradition))
}

/** A video's teachers, texts, topics and practices, in that order. */
export const videoEntities = (db: D1Database, id: string) =>
  all<Entity>(db.prepare(`SELECT ${E_ENTITY_COLS} FROM video_entities ve
    JOIN entities e ON e.type = ve.type AND e.slug = ve.slug WHERE ve.video_id = ?1
    ORDER BY CASE e.type WHEN 'teacher' THEN 0 WHEN 'text' THEN 1 WHEN 'topic' THEN 2 ELSE 3 END, e.count DESC LIMIT 24`).bind(id))

// ------------------------------------------------------------------ traditions and languages

export type ReachStat = { videos: number; channels: number }

/** Written by the exporter into meta, so these pages read one row instead of grouping every video. */
function statsFromMeta(raw: string | undefined): Record<string, ReachStat> {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as Record<string, ReachStat>
  } catch {
    return {}
  }
}

/** /languages: spoken languages by video count. */
export async function languageStats(db: D1Database): Promise<{ lang: string; videos: number; channels: number }[]> {
  const m = await meta(db)
  // cmn beside zh is one language to a reader (format.ts foldSpoken, finding F12)
  return foldSpoken(
    Object.entries(statsFromMeta(m.language_stats))
      .map(([lang, s]) => ({ lang, ...s }))
      .sort((a, b) => b.videos - a.videos),
  )
}

export async function traditionStats(db: D1Database): Promise<Record<string, ReachStat>> {
  return statsFromMeta((await meta(db)).tradition_stats)
}

/** List by spoken language, best first. `origLang` is the primary subtag: zh, my, th, bo … */
export const videosByLanguage = (
  db: D1Database,
  lang: string,
  o: { limit: number; offset?: number; perChannel?: number; tradition?: string; contentType?: string; scan?: RankedOpts['scan'] },
) =>
  ranked(db, { origLang: lang, ...o })

export type TraditionPage = {
  videos: VideoCard[]
  channels: Channel[]
  schools: { school: string | null; channels: number; videos: number }[]
  teachers: Entity[]
  texts: Entity[]
  topics: Entity[]
  practices: Entity[]
  series: Series[]
}

/** Everything /tradition/<slug> shows, in one D1 round trip. */
export async function traditionPage(db: D1Database, tradition: string, o: { limit: number; offset?: number; perChannel?: number; channels?: number; entities?: number }): Promise<TraditionPage> {
  const k = o.entities ?? 24
  const ent = (type: string) =>
    db.prepare(`SELECT ${E_ENTITY_COLS} FROM entity_traditions et JOIN entities e ON e.type = et.type AND e.slug = et.slug
      WHERE et.tradition = ?1 AND et.type = ?2 ORDER BY et.count DESC LIMIT ?3`).bind(tradition, type, k)
  const res = await db.batch<unknown>([
    rankedStmt(db, { tradition, limit: o.limit, offset: o.offset, perChannel: o.perChannel }),
    db.prepare(`SELECT * FROM channels WHERE tradition = ?1 ORDER BY ${LAYER_ORDER} LIMIT ?2`).bind(tradition, o.channels ?? 24),
    db.prepare(`SELECT school, COUNT(*) AS channels, SUM(site_videos) AS videos FROM channels WHERE tradition = ?1 GROUP BY school LIMIT 64`).bind(tradition),
    ent('teacher'),
    ent('text'),
    ent('topic'),
    ent('practice'),
    topSeriesStmt(db, { tradition, limit: 12 }),
  ])
  return {
    videos: (res[0].results ?? []) as VideoCard[],
    channels: (res[1].results ?? []) as Channel[],
    schools: (res[2].results ?? []) as TraditionPage['schools'],
    teachers: (res[3].results ?? []) as Entity[],
    texts: (res[4].results ?? []) as Entity[],
    topics: (res[5].results ?? []) as Entity[],
    practices: (res[6].results ?? []) as Entity[],
    series: (res[7].results ?? []) as Series[],
  }
}

// ------------------------------------------------------------------ series and playlists

const SERIES_COLS = `s.series_id, s.channel_id, s.title, s.n_videos, s.rank_score, s.tradition, s.orig_lang, s.cover_video_id,
  s.first_published, s.last_published, s.total_sec, s.playlist_id, c.name AS channel_name, c.handle AS channel_handle`
const SERIES_FROM = `FROM series s JOIN channels c ON c.channel_id = s.channel_id`

export const seriesById = (db: D1Database, id: string) =>
  db.prepare(`SELECT ${SERIES_COLS} ${SERIES_FROM} WHERE s.series_id = ?1`).bind(id).first<Series>()

/** The videos of one series in teaching order (part number, then date). */
export const seriesVideos = (db: D1Database, id: string, limit: number, offset = 0) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.series_id = ?1
    ORDER BY v.series_part IS NULL, v.series_part, v.published_at LIMIT ?2 OFFSET ?3`).bind(id, limit, offset))

export const channelSeries = (db: D1Database, channelId: string, limit: number, minVideos = 2) =>
  all<Series>(db.prepare(`SELECT ${SERIES_COLS} ${SERIES_FROM} WHERE s.channel_id = ?1 AND s.n_videos >= ?2
    ORDER BY s.rank_score DESC, s.n_videos DESC LIMIT ?3`).bind(channelId, minVideos, limit))

function topSeriesStmt(db: D1Database, o: { tradition?: string; origLang?: string; minVideos?: number; limit: number; offset?: number }) {
  const binds: unknown[] = [o.minVideos ?? 2]
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  const w = ['s.n_videos >= ?1']
  if (o.tradition) w.push(`s.tradition = ${bind(o.tradition)}`)
  if (o.origLang) w.push(`s.orig_lang = ${bind(o.origLang)}`)
  const limit = bind(o.limit)
  const offset = bind(o.offset ?? 0)
  return db.prepare(`SELECT ${SERIES_COLS} ${SERIES_FROM} WHERE ${w.join(' AND ')}
    ORDER BY s.rank_score DESC, s.n_videos DESC LIMIT ${limit} OFFSET ${offset}`).bind(...binds)
}
/** Best series across the library, optionally within a tradition or spoken language. */
export const topSeries = (db: D1Database, o: { tradition?: string; origLang?: string; minVideos?: number; limit: number; offset?: number }) =>
  all<Series>(topSeriesStmt(db, o))

export const playlistById = (db: D1Database, id: string) =>
  db.prepare(`SELECT playlist_id, channel_id, title, description, item_count, published_at, thumbnail FROM playlists WHERE playlist_id = ?1`).bind(id).first<Playlist>()

export const channelPlaylists = (db: D1Database, channelId: string, limit: number) =>
  all<Playlist>(db.prepare(`SELECT playlist_id, channel_id, title, description, item_count, published_at, thumbnail FROM playlists
    WHERE channel_id = ?1 ORDER BY item_count DESC LIMIT ?2`).bind(channelId, limit))

export const playlistVideos = (db: D1Database, id: string, limit: number, offset = 0) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} FROM playlist_videos pv JOIN videos v ON v.video_id = pv.video_id
    JOIN channels c ON c.channel_id = v.channel_id WHERE pv.playlist_id = ?1 ORDER BY pv.position LIMIT ?2 OFFSET ?3`).bind(id, limit, offset))

// ------------------------------------------------------------------ one video

export const videoFull = (db: D1Database, id: string) =>
  db.prepare(`SELECT ${CARD_COLS}, v.description, v.has_caption, v.dharma_relevance, v.evergreen, v.quality, v.made_for_kids,
      c.language AS channel_language, c.band_rank AS channel_band_rank
    ${CARD_FROM} WHERE v.video_id = ?1`).bind(id).first<VideoFull>()

/** Cards for a list of ids, returned in the order given (max 100: D1 bound-parameter limit). */
export async function videosByIds(db: D1Database, ids: string[]): Promise<VideoCard[]> {
  const uniq = [...new Set(ids)].slice(0, 100)
  if (!uniq.length) return []
  const rows = await all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM}
    WHERE v.video_id IN (${uniq.map((_, i) => `?${i + 1}`).join(',')})`).bind(...uniq))
  const by = new Map(rows.map((r) => [r.video_id, r]))
  return uniq.map((id) => by.get(id)).filter((v): v is VideoCard => !!v)
}

/**
 * More from this channel, plus videos on the same texts and topics from any channel: that second part is what crosses
 * traditions. Shared entities score 1 each, the rarest count first, at most 3 videos per channel. Index-range scans only.
 * Short of `limit` (a video with no labels has only its channel, so 3), the best of the same school, else the same
 * tradition, fill the rest under the same per-channel cap (idx_videos_school_rank / idx_videos_tradition_trad).
 * `reader` (the watch page's UI language): twice `limit` are put in that order first, then the reader's order
 * (lib/reader-first.ts) takes `limit` of them, so the best talks the reader can follow lead. The candidate rows carry
 * orig_lang and sub_langs from the rows these reads already visit: no extra query, the same plans.
 */
/** One candidate of related(): what its scoring and the reader's order read. */
export type RelatedRow = { video_id: string; channel_id: string; rank_score: number | null; orig_lang: string | null; sub_langs: string | null; ai_langs: string | null }
/** Where related() keeps the candidate lists of entities larger than RELATED_KV_MIN (index.tsx: PAGE_DATA, a day). A
 *  list is the entity's best RELATED_PER_ENTITY + 1 unrestricted videos by link rank, for whichever video asks. */
export type RelatedLists = { get(type: string, slug: string): Promise<RelatedRow[] | null>; put(type: string, slug: string, rows: RelatedRow[]): void }
/** An entity with more videos than this has its related() list kept (RelatedLists): 2,971 of 83,502 entities in the
 *  local copy (11-20), and 98% of the rows related() read in a sample of 2,000 watch pages (12-08). A smaller one reads at
 *  most twice its size. */
export const RELATED_KV_MIN = 100
const RELATED_PER_ENTITY = 200

export async function related(
  db: D1Database,
  id: string,
  channelId: string,
  limit = 12,
  near?: { school: string | null; tradition: string | null },
  reader?: string,
  lists?: RelatedLists,
): Promise<VideoCard[]> {
  const ents = await all<{ type: string; slug: string; count: number }>(db.prepare(`SELECT ve.type, ve.slug, e.count FROM video_entities ve
    JOIN entities e ON e.type = ve.type AND e.slug = ve.slug
    WHERE ve.video_id = ?1 ORDER BY e.type = 'teacher', e.count ASC LIMIT 5`).bind(id))
  type Row = RelatedRow
  // The shared entities' lists: a large entity's from `lists` when kept there (the same for every video of it: on live
  // this read ran 248k times a day, about three per watch page, 12-08), else read below, whole, and kept. A list lost to
  // a failed read is read again from D1.
  const kept = (e: { count: number }) => !!lists && e.count > RELATED_KV_MIN
  const stored = await Promise.all(ents.map((e) => (kept(e) ? lists!.get(e.type, e.slug).catch(() => null) : Promise.resolve(null))))
  const toRead = ents.map((e, i) => ({ e, i })).filter((x) => !stored[x.i])
  const stmts = [
    db.prepare(`SELECT video_id, channel_id, rank_score, orig_lang, sub_langs, ai_langs FROM videos WHERE channel_id = ?1 AND video_id != ?2 AND restricted = 0
      ORDER BY rank_score DESC, published_at DESC LIMIT 6`).bind(channelId, id),
    // a list to keep holds the entity's best for any of its videos (this one dropped below); the same rows in the same order
    ...toRead.map(({ e }) =>
      kept(e)
        ? db.prepare(`SELECT v.video_id, v.channel_id, v.rank_score, v.orig_lang, v.sub_langs, v.ai_langs FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
      WHERE ve.type = ?1 AND ve.slug = ?2 AND v.restricted = 0 ORDER BY ve.rank_score DESC LIMIT ${RELATED_PER_ENTITY + 1}`).bind(e.type, e.slug)
        : db.prepare(`SELECT v.video_id, v.channel_id, v.rank_score, v.orig_lang, v.sub_langs, v.ai_langs FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
      WHERE ve.type = ?1 AND ve.slug = ?2 AND ve.video_id != ?3 AND v.restricted = 0 ORDER BY ve.rank_score DESC LIMIT ${RELATED_PER_ENTITY}`).bind(e.type, e.slug, id),
    ),
  ]
  const fillBy = near?.school ? 'school' : near?.tradition ? 'tradition' : null
  if (fillBy) {
    stmts.push(db.prepare(`SELECT video_id, channel_id, rank_score, orig_lang, sub_langs, ai_langs FROM videos WHERE ${fillBy} = ?1 AND video_id != ?2 AND restricted = 0
      AND ${FEED} ORDER BY rank_trad DESC, published_at DESC LIMIT 100`).bind(fillBy === 'school' ? near!.school : near!.tradition, id))
  }
  const res = await db.batch<Row>(stmts)
  const fill = fillBy ? (res.pop()?.results ?? []) : []
  const lists_: Row[][] = ents.map((_, i) => stored[i] ?? [])
  toRead.forEach(({ e, i }, k) => {
    const rows = res[k + 1]?.results ?? []
    lists_[i] = rows
    if (kept(e)) lists!.put(e.type, e.slug, rows)
  })
  const score = new Map<string, { s: number; row: Row }>()
  const add = (r: Row, points: number) => {
    const cur = score.get(r.video_id)
    if (cur) cur.s += points
    else score.set(r.video_id, { s: points + (r.rank_score ?? 0) / 465, row: r })
  }
  res[0].results.forEach((r) => add(r, 1))
  for (const l of lists_) for (const row of l.filter((r) => r.video_id !== id).slice(0, RELATED_PER_ENTITY)) add(row, 1)
  const want = reader ? limit * 2 : limit
  const perChannel = new Map<string, number>()
  const picked: Row[] = []
  for (const { row } of [...score.values()].sort((a, b) => b.s - a.s)) {
    const n = perChannel.get(row.channel_id) ?? 0
    if (n >= 3) continue
    perChannel.set(row.channel_id, n + 1)
    picked.push(row)
    if (picked.length >= want) break
  }
  for (const r of fill) {
    if (picked.length >= want) break
    const n = perChannel.get(r.channel_id) ?? 0
    if (n >= 3 || score.has(r.video_id)) continue
    perChannel.set(r.channel_id, n + 1)
    picked.push(r)
  }
  const shown = reader ? readerFirst(picked, { understood: (r) => understands(r, reader), translatable: hasTranscript, key: (r) => r.channel_id, perKey: 3, reach: want }).slice(0, limit) : picked
  return videosByIds(db, shown.map((r) => r.video_id))
}

/** ForYou v1: candidates from weighted channels/entities (best of each), scored = weights + rank + a little recency. */
/** An entity's best videos for For You. Local state keeps bare slugs (no type), and video_entities is indexed by
 *  (type, slug, rank_score DESC): a plain `slug = ?` would scan the whole table. One branch per type walks that index
 *  in rank order and stops after 24 unrestricted rows; the outer sort sees at most 96. Ties on rank_score come in index
 *  order rather than newest first (the recency term in forYou's score still applies). */
export const FOR_YOU_ENTITY_SQL = ENTITY_TYPES.map(
  (t) => `SELECT * FROM (SELECT v.video_id, v.published_at, v.rank_score FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
      WHERE ve.type = '${t}' AND ve.slug = ?1 AND v.restricted = 0 ORDER BY ve.rank_score DESC LIMIT 24)`,
).join('\n    UNION ALL ') + '\n    ORDER BY rank_score DESC, published_at DESC LIMIT 24'

export async function forYou(db: D1Database, channels: Map<string, number>, entities: Map<string, number>, limit = 48) {
  const chIds = [...channels.keys()].slice(0, 8)
  const slugs = [...entities.keys()].slice(0, 8)
  const stmts = [
    ...chIds.map((cid) => db.prepare(`SELECT video_id, published_at, rank_score FROM videos WHERE channel_id = ?1 AND restricted = 0
      ORDER BY rank_score DESC, published_at DESC LIMIT 24`).bind(cid)),
    ...slugs.map((s) => db.prepare(FOR_YOU_ENTITY_SQL).bind(s)),
  ]
  if (!stmts.length) return essentials(db, limit)
  const res = await db.batch<{ video_id: string; published_at: string | null; rank_score: number | null }>(stmts)
  const now = Date.now()
  const score = new Map<string, number>()
  res.forEach((r, i) => {
    const w = i < chIds.length ? channels.get(chIds[i])! : entities.get(slugs[i - chIds.length])!
    for (const row of r.results) {
      const ageDays = row.published_at ? Math.max(0, (now - Date.parse(row.published_at)) / DAY) : 365
      const base = (0.7 * (row.rank_score ?? 0)) / 465 + 0.3 * Math.exp(-ageDays / 365)
      score.set(row.video_id, (score.get(row.video_id) ?? base) + w)
    }
  })
  const ids = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k]) => k)
  return videosByIds(db, ids)
}

// ------------------------------------------------------------------ translated titles and summaries

/**
 * Title and summary in the viewer's language. zh and en live on the video; any other language comes from video_i18n,
 * which the caller fetches with videoI18n() and passes in. Falls back to the original title and the English summary.
 * Everything other than the original title is an AI translation and must be labeled as such in the UI.
 *
 * The other six languages, with no stored title: a talk in the viewer's own language keeps its original title; any
 * other shows the label rather than a title in a script the viewer may not read: for zh-Hant the Chinese label in
 * Traditional characters (lib/zh-hant.ts), final; for the rest the English one, until public/titles.js puts the
 * translation in its place. `fallback` names that stand-in's language, so the page can mark it (lang attribute) and keep
 * the original on the line below.
 */
export function localized(
  v: Pick<VideoCard, 'video_id' | 'title' | 'title_zh' | 'title_en' | 'summary_zh' | 'summary_en'> & { orig_lang?: string | null },
  lang: string,
  i18n?: Map<string, VideoI18n>,
): { title: string | null; summary: string | null; fallback?: 'en' | 'zh' } {
  const t = i18n?.get(v.video_id)
  // zh and en: the label, then a summary generated in that language (video_i18n, see putSummary), then the other label.
  // A talk in English read in English keeps its own title: the English label is a tidied copy, not a translation, and
  // showed as "AI translation" over the original (walkthrough 11-28). Chinese labels stay: orig_lang "zh" says nothing
  // about the script, and a Traditional title is converted for a Simplified reader.
  if (lang === 'zh') return { title: v.title_zh ?? v.title, summary: v.summary_zh ?? t?.summary ?? v.summary_en }
  if (lang === 'en') return { title: (v.orig_lang === 'en' ? null : v.title_en) ?? v.title, summary: v.summary_en ?? t?.summary ?? v.summary_zh }
  const summary = t?.summary ?? v.summary_en ?? v.summary_zh
  // a talk in the reader's own language keeps its title, even when a translation was stored for it
  const own = lang === 'zh-Hant' ? v.orig_lang === 'zh' || v.orig_lang === 'yue' : v.orig_lang === lang
  if (own || !v.title) return { title: v.title, summary }
  if (t?.title) return { title: t.title, summary }
  // zh-Hant with no Traditional title stored: the Chinese label in Traditional characters (lib/zh-hant.ts, finding F2),
  // a title in the reader's own script rather than a Simplified stand-in waiting for a translation
  if (lang === 'zh-Hant' && v.title_zh) return { title: toHant(v.title_zh), summary }
  // an English talk with no translation stored: its own English title, not the English label standing in as if it
  // were a translation (it is the same language as the original)
  if (v.orig_lang === 'en') return { title: v.title, summary }
  return v.title_en ? { title: v.title_en, summary, fallback: 'en' } : { title: v.title, summary }
}

/** Two titles that read the same (NFKC, case and runs of spaces ignored): a "translation" equal to the original is no
 *  translation, and is not labelled as one. */
export const sameTitle = (a: string | null | undefined, b: string | null | undefined) => {
  const n = (x: string | null | undefined) => String(x ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
  return n(a) === n(b)
}

/** Cached translations for up to 100 videos in one language, as a Map by video_id. */
export async function videoI18n(db: D1Database, ids: string[], lang: string): Promise<Map<string, VideoI18n>> {
  const uniq = [...new Set(ids)].slice(0, 100)
  if (!uniq.length) return new Map()
  const rows = await all<VideoI18n>(
    db.prepare(`SELECT video_id, lang, title, summary, model, created_at FROM video_i18n WHERE lang = ?1 AND video_id IN (${uniq.map((_, i) => `?${i + 2}`).join(',')})`).bind(lang, ...uniq),
  )
  return new Map(rows.map((r) => [r.video_id, r]))
}

/** An existing row written by the mock or the fixture, about to meet a real model's text. */
const STALE_I18N = `(video_i18n.model IN ('mock', 'fixture') AND excluded.model NOT IN ('mock', 'fixture'))`

/**
 * One row write for video_i18n, safe against concurrent writers (the titles job and /api/summary, or two viewers at once):
 * a title or summary already stored is never overwritten, so the first write wins and a row keeps the half another
 * request filled. The one exception is a row written by the mock or the fixture, which a real model replaces whole.
 * RETURNING gives what the row holds afterwards, i.e. what everyone will be shown.
 */
const I18N_UPSERT = `INSERT INTO video_i18n (video_id, lang, title, summary, model, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT(video_id, lang) DO UPDATE SET
    title = CASE WHEN ${STALE_I18N} THEN excluded.title ELSE COALESCE(video_i18n.title, excluded.title) END,
    summary = CASE WHEN ${STALE_I18N} THEN excluded.summary ELSE COALESCE(video_i18n.summary, excluded.summary) END,
    model = CASE WHEN ${STALE_I18N} THEN excluded.model ELSE COALESCE(video_i18n.model, excluded.model) END,
    created_at = CASE WHEN ${STALE_I18N} THEN excluded.created_at ELSE COALESCE(video_i18n.created_at, excluded.created_at) END
  RETURNING title, summary, model`

/** Store new translations (the shared cache behind /api/i18n/titles). Never overwrites what is already there. */
export async function putVideoI18n(db: D1Database, rows: { video_id: string; lang: string; title: string | null; summary: string | null; model: string }[], now = new Date()): Promise<void> {
  if (!rows.length) return
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  await db.batch(rows.map((r) => db.prepare(I18N_UPSERT).bind(r.video_id, r.lang, r.title, r.summary, r.model, at)))
}

/**
 * Keep a generated summary for good, shared by everyone: video_i18n (video_id, lang), zh and en included. Not the
 * videos.summary_* columns, because every re-export upserts those from the pipeline's labels (now empty) and would
 * wipe it; video_i18n is left alone by exports. If another request stored one first, that one stays and is returned.
 */
export async function putSummary(db: D1Database, r: { video_id: string; lang: string; summary: string; model: string }, now = new Date()): Promise<string> {
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const row = await db.prepare(I18N_UPSERT).bind(r.video_id, r.lang, null, r.summary, r.model, at).first<{ summary: string | null }>()
  return row?.summary ?? r.summary
}

// ------------------------------------------------------------------ search

/** Han, kana, Thai, Lao, Burmese, Khmer: scripts without spaces between words, which the exporter (and so the index)
 *  splits into one token per character. */
const NOSPACE = /([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ฀-๿຀-໿က-႟ក-៿])/g
const NOSPACE_1 = /[぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ฀-๿຀-໿က-႟ក-៿]/u
/** A run of this many characters or more in such a script is a sentence, not a name: it is cut into words
 *  (Intl.Segmenter) instead of being matched as one phrase, which a whole question never is (walkthrough 11-28: a long
 *  Chinese or Thai question found nothing). Shorter runs (阿姜查尊者开示, ธรรมะ) stay one phrase, as before. */
export const SEGMENT_MIN_CHARS = 9
/** Terms a sentence is cut into, at most (a question has 10-20 words; the rarest few carry it: relaxedQuery). */
export const SEGMENT_MAX_TERMS = 10
/** Words that say nothing about the subject, dropped from a cut sentence (question words, pronouns, particles). Only
 *  for cut sentences: a short query is searched as typed. */
const FILLER = new Set([
  // zh / zh-Hant
  '我们', '你们', '他们', '我們', '你們', '他們', '自己', '没有', '沒有', '有没有', '有沒有', '怎么', '怎麼', '怎样', '怎樣', '如何', '什么', '什麼',
  '为什么', '為什麼', '这种', '這種', '那种', '那種', '这个', '這個', '那个', '那個', '一个', '一個', '可以', '应该', '應該', '能够', '能夠', '就是',
  '还是', '還是', '但是', '因为', '因為', '所以', '如果', '是否', '时候', '時候', '请问', '請問', '一下', '一些', '有关', '有關', '关于', '關於',
  // ja
  'です', 'ます', 'でしょう', 'ください', 'こと', 'もの', 'どう', 'どうして', 'なぜ', 'ため', 'から', 'まで', 'について', 'ありますか', 'して',
  // th
  'อย่างไร', 'ทำไม', 'อะไร', 'ไหม', 'หรือไม่', 'จึง', 'จะ', 'ที่', 'มี', 'ไม่', 'กับ', 'เรา', 'ของ', 'ให้', 'ได้', 'และ', 'ใน', 'เป็น', 'คือ', 'ว่า',
  'แล้ว', 'นี้', 'นั้น', 'เวลา', 'คน', 'ทำ', 'บ้าง', 'ครับ', 'ค่ะ', 'คะ',
])

function segmentLocale(term: string): string {
  if (/[฀-๿]/.test(term)) return 'th'
  if (/[຀-໿]/.test(term)) return 'lo'
  if (/[က-႟]/.test(term)) return 'my'
  if (/[ក-៿]/.test(term)) return 'km'
  if (/[぀-ヿ]/.test(term)) return 'ja'
  return 'zh'
}

/** One whitespace-separated term as the words it is searched by: itself, or for a long run without word spaces its
 *  words (Intl.Segmenter), single characters and FILLER dropped when at least two words are left. */
export function segmentTerm(term: string): string[] {
  const n = [...term].filter((ch) => NOSPACE_1.test(ch)).length
  if (n < SEGMENT_MIN_CHARS || typeof Intl === 'undefined' || typeof (Intl as { Segmenter?: unknown }).Segmenter !== 'function') return [term]
  const seg = new Intl.Segmenter(segmentLocale(term), { granularity: 'word' })
  const words = [...seg.segment(term)].filter((s) => s.isWordLike).map((s) => s.segment)
  const content = words.filter((w) => [...w].length >= 2 && !FILLER.has(w))
  const pick = content.length >= 2 ? content : words
  return pick.length ? [...new Set(pick)] : [term]
}

/** The words a query is searched by: whitespace-separated terms, long runs without word spaces cut into words
 *  (segmentTerm). At most 8 terms as typed; a cut sentence keeps up to SEGMENT_MAX_TERMS words. */
export function ftsWords(q: string): { words: string[]; segmented: boolean } {
  const terms = q
    .normalize('NFKC')
    .replace(/["*^:()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
  const cut = terms.map(segmentTerm)
  const segmented = cut.some((ws, i) => ws.length > 1 || ws[0] !== terms[i])
  // a query with nothing to cut is searched exactly as typed (repeats included); a cut sentence once per word
  if (!segmented) return { words: terms, segmented }
  return { words: [...new Set(cut.flat())].slice(0, SEGMENT_MAX_TERMS), segmented }
}

/** The shortest last word that is also searched as a prefix (ftsQuery). FTS5 has no prefix index here, so a prefix
 *  query first merges the match lists of every word that starts with it; two letters is most of a language's words.
 *  Was 2 until 12-08; 3 keeps "han" finding Hạnh (eval-search r08). */
export const PREFIX_MIN = 3
const PREFIX_RE = new RegExp(`^[\\p{L}\\p{N}]{${PREFIX_MIN},}$`, 'u')

/** Build a safe FTS5 MATCH expression: every term quoted; scripts without word spaces split per character (matches the
 *  exporter); a long run of them cut into words first (ftsWords). */
export function ftsQuery(q: string): string | null {
  const { words: terms } = ftsWords(q)
  if (!terms.length) return null
  // The tokenizer drops tone marks but keeps đ (a letter of its own): in a query typed without any accent (Vietnamese on
  // most phones) a short word that starts with d also matches đ ("dao" finds đạo; finding F9)
  // (FTS5 takes a group in parentheses only with an explicit AND beside it, so such a query joins its terms with AND,
  // which means the same as the plain space between phrases.)
  const plain = !/[^\x00-\x7f]/.test(q)
  let grouped = false
  const parts = terms.map((term, i) => {
    const split = term.replace(NOSPACE, ' $1 ').trim().replace(/\s+/g, ' ')
    const isLast = i === terms.length - 1
    // the last word is also a prefix (a word being typed: "medit" finds meditation), from PREFIX_MIN letters: a shorter
    // prefix merges the lists of every word it starts before the first row ("th"* 0.7 s, "me"* 0.3 s warm locally)
    const prefix = isLast && !/\s/.test(split) && PREFIX_RE.test(split) ? '*' : ''
    if (plain && /^[dD][a-zA-Z]{0,6}$/.test(split)) {
      grouped = true
      return `("${split}"${prefix} OR "đ${split.slice(1)}"${prefix})`
    }
    return `"${split}"${prefix}`
  })
  return parts.join(grouped ? ' AND ' : ' ')
}

/** Each word's matches are counted up to this many (the doclist only: no bm25, no join): enough to tell a rare word
 *  from a common one. */
export const RELAX_COUNT_CAP = 5000
/** A candidate with this many matches (a page) is good enough; otherwise the candidate with the most matches wins. */
export const RELAX_ENOUGH = 24
/** The relaxed query is chosen among this many of the rarest words. */
export const RELAX_POOL = 5

/** Rarest-first combinations of the pool tried for a relaxed query, best first: the three rarest, then each pair in
 *  order of rarity ((0,1), (0,2), (1,2), (0,3) …). Indexes into the ranked words. */
export function relaxCandidates(n: number): number[][] {
  const k = Math.min(RELAX_POOL, n)
  const out: number[][] = k >= 3 ? [[0, 1, 2]] : []
  const pairs: number[][] = []
  for (let j = 1; j < k; j++) for (let i = 0; i < j; i++) pairs.push([i, j])
  return [...out, ...pairs]
}

/** Choose the relaxed words from each word's match count and how many videos hold each candidate's words together
 *  (relaxCandidates over the words ranked rarest first; counted up to RELAX_ENOUGH): the first candidate with a page of
 *  matches, else the one with the most, else the rarest word alone. Pure. */
export function pickRelaxed(words: string[], counts: number[], together: (c: number[], i: number) => number): string[] | null {
  const ranked = words.map((w, i) => ({ w, n: counts[i] ?? 0, i })).filter((x) => x.n > 0).sort((a, b) => a.n - b.n || a.i - b.i)
  if (!ranked.length) return null
  const cands = relaxCandidates(ranked.length)
  let best = -1
  let bestN = 0
  for (let i = 0; i < cands.length; i++) {
    const n = together(cands[i], i)
    if (n >= RELAX_ENOUGH) return cands[i].map((j) => ranked[j].w)
    if (n > bestN) [best, bestN] = [i, n]
  }
  return best >= 0 ? cands[best].map((j) => ranked[j].w) : [ranked[0].w]
}

/**
 * The keyword query for a search: the query itself, unless it is a sentence cut into words (ftsWords segmented) whose
 * words never all occur in one video. Then the rarest few that do (pickRelaxed), as a query of their own: a question
 * such as 我每天晚上都睡不着觉…正念…焦虑 is searched by a pair like 焦虑 正念. Two D1 statements at most: each word's
 * doclist counted up to RELAX_COUNT_CAP with the whole query checked for one match, then each candidate's matches
 * counted up to RELAX_ENOUGH. A failed read keeps the query. Never a LIKE: a visitor's sentence is far over D1's 50-byte pattern limit.
 */
export async function keywordQuery(db: D1Database, q: string): Promise<string> {
  const { words, segmented } = ftsWords(q)
  const all = ftsQuery(q)
  if (!segmented || words.length < 2 || !all) return q
  const matches = words.map((w) => ftsQuery(w)).filter((m): m is string => !!m)
  if (matches.length !== words.length) return q
  // a sentence of Thai, Lao, Burmese or Khmer words is counted in one share of the index (ftsSample: every word of it
  // read whole cost a scan of letters each in a large share of the index), the counts scaled up
  const sample = ftsSample(all)
  const range = ftsRange(sample)
  // (whether all its words meet is asked in that share too: a ten-word Thai question whose words never meet read every
  // list to its end, 1 s on the local copy; 0.02 s in a sixty-fourth of the index)
  const exists = (i: number) => `EXISTS (SELECT 1 FROM video_fts WHERE video_fts MATCH ?${i}${range})`
  const cols = [`${exists(1)} AS whole`, ...matches.map((_, i) => `(SELECT count(*) FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?${i + 2}${range} LIMIT ${Math.ceil(RELAX_COUNT_CAP / sample)})) AS c${i}`)]
  try {
    const r = await db.prepare(`SELECT ${cols.join(', ')}`).bind(all, ...matches).first<Record<string, number>>()
    if (!r || r.whole) return q
    const counts = matches.map((_, i) => (Number(r[`c${i}`]) || 0) * sample)
    const ranked = words.map((w, i) => ({ w, n: counts[i], i })).filter((x) => x.n > 0).sort((a, b) => a.n - b.n || a.i - b.i)
    const cands = relaxCandidates(ranked.length)
    let has: Record<string, number> | null = null
    if (cands.length) {
      const pm = cands.map((c) => c.map((j) => ftsQuery(ranked[j].w)).join(' '))
      has = await db
        .prepare(`SELECT ${pm.map((_, i) => `(SELECT count(*) FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?${i + 1}${range} LIMIT ${Math.ceil(RELAX_ENOUGH / sample)})) AS p${i}`).join(', ')}`)
        .bind(...pm)
        .first<Record<string, number>>()
    }
    const pick = pickRelaxed(words, counts, (_c, i) => (Number(has?.[`p${i}`]) || 0) * sample)
    return pick ? pick.join(' ') : q
  } catch (err) {
    console.error('keyword relax', String(err).slice(0, 160))
    return q
  }
}

/** Does any single term of the query match any video? One FTS5 statement over the terms joined by OR, stopped at the
 *  first match (no bm25, no join). The search page asks only when no video matches every term (finding F11: a nonsense
 *  query got unrelated talks presented as results). */
export async function anyTermMatches(db: D1Database, q: string): Promise<boolean> {
  const all = ftsQuery(q)
  if (!all) return false
  const any = all.match(/"[^"]*"\*?/g)?.join(' OR ') ?? all
  const r = await db.prepare(`SELECT 1 AS x FROM video_fts WHERE video_fts MATCH ?1 LIMIT 1`).bind(any).first<{ x: number }>()
  return !!r
}

/** Column weights for bm25(video_fts), positional: title, description, summary_en, summary_zh, title_zh, title_en, entities.
 *  video_fts is contentless (migration 0008): it returns rowids only, and videos.fts_rowid (indexed) links them back. */
export const FTS_WEIGHTS = '6.0, 1.0, 3.0, 3.0, 6.0, 6.0, 4.0'
/** Best text matches (bm25 alone) kept before the join to videos, which then re-ranks them with rank_score. A common word
 *  (法, "the", ธรรม) matches 200k+ of 1.38M videos, and joining every match to videos for rank_score took 1–4 s warm,
 *  9–13 s cold. The price: rank_score lifts essentials among the best 4,000 text matches, not among all of them.
 *  Deepest /search page: 50 × 24 = 1,200. */
export const SEARCH_WINDOW = 4000

/**
 * The most full-text matches one statement scores (bm25) and joins to videos. bm25 is computed for every match before
 * the best are kept, and its cost per match (the column sizes, the positions) is most of a search: a word in 190k-750k
 * videos (meditation, 法, "the") took 0.15-0.6 s warm on the local copy, 1.7 s cold, and the windowed search ran 2.7 s on
 * live on average, 8.6 s at worst (12-08), holding D1 meanwhile. Now the matches are taken in the index's own order (the
 * FTS rowid, a hash of the video id: no order of quality) up to this many, scored, and the best SEARCH_WINDOW kept.
 * A query with at most this many matches is ranked exactly as before; a commoner one is ranked over that sample (the
 * same 20,000 every time). The same budget as a list's deepest window (WINDOW_MAX) and a filtered list's scan
 * (TYPE_SCAN_CAP). A phrase of Thai, Lao, Burmese or Khmer letters is read differently (ftsSample).
 */
export const SEARCH_SCORE_MAX = 20000

/** Letters of the scripts the exporter indexes one character a token whose alphabets are so small that every letter is
 *  in a large share of the index: Thai, Lao, Burmese, Khmer (Han and kana have thousands of characters). */
const DENSE_CHAR = /^[฀-๿຀-໿က-႟ក-៿]$/u
/** The FTS rowid space: export_d1.fts_rowid is a 63-bit hash, uniform over [0, 2^63). */
const FTS_ROWID_SPAN = 2n ** 63n

/**
 * How much of the index a full-text statement reads for this MATCH expression: 1 = all of it, or 1/n of the FTS rowid
 * space (a uniform sample of the videos, the same one every time) for a phrase of two or more Thai, Lao, Burmese or
 * Khmer letters. Such a phrase has to compare the positions of letters that are each in a large share of the index, all
 * of them, however few videos hold the phrase: bm25 counts each phrase's videos over the whole index first. One Thai
 * word cost 0.15-1.1 s warm on the local copy (อานาปานสติ: 1.07 s), several seconds on live, where the windowed search
 * read 36.8k rows in 8.6 s (12-08); a rowid range is read in proportion (ftsRange). n grows with the letters:
 * twice their number, rounded up to a power of two, 4 to 64 (ธรรม 1/8, อานาปานสติ 1/32: about 0.03-0.06 s locally).
 * These phrases are then ranked without bm25 (ftsWindowSql): a match in a title first, then the caller's rank_score.
 */
export function ftsSample(match: string | null): number {
  let dense = 0
  for (const ph of match?.match(/"[^"]*"/g) ?? []) {
    const toks = ph.slice(1, -1).split(' ').filter(Boolean)
    const d = toks.filter((t) => DENSE_CHAR.test(t)).length
    if (toks.length >= 2 && d >= 2) dense += d
  }
  if (!dense) return 1
  let n = 4
  while (n < dense * 2 && n < 64) n *= 2
  return n
}

/** The SQL condition on video_fts.rowid for ftsSample's share of the index ('' for all of it): the top 1/n of the rowid
 *  space. FTS5 seeks to the lower bound, but checks an upper bound only at a match, so after the last match in a bottom
 *  share it read on to the next one, or to the end of every list when there was none (a ten-word Thai question: 1.04 s
 *  for 1/64 at the bottom, 0.02 s at the top, local copy); a top share ends where the lists end. */
export const ftsRange = (sample: number, col = 'rowid') => (sample > 1 ? ` AND ${col} >= ${FTS_ROWID_SPAN - FTS_ROWID_SPAN / BigInt(sample)}` : '')

/**
 * The best `window` text matches (rowid r, score b: lower is better) among the first SEARCH_SCORE_MAX. `m` is the MATCH
 * parameter (?n), `sample` ftsSample's answer for it.
 *   1        bm25: the inner LIMIT stops the match (and bm25) before the sort, so SQLite cannot flatten it into the
 *            outer ORDER BY
 *   n > 1    the matches in 1/n of the rowid space (ftsRange), b = -10 for a match in a title (the original, Chinese
 *            or English title: a second read of the same range, the expression under a column filter), else 0. The
 *            callers add -rank_score / 100 (at most 4.65), so title matches come first, each group in rank order.
 */
export const ftsWindowSql = (m: string, window: number, sample = 1) =>
  sample > 1
    ? `SELECT r, b FROM (SELECT rowid AS r, CASE WHEN rowid IN (SELECT rowid FROM video_fts WHERE video_fts MATCH '{title title_zh title_en} : (' || ${m} || ')'${ftsRange(sample)}) THEN -10.0 ELSE 0.0 END AS b
        FROM video_fts WHERE video_fts MATCH ${m}${ftsRange(sample)} LIMIT ${SEARCH_SCORE_MAX}) ORDER BY b LIMIT ${Math.min(window, SEARCH_SCORE_MAX)}`
    : `SELECT r, b FROM (SELECT rowid AS r, bm25(video_fts, ${FTS_WEIGHTS}) AS b FROM video_fts WHERE video_fts MATCH ${m} LIMIT ${SEARCH_SCORE_MAX}) ORDER BY b LIMIT ${Math.min(window, SEARCH_SCORE_MAX)}`

export type SearchOpts = {
  school?: string
  handle?: string
  tradition?: string
  origLang?: string
  /** videos.content_type. It does not widen the window past the scored matches (see searchRows). */
  contentType?: string
  /** The type's share of all videos (the cron's counts), when known: a type too rare to fill a page from the first
   *  window starts at the wider one, so it pays for one full-text pass instead of two. */
  typeShare?: number
  /** Videos per filter value (the route's stats), when known: a filter narrower than SEARCH_DRIVE_MAX drives the last,
   *  every-match pass (searchRows). */
  sizes?: { school?: number; tradition?: number; origLang?: number }
  limit: number
  offset: number
  /** A filtered search widens its window only while fewer rows than this came back (default: limit). The /search page's
   *  hybrid window asks for 72 rows but needs only as many as the page shown, so it widens exactly when the old one-page
   *  query would have (src/ai/search.ts). */
  enough?: number
  /** published_at ≥ (ISO 8601 UTC): the search page's upload-date filter */
  since?: string
  /** duration_sec between (seconds, both included): the search page's length filter */
  len?: [number, number]
  /** stay inside the first window, never widen (set by itself with since or len; searchPool) */
  capped?: boolean
}

/** A search with an upload-date or length filter (?date= / ?len=) ranks only the best SEARCH_WINDOW keyword matches and
 *  filters those: it never widens. A narrow filter on a broad query (法, "dharma") would otherwise read every match.
 *  When the window may have hidden matches and page 1 is not full, the page says so (matchesMoreThan). */
export const SEARCH_FILTER_CAP = SEARCH_WINDOW
/** "Newest" takes the matches older than the recent walk from this many of the best keyword matches (searchPool). */
export const SEARCH_POOL_MAX = 2000

/** Full-text search over original and translated titles, summaries, description and entity names in every language. */
export const searchVideos = (db: D1Database, q: string, opts: SearchOpts) => searchRows<VideoCard>(db, q, opts, CARD_COLS)

/** Same query and order as searchVideos, ids only (the /search page's keyword hits past its hybrid window, src/ai/search.ts). */
export const searchVideoIds = async (db: D1Database, q: string, opts: SearchOpts) =>
  (await searchRows<{ video_id: string }>(db, q, opts, 'v.video_id')).map((r) => r.video_id)

/** A filtered search whose wider window still came up short, on a word with more matches than one statement scores
 *  (SEARCH_SCORE_MAX), reads the matches among the filter's own videos (a rare tradition, spoken language, school or one
 *  channel with a common word): only a filter narrower than this many videos drives that pass, so it scores and joins
 *  at most this many (joining every match to videos read 1.06M rows locally for "meditation" in one channel, 11-27). A
 *  channel always drives (17,208 at most). A wider filter keeps the wider window's answer. Was 50,000 until 12-08. */
export const SEARCH_DRIVE_MAX = SEARCH_SCORE_MAX

/** The filter that drives the every-match pass, as a condition on video_fts.rowid, or null. */
function searchDriver(opts: SearchOpts, bind: (v: unknown) => string): string | null {
  if (opts.handle) return `+video_fts.rowid IN (SELECT fts_rowid FROM videos WHERE channel_id = (SELECT channel_id FROM channels WHERE handle = ${bind(opts.handle.startsWith('@') ? opts.handle : '@' + opts.handle)} LIMIT 1))`
  const by = (
    [
      ['school', opts.school, opts.sizes?.school],
      ['tradition', opts.tradition, opts.sizes?.tradition],
      ['orig_lang', opts.origLang, opts.sizes?.origLang],
    ] as const
  )
    .filter(([, v, n]) => v && n != null && n < SEARCH_DRIVE_MAX)
    .sort((a, b) => a[2]! - b[2]!)[0]
  return by ? `+video_fts.rowid IN (SELECT fts_rowid FROM videos WHERE ${by[0]} = ${bind(by[1])})` : null
}

async function searchRows<T>(db: D1Database, q: string, opts: SearchOpts, cols: string): Promise<T[]> {
  const match = ftsQuery(q)
  if (!match) return []
  // a phrase of Thai, Lao, Burmese or Khmer letters: a share of the index, ranked without bm25 (ftsSample)
  const sample = ftsSample(match)
  const run = (window: number | null) => {
    const where: string[] = []
    const binds: unknown[] = [match]
    const bind = (v: unknown) => {
      binds.push(v)
      return `?${binds.length}`
    }
    if (opts.school) where.push(`v.school = ${bind(opts.school)}`)
    if (opts.tradition) where.push(`v.tradition = ${bind(opts.tradition)}`)
    if (opts.origLang) where.push(`v.orig_lang = ${bind(opts.origLang)}`)
    if (opts.contentType) where.push(`v.content_type = ${bind(opts.contentType)}`)
    if (opts.handle) where.push(`c.handle = ${bind(opts.handle.startsWith('@') ? opts.handle : '@' + opts.handle)}`)
    if (opts.since) where.push(`v.published_at >= ${bind(opts.since)}`)
    if (opts.len) where.push(`v.duration_sec BETWEEN ${bind(opts.len[0])} AND ${bind(opts.len[1])}`)
    const limit = bind(opts.limit)
    const offset = bind(opts.offset)
    // relevance first; rank_score (0–465) is worth up to about 4.6 bm25 points, so essentials rise among close matches.
    // CROSS JOIN pins the order (matches first, then videos by idx_videos_fts_rowid): with a filter the planner otherwise
    // walks every video of the tradition (idx_videos_tradition_trad, 534k rows) and probes the matches, 0.4 s instead of 0.08.
    // The window is re-ranked and paged on (row, score) first; only the page's rows are joined to their card columns and
    // channel (finding B3: the 4,000 matches no longer carry wide rows through the sort). Same rows, same order.
    // The window is taken from at most SEARCH_SCORE_MAX matches (ftsWindowSql); the driven pass (window null) only runs
    // for a filter of fewer than SEARCH_DRIVE_MAX videos (searchDriver), so no statement here scores more than that.
    const sql = window
      ? `WITH pg AS (SELECT v.rowid AS vr, h.b - v.rank_score / 100.0 AS s
          FROM (${ftsWindowSql('?1', Math.max(window, opts.offset + opts.limit), sample)}) h
          CROSS JOIN videos v ON v.fts_rowid = h.r${opts.handle ? ' JOIN channels c ON c.channel_id = v.channel_id' : ''}
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s LIMIT ${limit} OFFSET ${offset})
        SELECT ${cols} FROM pg CROSS JOIN videos v ON v.rowid = pg.vr JOIN channels c ON c.channel_id = v.channel_id ORDER BY pg.s`
      : `SELECT ${cols} FROM video_fts CROSS JOIN videos v ON v.fts_rowid = video_fts.rowid
        JOIN channels c ON c.channel_id = v.channel_id WHERE ${['video_fts MATCH ?1', ...[searchDriver(opts, bind)].filter((x): x is string => !!x), ...where].join(' AND ')}
        ORDER BY bm25(video_fts, ${FTS_WEIGHTS}) - v.rank_score / 100.0 LIMIT ${limit} OFFSET ${offset}`
    return all<T>(db.prepare(sql).bind(...binds))
  }
  // Every pass scores the same matches (bm25, at most SEARCH_SCORE_MAX), whatever its window: one pass, not two, when
  // the first window could not hold a page of this type anyway (documentary 0.2% x 4,000 = 8 rows).
  const enough0 = Math.min(opts.enough ?? opts.limit, opts.limit)
  // an upload-date or length filter stays inside the first window (SEARCH_FILTER_CAP)
  if (opts.since || opts.len || opts.capped) return run(SEARCH_WINDOW)
  if (opts.contentType && opts.typeShare != null && opts.typeShare * SEARCH_WINDOW < 2 * enough0) return run(SEARCH_SCORE_MAX)
  const rows = await run(SEARCH_WINDOW)
  // Without a filter the window already holds every match up to this page. A filter (school, tradition, spoken language,
  // channel) can leave the page short: try every scored match (the wider window), and only then, for a word with more
  // matches than one statement scores, the matches among a narrow filter's own videos (searchDriver: a channel, or a
  // filter of fewer than SEARCH_DRIVE_MAX videos). A content type, or a wider filter, stops at the wider window: never a
  // pass over every match (a narrow filter on a very common word, e.g. English talks matching 法: seconds at 1.38M videos).
  const filtered = !!(opts.school || opts.tradition || opts.origLang || opts.handle || opts.contentType)
  const enough = enough0
  if (!filtered || rows.length >= enough) return rows
  // a sampled phrase: every match of its share of the index, and no pass beyond that share
  if (sample > 1) return run(SEARCH_SCORE_MAX)
  // A window that already held every match is the every-match answer: the doclist alone says how many there are
  // (no bm25: a fraction of a pass), so a short page on an uncommon word costs one pass, not three.
  const n = await matchCount(db, match, SEARCH_SCORE_MAX + 1)
  if (n <= SEARCH_WINDOW) return rows
  const wider = await run(SEARCH_SCORE_MAX)
  if (wider.length >= enough || opts.contentType || n <= SEARCH_SCORE_MAX) return wider
  return searchDriver(opts, () => '') ? run(null) : wider
}

/** Matches of a MATCH expression, counted up to `cap` from the doclist (no bm25, no join). */
async function matchCount(db: D1Database, match: string, cap: number): Promise<number> {
  const r = await db.prepare(`SELECT count(*) AS n FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?1 LIMIT ?2)`).bind(match, cap).first<{ n: number }>()
  return r?.n ?? 0
}

export const searchChannels = (db: D1Database, q: string, school: string | undefined, limit: number) => {
  const like = `%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`
  // D1 refuses a LIKE pattern longer than 50 bytes. A text that long is a question, not a channel's name: no channels.
  if (new TextEncoder().encode(like).length > 50) return Promise.resolve([] as Channel[])
  return all<Channel>(db.prepare(`SELECT * FROM channels WHERE (name LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\')
    ${school ? 'AND school = ?3' : ''} ORDER BY band_rank, score DESC LIMIT ?2`).bind(...(school ? [like, limit, school] : [like, limit])))
}

/** Teachers, texts, topics, practices whose name or alias in any language contains the query. */
export const searchEntities = (db: D1Database, q: string, limit: number, type?: string) => {
  const like = `%${q.toLowerCase().replace(/[%_\\]/g, (m) => '\\' + m)}%`
  // same 50-byte LIKE limit: a sentence names no teacher, text or topic
  if (new TextEncoder().encode(like).length > 50) return Promise.resolve([] as Entity[])
  return all<Entity>(db.prepare(`SELECT ${ENTITY_COLS} FROM entities WHERE search LIKE ?1 ESCAPE '\\'
    ${type ? 'AND type = ?3' : ''} ORDER BY count DESC LIMIT ?2`).bind(...(type ? [like, limit, type] : [like, limit])))
}

// ------------------------------------------------------------------ search page: "Newest", upload date, related names
// Plans checked with EXPLAIN QUERY PLAN on the local copy (1.6M videos), 2026-11-23:
//   recentWalkStmt       SEARCH videos USING INDEX idx_videos_recent (published_at>?)   (≤ WALK_MAX rows; once per 10
//                        minutes for everyone, search/data.ts recentWalk)
//   ftsAmongStmt         SCAN video_fts VIRTUAL TABLE INDEX 0:M… · LIST SUBQUERY (json_each): the query's doclist only
//                        (ranked: + bm25, the cost of an ordinary search)
//   searchPool           the windowed keyword search, ids and dates (≤ SEARCH_POOL_MAX rows)
//   matchesMoreThan      SCAN video_fts VIRTUAL TABLE INDEX 0:M… (the doclist, ≤ cap + 1 rows)
//   taggedAmongStmt      SEARCH video_entities USING COVERING INDEX idx_video_entities_video (video_id=? AND type=? AND slug=?)
//   topicsOfVideosStmt   SEARCH ve USING INDEX idx_video_entities_video (video_id=?) per id (≤ 24 ids) · SEARCH e USING
//                        INDEX sqlite_autoindex_entities_1 (type=? AND slug=?)

/** The recent walk covers this many days back (the "this month" filter is 30) … */
export const WALK_DAYS = 32
/** … or this many videos, whichever is less (about two weeks of uploads in 2026-11). */
export const WALK_MAX = 8000

/** The newest videos with their FTS rowids (as decimal strings: the 63-bit hash does not survive a JS number), newest
 *  first. Live and upcoming streams included, as keyword search keeps them. */
export const recentWalkStmt = (db: D1Database, since: string) =>
  db
    .prepare(`SELECT video_id, channel_id, CAST(fts_rowid AS TEXT) AS rid, published_at, duration_sec FROM videos
      WHERE published_at >= ?1 AND fts_rowid IS NOT NULL ORDER BY published_at DESC LIMIT ?2`)
    .bind(since, WALK_MAX)

/**
 * Which of these FTS rows (rowids as decimal strings, videos.fts_rowid) match the query. Unranked it reads only the
 * query's doclist; ranked it adds bm25 order (the cost of an ordinary search). The unary + keeps the list out of the FTS
 * index constraint: as a constraint FTS5 runs the whole MATCH again for every rowid (seconds). The list goes in as JSON
 * text built from the strings, so SQLite reads each rowid as a 64-bit integer. null when the query has no searchable
 * term or the list is empty.
 */
export function ftsAmongStmt(db: D1Database, q: string, rids: string[], ranked: boolean): D1PreparedStatement | null {
  const match = ftsQuery(q)
  const list = rids.filter((r) => /^-?\d{1,19}$/.test(r))
  if (!match || !list.length) return null
  return db
    .prepare(`SELECT CAST(rowid AS TEXT) AS rid FROM video_fts WHERE video_fts MATCH ?1 AND +rowid IN (SELECT value FROM json_each(?2))${ranked ? ` ORDER BY bm25(video_fts, ${FTS_WEIGHTS})` : ''} LIMIT ?3`)
    .bind(match, `[${list.join(',')}]`, list.length)
}

/** The best keyword matches (≤ SEARCH_POOL_MAX, search order) inside the filters, ids and upload dates only. */
export const searchPool = (db: D1Database, q: string, opts: Omit<SearchOpts, 'limit' | 'offset' | 'enough'>) =>
  searchRows<{ video_id: string; published_at: string | null }>(db, q, { ...opts, limit: SEARCH_POOL_MAX, offset: 0, capped: true }, 'v.video_id, v.published_at')

/** Does the query match more than `cap` rows (so a capped search may have left matches out)? The doclist only. */
export async function matchesMoreThan(db: D1Database, q: string, cap: number): Promise<boolean> {
  const match = ftsQuery(q)
  if (!match) return false
  // a sampled phrase (ftsSample) is counted in its share of the index and scaled up
  const sample = ftsSample(match)
  const r = await db.prepare(`SELECT count(*) AS n FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?1${ftsRange(sample)} LIMIT ?2)`).bind(match, Math.ceil((cap + 1) / sample)).first<{ n: number }>()
  return (r?.n ?? 0) * sample > cap
}

/** Which of these videos (≤ 150 ids) carry the entity: the search page's "about it" signal. One probe per id on
 *  idx_video_entities_video (video_id, type, slug). */
export const taggedAmongStmt = (db: D1Database, type: string, slug: string, ids: string[]) =>
  db
    .prepare(`SELECT video_id FROM video_entities WHERE video_id IN (SELECT value FROM json_each(?3)) AND type = ?1 AND slug = ?2`)
    .bind(type, slug, JSON.stringify(ids.slice(0, 150)))

/** Names on these videos (≤ 24 ids), with how many of them carry each: the search page's related names. */
export function topicsOfVideosStmt(db: D1Database, ids: string[]): D1PreparedStatement {
  const list = ids.slice(0, 24)
  return db
    .prepare(`SELECT ${E_ENTITY_COLS}, COUNT(*) AS n FROM video_entities ve JOIN entities e ON e.type = ve.type AND e.slug = ve.slug
      WHERE ve.video_id IN (${list.map((_, i) => `?${i + 1}`).join(',')}) GROUP BY ve.type, ve.slug ORDER BY n DESC LIMIT 60`)
    .bind(...list)
}

// ------------------------------------------------------------------ per-type counts (the cron's, lib/ctype)

/**
 * Videos per content type, for the content-type line's counts and for choosing which index drives a filtered list
 * (lib/ctype scanPlan). Thirteen counts over idx_videos_type_rank ranges, index only, one statement at a time so that
 * visitors' queries run in between (the largest, teaching, is about 0.8M index entries: 20 ms locally). Only the cron
 * calls this, once per export (index.tsx refreshTypeCounts); requests read the stored result and never count.
 */
export async function countTypes(db: D1Database): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const t of VIDEO_TYPES) {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM videos WHERE content_type = ?1`).bind(t).first<{ n: number }>()
    out[t] = r?.n ?? 0
  }
  return out
}

// ------------------------------------------------------------------ meta

/** meta rows, cached 60 s per isolate.
 *  Only the finished rows are cached, never the pending promise. In Workers, I/O belongs to the request that started it:
 *  when that request ends first (a page served from the edge cache, a visitor who closed the tab) the read is cancelled
 *  and its promise never settles, so every later request awaiting a shared promise would hang until the cache expired. */
let metaCache: { at: number; value: Record<string, string> } | null = null
export async function meta(db: D1Database): Promise<Record<string, string>> {
  if (metaCache && Date.now() - metaCache.at < 60_000) return metaCache.value
  try {
    const rows = await all<{ key: string; value: string }>(db.prepare(`SELECT key, value FROM meta LIMIT 100`))
    const value = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, string>
    metaCache = { at: Date.now(), value }
    return value
  } catch {
    return {}
  }
}
