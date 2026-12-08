// Anonymous usage statistics: validation, daily aggregates and their read-out. Client: public/beacon.js (navigator.sendBeacon
// to POST /api/b, routes in lib/stats-routes.ts). Tables: migrations-users/0003_stats.sql, in the USERS database and never
// in the library's DB (one query at a time there, and busy with pages). Privacy page: i18n privacy.stats.*.
// Ported from FashionTube's lib/behavior.ts (its viewing statistics), with visits added.
//
// What is stored, all as daily totals (ET days) and nothing per person:
//  - playback, per video: plays, seconds played, plays that reached the end, 30-second segments played, replayed and
//    skipped (watch page); the same plays per video and interface language;
//  - clicks: search words -> opened video, a teacher's / text's / subject's / practice's / channel's / series' page ->
//    opened video, a name on a watch page -> that name's page, a watch page's related talks -> opened video;
//  - the AI's entrances (ENTRY_KEYS below): how often each was shown or used;
//  - visits: page views per kind of page and interface language; visitors and new visitors (the browser keeps the day it
//    was last counted and the day it was first counted, in local storage, and says "first page view today" or "first
//    ever" with a page view: the server only adds 1); per country (Cloudflare's two-letter code) and device class (from
//    the window's width); per other site's host name for arrivals; per ?utm_source= / ?ref= tag.
// No IP, no cookie, no id, no user agent is stored. The IP is used only for a per-minute flood limit (this isolate's
// memory, and the key of the rate-limit binding: lib/rate.ts, class beacon) and is never written anywhere.
// Only real browsers are counted: the counts come from a script the page runs, so a client that fetches pages without
// running them (most crawlers) is never counted, and a request that names itself as a bot is dropped.
//
// YouTube API Services (https://developers.google.com/youtube/terms/developer-policies):
//  - III.E.4 Made For Kids: "For each video that is designated Made For Kids, API Clients must turn off tracking".
//    Nothing at all is sent from a watch page unless its video is known not to be made for kids (videos.made_for_kids
//    = 0, as the page's data says; public/beacon.js): no playback, no click, no page view. A click that opens a video is
//    counted only once that video's own page has loaded and said so (the browser keeps the click for two minutes until
//    then). The server checks nothing against the library's DB (no read of the main database per beacon): it relies on
//    the page, as the page relies on the stored flag.
//  - III.E.4 derived data: these are counts of our own viewers' sessions measured by our page, never combined with
//    YouTube statistics (views, likes) and never displayed as or instead of YouTube data.
//  - III.A.2 / II: disclosed on /privacy (what, why, retention), not used for secondary purposes, kept 13 months.
import { etDay } from './format'
import { isLang } from '../i18n'
import { ENTRY_KEYS } from '../ai/entry'

export const BH_RETENTION_DAYS = 395 // ~13 months (the privacy page says 13 months)
export const SEG_SECONDS = 30
export const SEG_MAX = 480 // 4 hours of 30-second buckets; later positions fold into the last bucket
export const MAX_BODY = 16_384
/** Events read from one beacon. */
export const MAX_EVENTS = 20
/** Videos with watch events in one beacon: a watch page plays its own video only. */
export const MAX_WATCH_VIDEOS = 1
/** Clicks in one beacon: a chip click sends its beacon at once; the clicks that opened a video arrive with its page. */
export const MAX_CLICKS = 4
/** Seconds played one beacon adds: one flush covers at most an hour of playback. */
export const MAX_BEACON_S = 3600
/** Page views in one beacon: the browser sends each one at once. */
export const MAX_PAGE_VIEWS = 1
/** Uses of one entrance one beacon may add (a page view taps a few questions at most), and entrances per beacon. */
export const MAX_ENTRY_PER_KEY = 5
export const MAX_ENTRY_KEYS = 4
/** Rows one beacon can write at most: a page view 4 (page, where, ref, utm), a video 2 (video, video + language), the
 *  clicks and the entrances one each. */
export const MAX_ROWS_PER_BEACON = 4 + 2 * MAX_WATCH_VIDEOS + MAX_CLICKS + MAX_ENTRY_KEYS

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
/** A name's URL slug (export_d1.py slugify: letters with their marks in any script, digits, '-'; NFC). */
const SLUG = '[\\p{L}\\p{M}\\p{N}_\\u200c\\u200d-]{1,120}'
/** A page a video can be opened from: a name's (type:slug), a channel's (channel:UC…) or a series' (series:<id>). */
const ENTITY_KEY_RE = new RegExp(`^(?:(?:teacher|text|topic|practice):${SLUG}|channel:UC[A-Za-z0-9_-]{22}|series:[A-Za-z0-9_-]{1,64})$`, 'u')
/** A name on a watch page (a teacher, text, subject or practice). */
const CHIP_KEY_RE = new RegExp(`^(?:teacher|text|topic|practice):${SLUG}$`, 'u')

export type ClickSrc = 'search' | 'entity' | 'chip' | 'related'
export type WatchEv = { t: 'w'; v: string; play: number; s: number; end: number; sw: number[]; sr: number[]; ss: number[] }
export type ClickEv = { t: 'c'; src: ClickSrc; k: string; target: string; pos: number }
/** One use of an AI entrance (k: one of ENTRY_KEYS). */
export type EntryEv = { t: 'a'; k: string }
/** One page view. k: the kind of page; n: 0 = seen before today, 1 = first page view today, 2 = first ever (also the
 *  first today); dev: from the window's width; ref: the other site's host ('' none, or this site's); utm: a tag. */
export type PageEv = { t: 'p'; k: PageKind; n: 0 | 1 | 2; dev: Device; ref: string; utm: string | null }
export type BeaconEv = WatchEv | ClickEv | EntryEv | PageEv

const ENTRY = new Set(ENTRY_KEYS)

// ---------------------------------------------------------------- the switch, kinds of page, devices

/** BEHAVIOR_LOG: on unless "off" (also "0", "false"). Off, POST /api/b accepts and drops, and pages do not load the
 *  beacon (views/layout.tsx; the edge cache's key carries the switch). */
export const statsOn = (env: { BEHAVIOR_LOG?: string }) => !['off', '0', 'false'].includes(String(env.BEHAVIOR_LOG ?? 'on').trim().toLowerCase())

export const PAGE_KINDS = ['home', 'watch', 'teacher', 'text', 'topic', 'practice', 'channel', 'series', 'list', 'search', 'ask', 'learn', 'about', 'other'] as const
export type PageKind = (typeof PAGE_KINDS)[number]
const KINDS = new Set<string>(PAGE_KINDS)
/** Pages that list talks by a facet: browse, schools, content types, traditions, languages, the indexes, live. */
const LIST_PAGES = new Set(['browse', 'school', 'content', 'tradition', 'language', 'languages', 'texts', 'teachers', 'topics', 'live'])
const ABOUT_PAGES = new Set(['about', 'privacy', 'terms', 'agents'])
const NAME_TYPES = new Set(['teacher', 'text', 'topic', 'practice'])

/** The kind of page counted for a page view, from the layout's page (body[data-page]) and the path. */
export function pageKindOf(page: string, path: string): PageKind {
  if (page === 'entity') {
    const type = /^\/([a-z]+)\//.exec(path)?.[1] ?? ''
    return NAME_TYPES.has(type) ? (type as PageKind) : 'other'
  }
  if (page === 'learn-course') return 'learn'
  if (LIST_PAGES.has(page)) return 'list'
  if (ABOUT_PAGES.has(page)) return 'about'
  // home, watch, channel, series, search, ask, learn; anything else (the visitor's own lists, account, passes, errors)
  return KINDS.has(page) ? (page as PageKind) : 'other'
}

export type Device = 'mobile' | 'tablet' | 'desktop' | 'unknown'
/** The site's own layouts (public/app.css): the phone layout below 768 px, the wide one from 1280 px. */
export function deviceOf(width: unknown): Device {
  const w = typeof width === 'number' ? width : Number(width)
  if (!Number.isFinite(w) || w < 120 || w > 20_000) return 'unknown'
  return w < 768 ? 'mobile' : w < 1280 ? 'tablet' : 'desktop'
}

/** Cloudflare's country of the request (request.cf.country): two letters (T1 = Tor), XX when unknown. */
export function countryOf(cf: unknown): string {
  const c = (cf as { country?: unknown } | null | undefined)?.country
  return typeof c === 'string' && /^(?:[A-Z]{2}|T1)$/.test(c) ? c : 'XX'
}

const HOST_RE = /^(?=.{3,100}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/
/** The other site's host as stored: lower case, no "www.", no port; '' for none or this site's own hosts; 'other' for
 *  something that is not a host name (an IP address, a garbled value). Never a path or a query. */
export function refHost(raw: unknown, own: string[] = []): string {
  if (typeof raw !== 'string') return ''
  let h = raw.trim().toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '')
  if (!h) return ''
  if (h.length > 253) return 'other'
  h = h.replace(/^www\./, '')
  if (own.some((o) => o.toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '') === h)) return ''
  if (!HOST_RE.test(h) || /^[\d.]+$/.test(h)) return 'other'
  return h
}

/** A campaign tag (?utm_source= or ?ref=): a short slug, else nothing. */
export function utmTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9._-]{0,39}$/.test(s) ? s : null
}

// ---------------------------------------------------------------- bots and floods

const BOT_UA = /bot|crawl|spider|slurp|archiver|fetch|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|curl|wget|python|httpclient|okhttp|axios|go-http|java\/|libwww|scrapy|monitor|uptime/i

/** Obvious non-humans: bot-like or missing user agent, cross-site posts. */
export function looksAutomated(h: (name: string) => string | undefined, host: string): boolean {
  const ua = h('user-agent') ?? ''
  if (ua.length < 20 || BOT_UA.test(ua)) return true
  const site = h('sec-fetch-site')
  if (site && site !== 'same-origin') return true
  const origin = h('origin')
  if (origin) {
    try {
      if (new URL(origin).host !== host) return true
    } catch {
      return true
    }
  }
  return false
}

/** Per-isolate flood limit (in memory only; nothing is stored). ~30 beacons per IP per minute. */
const hits = new Map<string, number>()
let windowStart = 0
export function overLimit(ip: string, perMinute = 30, now = Date.now()): boolean {
  if (now - windowStart > 60_000) {
    hits.clear()
    windowStart = now
  }
  const n = (hits.get(ip) ?? 0) + 1
  hits.set(ip, n)
  if (hits.size > 50_000) hits.clear() // memory guard
  return n > perMinute
}

// ---------------------------------------------------------------- parsing

const int = (v: unknown, min: number, max: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : min
}
const buckets = (v: unknown): number[] => {
  if (!Array.isArray(v)) return []
  const out = new Set<number>()
  for (const x of v.slice(0, SEG_MAX)) {
    const n = Number(x)
    if (Number.isInteger(n) && n >= 0) out.add(Math.min(n, SEG_MAX - 1))
  }
  return [...out]
}

/** Search words as stored: NFKC, lowercase, single spaces, ≤ 100 chars; null for things that look personal
 *  (email address, phone or card number, URL) or empty. */
export function normQuery(q: unknown): string | null {
  if (typeof q !== 'string') return null
  const s = q
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
  if (!s) return null
  if (/\S+@\S+\.\S+/.test(s) || looksLikePhoneOrCard(s) || /https?:\/\/|www\./.test(s)) return null
  return s
}

/** A run of digits and separators with 9+ digits (phone, card), unless every number in it is a year
 *  ("1990-1999", "2024 2025" stay searchable). */
function looksLikePhoneOrCard(s: string): boolean {
  return (s.match(/\d[\d\s().+-]{6,}\d/g) ?? []).some((run) => {
    if (run.replace(/\D/g, '').length < 9) return false
    return !run.split(/\D+/).filter(Boolean).every((n) => /^(1[89]|20)\d\d$/.test(n))
  })
}

/** Body of POST /api/b: {"e": [...], "l": "<interface language>"} with watch ("w"), click ("c"), AI entrance ("a") and
 *  page view ("p") events. Invalid events are dropped; lang is null unless it is one of the 8 interface languages. */
export function readBeacon(text: string): { events: BeaconEv[]; lang: string | null } {
  const none = { events: [] as BeaconEv[], lang: null }
  if (!text || text.length > MAX_BODY) return none
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return none
  }
  const list = (body as { e?: unknown })?.e
  if (!Array.isArray(list)) return none
  const l = (body as { l?: unknown }).l
  const out: BeaconEv[] = []
  const watched = new Set<string>()
  let clicks = 0
  let views = 0
  const entries = new Map<string, number>()
  for (const raw of list.slice(0, MAX_EVENTS)) {
    if (!raw || typeof raw !== 'object') continue
    const e = raw as Record<string, unknown>
    if (e.t === 'w' && typeof e.v === 'string' && VIDEO_ID_RE.test(e.v)) {
      if (!watched.has(e.v) && watched.size >= MAX_WATCH_VIDEOS) continue
      const ev: WatchEv = {
        t: 'w',
        v: e.v,
        play: e.play ? 1 : 0,
        s: int(e.s, 0, 3600), // one flush covers at most an hour of playback
        end: e.end ? 1 : 0,
        sw: buckets(e.sw),
        sr: buckets(e.sr),
        ss: buckets(e.ss),
      }
      if (ev.play || ev.s || ev.end || ev.sw.length || ev.sr.length || ev.ss.length) {
        watched.add(ev.v)
        out.push(ev)
      }
    } else if (e.t === 'c' && clicks < MAX_CLICKS && (e.src === 'search' || e.src === 'entity' || e.src === 'chip' || e.src === 'related')) {
      // related: k = the video the click came from (a watch page's related talks), target = the video opened
      // chip: k = the name opened (type:slug), target = the video whose page it was on
      const target = typeof e.target === 'string' && VIDEO_ID_RE.test(e.target) ? e.target : null
      const k =
        e.src === 'search' ? normQuery(e.k)
        : e.src === 'related' ? (typeof e.k === 'string' && VIDEO_ID_RE.test(e.k) && e.k !== target ? e.k : null)
        : typeof e.k === 'string' && (e.src === 'chip' ? CHIP_KEY_RE : ENTITY_KEY_RE).test(e.k.normalize('NFC')) ? e.k.normalize('NFC') : null
      if (k && target) {
        clicks++
        out.push({ t: 'c', src: e.src, k, target, pos: int(e.pos, 0, 500) })
      }
    } else if (e.t === 'a' && typeof e.k === 'string' && ENTRY.has(e.k)) {
      const n = entries.get(e.k) ?? 0
      if (n < MAX_ENTRY_PER_KEY && (n > 0 || entries.size < MAX_ENTRY_KEYS)) {
        entries.set(e.k, n + 1)
        out.push({ t: 'a', k: e.k })
      }
    } else if (e.t === 'p' && views < MAX_PAGE_VIEWS && typeof e.k === 'string' && KINDS.has(e.k)) {
      views++
      const n = e.n === 2 || e.n === '2' ? 2 : e.n === 1 || e.n === '1' ? 1 : 0
      out.push({ t: 'p', k: e.k as PageKind, n, dev: deviceOf(e.w), ref: typeof e.r === 'string' ? e.r.slice(0, 260) : '', utm: utmTag(e.u) })
    }
  }
  return { events: out, lang: isLang(l) ? l : null }
}
/** The events of a beacon body (readBeacon without the language). */
export const parseBeacon = (text: string): BeaconEv[] => readBeacon(text).events

// ---------------------------------------------------------------- writing (one UPSERT per key, one batch per beacon)

/** Dense count array from bucket indexes ([0, 3] -> [1,0,0,1]). */
const dense = (idx: number[]): string => {
  if (!idx.length) return '[]'
  const a = new Array<number>(Math.max(...idx) + 1).fill(0)
  for (const i of idx) a[i] = 1
  return JSON.stringify(a)
}

/** Element-wise sum of the stored JSON array and a new one (FULL JOIN on the array index; SQLite ≥ 3.39).
 *  The ORDER BY sits inside the aggregate (SQLite ≥ 3.44): a subquery ORDER BY does not guarantee the order an aggregate
 *  sees its rows. */
const addArray = (col: string, param: string) =>
  `${col} = (SELECT json_group_array(n ORDER BY i) FROM (SELECT COALESCE(a.key, b.key) AS i, COALESCE(a.value, 0) + COALESCE(b.value, 0) AS n
    FROM json_each(bh_video_day.${col}) a FULL JOIN json_each(${param}) b ON a.key = b.key))`

export const SQL = {
  watch: `INSERT INTO bh_video_day (day, video_id, plays, watch_s, ends, seg_watch, seg_rewatch, seg_skip)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
  ON CONFLICT(day, video_id) DO UPDATE SET plays = plays + ?3, watch_s = watch_s + ?4, ends = ends + ?5,
    ${addArray('seg_watch', '?6')}, ${addArray('seg_rewatch', '?7')}, ${addArray('seg_skip', '?8')}`,
  click: `INSERT INTO bh_click_day (day, src, k, target, n, pos_sum) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT(day, src, k, target) DO UPDATE SET n = n + ?5, pos_sum = pos_sum + ?6`,
  lang: `INSERT INTO bh_video_lang_day (day, video_id, lang, plays) VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT(day, video_id, lang) DO UPDATE SET plays = plays + ?4`,
  visit: `INSERT INTO bh_visit_day (day, dim, val, views, visitors, new_visitors) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT(day, dim, val) DO UPDATE SET views = views + ?4, visitors = visitors + ?5, new_visitors = new_visitors + ?6`,
} as const

export type BeaconCtx = {
  /** the page's interface language (the beacon's "l"), else the one the request resolved to */
  lang?: string | null
  /** Cloudflare's country code of the request (countryOf) */
  country?: string | null
  /** this site's own host names: a referrer on one of them is no arrival from elsewhere */
  own?: string[]
}

/**
 * Write one beacon into the USERS database, all its rows in one batch. Nothing is looked up first: the page decides what
 * may be counted (header comment). Returns the number of rows written (D1 bills rows written: one per UPSERT), at most
 * MAX_ROWS_PER_BEACON.
 */
export async function writeBeacon(db: D1Database, events: BeaconEv[], o: BeaconCtx = {}, day = etDay()): Promise<number> {
  if (!events.length) return 0
  const lang = isLang(o.lang) ? o.lang : null
  const stmts: D1PreparedStatement[] = []
  // a page view: its kind and language, its country and device, and where it came from
  const pv = events.find((e): e is PageEv => e.t === 'p')
  if (pv) {
    const visitor = pv.n >= 1 ? 1 : 0
    const fresh = pv.n === 2 ? 1 : 0
    const row = (dim: string, val: string, views = 1) => stmts.push(db.prepare(SQL.visit).bind(day, dim, val, views, visitor, fresh))
    row('page', `${pv.k}|${lang ?? 'other'}`)
    row('where', `${o.country && /^(?:[A-Z]{2}|T1)$/.test(o.country) ? o.country : 'XX'}|${pv.dev}`)
    // arrivals only: from another site, or the first page view of the day (then "direct" when no other site sent it)
    const ref = refHost(pv.ref, o.own ?? [])
    if (ref) row('ref', ref)
    else if (visitor) row('ref', 'direct')
    if (pv.utm) row('utm', pv.utm)
  }
  // the AI's entrances: a daily total per entrance (no video, no name)
  const uses = new Map<string, number>()
  for (const e of events) if (e.t === 'a' && (uses.has(e.k) || uses.size < MAX_ENTRY_KEYS)) uses.set(e.k, Math.min(MAX_ENTRY_PER_KEY, (uses.get(e.k) ?? 0) + 1))
  // playback and clicks, merged per key inside the beacon so each key is one UPSERT
  const watch = new Map<string, { play: number; s: number; end: number; sw: Set<number>; sr: Set<number>; ss: Set<number> }>()
  const clicks = new Map<string, { src: string; k: string; target: string; n: number; pos: number }>()
  let secLeft = MAX_BEACON_S
  for (const e of events) {
    if (e.t === 'w') {
      if (!watch.has(e.v) && watch.size >= MAX_WATCH_VIDEOS) continue // readBeacon already holds to this; a caller may not
      const w = watch.get(e.v) ?? { play: 0, s: 0, end: 0, sw: new Set<number>(), sr: new Set<number>(), ss: new Set<number>() }
      w.play = Math.max(w.play, e.play)
      const sec = Math.min(Math.max(0, Math.floor(e.s) || 0), secLeft)
      secLeft -= sec
      w.s += sec
      w.end = Math.max(w.end, e.end)
      e.sw.forEach((i) => w.sw.add(i))
      e.sr.forEach((i) => w.sr.add(i))
      e.ss.forEach((i) => w.ss.add(i))
      watch.set(e.v, w)
    } else if (e.t === 'c') {
      const key = `${e.src}\u0001${e.k}\u0001${e.target}`
      if (!clicks.has(key) && clicks.size >= MAX_CLICKS) continue
      const c = clicks.get(key) ?? { src: e.src, k: e.k, target: e.target, n: 0, pos: 0 }
      if (c.n >= 3) continue // a page view cannot click the same thing more than a few times
      c.n += 1
      c.pos += e.pos
      clicks.set(key, c)
    }
  }
  for (const [v, w] of watch) {
    stmts.push(db.prepare(SQL.watch).bind(day, v, w.play, w.s, w.end, dense([...w.sw]), dense([...w.sr]), dense([...w.ss])))
    if (w.play && lang) stmts.push(db.prepare(SQL.lang).bind(day, v, lang, w.play))
  }
  for (const c of clicks.values()) stmts.push(db.prepare(SQL.click).bind(day, c.src, c.k, c.target, c.n, c.pos))
  for (const [k, n] of uses) stmts.push(db.prepare(SQL.click).bind(day, 'ai', k, '', n, 0))
  if (!stmts.length) return 0
  await db.batch(stmts)
  return stmts.length
}

/** Delete aggregates older than the retention window (the daily cron, pruneDue). Each a primary-key range on day. */
export async function pruneBehavior(db: D1Database, now = new Date()): Promise<void> {
  const cutoff = etDay(new Date(now.getTime() - BH_RETENTION_DAYS * 86_400_000))
  await db.batch(['bh_video_day', 'bh_video_lang_day', 'bh_click_day', 'bh_visit_day'].map((t) => db.prepare(`DELETE FROM ${t} WHERE day < ?1`).bind(cutoff)))
}
/** The cron run that prunes: once a day, the run that starts in the first five minutes of 04:00 New York time. */
export function pruneDue(scheduledMs: number): boolean {
  const d = new Date(scheduledMs)
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(d))
  return hour === 4 && d.getUTCMinutes() < 5
}

// ---------------------------------------------------------------- reading (the operator's POST /admin/stats only)

/** Each read: ?1 = the first day (YYYY-MM-DD), a primary-key range on `day` (only the days asked for are read). */
export const READ = {
  days: `SELECT day, SUM(views) AS views, SUM(visitors) AS visitors, SUM(new_visitors) AS new_visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'where' GROUP BY day ORDER BY day LIMIT 100`,
  page: `SELECT substr(val, 1, instr(val, '|') - 1) AS kind, SUM(views) AS views, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'page' GROUP BY kind ORDER BY views DESC, kind LIMIT 20`,
  lang: `SELECT substr(val, instr(val, '|') + 1) AS lang, SUM(views) AS views, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'page' GROUP BY lang ORDER BY views DESC, lang LIMIT 20`,
  country: `SELECT substr(val, 1, instr(val, '|') - 1) AS country, SUM(views) AS views, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'where' GROUP BY country ORDER BY visitors DESC, views DESC, country LIMIT 20`,
  device: `SELECT substr(val, instr(val, '|') + 1) AS device, SUM(views) AS views, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'where' GROUP BY device ORDER BY views DESC, device LIMIT 10`,
  ref: `SELECT val AS host, SUM(views) AS arrivals, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'ref' GROUP BY val ORDER BY visitors DESC, arrivals DESC, val LIMIT 20`,
  utm: `SELECT val AS tag, SUM(views) AS arrivals, SUM(visitors) AS visitors FROM bh_visit_day
    WHERE day >= ?1 AND dim = 'utm' GROUP BY val ORDER BY arrivals DESC, val LIMIT 20`,
  videos: `SELECT video_id, SUM(plays) AS plays, SUM(watch_s) AS watch_s, SUM(ends) AS ends FROM bh_video_day
    WHERE day >= ?1 GROUP BY video_id ORDER BY plays DESC, watch_s DESC, video_id LIMIT 20`,
  watch: `SELECT SUM(plays) AS plays, SUM(watch_s) AS watch_s, SUM(ends) AS ends, COUNT(DISTINCT video_id) AS videos FROM bh_video_day WHERE day >= ?1`,
  clicks: `SELECT src, SUM(n) AS n FROM bh_click_day WHERE day >= ?1 AND src <> 'ai' GROUP BY src ORDER BY n DESC, src LIMIT 10`,
  search: `SELECT k AS words, target AS video_id, SUM(n) AS n, SUM(pos_sum) AS pos_sum FROM bh_click_day
    WHERE day >= ?1 AND src = 'search' GROUP BY k, target ORDER BY n DESC, k, target LIMIT 20`,
  entity: `SELECT k AS page, target AS video_id, SUM(n) AS n, SUM(pos_sum) AS pos_sum FROM bh_click_day
    WHERE day >= ?1 AND src = 'entity' GROUP BY k, target ORDER BY n DESC, k, target LIMIT 20`,
  ai: `SELECT k AS entrance, SUM(n) AS n FROM bh_click_day WHERE day >= ?1 AND src = 'ai' GROUP BY k ORDER BY n DESC, k LIMIT 100`,
} as const

type Row = Record<string, string | number | null>
export type StatsReport = {
  days: number
  since: string
  until: string
  totals: { views: number; visitors: number; new_visitors: number; plays: number; watch_s: number; ends: number; videos: number }
  per_day: { day: string; views: number; visitors: number; new_visitors: number }[]
  page: Row[]
  lang: Row[]
  country: Row[]
  device: Row[]
  ref: Row[]
  utm: Row[]
  videos: { video_id: string; plays: number; watch_s: number; ends: number; completion: number | null }[]
  clicks: Row[]
  search: Row[]
  entity: Row[]
  ai: Row[]
}

/** Days asked for: ?days=N, default 7, at most 90 (today included). */
export const statsDays = (raw: string | null | undefined) => Math.max(1, Math.min(90, Number.parseInt(raw ?? '7', 10) || 7))

/** The operator's read-out of the last `days` ET days (today included): one batch of bounded reads on the USERS database. */
export async function statsReport(db: D1Database, days = 7, now = new Date()): Promise<StatsReport> {
  const d = statsDays(String(days))
  const since = etDay(new Date(now.getTime() - (d - 1) * 86_400_000))
  const keys = Object.keys(READ) as (keyof typeof READ)[]
  const res = await db.batch<Row>(keys.map((k) => db.prepare(READ[k]).bind(since)))
  const r = Object.fromEntries(keys.map((k, i) => [k, (res[i]?.results ?? []).map((x) => ({ ...x }))])) as Record<keyof typeof READ, Row[]>
  const num = (v: unknown) => Number(v ?? 0) || 0
  const perDay = r.days.map((x) => ({ day: String(x.day), views: num(x.views), visitors: num(x.visitors), new_visitors: num(x.new_visitors) }))
  const w = r.watch[0] ?? {}
  // with an average position where a click has one
  const withPos = (rows: Row[]) => rows.map(({ pos_sum, ...x }) => ({ ...x, n: num(x.n), avg_pos: num(x.n) ? Math.round((num(pos_sum) / num(x.n)) * 10) / 10 : null }))
  return {
    days: d,
    since,
    until: etDay(now),
    totals: {
      views: perDay.reduce((a, x) => a + x.views, 0),
      visitors: perDay.reduce((a, x) => a + x.visitors, 0),
      new_visitors: perDay.reduce((a, x) => a + x.new_visitors, 0),
      plays: num(w.plays),
      watch_s: num(w.watch_s),
      ends: num(w.ends),
      videos: num(w.videos),
    },
    per_day: perDay,
    page: r.page,
    lang: r.lang,
    country: r.country,
    device: r.device,
    ref: r.ref,
    utm: r.utm,
    videos: r.videos.map((x) => ({ video_id: String(x.video_id), plays: num(x.plays), watch_s: num(x.watch_s), ends: num(x.ends), completion: num(x.plays) ? Math.round((num(x.ends) / num(x.plays)) * 100) / 100 : null })),
    clicks: r.clicks,
    search: withPos(r.search),
    entity: withPos(r.entity),
    ai: r.ai,
  }
}

// ---------------------------------------------------------------- the translation hook (nothing calls it yet)

/** The `limit` most-played videos of the last `days` ET days, each with its plays per interface language, most first:
 *  for translating the most-watched talks into their viewers' languages. One statement, a primary-key range on day. */
export const HOT_LANGS = `SELECT video_id, SUM(n) AS plays, json_group_object(lang, n) AS langs
  FROM (SELECT video_id, lang, SUM(plays) AS n FROM bh_video_lang_day WHERE day >= ?1 GROUP BY video_id, lang)
  GROUP BY video_id ORDER BY plays DESC, video_id LIMIT ?2`
export type HotVideoLangs = { video_id: string; plays: number; langs: { lang: string; plays: number }[] }
export async function hotVideoLangs(db: D1Database, days = 7, limit = 50, now = new Date()): Promise<HotVideoLangs[]> {
  const d = Math.max(1, Math.min(31, Math.floor(days) || 1))
  const n = Math.max(1, Math.min(500, Math.floor(limit) || 1))
  const since = etDay(new Date(now.getTime() - (d - 1) * 86_400_000))
  const rows = await db.prepare(HOT_LANGS).bind(since, n).all<{ video_id: string; plays: number; langs: string }>()
  return (rows.results ?? []).map((r) => ({
    video_id: r.video_id,
    plays: r.plays,
    langs: Object.entries(JSON.parse(r.langs) as Record<string, number>)
      .map(([lang, plays]) => ({ lang, plays }))
      .sort((a, b) => b.plays - a.plays || a.lang.localeCompare(b.lang)),
  }))
}
