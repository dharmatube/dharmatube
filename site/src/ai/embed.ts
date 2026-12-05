// Embedding job: videos -> qwen3-embedding-0.6b vectors (cut to 256 dims, embed-model.ts) -> Vectorize index
// dharmatube-videos-q256. Progress lives in D1 videos.embedded_at (migration 0003; 'failed:<time>' since 0009).
//   cron "*/5 * * * *" (wrangler.jsonc, off until it is enabled)   n = AI_EMBED_CRON_N (default 2000)
//   POST /admin/embed?n=500                Authorization: Bearer <ADMIN_TOKEN>; n up to 2000 per call
//        &dry=1                            select + build texts + token estimate only (no AI call, no writes)
//        n=0                               status only (pending / failed / today / cap / index info; no table scan)
// Order: featured band first, then channel score, then newest. Text: title and its translations + teachers, texts, topics,
// practices + channel + shelf + tradition + summary + first 300 chars of the cleaned description (embed-text.ts), sent as
// DOCUMENTS (no instruction). Vector id = video_id, metadata {channel_id, school, content, published_at: YYYYMMDD, lang,
// tradition, orig_lang}. Model calls of EMBED_BATCH (32) texts, EMBED_PARALLEL calls at a time; each group of <= 128 is
// upserted and stamped together.
// A text the model refuses fails its whole call (FashionTube 11-13: half an emoji, error 3043, the queue stalled), so a
// failed call is asked again one text at a time; a video still refused on its own gets embedded_at = 'failed:<time>' and
// is not selected again (find: embedded_at LIKE 'failed:%'; retry: set it back to NULL; partial index in migration 0009).
// Many refusals at once, or a group where nothing works, reads as the model being down: the run stops and stamps nothing.
// Scope AI_EMBED_LAYERS: comma list of channel layers to embed (core, major, listed, watch); empty = all. Vectorize bills
// stored vectors every month, so a smaller scope is a smaller bill; videos outside it are still found by FTS.
// Daily cap AI_EMBED_DAILY_MAX (default 600,000 videos per ET day, all runs together), counted in KV
// embed:<day>:n (+ embed:<day>:tok: tokens as billed when the model reports them, else estimated). Embedding tokens are
// NOT charged to AI_DAILY_TOKEN_BUDGET (that budget is for chat); qwen3-embedding-0.6b is $0.0118 per M input tokens.
// A soft KV lock (embed:lock, 240 s: longer than a 2,000-video run, shorter than the 5-min cron interval, so a run that
// died without releasing it blocks one cron tick at most) keeps the cron and an admin call from embedding the same rows twice.
import { etDay } from '../lib/format'
import { EMBED_BATCH, EMBED_DIMS, EMBED_MODEL } from './embed-model'
import { buildEmbedText, embedMeta, type EmbedSource } from './embed-text'
import { estTokens } from './text'
import { numVar, type AiBinding, type AiBindings } from './types'
import { embedDocuments } from './vector'

export const DEFAULT_EMBED_DAILY_MAX = 600_000
export const DEFAULT_EMBED_CRON_N = 2000
/** 2,000 = 63 model calls of <= 32 in 16 groups of 4 parallel calls, 16 Vectorize upserts and 16 D1 stamps: ~100 binding
 *  calls per run. FashionTube ran 2,000-video runs of this shape in production (11-13 backfill, 862k videos). */
export const MAX_EMBED_PER_RUN = 2000
/** Model calls in flight at once (a Worker keeps at most 6 connections open). */
export const EMBED_PARALLEL = 4
export const EMBED_LAYERS = ['core', 'major', 'listed', 'watch'] as const

/** AI_EMBED_LAYERS -> the layers to embed, or null for all (empty, unset, or nothing recognisable). */
export function embedLayers(v: string | undefined): string[] | null {
  const got = [...new Set((v ?? '').split(',').map((x) => x.trim().toLowerCase()))].filter((x) => (EMBED_LAYERS as readonly string[]).includes(x))
  return got.length && got.length < EMBED_LAYERS.length ? got : null
}

export type EmbedRow = {
  video_id: string
  title: string | null
  description: string | null
  published_at: string | null
  school: string | null
  content: string | null
  title_zh: string | null
  title_en: string | null
  tradition: string | null
  orig_lang: string | null
  summary_en: string | null
  summary_zh: string | null
  channel_id: string
  channel_name: string | null
  channel_language: string | null
  /** JSON [[type, name, zh name], ...] from video_entities */
  entities_json: string | null
  /** JSON [title, ...] from video_i18n */
  i18n_json: string | null
}

const parseList = <T>(raw: string | null): T[] => {
  try {
    const v = raw ? JSON.parse(raw) : []
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

/** A selected row in the shape buildEmbedText wants. English and Chinese names go in together, so both can land. */
export function embedSource(r: EmbedRow): EmbedSource {
  const ents = parseList<[string, string, string | null]>(r.entities_json)
  const of = (type: string) => ents.filter((e) => e[0] === type).flatMap((e) => [e[1], e[2] ?? ''])
  return {
    title: r.title,
    title_zh: r.title_zh,
    title_en: r.title_en,
    translations: parseList<string>(r.i18n_json),
    channel_name: r.channel_name,
    school: r.school,
    content: r.content,
    tradition: r.tradition,
    teachers: of('teacher'),
    texts: of('text'),
    topics: of('topic'),
    practices: of('practice'),
    summary_en: r.summary_en,
    summary_zh: r.summary_zh,
    description: r.description,
  }
}

/**
 * Next videos to embed. CROSS JOIN pins channels as the outer loop: idx_channels_band gives priority order,
 * the partial index idx_videos_embed_todo gives each channel's pending videos newest first. Channels with the same
 * band and score are taken in rowid order, which is the order idx_channels_band already has, so nothing is sorted.
 * Breaking the tie on channel_id instead made SQLite sort every pending row of all channels sharing a score (only
 * 57 distinct scores over 3,704 channels): live 11-21, 1.28M rows read and 8.7 s per run, D1 overloaded on one cron
 * run in three. A plain JOIN lets SQLite scan + sort every pending row as well.
 */
export async function selectTodo(db: D1Database, n: number, layers: string[] | null = null): Promise<EmbedRow[]> {
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, substr(v.description, 1, 1500) AS description, v.published_at, v.school, v.content,
        v.title_zh, v.title_en, v.tradition, v.orig_lang, v.summary_en, v.summary_zh, v.channel_id,
        c.name AS channel_name, c.language AS channel_language,
        (SELECT json_group_array(json_array(e.type, e.name, json_extract(e.names, '$.zh'))) FROM (
           SELECT e.type, e.name, e.names FROM video_entities ve JOIN entities e ON e.type = ve.type AND e.slug = ve.slug
           WHERE ve.video_id = v.video_id LIMIT 16) e) AS entities_json,
        (SELECT json_group_array(i.title) FROM (SELECT title FROM video_i18n WHERE video_id = v.video_id AND title IS NOT NULL LIMIT 6) i) AS i18n_json
      FROM channels c CROSS JOIN videos v ON v.channel_id = c.channel_id
      WHERE v.embedded_at IS NULL AND (?2 IS NULL OR c.layer IN (SELECT value FROM json_each(?2)))
      ORDER BY c.band_rank, c.score DESC, c.rowid, v.published_at DESC
      LIMIT ?1`,
    )
    .bind(n, layers ? JSON.stringify(layers) : null)
    .all<EmbedRow>()
  return res.results ?? []
}

export type EmbedReport = {
  ok: boolean
  source: 'cron' | 'admin'
  dry: boolean
  requested: number
  selected: number
  embedded: number
  batches: number
  tokens: number // as billed (model usage.prompt_tokens); estTokens when not reported and in dry runs
  ms: number
  today: { embedded: number; tokens: number; max: number }
  layers: string[] | 'all'
  /** Videos the model refused on their own (set aside with embedded_at = 'failed:<time>'); ids of the first few. */
  failed?: number
  failed_ids?: string[]
  skipped?: 'cap' | 'busy' | 'unconfigured' | 'nothing_to_do'
  error?: string
  sample?: { video_id: string; tokens: number; text: string }[]
  avg_tokens?: number
}

const LOCK_KEY = 'embed:lock'
const LOCK_TTL = 240
const DAY_TTL = { expirationTtl: 60 * 60 * 24 * 3 }

function errText(err: unknown) {
  const m = err instanceof Error ? err.message : String(err)
  if (/no such column: embedded_at/i.test(m)) return 'migration 0003_ai.sql not applied (videos.embedded_at missing)'
  if (/no such index: idx_videos_embed_failed/i.test(m)) return 'migration 0009_embed_failed.sql not applied (idx_videos_embed_failed missing)'
  return m.slice(0, 200)
}

/** More texts than this refused in one group of calls reads as the model being down, not as bad texts: stop, stamp nothing. */
const POISON_MAX_PER_GROUP = 8
export const FAILED_PREFIX = 'failed:'
/** A known-good text. When a group stored nothing (its refused rows are all that was left), one call with this tells a
 *  model that is down (stop, stamp nothing) from texts it will never take (set them aside). Without it, the last few bad
 *  rows of a backfill would stop every run forever. */
export const CANARY = 'Dharma talk'

type BatchOut = { vectors: (number[] | null)[]; tokens: number | null; error: unknown }

/**
 * One model call for up to EMBED_BATCH texts. A text the model cannot take fails the whole call, so on an error
 * each text is asked again alone (twice): the others are stored and only the bad one comes back as null.
 */
async function embedBatch(ai: AiBinding, texts: string[]): Promise<BatchOut> {
  try {
    const r = await embedDocuments(ai, texts)
    return { vectors: r.vectors, tokens: r.tokens, error: null }
  } catch (err) {
    const vectors: (number[] | null)[] = []
    let tokens: number | null = null
    for (let k = 0; k < texts.length; k += EMBED_PARALLEL) {
      const part = await Promise.all(
        texts.slice(k, k + EMBED_PARALLEL).map(async (t) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              return await embedDocuments(ai, [t])
            } catch {
              /* second try below, then null */
            }
          }
          return null
        }),
      )
      for (const p of part) {
        vectors.push(p ? p.vectors[0] : null)
        if (p?.tokens != null) tokens = (tokens ?? 0) + p.tokens
      }
    }
    return { vectors, tokens, error: err }
  }
}

async function modelAnswers(ai: AiBinding): Promise<boolean> {
  try {
    await embedDocuments(ai, [CANARY])
    return true
  } catch {
    return false
  }
}

export async function runEmbedJob(env: AiBindings, o: { n: number; dry?: boolean; source: 'cron' | 'admin' }): Promise<EmbedReport> {
  const t0 = Date.now()
  const day = etDay()
  const nKey = `embed:${day}:n`
  const tKey = `embed:${day}:tok`
  const [nRaw, tRaw] = await Promise.all([env.RL.get(nKey), env.RL.get(tKey)])
  const usedN = Number(nRaw ?? 0) || 0
  const usedT = Number(tRaw ?? 0) || 0
  const max = numVar(env.AI_EMBED_DAILY_MAX, DEFAULT_EMBED_DAILY_MAX)
  const dry = !!o.dry
  const n = Math.max(0, Math.min(Math.floor(o.n), MAX_EMBED_PER_RUN, dry ? MAX_EMBED_PER_RUN : max - usedN))
  const layers = embedLayers(env.AI_EMBED_LAYERS)
  const rep: EmbedReport = {
    ok: true,
    source: o.source,
    dry,
    requested: o.n,
    selected: 0,
    embedded: 0,
    batches: 0,
    tokens: 0,
    ms: 0,
    today: { embedded: usedN, tokens: usedT, max },
    layers: layers ?? 'all',
  }
  const done = (extra: Partial<EmbedReport> = {}) => {
    Object.assign(rep, extra, { ms: Date.now() - t0 })
    console.log(JSON.stringify({ evt: 'embed', source: rep.source, dry, embedded: rep.embedded, failed: rep.failed, batches: rep.batches, tokens: rep.tokens, ms: rep.ms, skipped: rep.skipped, error: rep.error }))
    return rep
  }
  if (!dry && n <= 0) return done({ skipped: 'cap' })
  if (!dry && (!env.VEC || !env.AI)) return done({ ok: false, skipped: 'unconfigured', error: 'VEC (Vectorize) and AI bindings are required' })
  if (!dry) {
    if (await env.RL.get(LOCK_KEY)) return done({ skipped: 'busy' })
    await env.RL.put(LOCK_KEY, `${o.source}:${t0}`, { expirationTtl: LOCK_TTL })
  }

  try {
    let rows: EmbedRow[]
    try {
      rows = await selectTodo(env.DB, n, layers)
    } catch (err) {
      return done({ ok: false, error: errText(err) })
    }
    rep.selected = rows.length
    if (!rows.length) return done({ skipped: 'nothing_to_do' })
    const texts = rows.map((r) => buildEmbedText(embedSource(r)))
    const toks = texts.map((t) => estTokens(t))
    if (dry) {
      const total = toks.reduce((a, b) => a + b, 0)
      return done({
        tokens: total,
        avg_tokens: Math.round((total / rows.length) * 10) / 10,
        sample: rows.slice(0, 3).map((r, i) => ({ video_id: r.video_id, tokens: toks[i], text: texts[i] })),
      })
    }
    const now = new Date().toISOString()
    const group = EMBED_BATCH * EMBED_PARALLEL
    const stamp = (value: string, ids: string[]) =>
      env.DB.prepare(`UPDATE videos SET embedded_at = ?1 WHERE video_id IN (SELECT value FROM json_each(?2))`).bind(value, JSON.stringify(ids)).run()
    for (let g = 0; g < rows.length; g += group) {
      // EMBED_PARALLEL model calls at once, then one Vectorize upsert and one D1 stamp for the vectors that came back.
      // The model failing stops the run after this group; rows not stamped stay pending and are picked up next run.
      const starts: number[] = []
      for (let i = g; i < Math.min(rows.length, g + group); i += EMBED_BATCH) starts.push(i)
      const got = await Promise.all(starts.map((i) => embedBatch(env.AI!, texts.slice(i, i + EMBED_BATCH))))
      const okRows: EmbedRow[] = []
      const badRows: EmbedRow[] = []
      const vectors: VectorizeVector[] = []
      let okBatches = 0
      let failed: unknown = null
      let firstError: unknown = null
      got.forEach((r, b) => {
        const i = starts[b]
        firstError ??= r.error
        let stored = 0
        rows.slice(i, i + EMBED_BATCH).forEach((row, j) => {
          const values = r.vectors[j]
          if (!values) return void badRows.push(row)
          okRows.push(row)
          vectors.push({ id: row.video_id, values, metadata: embedMeta(row) })
          stored++
        })
        if (!stored) return
        rep.tokens += r.tokens ?? toks.slice(i, i + EMBED_BATCH).reduce((a, x) => a + x, 0) // billed even if the store below fails
        okBatches++
      })
      // Refused texts next to stored ones are bad texts; many refused is the model failing. A group that stored nothing
      // asks the model once with a known-good text before deciding.
      let poison = badRows.length > 0 && badRows.length <= POISON_MAX_PER_GROUP
      if (poison && !okRows.length) poison = await modelAnswers(env.AI!)
      if (badRows.length && !poison) failed = firstError ?? new Error('embedding failed')
      try {
        if (vectors.length) {
          await env.VEC!.upsert(vectors) // <= EMBED_BATCH * EMBED_PARALLEL = 128 vectors (Workers limit: 1000 per upsert)
          await stamp(now, okRows.map((r) => r.video_id))
          rep.embedded += okRows.length
          rep.batches += okBatches
        }
        if (poison) {
          // Set aside so they do not come back first on every run. Find: embedded_at LIKE 'failed:%'; retry: set NULL.
          const ids = badRows.map((r) => r.video_id)
          await stamp(FAILED_PREFIX + now, ids)
          rep.failed = (rep.failed ?? 0) + ids.length
          rep.failed_ids = [...(rep.failed_ids ?? []), ...ids].slice(0, 20)
          console.error('embed refused', ids.join(','), errText(firstError))
        }
      } catch (err) {
        failed ??= err
      }
      if (failed) {
        rep.ok = false
        rep.error = errText(failed)
        console.error('embed group failed', g / group, rep.error)
        break
      }
    }
    return done()
  } finally {
    if (!dry) {
      await Promise.all([
        rep.embedded ? env.RL.put(nKey, String(usedN + rep.embedded), DAY_TTL) : null,
        rep.tokens ? env.RL.put(tKey, String(usedT + rep.tokens), DAY_TTL) : null,
        env.RL.delete(LOCK_KEY),
      ]).catch((err) => console.error('embed kv', String(err)))
      rep.today = { embedded: usedN + rep.embedded, tokens: usedT + rep.tokens, max }
    }
  }
}

/** pending is counted up to this many rows; above it the status says pending_capped and index.vectorCount shows progress. */
export const PENDING_COUNT_MAX = 100_000

/**
 * n=0 on the admin route. Never reads the videos table: D1 runs one query at a time, so a scan of the whole table stalls
 * every page that is not edge-cached (FashionTube 11-14: ~8 s on 1.2M rows, its /shorts answered 500 meanwhile).
 *   pending   rows still to embed (every layer), counted on the partial index idx_videos_embed_todo, up to PENDING_COUNT_MAX
 *             (the whole library is pending when the backfill starts: ~1.85M index entries is too many to count each time)
 *   failed    rows the model refused, on the partial index idx_videos_embed_failed (migration 0009; a handful of rows)
 *   embedded  is index.vectorCount (Vectorize describe)
 * INDEXED BY makes a missing index an error instead of a silent table scan.
 */
export async function embedStatus(env: AiBindings) {
  const day = etDay()
  const [nRaw, tRaw] = await Promise.all([env.RL.get(`embed:${day}:n`), env.RL.get(`embed:${day}:tok`)])
  let counts: { pending: number; pending_capped?: true; failed: number } | { error: string }
  try {
    const [p, f] = await env.DB.batch<{ n: number }>([
      env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM videos INDEXED BY idx_videos_embed_todo WHERE embedded_at IS NULL LIMIT ?1)`).bind(PENDING_COUNT_MAX + 1),
      // the pattern must stay a literal, written exactly like the index's WHERE, or SQLite cannot use the partial index
      env.DB.prepare(`SELECT COUNT(*) AS n FROM videos INDEXED BY idx_videos_embed_failed WHERE embedded_at LIKE 'failed:%'`),
    ])
    const pending = p.results?.[0]?.n ?? 0
    const failed = f.results?.[0]?.n ?? 0
    counts = pending > PENDING_COUNT_MAX ? { pending: PENDING_COUNT_MAX, pending_capped: true, failed } : { pending, failed }
  } catch (err) {
    counts = { error: errText(err) }
  }
  let index: unknown = null
  if (env.VEC) index = await env.VEC.describe().catch((err) => ({ error: String(err).slice(0, 200) }))
  return {
    model: EMBED_MODEL,
    dims: EMBED_DIMS,
    vectorize: !!env.VEC,
    ai: !!env.AI,
    layers: embedLayers(env.AI_EMBED_LAYERS) ?? 'all', // pending below counts every layer
    index,
    videos: counts,
    today: { day, embedded: Number(nRaw ?? 0) || 0, tokens: Number(tRaw ?? 0) || 0, max: numVar(env.AI_EMBED_DAILY_MAX, DEFAULT_EMBED_DAILY_MAX) },
  }
}

/** Cron entry (src/ai/worker.ts). */
export async function scheduledEmbed(env: AiBindings): Promise<void> {
  const rep = await runEmbedJob(env, { n: numVar(env.AI_EMBED_CRON_N, DEFAULT_EMBED_CRON_N), source: 'cron' })
  if (!rep.ok && rep.error && rep.skipped !== 'unconfigured') console.error('embed cron', rep.error) // unconfigured: one log line, no error spam
}

/** Constant-time comparison of two secrets (hash first so lengths do not leak). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))])
  const u = new Uint8Array(x)
  const v = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]
  return d === 0
}
