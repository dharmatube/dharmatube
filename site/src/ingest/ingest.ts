// Daily ingest, in the Worker: new uploads of the curated channels arrive by themselves, labelled with the pipeline's v2
// prompt and written as the export would write them. Off until INGEST_ENABLED = "1" and the DHARMATUBE_YOUTUBE_API_KEY
// secret exist (wrangler.jsonc, the INGEST_* block). The sister site FashionTube runs the same design (its
// site/src/ingest/ingest.ts); this one keeps DharmaTube's own rules (rules.ts, label.ts, write.ts).
//
// Each cron run (*/5, ai/worker.ts), under one KV lock (RL ingest:lock):
//   1. live      every 15 min: rows whose live_status is live or upcoming (exported or written here) are re-checked with
//                videos.list (50 ids a unit): live / soon-due upcoming every 15 min, later upcoming once a day, stale ones
//                (scheduled > 2 days ago) once a week. Gone / private / not embeddable -> taken down. Ended -> archive,
//                and an unlabelled one is queued for labelling (its row is rewritten once labelled).
//   2. fetch     videos.list for the uploads discovery found (50 a unit), then the export's rules: not public / not
//                embeddable / channel not on the curated list -> skipped; a Short (the UU duration rule of
//                pull_videos.apply_details) or anything under INGEST_MIN_SECONDS (Shorts run to 3 minutes and the API
//                cannot tell one from a long video) -> skipped without a model call; a live or upcoming stream -> written
//                now, unlabelled, like the export writes streams, and labelled once it has ended; a title naming an
//                excluded teacher as the speaker -> skipped before any model call; the rest -> queued for labelling.
//   3. discover  playlistItems.list of channels' uploads playlists (UU…, 1 unit a page of 50), the most overdue first,
//                each channel by how often it posts (uploads a day r over the last 14 days, interval 6 / r hours): core
//                channels within INGEST_CORE_HOURS..INGEST_CORE_MAX_HOURS (1..12 h), the others within
//                INGEST_REST_MIN_HOURS..INGEST_REST_MAX_HOURS (6..24 h), and a channel with no upload in 14 days every
//                INGEST_REST_IDLE_HOURS (48 h; core ones stay at the core maximum). On the 11-17 library (785 core, 2,919
//                other channels; 2,571 silent for 14 days) that is ~3,900 reads a day. When the
//                day's units cannot cover that, every channel waits longer in the same proportion (overdue = time since
//                its last read / its interval). Items published before INGEST_SINCE and ids already in videos or in
//                ingest_videos are not new. A page whose 50 items are all new is followed by the next (up to 4 pages).
//   4. fetch     again, for what this run discovered.
//   5. label     Workers AI through ai/provider.ts (the curator's model and fallback chain, reasoning_effort "none"),
//                10 videos a request, the v2 prompt and label_batch's validation. The day's spend is fenced before every
//                request with its worst case (input estimate x 1.5 + the whole output limit). A video missing from a
//                reply or invalid is asked again on a later run (3 tries), then written unlabelled, as the export
//                writes a video without a label. A request that fails as a whole ends the phase and costs no try.
//                Labelled -> the export's row, or skipped (commercial, dharma relevance <= 1, an excluded teacher's talk).
//   6. recheck   ingest-added videos up to INGEST_RECHECK_DAYS old, least recently checked first, INGEST_RECHECK_DAY a
//                day: gone / private / not embeddable -> taken down (D1 rows and counts, then vectors and R2 objects
//                through ai/purge.ts); view count and made-for-kids refreshed.
// Caps (a run stops cleanly at each): INGEST_UNITS_DAY (YouTube units per Pacific day, paced over the day so the units
// are spread across the runs; the key's project has 10,000 a day shared with pipeline/pull_videos.py, docs/RUNBOOK.md
// #ingest), INGEST_LABEL_DAILY_USD, INGEST_LABEL_DAILY_TOKENS and INGEST_LABEL_DAY (spend, tokens in + out, and videos
// sent to the model per ET day; each request is fenced with its worst case before it is sent), INGEST_ROWS_DAY (D1 rows written per ET day, as D1 reports them: index entries included). The embedding job
// picks new rows up by itself (embedded_at NULL). Usage lives in D1 ingest_usage; each run logs one {evt:"ingest"} line
// and leaves its outcome in ingest_state (last, last_ok, last_err), which the hourly health check reads (lib/health.ts
// ingestCheck) and the daily digest sums up (lib/digest.ts). Idempotent: a video id already in videos or ingest_videos is
// never discovered again, writes are upserts keyed by video id, and one KV lock keeps two runs from overlapping.
// Dry run (POST /admin/ingest?dry=1, or scripts/ingest-dry-run.mjs on a copy of D1): discovery and videos.list only,
// listing every upload it would queue, write or skip; nothing is written and no model is called.
// The ingest's own tables are created by the first run (SCHEMA below), so no migration is needed.
import { AiConfigError, getProvider, type Provider } from '../ai/provider'
import { PURGE_MAX_IDS, purgeDerived } from '../ai/purge'
import { numVar, type AiBindings } from '../ai/types'
import { etDay } from '../lib/format'
import { buildRequest, buildSlots, checkReplyObject, labelJson, parseReply, PER_REQUEST, PROMPT_VERSION, type Label, type Slots } from './label'
import { channelAllowed, liveStatus, RULES_VERSION, talkOf } from './rules'
import { addVideos, DESC_MAX, exportRow, removeVideos, runBatch, type ApiVideo, type Channel, type Exported } from './write'
import { cpSlice } from './py'

export type IngestEnv = AiBindings & {
  DHARMATUBE_YOUTUBE_API_KEY?: string // secret: `wrangler secret put DHARMATUBE_YOUTUBE_API_KEY`; sent as X-Goog-Api-Key, never logged
  INGEST_ENABLED?: string // "1" = on; anything else = the cron returns at once (no query, no fetch)
  INGEST_UNITS_DAY?: string
  INGEST_LABEL_DAILY_USD?: string
  INGEST_LABEL_DAILY_TOKENS?: string
  INGEST_LABEL_DAY?: string
  INGEST_ROWS_DAY?: string
  INGEST_SINCE?: string
  INGEST_CORE_HOURS?: string
  INGEST_REST_MIN_HOURS?: string
  INGEST_REST_MAX_HOURS?: string
  INGEST_CORE_MAX_HOURS?: string
  INGEST_REST_IDLE_HOURS?: string
  INGEST_MIN_SECONDS?: string
  INGEST_RECHECK_DAYS?: string
  INGEST_RECHECK_DAY?: string
  INGEST_LABEL_PER_RUN?: string
  INGEST_LABEL_TIMEOUT_MS?: string
}

export const DEFAULTS = {
  unitsDay: 600,
  labelUsdDay: 0.5,
  labelTokensDay: 1_500_000,
  labelDay: 1000,
  rowsDay: 100_000,
  coreHours: 1,
  restMinHours: 6,
  restMaxHours: 24,
  coreMaxHours: 12,
  restIdleHours: 48,
  minSeconds: 181,
  recheckDays: 30,
  recheckDay: 1000,
  labelPerRun: 40,
  labelTimeoutMs: 120_000,
  sinceDays: 3, // without INGEST_SINCE: meta.exported_at minus this (the export of 11-20 holds the pull of 11-17)
}
/** The library-age alert (lib/health.ts) once the ingest is on: the newest video should never be older than this. */
export const INGEST_LIBRARY_MAX_DAYS = 3

function config(env: IngestEnv) {
  const n = (v: string | undefined, d: number) => numVar(v, d)
  return {
    enabled: (env.INGEST_ENABLED ?? '').trim() === '1',
    unitsDay: Math.floor(n(env.INGEST_UNITS_DAY, DEFAULTS.unitsDay)),
    labelUsdDay: n(env.INGEST_LABEL_DAILY_USD, DEFAULTS.labelUsdDay),
    labelTokensDay: Math.floor(n(env.INGEST_LABEL_DAILY_TOKENS, DEFAULTS.labelTokensDay)),
    labelDay: Math.floor(n(env.INGEST_LABEL_DAY, DEFAULTS.labelDay)),
    rowsDay: Math.floor(n(env.INGEST_ROWS_DAY, DEFAULTS.rowsDay)),
    since: (env.INGEST_SINCE ?? '').trim(),
    coreHours: Math.max(0.25, n(env.INGEST_CORE_HOURS, DEFAULTS.coreHours)),
    restMinHours: Math.max(0.25, n(env.INGEST_REST_MIN_HOURS, DEFAULTS.restMinHours)),
    restMaxHours: Math.max(0.25, n(env.INGEST_REST_MAX_HOURS, DEFAULTS.restMaxHours)),
    coreMaxHours: Math.max(0.25, n(env.INGEST_CORE_MAX_HOURS, DEFAULTS.coreMaxHours)),
    restIdleHours: Math.max(0.25, n(env.INGEST_REST_IDLE_HOURS, DEFAULTS.restIdleHours)),
    minSeconds: Math.floor(n(env.INGEST_MIN_SECONDS, DEFAULTS.minSeconds)),
    recheckDays: n(env.INGEST_RECHECK_DAYS, DEFAULTS.recheckDays),
    recheckDay: Math.floor(n(env.INGEST_RECHECK_DAY, DEFAULTS.recheckDay)),
    labelPerRun: Math.floor(n(env.INGEST_LABEL_PER_RUN, DEFAULTS.labelPerRun)),
    labelTimeoutMs: Math.floor(n(env.INGEST_LABEL_TIMEOUT_MS, DEFAULTS.labelTimeoutMs)),
  }
}
export type Cfg = ReturnType<typeof config>
export const ingestConfig = config

/** USD per million tokens (in, out), by the model that answered (ai/provider.ts may fall back); unknown -> the dearest. */
const PRICES: [RegExp, number, number][] = [[/deepseek-v4/i, 0.3, 1.2], [/deepseek-chat/i, 0.28, 0.42], [/qwen3\.8-27b/i, 0.45, 3.2]]
export const priceOf = (model: string | undefined): [number, number] => {
  for (const [re, i, o] of PRICES) if (re.test(model ?? '')) return [i, o]
  return [0.45, 3.2]
}
const WORST_IN_X = 1.5 // label_batch.WORST_IN_X
const MAX_ATTEMPTS = 3
const LATER_MAX = 36 // a stream that ended and is still processing is fetched again for up to ~3 h
const PAGES_MAX = 4
const POLL_CONCURRENCY = 8
const LABEL_CONCURRENCY = 2
const WRITE_CHUNK = 20
const EST_ROWS_PER_VIDEO = 90 // D1 rows written to add one video, index entries included (measured: ~60-80)
const LIVE_PER_RUN = 100
const LOCK_KEY = 'ingest:lock'
const API = 'https://www.googleapis.com/youtube/v3/'
const BATCH = 50
const HOUR = 3_600_000
const DAY = 86_400_000

// ---------------------------------------------------------------- schema (created by the first run; idempotent)

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ingest_channels (channel_id TEXT PRIMARY KEY, polled_at TEXT, every_h REAL, rate REAL, newest TEXT,
    fails INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0)`,
  // state: fetch | label | live | done | kept | skip (reason); data = the videos.list fields while waiting for a label
  `CREATE TABLE IF NOT EXISTS ingest_videos (video_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, data TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, checked_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_ingest_videos_state ON ingest_videos(state, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ingest_videos_check ON ingest_videos(state, checked_at)`,
  `CREATE TABLE IF NOT EXISTS ingest_usage (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind)) WITHOUT ROWID`,
  // the pipeline's labels table, for the labels made here (a later export or sync can read them back)
  `CREATE TABLE IF NOT EXISTS ingest_labels (video_id TEXT PRIMARY KEY, prompt_version TEXT NOT NULL, model TEXT, json TEXT NOT NULL,
    in_tokens INTEGER, out_tokens INTEGER, created_at TEXT, input_meta TEXT)`,
  `CREATE TABLE IF NOT EXISTS ingest_live (video_id TEXT PRIMARY KEY, checked_at TEXT NOT NULL) WITHOUT ROWID`,
  // the outcome of the last run (k = last), of the last good one (last_ok) and of the last failed one (last_err)
  `CREATE TABLE IF NOT EXISTS ingest_state (k TEXT PRIMARY KEY, v TEXT NOT NULL, at TEXT NOT NULL) WITHOUT ROWID`,
]
const schemaDone = new WeakSet<object>() // databases this isolate has created the tables in (finished, never a promise)
async function ensureSchema(db: D1Database) {
  if (schemaDone.has(db)) return
  await db.batch(SCHEMA.map((s) => db.prepare(s)))
  schemaDone.add(db)
}

// ---------------------------------------------------------------- small helpers

const iso = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
export const ptDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
function minutesIn(tz: string, d = new Date()): number {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d)
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0)
  return (get('hour') % 24) * 60 + get('minute')
}
const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200)
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>, stop?: () => boolean): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop?.()) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}
type Row = Record<string, unknown>
const all = async <T = Row>(db: D1Database, sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).all<T>()).results ?? []
const ids = (xs: string[]) => JSON.stringify(xs)
const IN_IDS = '(SELECT value FROM json_each(?1))'
const tally = (o: Record<string, number>, k: string, n = 1) => (o[k] = (o[k] ?? 0) + n)

// ---------------------------------------------------------------- usage (D1 ingest_usage)

const PT_KINDS = new Set(['yt_units', 'yt_exhausted'])
/** ET-day counters the daily digest reads (lib/digest.ts). usd_u = micro-dollars. */
export const ET_KINDS = ['found', 'fetched', 'labelled', 'label_req', 'ai_in', 'ai_out', 'usd_u', 'added', 'updated', 'skipped', 'removed', 'rows', 'units',
  'polled', 'rechecked', 'live_checked'] as const

class Usage {
  private base = new Map<string, number>()
  private delta = new Map<string, number>()
  private fixed = new Map<string, number>()
  readonly pt: string
  readonly et: string
  private db: D1Database
  constructor(db: D1Database, now: Date) {
    this.db = db
    this.pt = ptDay(now)
    this.et = etDay(now)
  }
  day = (kind: string) => (PT_KINDS.has(kind) ? this.pt : this.et)
  async load() {
    for (const r of await all<{ day: string; kind: string; n: number }>(this.db, `SELECT day, kind, n FROM ingest_usage WHERE day IN (?1, ?2)`, this.pt, this.et)) {
      if (r.day === this.day(r.kind)) this.base.set(r.kind, r.n)
    }
  }
  get = (kind: string) => (this.fixed.get(kind) ?? this.base.get(kind) ?? 0) + (this.delta.get(kind) ?? 0)
  add(kind: string, n: number) {
    if (n) this.delta.set(kind, (this.delta.get(kind) ?? 0) + n)
  }
  set(kind: string, n: number) {
    this.fixed.set(kind, n)
  }
  /** Writes the pending counters; the rows this write costs are counted too (next flush). */
  async flush(): Promise<number> {
    const stmts = [
      ...[...this.delta].map(([k, n]) =>
        this.db.prepare(`INSERT INTO ingest_usage (day, kind, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET n = n + excluded.n`).bind(this.day(k), k, n)),
      ...[...this.fixed].map(([k, n]) =>
        this.db.prepare(`INSERT INTO ingest_usage (day, kind, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET n = excluded.n`).bind(this.day(k), k, n)),
    ]
    if (!stmts.length) return 0
    const rows = await runBatch(this.db, stmts)
    for (const [k, n] of this.delta) this.base.set(k, (this.base.get(k) ?? 0) + n)
    for (const [k, n] of this.fixed) this.base.set(k, n)
    this.delta.clear()
    this.fixed.clear()
    return rows
  }
}

// ---------------------------------------------------------------- YouTube Data API (1 unit a call)

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const EXHAUSTED = new Set(['quotaExceeded', 'dailyLimitExceeded'])

/** API calls with the day's cap, paced: by any moment of the Pacific day, at most that share of INGEST_UNITS_DAY. */
class YouTube {
  stopped: string | null = null
  units = 0
  private key: string | undefined
  private usage: Usage | null
  private cap: () => number
  constructor(key: string | undefined, usage: Usage | null, cap: () => number) {
    this.key = key
    this.usage = usage
    this.cap = cap
    if (!key) this.stopped = 'no_key'
    else if (usage?.get('yt_exhausted')) this.stopped = 'quota_exhausted'
  }
  left = () => (this.stopped ? 0 : Math.max(0, this.cap() - (this.usage ? this.usage.get('yt_units') : this.units)))
  private charge() {
    this.units++
    this.usage?.add('yt_units', 1)
    this.usage?.add('units', 1)
  }
  async get(endpoint: string, params: Record<string, string>): Promise<Json | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.left() < 1) {
        this.stopped ??= 'cap'
        return null
      }
      let resp: Response
      try {
        resp = await fetch(API + endpoint + '?' + new URLSearchParams(params), {
          headers: { 'X-Goog-Api-Key': this.key!, Accept: 'application/json' },
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err) {
        console.error('youtube network', endpoint, errMsg(err)) // no response: not charged
        continue
      }
      this.charge()
      if (resp.ok) return (await resp.json()) as Json
      const body = (await resp.json().catch(() => ({}))) as Json
      const reason: string = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? ''
      if (resp.status === 403 && EXHAUSTED.has(reason)) {
        this.stopped = 'quota_exhausted'
        this.usage?.set('yt_exhausted', 1)
        return null
      }
      if (resp.status === 404) return { items: [], notFound: true }
      const retry = resp.status === 429 || resp.status >= 500 || /rateLimit/i.test(reason)
      console.error('youtube error', endpoint, resp.status, reason)
      if (!retry) {
        if (resp.status === 400 || resp.status === 403) this.stopped = `api_${resp.status}_${reason || 'error'}`
        return null
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    return null
  }
}

const DUR_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
/** pull_videos.parse_duration: ISO 8601 duration -> seconds (P0D = 0 for streams). */
export function parseDuration(s: string | null | undefined): number | null {
  const m = s ? DUR_RE.exec(s) : null
  if (!m) return null
  const [, w, d, h, mi, se] = m
  return Number(w ?? 0) * 604800 + Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Math.trunc(Number(se ?? 0))
}
const toInt = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)))
const flag = (v: unknown) => (v == null ? null : v ? 1 : 0)

/** One videos.list item -> the fields pull_videos.apply_details stores. */
export function apiVideo(it: Json): ApiVideo {
  const sn = it.snippet ?? {}
  const cd = it.contentDetails ?? {}
  const st = it.statistics ?? {}
  const ss = it.status ?? {}
  const lsd = it.liveStreamingDetails ?? {}
  const dur = parseDuration(cd.duration)
  const lbc: string = sn.liveBroadcastContent || 'none'
  return {
    video_id: it.id,
    channel_id: sn.channelId,
    title: sn.title ?? null,
    description: sn.description ?? null,
    published_at: sn.publishedAt ?? null,
    duration_sec: dur,
    view_count: toInt(st.viewCount),
    has_caption: cd.caption === 'true' ? 1 : 0,
    privacy: ss.privacyStatus ?? null,
    embeddable: flag(ss.embeddable),
    made_for_kids: flag(ss.madeForKids),
    live_broadcast: lbc,
    is_live: lbc !== 'none' || dur === 0 ? 1 : 0,
    scheduled_start: lsd.scheduledStartTime ?? null,
    actual_start: lsd.actualStartTime ?? null,
    default_language: sn.defaultLanguage ?? null,
    default_audio_language: sn.defaultAudioLanguage ?? null,
  }
}
const statusOf = (v: ApiVideo, now: number) => liveStatus(v, now)

/** videos.list in chunks of 50. `asked` are the ids a reply speaks for (an id missing from one reply is asked once more
 *  first; when that call fails it is left out): callers treat an asked id without an item as gone. */
async function fetchVideos(yt: YouTube, vids: string[]): Promise<{ asked: string[]; items: Map<string, ApiVideo> }[]> {
  const out = []
  const params = (part: string[]) => ({ part: 'snippet,contentDetails,status,statistics,liveStreamingDetails', id: part.join(',') })
  for (const part of chunks(vids, BATCH)) {
    const data = await yt.get('videos', params(part))
    if (!data || data.notFound) break
    const items = new Map<string, ApiVideo>((data.items ?? []).map((it: Json) => [it.id as string, apiVideo(it)]))
    let asked = part
    const missing = part.filter((id) => !items.has(id))
    if (missing.length) {
      const again = await yt.get('videos', params(missing))
      if (!again || again.notFound) asked = part.filter((id) => items.has(id))
      else for (const it of again.items ?? []) items.set(it.id as string, apiVideo(it))
    }
    out.push({ asked, items })
  }
  return out
}

// ---------------------------------------------------------------- report

export type IngestReport = {
  ok: boolean
  source: 'cron' | 'admin' | 'dry'
  dry: boolean
  skipped?: 'disabled' | 'busy'
  error?: string
  stopped?: string // why YouTube calls stopped early: cap, quota_exhausted, no_key, api_…
  caps_hit?: string[] // units, label_videos, label_usd, label_tokens, rows
  /** dry runs: every upload looked at, with what a real run would do (label = queued for the model, then written or
   *  skipped by its label; live = written now, unlabelled; later = asked again on a later run; skip:<reason>) */
  would?: { video_id: string; channel_id: string | null; title: string | null; published_at: string | null; duration_sec: number | null; outcome: string }[]
  since: string
  rules: string
  live: { checked: number; ended: number; removed: number }
  discover: { due: number; polled: number; pages: number; items: number; old: number; known: number; found: number; failed: number }
  fetch: Record<string, number> // outcome counts: label, live, later, skip:<reason>
  label: { videos: number; requests: number; failed_requests: number; ok: number; invalid: number; gave_up: number; in_tok: number; out_tok: number; usd: number; note?: string }
  write: { added: number; updated: number; skipped: Record<string, number>; entities_new: number; series_new: number; detached: number }
  recheck: { checked: number; removed: number; kept: number }
  removed: number
  units: { run: number; today: number; cap: number }
  rows: { run: number; today: number; cap: number }
  usd_today: number
  ms: number
  channels?: { channel_id: string; layer: string | null; pages: number; items: number; new: number; old: number; known: number; ok: boolean }[]
}

export function newReport(source: IngestReport['source'], dry: boolean): IngestReport {
  return {
    ok: true, source, dry, since: '', rules: RULES_VERSION,
    live: { checked: 0, ended: 0, removed: 0 },
    discover: { due: 0, polled: 0, pages: 0, items: 0, old: 0, known: 0, found: 0, failed: 0 },
    fetch: {},
    label: { videos: 0, requests: 0, failed_requests: 0, ok: 0, invalid: 0, gave_up: 0, in_tok: 0, out_tok: 0, usd: 0 },
    write: { added: 0, updated: 0, skipped: {}, entities_new: 0, series_new: 0, detached: 0 },
    recheck: { checked: 0, removed: 0, kept: 0 },
    removed: 0,
    units: { run: 0, today: 0, cap: 0 }, rows: { run: 0, today: 0, cap: 0 }, usd_today: 0, ms: 0,
  }
}

// ---------------------------------------------------------------- run context

type Ctx = { env: IngestEnv; db: D1Database; cfg: Cfg; usage: Usage; yt: YouTube; rep: IngestReport; now: number; since: string; dry: boolean; found: string[] }

/** Rows written: counted against INGEST_ROWS_DAY. */
async function write(c: Ctx, stmts: D1PreparedStatement[]) {
  const n = await runBatch(c.db, stmts)
  c.usage.add('rows', n)
  c.rep.rows.run += n
}
const rowsLeft = (c: Ctx) => c.cfg.rowsDay - c.usage.get('rows')

type Staged = { video_id: string; channel_id: string; state: string; reason: string | null; attempts: number; data: string | null; checked_at?: string | null }
function stageStmt(db: D1Database, rows: Staged[], now: string) {
  return db.prepare(`INSERT INTO ingest_videos (video_id, channel_id, state, reason, attempts, data, created_at, updated_at, checked_at)
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
      json_extract(value, '$[4]'), json_extract(value, '$[5]'), ?2, ?2, json_extract(value, '$[6]') FROM json_each(?1) WHERE true
    ON CONFLICT(video_id) DO UPDATE SET channel_id = excluded.channel_id, state = excluded.state, reason = excluded.reason,
      attempts = excluded.attempts, data = excluded.data, updated_at = excluded.updated_at,
      checked_at = COALESCE(excluded.checked_at, ingest_videos.checked_at)`)
    .bind(JSON.stringify(rows.map((r) => [r.video_id, r.channel_id, r.state, r.reason, r.attempts, r.data, r.checked_at ?? null])), now)
}
const skipRow = (v: { video_id: string; channel_id: string }, reason: string): Staged => ({ video_id: v.video_id, channel_id: v.channel_id, state: 'skip', reason, attempts: 0, data: null })

async function loadChannels(db: D1Database, cids: string[]): Promise<Map<string, Channel>> {
  const uniq = [...new Set(cids)]
  if (!uniq.length) return new Map()
  const rows = await all<Channel>(db, `SELECT channel_id, name, school, content, layer, band, band_rank, tradition, language, category, region
    FROM channels WHERE channel_id IN ${IN_IDS}`, ids(uniq))
  return new Map(rows.map((r) => [r.channel_id, r]))
}

/** Write rows in chunks under the day's row budget; returns how many were written (the rest wait for tomorrow). */
async function writeRows(c: Ctx, items: { ex: Exported; stage: Staged }[]): Promise<number> {
  let done = 0
  for (const part of chunks(items, WRITE_CHUNK)) {
    if (rowsLeft(c) < part.length * EST_ROWS_PER_VIDEO) {
      c.rep.caps_hit = [...new Set([...(c.rep.caps_hit ?? []), 'rows'])]
      break
    }
    const r = await addVideos(c.db, part.map((p) => p.ex))
    c.usage.add('rows', r.rows)
    c.rep.rows.run += r.rows
    await write(c, [stageStmt(c.db, part.map((p) => p.stage), iso(c.now))])
    c.rep.write.added += r.added
    c.rep.write.updated += r.updated
    c.rep.write.entities_new += r.entities_new
    c.rep.write.series_new += r.series_new
    c.rep.write.detached += r.detached
    c.usage.add('added', r.added)
    c.usage.add('updated', r.updated)
    done += part.length
  }
  return done
}

/** Take videos down: D1 rows and every count (write.ts removeVideos), then their vectors and R2 objects (ai/purge.ts). */
async function takeDown(c: Ctx, vids: { video_id: string; channel_id: string }[], reason: string): Promise<number> {
  if (!vids.length) return 0
  const r = await removeVideos(c.db, vids.map((v) => v.video_id))
  c.usage.add('rows', r.rows)
  c.rep.rows.run += r.rows
  await write(c, [
    stageStmt(c.db, vids.map((v) => skipRow(v, reason)), iso(c.now)),
    c.db.prepare(`DELETE FROM ingest_live WHERE video_id IN ${IN_IDS}`).bind(ids(vids.map((v) => v.video_id))),
  ])
  for (const part of chunks(vids.map((v) => v.video_id), PURGE_MAX_IDS)) {
    await purgeDerived({ VEC: c.env.VEC, SUBS: c.env.SUBS }, part).catch((err) => console.error('ingest purge', errMsg(err)))
  }
  c.rep.removed += r.removed
  c.usage.add('removed', r.removed)
  return r.removed
}

// ---------------------------------------------------------------- phase: live / upcoming

type LiveRow = { video_id: string; channel_id: string; live_status: string; scheduled_start: string | null; published_at: string | null; content_type: string | null; checked_at: string | null }
const LIVE_UPDATE = `UPDATE videos SET live_status = j.ls, scheduled_start = j.ss, actual_start = j.as_, duration_sec = j.dur, view_count = COALESCE(j.vc, videos.view_count)
  FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS ls, json_extract(value, '$[2]') AS ss, json_extract(value, '$[3]') AS as_,
    json_extract(value, '$[4]') AS dur, json_extract(value, '$[5]') AS vc FROM json_each(?1)) AS j
  WHERE videos.video_id = j.id AND (videos.live_status IS NOT j.ls OR videos.scheduled_start IS NOT j.ss OR videos.actual_start IS NOT j.as_
    OR videos.duration_sec IS NOT j.dur OR videos.view_count IS NOT j.vc)`

/** When a live or upcoming row is due for its next check (see the header). */
export function liveDue(r: Pick<LiveRow, 'live_status' | 'scheduled_start' | 'published_at' | 'checked_at'>, now: number): boolean {
  const last = r.checked_at ? Date.parse(r.checked_at) : 0
  const when = Date.parse(r.scheduled_start ?? r.published_at ?? '')
  let every = 15 * 60_000
  if (r.live_status === 'upcoming') {
    if (!Number.isFinite(when) || when < now - 2 * DAY) every = 7 * DAY // a placeholder nobody started
    else if (when > now + 30 * 60_000) every = DAY
  }
  return now - last >= every
}

async function phaseLive(c: Ctx) {
  if (c.yt.left() < 1 || rowsLeft(c) < 1000) return
  if (new Date(c.now).getUTCMinutes() % 15 >= 5) return // every 15 minutes
  const rows = (await all<LiveRow>(c.db, `SELECT v.video_id, v.channel_id, v.live_status, v.scheduled_start, v.published_at, v.content_type, l.checked_at
    FROM videos v LEFT JOIN ingest_live l ON l.video_id = v.video_id WHERE v.live_status IN ('live', 'upcoming')`))
    .filter((r) => liveDue(r, c.now))
    .sort((a, b) => (a.checked_at ?? '').localeCompare(b.checked_at ?? ''))
    .slice(0, Math.min(LIVE_PER_RUN, c.yt.left() * BATCH))
  if (!rows.length) return
  const byId = new Map(rows.map((r) => [r.video_id, r]))
  const res = await fetchVideos(c.yt, rows.map((r) => r.video_id))
  const now = iso(c.now)
  const upd: unknown[][] = []
  const gone: Record<string, LiveRow[]> = {}
  const toLabel: Staged[] = []
  const checked: string[] = []
  for (const { asked, items } of res) {
    for (const id of asked) {
      const old = byId.get(id)!
      const v = items.get(id)
      c.rep.live.checked++
      checked.push(id)
      const why = !v ? 'gone' : v.privacy !== 'public' ? 'private' : v.embeddable === 0 ? 'not_embeddable' : null
      if (why) {
        ;(gone[why] ??= []).push(old)
        continue
      }
      const status = statusOf(v!, c.now)
      if (status === null) continue // ended, still processing: look again next time
      upd.push([id, status, v!.scheduled_start, v!.actual_start, v!.duration_sec, v!.view_count])
      if (status !== 'live' && status !== 'upcoming') {
        c.rep.live.ended++
        // an unlabelled stream is labelled now that it has ended; its row is rewritten with the label (or taken down)
        if (!old.content_type) toLabel.push({ video_id: id, channel_id: old.channel_id, state: 'label', reason: 'ended', attempts: 0, data: JSON.stringify({ ...v, status }) })
      }
    }
  }
  c.usage.add('live_checked', checked.length)
  const stmts: D1PreparedStatement[] = []
  if (upd.length) stmts.push(c.db.prepare(LIVE_UPDATE).bind(JSON.stringify(upd)))
  if (checked.length) {
    stmts.push(c.db.prepare(`INSERT INTO ingest_live (video_id, checked_at) SELECT value, ?2 FROM json_each(?1) WHERE true
      ON CONFLICT(video_id) DO UPDATE SET checked_at = excluded.checked_at`).bind(ids(checked), now))
  }
  if (toLabel.length) stmts.push(stageStmt(c.db, toLabel, now))
  await write(c, stmts)
  for (const [why, list] of Object.entries(gone)) c.rep.live.removed += await takeDown(c, list, why)
}

// ---------------------------------------------------------------- phase: discover

type ChanState = { channel_id: string; layer: string | null; band_rank: number | null; score: number | null; polled_at: string | null; every_h: number | null; fails: number | null }
type Poll = { ch: ChanState; pages: number; start: number; items: { id: string; pub: string | null }[]; token: string | null; ok: boolean; notFound: boolean; done: boolean }

/** How often a channel should be read, by uploads a day (6 / rate hours): core channels within coreHours..coreMaxHours,
 *  the others within restMinHours..restMaxHours, and a non-core channel with no upload in 14 days every restIdleHours.
 *  A channel never read yet has rate 0 (it is read first anyway: dueOrder). */
export function intervalHours(cfg: Pick<Cfg, 'coreHours' | 'coreMaxHours' | 'restMinHours' | 'restMaxHours' | 'restIdleHours'>, layer: string | null, rate: number): number {
  const clamp = (h: number, lo: number, hi: number) => Math.min(Math.max(lo, hi), Math.max(lo, h))
  if (layer === 'core') return clamp(rate > 0 ? 6 / rate : Infinity, cfg.coreHours, cfg.coreMaxHours)
  if (!(rate > 0)) return cfg.restIdleHours
  return clamp(6 / rate, cfg.restMinHours, cfg.restMaxHours)
}
const LAYER_ORDER: Record<string, number> = { core: 0, major: 1, listed: 2, watch: 3 }
/** Channels in the order they are due: never read first (by layer, band, score), then the most overdue (time since the
 *  last read / interval), only those at or past their interval. */
export function dueOrder(chans: ChanState[], cfg: Cfg, now: number): ChanState[] {
  const over = (ch: ChanState) => {
    if (!ch.polled_at) return Infinity
    const every = (ch.every_h ?? intervalHours(cfg, ch.layer, 0)) * HOUR
    return (now - Date.parse(ch.polled_at)) / every
  }
  return chans
    .map((ch) => ({ ch, o: over(ch) }))
    .filter((x) => x.o >= 1)
    .sort((a, b) => b.o - a.o || (LAYER_ORDER[a.ch.layer ?? ''] ?? 4) - (LAYER_ORDER[b.ch.layer ?? ''] ?? 4) || (a.ch.band_rank ?? 3) - (b.ch.band_rank ?? 3)
      || (b.ch.score ?? 0) - (a.ch.score ?? 0) || (a.ch.channel_id < b.ch.channel_id ? -1 : 1))
    .map((x) => x.ch)
}

async function sinceIso(db: D1Database, cfg: Cfg, now: number): Promise<string> {
  if (cfg.since && Number.isFinite(Date.parse(cfg.since))) return iso(Date.parse(cfg.since))
  const m = await db.prepare(`SELECT value FROM meta WHERE key = 'exported_at'`).first<{ value: string }>().catch(() => null)
  const base = m?.value && Number.isFinite(Date.parse(m.value)) ? Date.parse(m.value) : now
  return iso(base - DEFAULTS.sinceDays * DAY)
}

async function knownIds(c: Ctx, vids: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (const part of chunks(vids, 500)) {
    let rows: { id: string }[]
    try {
      rows = await all<{ id: string }>(c.db, `SELECT j.value AS id FROM json_each(?1) AS j WHERE EXISTS (SELECT 1 FROM videos v WHERE v.video_id = j.value)
        OR EXISTS (SELECT 1 FROM ingest_videos s WHERE s.video_id = j.value)`, ids(part))
    } catch (err) {
      if (!c.dry) throw err // a dry run on a copy of D1 that has no ingest tables yet
      rows = await all<{ id: string }>(c.db, `SELECT j.value AS id FROM json_each(?1) AS j WHERE EXISTS (SELECT 1 FROM videos v WHERE v.video_id = j.value)`, ids(part))
    }
    for (const r of rows) out.add(r.id)
  }
  return out
}

async function readPage(c: Ctx, p: Poll) {
  const data = await c.yt.get('playlistItems', { part: 'contentDetails', playlistId: 'UU' + p.ch.channel_id.slice(2), maxResults: String(BATCH), ...(p.token ? { pageToken: p.token } : {}) })
  p.pages++
  p.start = p.items.length
  if (!data) {
    p.done = true
    return
  }
  if (data.notFound) {
    p.notFound = true
    p.done = true
    return
  }
  p.ok = true
  for (const it of data.items ?? []) {
    const id = it.contentDetails?.videoId
    if (typeof id === 'string') p.items.push({ id, pub: it.contentDetails?.videoPublishedAt ?? null })
  }
  p.token = typeof data.nextPageToken === 'string' ? data.nextPageToken : null
}

async function phaseDiscover(c: Ctx, o: { channels?: string[]; maxChannels?: number } = {}) {
  const reserve = 2 // units kept for this run's videos.list of what it finds
  if (c.yt.left() <= reserve || rowsLeft(c) < 2000) return
  const sel = `SELECT c.channel_id, c.layer, c.band_rank, c.score, s.polled_at, s.every_h, s.fails FROM channels c LEFT JOIN ingest_channels s ON s.channel_id = c.channel_id
    WHERE COALESCE(s.gone, 0) = 0`
  let chans: ChanState[]
  try {
    chans = await all<ChanState>(c.db, sel)
  } catch (err) {
    if (!c.dry) throw err
    chans = await all<ChanState>(c.db, `SELECT channel_id, layer, band_rank, score, NULL AS polled_at, NULL AS every_h, 0 AS fails FROM channels`)
  }
  chans = chans.filter((ch) => channelAllowed(ch.channel_id) && (!o.channels || o.channels.includes(ch.channel_id)))
  const due = o.channels ? chans : dueOrder(chans, c.cfg, c.now)
  c.rep.discover.due = due.length
  const pick = due.slice(0, Math.min(o.maxChannels ?? Infinity, c.yt.left() - reserve))
  if (!pick.length) return
  const polls: Poll[] = pick.map((ch) => ({ ch, pages: 0, start: 0, items: [], token: null, ok: false, notFound: false, done: false }))
  const fresh = new Map<string, string>() // new video id -> channel id
  const counted = new Set<string>()
  let round = polls
  while (round.length) {
    await pool(round, POLL_CONCURRENCY, (p) => readPage(c, p), () => c.yt.left() <= reserve)
    const pageItems = round.flatMap((p) => p.items.slice(p.start))
    const known = await knownIds(c, [...new Set(pageItems.map((x) => x.id))])
    const next: Poll[] = []
    for (const p of round) {
      if (!p.ok || p.done) continue
      const page = p.items.slice(p.start)
      let stop = !p.token || p.pages >= PAGES_MAX
      for (const it of page) {
        if (counted.has(it.id)) continue
        counted.add(it.id)
        if (known.has(it.id)) {
          c.rep.discover.known++
          stop = true
        } else if (it.pub && it.pub < c.since) {
          c.rep.discover.old++
          stop = true
        } else if (!fresh.has(it.id)) fresh.set(it.id, p.ch.channel_id)
      }
      if (!stop && c.yt.left() > reserve) next.push(p)
    }
    round = next
  }
  const nowIso = iso(c.now)
  const chanRows: unknown[][] = []
  for (const p of polls) {
    if (!p.pages) continue
    c.rep.discover.polled++
    c.rep.discover.pages += p.pages
    c.rep.discover.items += p.items.length
    if (!p.ok) c.rep.discover.failed++
    const recent = p.items.filter((x) => x.pub && Date.parse(x.pub) >= c.now - 14 * DAY).length
    const rate = recent / 14
    const fails = p.ok ? 0 : (p.ch.fails ?? 0) + 1
    // an uploads playlist that is not found twice in a row (channel deleted, uploads hidden) is not read again
    chanRows.push([p.ch.channel_id, nowIso, intervalHours(c.cfg, p.ch.layer, rate), rate, p.items[0]?.pub ?? null, fails, p.notFound && fails >= 2 ? 1 : 0])
  }
  c.rep.discover.found = fresh.size
  if (c.dry) {
    c.rep.channels = polls.filter((p) => p.pages).map((p) => {
      const mine = p.items.filter((x) => fresh.get(x.id) === p.ch.channel_id)
      return { channel_id: p.ch.channel_id, layer: p.ch.layer, pages: p.pages, items: p.items.length, new: mine.length,
        old: p.items.filter((x) => x.pub && x.pub < c.since).length, known: p.items.length - mine.length - p.items.filter((x) => x.pub && x.pub < c.since).length, ok: p.ok }
    })
    c.found = [...fresh.keys()]
    return
  }
  c.usage.add('polled', c.rep.discover.polled)
  c.usage.add('found', fresh.size)
  const stmts: D1PreparedStatement[] = []
  if (chanRows.length) {
    stmts.push(c.db.prepare(`INSERT INTO ingest_channels (channel_id, polled_at, every_h, rate, newest, fails, gone)
      SELECT ${[0, 1, 2, 3, 4, 5, 6].map((i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?1) WHERE true
      ON CONFLICT(channel_id) DO UPDATE SET polled_at = excluded.polled_at, every_h = excluded.every_h, rate = excluded.rate,
        newest = COALESCE(excluded.newest, ingest_channels.newest), fails = excluded.fails, gone = excluded.gone`).bind(JSON.stringify(chanRows)))
  }
  if (fresh.size) {
    stmts.push(stageStmt(c.db, [...fresh].map(([video_id, channel_id]) => ({ video_id, channel_id, state: 'fetch', reason: null, attempts: 0, data: null })), nowIso))
  }
  await write(c, stmts)
}

// ---------------------------------------------------------------- phase: fetch (videos.list + the export's rules)

/** pull_videos.apply_details' Shorts rule for UU listings, then the ingest's minimum length. */
export function shortKind(v: Pick<ApiVideo, 'is_live' | 'duration_sec' | 'title' | 'description'>, minSeconds: number): 'short' | 'too_short' | null {
  if (v.is_live || !v.duration_sec) return null
  const text = `${v.title ?? ''} ${v.description ?? ''}`.toLowerCase()
  if (v.duration_sec <= 60 || (v.duration_sec <= 180 && text.includes('#shorts'))) return 'short'
  return v.duration_sec < minSeconds ? 'too_short' : null
}

/** What happens to a fetched upload: label | live | later | skip:<reason>. */
export function fetchOutcome(v: ApiVideo | undefined, ch: Channel | undefined, attempts: number, c: { cfg: Pick<Cfg, 'minSeconds'>; since: string; now: number }): string {
  if (!v) return 'skip:missing'
  if (v.privacy !== 'public') return 'skip:private'
  if (v.embeddable === 0) return 'skip:not_embeddable'
  if (!ch || !channelAllowed(v.channel_id)) return 'skip:channel'
  const sk = shortKind(v, c.cfg.minSeconds)
  if (sk) return `skip:${sk}`
  if (v.published_at && v.published_at < c.since) return 'skip:old'
  const status = statusOf(v, c.now)
  if (status === null) return attempts + 1 >= LATER_MAX ? 'skip:processing' : 'later'
  if (talkOf(v.title, cpSlice(v.description ?? '', DESC_MAX), new Set(), ch.name)) return 'skip:excluded_teacher'
  if (status === 'live' || status === 'upcoming') return 'live'
  if (!v.duration_sec) return 'skip:no_duration'
  return 'label'
}

async function phaseFetch(c: Ctx, only?: string[]) {
  if (c.yt.left() < 1 || rowsLeft(c) < 1000) return
  const queued = only
    ? only.map((video_id) => ({ video_id, channel_id: '', attempts: 0 }))
    : await all<{ video_id: string; channel_id: string; attempts: number }>(c.db,
      `SELECT video_id, channel_id, attempts FROM ingest_videos WHERE state = 'fetch' ORDER BY updated_at LIMIT ?1`, Math.min(c.yt.left() * BATCH, 1000))
  if (!queued.length) return
  const res = await fetchVideos(c.yt, queued.map((q) => q.video_id))
  const byId = new Map(queued.map((q) => [q.video_id, q]))
  const chans = await loadChannels(c.db, res.flatMap((r) => [...r.items.values()].map((v) => v.channel_id)))
  const now = iso(c.now)
  const stage: Staged[] = []
  const live: { ex: Exported; stage: Staged }[] = []
  for (const { asked, items } of res) {
    for (const id of asked) {
      const q = byId.get(id)!
      const v = items.get(id)
      const ch = v ? chans.get(v.channel_id) : undefined
      const out = fetchOutcome(v, ch, q.attempts, c)
      tally(c.rep.fetch, out)
      c.usage.add('fetched', 1)
      if (c.dry) {
        ;(c.rep.would ??= []).push({ video_id: id, channel_id: v?.channel_id ?? null, title: v?.title ?? null, published_at: v?.published_at ?? null, duration_sec: v?.duration_sec ?? null, outcome: out })
        continue
      }
      const cid = v?.channel_id ?? q.channel_id
      if (out.startsWith('skip:')) {
        stage.push(skipRow({ video_id: id, channel_id: cid }, out.slice(5)))
        c.usage.add('skipped', 1)
      } else if (out === 'later') stage.push({ video_id: id, channel_id: cid, state: 'fetch', reason: 'processing', attempts: q.attempts + 1, data: null })
      else if (out === 'label') stage.push({ video_id: id, channel_id: cid, state: 'label', reason: null, attempts: 0, data: JSON.stringify({ ...v, status: statusOf(v!, c.now) }) })
      else {
        // a live or upcoming stream: online now without a label, as the export writes streams; labelled once it ends
        const verdict = exportRow(v!, ch, null, statusOf(v!, c.now))
        if (verdict.ok) live.push({ ex: verdict.out, stage: { video_id: id, channel_id: cid, state: 'live', reason: null, attempts: 0, data: null, checked_at: now } })
        else stage.push(skipRow({ video_id: id, channel_id: cid }, verdict.reason))
      }
    }
  }
  if (c.dry) return
  if (stage.length) await write(c, [stageStmt(c.db, stage, now)])
  if (live.length) {
    await writeRows(c, live)
    await write(c, [c.db.prepare(`INSERT INTO ingest_live (video_id, checked_at) SELECT value, ?2 FROM json_each(?1) WHERE true
      ON CONFLICT(video_id) DO UPDATE SET checked_at = excluded.checked_at`).bind(ids(live.map((l) => l.ex.row.video_id as string)), now)])
  }
}

// ---------------------------------------------------------------- phase: label + write

type Job = { s: Staged; v: ApiVideo & { status: string }; ch: Channel; slots: Slots }

async function phaseLabel(c: Ctx) {
  const room = Math.min(c.cfg.labelPerRun, c.cfg.labelDay - c.usage.get('labelled'))
  if (room <= 0) {
    if (c.cfg.labelDay > 0) c.rep.caps_hit = [...new Set([...(c.rep.caps_hit ?? []), 'label_videos'])]
    return
  }
  if (rowsLeft(c) < room * EST_ROWS_PER_VIDEO) {
    c.rep.caps_hit = [...new Set([...(c.rep.caps_hit ?? []), 'rows'])]
    return
  }
  let provider: Provider
  try {
    provider = getProvider({ ...c.env, AI_TIMEOUT_MS: String(c.cfg.labelTimeoutMs) })
  } catch (err) {
    if (err instanceof AiConfigError) {
      c.rep.label.note = 'no provider'
      return
    }
    throw err
  }
  if (provider.name === 'mock') {
    c.rep.label.note = 'mock provider: nothing labelled' // mock text must never reach real channels (export_d1 rule)
    return
  }
  const staged = await all<Staged>(c.db, `SELECT video_id, channel_id, state, reason, attempts, data FROM ingest_videos
    WHERE state = 'label' AND attempts < ?1 ORDER BY updated_at LIMIT ?2`, MAX_ATTEMPTS, room)
  if (!staged.length) return
  const parsed: { s: Staged; v: ApiVideo & { status: string } }[] = []
  const broken: Staged[] = []
  for (const s of staged) {
    try {
      parsed.push({ s, v: JSON.parse(s.data ?? '') })
    } catch {
      broken.push(skipRow(s, 'bad_data'))
    }
  }
  const chans = await loadChannels(c.db, parsed.map((p) => p.v.channel_id))
  const jobs: Job[] = []
  for (const p of parsed) {
    const ch = chans.get(p.v.channel_id)
    if (!ch || !channelAllowed(p.v.channel_id)) {
      broken.push(skipRow(p.s, 'channel'))
      continue
    }
    const slots = buildSlots({ ...p.v, channel: ch })
    jobs.push({ ...p, ch, slots })
  }
  if (broken.length) await write(c, [stageStmt(c.db, broken, iso(c.now))])
  // label_batch packs a channel's videos together (newest first), so shared description lines are written once
  jobs.sort((a, b) => (a.v.channel_id < b.v.channel_id ? -1 : a.v.channel_id > b.v.channel_id ? 1 : (b.v.published_at ?? '').localeCompare(a.v.published_at ?? '')))
  const requests = chunks(jobs, PER_REQUEST)
  let reserved = 0
  let reservedTok = 0
  let failed = false
  const spent = () => c.usage.get('usd_u') / 1e6
  const spentTok = () => c.usage.get('ai_in') + c.usage.get('ai_out')
  const capped = (k: string) => (c.rep.caps_hit = [...new Set([...(c.rep.caps_hit ?? []), k])])
  const done = await pool(requests, LABEL_CONCURRENCY, async (part) => {
    const req = buildRequest(part.map((j) => j.slots))
    const [pin, pout] = priceOf(provider.model)
    const worst = (req.est_in * WORST_IN_X * pin + req.max_tokens * pout) / 1e6
    const worstTok = Math.ceil(req.est_in * WORST_IN_X) + req.max_tokens
    if (spent() + reserved + worst > c.cfg.labelUsdDay) {
      capped('label_usd')
      return null
    }
    if (spentTok() + reservedTok + worstTok > c.cfg.labelTokensDay) {
      capped('label_tokens')
      return null
    }
    reserved += worst
    reservedTok += worstTok
    try {
      const r = await provider.complete({ system: req.system, messages: [{ role: 'user', content: req.user }], maxTokens: req.max_tokens, temperature: 0, reasoning: 'none' })
      const [pi, po] = priceOf(r.model ?? provider.model)
      const usd = (r.inTokens * pi + r.outTokens * po) / 1e6
      c.usage.add('usd_u', Math.round(usd * 1e6))
      c.usage.add('ai_in', r.inTokens)
      c.usage.add('ai_out', r.outTokens)
      c.usage.add('label_req', 1)
      c.usage.add('labelled', part.length)
      c.rep.label.requests++
      c.rep.label.videos += part.length
      c.rep.label.in_tok += r.inTokens
      c.rep.label.out_tok += r.outTokens
      c.rep.label.usd = Math.round((c.rep.label.usd + usd) * 1e6) / 1e6
      return { part, text: r.text, model: r.model ?? provider.model, inTok: r.inTokens, outTok: r.outTokens }
    } catch (err) {
      console.error('ingest label request', errMsg(err))
      c.rep.label.failed_requests++
      failed = true
      return null
    } finally {
      reserved -= worst
      reservedTok -= worstTok
    }
  }, () => failed || (c.rep.caps_hit ?? []).some((k) => k === 'label_usd' || k === 'label_tokens'))
  const now = iso(c.now)
  const finals: { ex: Exported; stage: Staged }[] = []
  const stage: Staged[] = []
  const labels: unknown[][] = []
  const drop: Record<string, { video_id: string; channel_id: string }[]> = {}
  for (const d of done) {
    if (!d) continue
    const { got, bad } = parseReply(d.text)
    const shareIn = Math.floor(d.inTok / d.part.length)
    const shareOut = Math.floor(d.outTok / d.part.length)
    d.part.forEach((j, i) => {
      const chk = checkReplyObject(got.get(i + 1), j.v.title ?? '', bad.get(i + 1), '')
      let label: Label | null = chk.label
      if (label) {
        c.rep.label.ok++
        labels.push([j.v.video_id, PROMPT_VERSION, `workers-ai:${d.model}`, labelJson(label), shareIn, shareOut, now,
          JSON.stringify({ ...j.slots.meta, n: i + 1, calls: 1, ...(chk.copied.length ? { copied: chk.copied } : {}), ...chk.notes, rules: RULES_VERSION })])
      } else {
        c.rep.label.invalid++
        const attempts = j.s.attempts + 1
        if (attempts < MAX_ATTEMPTS) {
          stage.push({ ...j.s, attempts, reason: (chk.error ?? '').slice(0, 300) })
          return
        }
        c.rep.label.gave_up++ // written without a label, as the export writes a video the labels never covered
        label = null
      }
      const verdict = exportRow(j.v, j.ch, label, j.v.status)
      if (verdict.ok) finals.push({ ex: verdict.out, stage: { video_id: j.v.video_id, channel_id: j.v.channel_id, state: 'done', reason: label ? null : 'unlabelled', attempts: 0, data: null, checked_at: now } })
      else {
        ;(drop[verdict.reason] ??= []).push({ video_id: j.v.video_id, channel_id: j.v.channel_id })
        tally(c.rep.write.skipped, verdict.reason)
        c.usage.add('skipped', 1)
      }
    })
  }
  const extra: D1PreparedStatement[] = []
  if (labels.length) {
    extra.push(c.db.prepare(`INSERT OR REPLACE INTO ingest_labels (video_id, prompt_version, model, json, in_tokens, out_tokens, created_at, input_meta)
      SELECT ${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?1)`).bind(JSON.stringify(labels)))
  }
  if (stage.length) extra.push(stageStmt(c.db, stage, now))
  if (extra.length) await write(c, extra)
  await writeRows(c, finals)
  // left out by the label: a stream written before it was labelled comes down; the rest are remembered as skipped
  for (const [why, list] of Object.entries(drop)) {
    const there = new Set((await all<{ video_id: string }>(c.db, `SELECT video_id FROM videos WHERE video_id IN ${IN_IDS}`, ids(list.map((x) => x.video_id)))).map((r) => r.video_id))
    const down = list.filter((x) => there.has(x.video_id))
    if (down.length) await takeDown(c, down, why)
    const rest = list.filter((x) => !there.has(x.video_id))
    if (rest.length) await write(c, [stageStmt(c.db, rest.map((x) => skipRow(x, why)), now)])
  }
}

// ---------------------------------------------------------------- phase: recheck

async function phaseRecheck(c: Ctx) {
  if (c.yt.left() < 1 || c.cfg.recheckDay <= 0 || rowsLeft(c) < 1000) return
  const byNow = Math.ceil((c.cfg.recheckDay * Math.min(1440, minutesIn('America/New_York', new Date(c.now)) + 5)) / 1440)
  const n = Math.min(byNow - c.usage.get('rechecked'), c.yt.left() * BATCH, 500)
  if (n < BATCH && byNow < c.cfg.recheckDay) return // in steps of a full call, except for the day's last few
  if (n <= 0) return
  const rows = await all<{ video_id: string; channel_id: string; created_at: string }>(c.db,
    `SELECT video_id, channel_id, created_at FROM ingest_videos WHERE state = 'done' ORDER BY checked_at LIMIT ?1`, n)
  if (!rows.length) return
  const cutoff = iso(c.now - c.cfg.recheckDays * DAY)
  const old = rows.filter((r) => r.created_at < cutoff)
  const live = rows.filter((r) => r.created_at >= cutoff)
  const now = iso(c.now)
  if (old.length) {
    await write(c, [c.db.prepare(`UPDATE ingest_videos SET state = 'kept', updated_at = ?2 WHERE video_id IN ${IN_IDS}`).bind(ids(old.map((r) => r.video_id)), now)])
    c.rep.recheck.kept += old.length
  }
  if (!live.length) return
  const res = await fetchVideos(c.yt, live.map((r) => r.video_id))
  const byId = new Map(live.map((r) => [r.video_id, r]))
  const gone: Record<string, { video_id: string; channel_id: string }[]> = {}
  const upd: unknown[][] = []
  const checked: string[] = []
  for (const { asked, items } of res) {
    for (const id of asked) {
      const v = items.get(id)
      const r = byId.get(id)!
      checked.push(id)
      const why = !v ? 'gone' : v.privacy !== 'public' ? 'private' : v.embeddable === 0 ? 'not_embeddable' : null
      if (why) (gone[why] ??= []).push(r)
      else upd.push([id, v!.view_count, v!.made_for_kids])
    }
  }
  c.rep.recheck.checked += checked.length
  c.usage.add('rechecked', checked.length)
  const stmts: D1PreparedStatement[] = []
  if (upd.length) {
    stmts.push(c.db.prepare(`UPDATE videos SET view_count = COALESCE(j.vc, videos.view_count), made_for_kids = COALESCE(j.mfk, videos.made_for_kids)
      FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS vc, json_extract(value, '$[2]') AS mfk FROM json_each(?1)) AS j
      WHERE videos.video_id = j.id AND (videos.view_count IS NOT j.vc OR videos.made_for_kids IS NOT j.mfk)`).bind(JSON.stringify(upd)))
  }
  if (checked.length) stmts.push(c.db.prepare(`UPDATE ingest_videos SET checked_at = ?2 WHERE video_id IN ${IN_IDS}`).bind(ids(checked), now))
  await write(c, stmts)
  for (const [why, list] of Object.entries(gone)) c.rep.recheck.removed += await takeDown(c, list, why)
}

// ---------------------------------------------------------------- entry points

export type RunOpts = { source: 'cron' | 'admin' | 'dry'; dry?: boolean; channels?: string[]; maxChannels?: number; maxUnits?: number; now?: number }

/** One ingest pass. dry: discovery and videos.list only (at most maxUnits, default 50), against whatever D1 is bound,
 *  and nothing is written: no staging, no usage, no lock, no model. */
export async function runIngest(env: IngestEnv, o: RunOpts): Promise<IngestReport> {
  const t0 = Date.now()
  const now = o.now ?? Date.now()
  const cfg = config(env)
  const dry = !!o.dry
  const rep = newReport(o.source, dry)
  const db = env.DB
  const usage = new Usage(db, new Date(now))
  const done = () => {
    rep.ms = Date.now() - t0
    rep.units.today = dry ? rep.units.run : usage.get('yt_units')
    rep.units.cap = dry ? o.maxUnits ?? 50 : cfg.unitsDay
    rep.rows.today = usage.get('rows')
    rep.rows.cap = cfg.rowsDay
    rep.usd_today = usage.get('usd_u') / 1e6
    const { channels, ...line } = rep
    console.log(JSON.stringify({ evt: 'ingest', ...line, ...(channels ? { channels: channels.length } : {}) }))
    return rep
  }
  if (!dry && !cfg.enabled) {
    rep.skipped = 'disabled'
    return done()
  }
  if (!dry) {
    if (await env.RL.get(LOCK_KEY)) {
      rep.skipped = 'busy'
      return done()
    }
    await env.RL.put(LOCK_KEY, `${o.source}:${t0}`, { expirationTtl: 900 })
  }
  let yt: YouTube | null = null
  try {
    if (!dry) {
      await ensureSchema(db)
      await usage.load()
    }
    const ptPaced = () => Math.min(cfg.unitsDay, Math.ceil((cfg.unitsDay * Math.min(1440, minutesIn('America/Los_Angeles', new Date(now)) + 5)) / 1440))
    yt = dry ? new YouTube(env.DHARMATUBE_YOUTUBE_API_KEY, null, () => o.maxUnits ?? 50) : new YouTube(env.DHARMATUBE_YOUTUBE_API_KEY, usage, ptPaced)
    const since = await sinceIso(db, cfg, now)
    rep.since = since
    const c: Ctx = { env, db, cfg, usage, yt: yt!, rep, now, since, dry, found: [] }
    const phases: [string, () => Promise<unknown>][] = dry
      ? [
          ['discover', () => phaseDiscover(c, { channels: o.channels, maxChannels: o.maxChannels })],
          ['fetch', () => phaseFetch(c, c.found)],
        ]
      : [
          ['live', () => phaseLive(c)],
          ['fetch', () => phaseFetch(c)],
          ['discover', () => phaseDiscover(c, { channels: o.channels, maxChannels: o.maxChannels })],
          ['fetch', () => phaseFetch(c)],
          ['label', () => phaseLabel(c)],
          ['recheck', () => phaseRecheck(c)],
        ]
    for (const [name, fn] of phases) {
      try {
        await fn()
      } catch (err) {
        rep.ok = false
        rep.error = `${name}: ${errMsg(err)}`
        console.error('ingest', rep.error)
      }
      if (!dry) {
        const n = await usage.flush().catch((err) => (console.error('ingest usage', errMsg(err)), 0))
        usage.add('rows', n)
        rep.rows.run += n
      }
    }
    if (!dry) await usage.flush().catch((err) => console.error('ingest usage', errMsg(err)))
  } catch (err) {
    // before any phase: the tables, the day's usage or the start date could not be read
    rep.ok = false
    rep.error = `start: ${errMsg(err)}`
    console.error('ingest', rep.error)
  }
  try {
    rep.units.run = yt?.units ?? 0
    if (yt?.stopped && yt.stopped !== 'cap') rep.stopped = yt.stopped
    if (!dry && usage.get('yt_units') >= cfg.unitsDay) rep.caps_hit = [...new Set([...(rep.caps_hit ?? []), 'units'])]
    if (!dry) await saveState(db, rep, now).catch((err) => console.error('ingest state', errMsg(err)))
    return done()
  } finally {
    if (!dry) await env.RL.delete(LOCK_KEY).catch(() => null)
  }
}

/** A key that is wrong, revoked or not allowed for the Data API stops every call: an alert, unlike the day's quota. */
export const keyProblem = (stopped: string | undefined) => !!stopped && (stopped === 'no_key' || stopped.startsWith('api_'))
export type IngestState = { at: string; ok: boolean; error?: string; stopped?: string; caps_hit?: string[]; units: number; added: number; removed: number; found: number; labelled: number }

/** The run's outcome for the health check: last always, last_ok or last_err (a key problem counts as an error). */
async function saveState(db: D1Database, rep: IngestReport, now: number) {
  const at = iso(now)
  const st: IngestState = { at, ok: rep.ok && !keyProblem(rep.stopped), ...(rep.error ? { error: rep.error } : {}), ...(rep.stopped ? { stopped: rep.stopped } : {}),
    ...(rep.caps_hit?.length ? { caps_hit: rep.caps_hit } : {}), units: rep.units.run, added: rep.write.added, removed: rep.removed, found: rep.discover.found, labelled: rep.label.ok }
  const v = JSON.stringify(st)
  const put = (k: string) => db.prepare(`INSERT INTO ingest_state (k, v, at) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at`).bind(k, v, at)
  await db.batch([put('last'), put(st.ok ? 'last_ok' : 'last_err')])
}

/** ingest_state as stored (null: the ingest has never run, or its tables are not there). */
export async function ingestState(db: D1Database): Promise<Record<string, IngestState> | null> {
  try {
    const rows = await all<{ k: string; v: string }>(db, `SELECT k, v FROM ingest_state`)
    return Object.fromEntries(rows.map((r) => [r.k, JSON.parse(r.v) as IngestState]))
  } catch {
    return null
  }
}

/** POST /admin/ingest with no action: the switch and caps, the last runs, today's counters and the queue. Reads only. */
export async function ingestStatus(env: IngestEnv, now = Date.now()) {
  const cfg = config(env)
  const d = new Date(now)
  const [state, et, pt, queue] = await Promise.all([
    ingestState(env.DB),
    ingestDay(env.DB, etDay(d)),
    ingestDay(env.DB, ptDay(d)),
    all<{ state: string; n: number }>(env.DB, `SELECT state, count(*) AS n FROM ingest_videos GROUP BY state`).catch(() => null),
  ])
  return {
    enabled: cfg.enabled,
    key: !!env.DHARMATUBE_YOUTUBE_API_KEY,
    caps: { units_day: cfg.unitsDay, label_usd_day: cfg.labelUsdDay, label_tokens_day: cfg.labelTokensDay, label_videos_day: cfg.labelDay, rows_day: cfg.rowsDay },
    state,
    today: { et_day: etDay(d), et, pt_day: ptDay(d), yt_units: pt?.yt_units ?? 0, yt_exhausted: !!pt?.yt_exhausted },
    queue: queue ? Object.fromEntries(queue.map((r) => [r.state, r.n])) : null,
  }
}

/** Cron entry (ai/worker.ts). */
export async function scheduledIngest(env: IngestEnv): Promise<IngestReport | undefined> {
  if ((env.INGEST_ENABLED ?? '').trim() !== '1') return undefined // kill switch: no query, no fetch, no log
  return runIngest(env, { source: 'cron' })
}

/** The day's counters for the daily digest (lib/digest.ts): ET-day kinds, plus the YouTube units of the Pacific day. */
export async function ingestDay(db: D1Database, etDayStr: string): Promise<Record<string, number> | null> {
  try {
    const rows = await all<{ kind: string; n: number }>(db, `SELECT kind, n FROM ingest_usage WHERE day = ?1`, etDayStr)
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]))
  } catch {
    return null // the ingest has never run: no table yet
  }
}
