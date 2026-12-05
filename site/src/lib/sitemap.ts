// The sitemap (finding F19): what search engines are told exists. A crawler that only follows links reaches 1,200
// videos per list and a popularity-biased sliver of the rest; the sitemap names every teacher, text, topic, practice,
// tradition, school, spoken language, content type, channel and series page, and the best TOP_VIDEOS videos by rank.
//
// Built by the cron (ai/worker.ts) into the R2 bucket (SUBS, under sitemaps/), never on a request: one bounded step per
// cron run, each ONE D1 query of at most STEP_ROWS rows, walked by keyset over an index (never OFFSET, never a scan:
// the live database answers one query at a time). Each step writes one finished child file (≤ STEP_ROWS addresses, far
// under the 50,000 a sitemap may hold) under the build's own prefix, then the build's state. When the last step is done
// the index (sitemaps/current.json) is switched to the new build at once and builds older than the previous one are
// deleted. A new build starts at most once a New York day, when the published one is from an earlier day.
//
// One full build reads about (entities) + (channels) + (series visited) + (TOP_VIDEOS videos plus the restricted and
// live ones skipped among them) rows: on the 11-27 library 84,278 + 3,704 + 101,104 + ~100,800 ≈ 290k rows in ~57 steps
// (about 5 hours at one step per 5-minute run). current.json records the exact count of each build (`rows`).
//
// Files hold paths after an ORIGIN placeholder: the cron has no request, and the host is not final yet. The routes
// (index.tsx) put the request's origin in (lib/origin.ts publicOrigin: SITE_ORIGIN; lib/https.ts sends every other host there), so a new domain needs no rebuild.
import { VIDEO_TYPES } from './ctype'
import { feedSql } from './db'
import { etDay, SCHOOLS } from './format'
import { channelHref, entityHref } from './paths'

export const PREFIX = 'sitemaps/'
const CURRENT = `${PREFIX}current.json`
const WORK = `${PREFIX}work.json`
const BUILDS = `${PREFIX}b/`
/** Rows one cron step reads at most (one query). */
export const STEP_ROWS = 5000
/** The best videos by rank that the sitemap lists. */
export const TOP_VIDEOS = 100_000
/** The sitemap protocol's limit per file. */
export const MAX_URLS = 50_000
/** Stands for the site's origin in a stored file; the route replaces it. */
export const ORIGIN = '{O}'
/** What an entity or series route accepts (index.tsx): longer ids answer 404, so they are not listed. */
const SLUG_MAX = 80
const SERIES_ID_MAX = 64
const TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan']
const STATIC_PAGES = ['/', '/texts', '/teachers', '/topics', '/languages', '/browse', '/live', '/about', '/privacy', '/terms']

export type SitemapFile = { name: string; n: number }
/** The published sitemap: which build the routes serve and its files. */
export type Published = { build: string; day: string; at: string; files: SitemapFile[]; rows: number; urls: number }
type Phase = 'pages' | 'entities' | 'channels' | 'series' | 'videos' | 'publish'
const PHASES: Phase[] = ['pages', 'entities', 'channels', 'series', 'videos', 'publish']
/** A build in progress: where its next step starts. */
export type Work = { build: string; day: string; phase: Phase; cursor: (string | number)[] | null; part: number; files: SitemapFile[]; rows: number; videos: number; startedAt: string }
export type SitemapEnv = { DB: D1Database; SUBS: R2Bucket }
export type StepResult = { state: 'fresh' | 'step' | 'published'; phase?: Phase; file?: string; urls?: number; rows?: number }

const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]!)

/** One child file: a urlset of paths after the ORIGIN placeholder. */
export function urlsetXml(paths: string[]): string {
  if (paths.length > MAX_URLS) throw new Error(`a sitemap holds at most ${MAX_URLS} addresses`)
  const urls = paths.map((p) => `<url><loc>${ORIGIN}${xmlEscape(p)}</loc></url>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

/** The index of a published build, with absolute addresses on `origin`. */
export function indexXml(origin: string, p: Published): string {
  const items = p.files.map((f) => `<sitemap><loc>${xmlEscape(`${origin}/sitemaps/${p.build}/${f.name}.xml`)}</loc><lastmod>${p.at}</lastmod></sitemap>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</sitemapindex>\n`
}

/** A stored child file with the origin put in. */
export const withOrigin = (xml: string, origin: string) => xml.split(ORIGIN).join(xmlEscape(origin))

/** The R2 key of one child file of one build. */
export const fileKey = (build: string, name: string) => `${BUILDS}${build}/${name}.xml`
export const BUILD_RE = /^\d{8}$/
export const FILE_RE = /^(?:pages|entities|channels|series|videos)-\d{3}$/

async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = await bucket.get(key)
  if (!obj) return null
  try {
    return JSON.parse(await obj.text()) as T
  } catch {
    return null
  }
}
export const published = (bucket: R2Bucket) => readJson<Published>(bucket, CURRENT)

/** Rows a statement read: D1's own count when it gives one, else the rows it returned. */
const rowsRead = (r: D1Result<unknown>) => {
  const n = (r.meta as { rows_read?: number } | undefined)?.rows_read
  return typeof n === 'number' && n >= 0 ? n : (r.results?.length ?? 0)
}

type Step = { paths: string[]; cursor: (string | number)[] | null; done: boolean; rows: number }

/** One phase's next step: at most STEP_ROWS rows from one index, after `cursor`. */
async function runPhase(db: D1Database, w: Work): Promise<Step> {
  const c = w.cursor
  switch (w.phase) {
    case 'pages': {
      // the fixed pages, then the spoken languages the library has (the stats the exporter keeps in meta: one row)
      const r = await db.prepare(`SELECT value FROM meta WHERE key = 'language_stats'`).all<{ value: string }>()
      let langs: string[] = []
      try {
        langs = Object.keys(JSON.parse(r.results?.[0]?.value ?? '{}') as Record<string, unknown>).filter((l) => /^[a-z]{2,3}$/.test(l)).sort()
      } catch {
        langs = []
      }
      const paths = [
        ...STATIC_PAGES,
        ...TRADITIONS.map((t) => `/tradition/${t}`),
        ...Object.keys(SCHOOLS).map((s) => `/s/${s}`),
        ...VIDEO_TYPES.map((t) => `/c/${t}`),
        ...langs.map((l) => `/language/${l}`),
      ]
      return { paths, cursor: null, done: true, rows: rowsRead(r) }
    }
    case 'entities': {
      // the primary key's own index, covering: (type, slug) after the last one written
      const [type, slug] = (c as [string, string] | null) ?? ['', '']
      const r = await db.prepare(`SELECT type, slug FROM entities WHERE (type, slug) > (?1, ?2) ORDER BY type, slug LIMIT ?3`).bind(type, slug, STEP_ROWS).all<{ type: string; slug: string }>()
      const rows = r.results ?? []
      const last = rows[rows.length - 1]
      return { paths: rows.filter((e) => e.slug.length <= SLUG_MAX).map(entityHref), cursor: last ? [last.type, last.slug] : c, done: rows.length < STEP_ROWS, rows: rowsRead(r) }
    }
    case 'channels': {
      const [id] = (c as [string] | null) ?? ['']
      const r = await db.prepare(`SELECT channel_id, handle FROM channels WHERE channel_id > ?1 AND site_videos > 0 ORDER BY channel_id LIMIT ?2`).bind(id, STEP_ROWS).all<{ channel_id: string; handle: string | null }>()
      const rows = r.results ?? []
      const last = rows[rows.length - 1]
      return { paths: rows.map((x) => channelHref(x.handle, x.channel_id)), cursor: last ? [last.channel_id] : c, done: rows.length < STEP_ROWS, rows: rowsRead(r) }
    }
    case 'series': {
      // a "series" of one video is not a series (the watch page shows no series box for it): not listed
      const [id] = (c as [string] | null) ?? ['']
      const r = await db.prepare(`SELECT series_id FROM series WHERE series_id > ?1 AND n_videos > 1 ORDER BY series_id LIMIT ?2`).bind(id, STEP_ROWS).all<{ series_id: string }>()
      const rows = r.results ?? []
      const last = rows[rows.length - 1]
      return { paths: rows.filter((x) => x.series_id.length <= SERIES_ID_MAX).map((x) => `/series/${encodeURIComponent(x.series_id)}`), cursor: last ? [last.series_id] : c, done: rows.length < STEP_ROWS, rows: rowsRead(r) }
    }
    case 'videos': {
      // best first along idx_videos_rank (rank_score DESC, published_at DESC, then rowid as the index stores it); the
      // keyset starts at the last row written. Restricted videos and live and upcoming streams are left out (lists never
      // show them); a stale "upcoming" one is an ordinary video (lib/db feedSql).
      const want = Math.min(STEP_ROWS, TOP_VIDEOS - w.videos)
      const where = c ? `(rank_score, published_at) <= (?1, ?2) AND NOT (rank_score = ?1 AND published_at = ?2 AND rowid <= ?3) AND` : ''
      const sql = `SELECT rowid AS r, video_id, rank_score AS s, published_at AS p FROM videos INDEXED BY idx_videos_rank
        WHERE ${where} restricted = 0 AND ${feedSql()}
        ORDER BY rank_score DESC, published_at DESC, rowid LIMIT ?4`
      const r = await db.prepare(sql).bind(c?.[0] ?? 0, c?.[1] ?? '', c?.[2] ?? 0, want).all<{ r: number; video_id: string; s: number; p: string }>()
      const rows = r.results ?? []
      const last = rows[rows.length - 1]
      const videos = w.videos + rows.length
      return { paths: rows.map((x) => `/v/${x.video_id}`), cursor: last ? [last.s, last.p, last.r] : c, done: rows.length < want || videos >= TOP_VIDEOS, rows: rowsRead(r) }
    }
    default:
      return { paths: [], cursor: null, done: true, rows: 0 }
  }
}

/** Delete every build but `keep` (the new one and the one before it). */
async function dropOldBuilds(bucket: R2Bucket, keep: Set<string>): Promise<void> {
  const listed = await bucket.list({ prefix: BUILDS, delimiter: '/' })
  for (const prefix of listed.delimitedPrefixes ?? []) {
    const build = prefix.slice(BUILDS.length).replace(/\/$/, '')
    if (keep.has(build)) continue
    let cursor: string | undefined
    do {
      const page = await bucket.list({ prefix, cursor })
      if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key))
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
}

/**
 * One cron run's share of the sitemap: nothing when today's (New York) sitemap is published; otherwise the next step
 * of the build in progress, starting one when there is none. Every step writes its file before its state, so a run cut
 * short is simply done again by the next one (the file's name depends only on the step).
 */
export async function sitemapStep(env: SitemapEnv, now = Date.now()): Promise<StepResult> {
  const bucket = env.SUBS
  const day = etDay(new Date(now))
  let w = await readJson<Work>(bucket, WORK)
  if (!w) {
    const cur = await published(bucket)
    if (cur && cur.day >= day) return { state: 'fresh' }
    w = { build: day.replace(/-/g, ''), day, phase: 'pages', cursor: null, part: 0, files: [], rows: 0, videos: 0, startedAt: new Date(now).toISOString() }
  }
  if (w.phase === 'publish') {
    const prev = await published(bucket)
    const urls = w.files.reduce((a, f) => a + f.n, 0)
    const p: Published = { build: w.build, day: w.day, at: new Date(now).toISOString(), files: w.files, rows: w.rows, urls }
    await bucket.put(CURRENT, JSON.stringify(p), { httpMetadata: { contentType: 'application/json' } })
    await bucket.delete(WORK)
    await dropOldBuilds(bucket, new Set([p.build, ...(prev && prev.build !== p.build ? [prev.build] : [])])).catch((err) => console.error('sitemap cleanup', String(err).slice(0, 160)))
    return { state: 'published', urls, rows: w.rows }
  }
  const step = await runPhase(env.DB, w)
  const phase = w.phase
  let file: string | undefined
  if (step.paths.length) {
    const part = w.part + 1
    file = `${phase}-${String(part).padStart(3, '0')}`
    await bucket.put(fileKey(w.build, file), urlsetXml(step.paths), { httpMetadata: { contentType: 'application/xml; charset=utf-8' } })
    w = { ...w, part, files: [...w.files.filter((f) => f.name !== file), { name: file, n: step.paths.length }] }
  }
  w = { ...w, rows: w.rows + step.rows, cursor: step.cursor, videos: phase === 'videos' ? w.videos + step.paths.length : w.videos }
  if (step.done) w = { ...w, phase: PHASES[PHASES.indexOf(phase) + 1], cursor: null, part: 0 }
  await bucket.put(WORK, JSON.stringify(w), { httpMetadata: { contentType: 'application/json' } })
  return { state: 'step', phase, file, urls: step.paths.length, rows: step.rows }
}
