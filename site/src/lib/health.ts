// Health check: what would have caught the 11-20 outage (both AI models retired, five days unseen) within the hour.
// Run by the cron at minute 0 of every hour (ai/worker.ts) and by POST /admin/health (ai/router.ts). Each probe has its
// own timeout and its own try/catch, so one that hangs or throws cannot stall or break the others, the cron or a page.
//   ai_chat     one tiny completion on the primary model (AI_CF_MODEL), asked twice before it counts as down; when it
//               fails, the fallbacks are asked too, to say what visitors get meanwhile
//   ai_breaker  the provider's circuit-breaker records in KV (ai:model:<id>, ai/provider.ts): a fallback marked retired,
//               or the primary failing real requests in the last 2 hours, alerts even while answers keep flowing
//   embed       the embedding model on the canary text (ai/embed.ts CANARY), compared with the vector it gave the
//               first time (KV ops:canary:<model>:<dims>): a model that answers differently breaks search silently
//   vectorize   the index answers describe() and a 1-vector query, and its vector count has not dropped (KV
//               ops:vec:count, the highest count seen; POST /admin/health?rebaseline=1 accepts a lower count)
//   db          one primary-key read of a random video (its id feeds the render probe)
//   db_busy     minutes in the last hour in which D1 said it was overloaded (>= 1) or the site guard refused work
//               (>= GUARD_BUSY_MIN): lib/busy.ts
//   home        the home page's data in KV (pd3:home) is younger than HOME_MAX_AGE_MS (the cron writes it every 5 min)
//   render      one random watch page rendered by the app itself, through its normal handler and middleware, with
//               ?lang=en so the edge cache is bypassed: 200, a sane size, the video id in the page
//   library     (once a day) the newest video in the library is younger than HEALTH_LIBRARY_MAX_DAYS (with the daily
//               ingest on, at most INGEST_LIBRARY_MAX_DAYS = 3)
//   refresh     (once a day) the library's export (meta.exported_at) is younger than HEALTH_REFRESH_MAX_DAYS (default
//               25): YouTube API Services policies want stored API data refreshed or deleted within 30 days, and the
//               library's metadata is only as fresh as its last export from the pipeline (pull_videos.py --refresh-stale,
//               export_d1.py). A proxy: the export can only be older than the data it carries, never newer
//   ingest      (only with INGEST_ENABLED "1") the daily ingest's last run (D1 ingest_state, ingest/ingest.ts): a run in
//               the last INGEST_STALE_MIN minutes, and no failed run (or rejected API key) in the last hour. The day's
//               YouTube quota running out is not an alert (the key is shared with the pipeline machine's pulls): it is in the digest
// A problem becomes an alert through lib/notify.ts (one push, a reminder at most every 6 hours, one "recovered").
// The daily part (library age, and the one-line digest to Telegram: lib/digest.ts) runs with the first hourly run at or
// after OPS_DIGEST_HOUR_ET (default 08:00 ET), marked done per ET day in KV ops:daily:<day>.
// Cost per hourly run: 1 chat call (~30 tokens in, <= 16 out: ~$0.00003), 1 embedding of 2 words, 1 Vectorize describe +
// 1 query of 256 dims, 2 indexed D1 reads + one watch page (the same reads as a visitor's uncached view), ~6 KV reads,
// 3 KV lists, a KV write only when something changes. About $0.001 a day in all.
import { CANARY } from '../ai/embed'
import { EMBED_DIMS, EMBED_MODEL, embedDocuments } from '../ai/embed-model'
import { CF_DEFAULT_MODEL, cfText, fallbackModels, getProvider, isLocalHost, isRetiredError, modelKey, reasoningInput, type ModelHealth } from '../ai/provider'
import { numVar, type AiBindings } from '../ai/types'
import { ingestState, INGEST_LIBRARY_MAX_DAYS } from '../ingest/ingest'
import { busyMinutes } from './busy'
import { dailyDigest } from './digest'
import { etDay } from './format'
import { siteOrigin as configuredOrigin } from './origin'
import { channels, openAlerts, send, syncAlerts, testMessage, type AlertSummary, type NotifyEnv, type Problem, type Sent } from './notify'

export type HealthEnv = AiBindings &
  NotifyEnv & {
    HEALTH_LIBRARY_MAX_DAYS?: string // daily check: alert when the newest video is older than this (default 45)
    HEALTH_REFRESH_MAX_DAYS?: string // daily check: alert when the library's export is older than this (default 25)
    INGEST_ENABLED?: string // "1": the daily ingest runs, and is checked (ingestCheck)
    OPS_DIGEST?: string // "1" (default): the daily digest to Telegram; "0" off
    OPS_DIGEST_HOUR_ET?: string // the hour (ET) of the daily digest and the daily checks (default 8)
    CF_ACCOUNT_ID?: string // the digest's request count (Workers analytics): the account id ...
    CF_ANALYTICS_TOKEN?: string // ... and a token with Account Analytics: Read (secret). Either unset: no request count
  }
/** Renders a request with the app (ai/worker.ts passes app.fetch); the render probe's only way in. */
export type Renderer = (req: Request) => Promise<Response>
type AppFetch = (req: Request, env: AiBindings, ctx: ExecutionContext) => Promise<Response>
/** The app, registered once by ai/worker.ts when it loads (a function, never a promise): the admin route lives inside the
 *  app (ai/router.ts) and cannot import it without a cycle. */
let appFetch: AppFetch | null = null
export const setAppFetch = (f: AppFetch) => void (appFetch = f)
/** A renderer for this env and execution context, once the app is registered. */
export const appRenderer = (env: AiBindings, ctx: ExecutionContext): Renderer | undefined => (appFetch ? (req) => appFetch!(req, env, ctx) : undefined)
/** The address the render probe asks for: SITE_ORIGIN (lib/origin.ts; any other host answers GET with a 301 there),
 *  else `fallback` (the admin request's own origin), else DEFAULT_ORIGIN. */
export const siteOrigin = (env: { SITE_ORIGIN?: string }, fallback?: string) => configuredOrigin(env) || fallback || DEFAULT_ORIGIN

export type Check = {
  /** the family: ai_chat, ai_breaker, embed, vectorize, db, db_busy, home, render, library */
  key: string
  /** null = skipped here (not configured, or the mock) */
  ok: boolean | null
  ms: number
  detail: string
  data?: Record<string, unknown>
  problems: Problem[]
}
export type HealthReport = { at: string; ok: boolean; daily: boolean; checks: Check[]; alerts?: AlertSummary; digest?: unknown }

export const HOME_KEY = 'pd3:home' // index.tsx PAGE_DATA_V + HOME_KEY (health.test.mjs checks they agree)
export const HOME_MAX_AGE_MS = 20 * 60_000
export const CANARY_KEY = `ops:canary:${EMBED_MODEL}:${EMBED_DIMS}`
export const CANARY_MIN_COS = 0.99
export const VEC_COUNT_KEY = 'ops:vec:count'
export const GUARD_BUSY_MIN = 5
export const DEFAULT_LIBRARY_MAX_DAYS = 45
/** YouTube's 30-day rule, with five days to run the refresh, export and import before it passes. */
export const DEFAULT_REFRESH_MAX_DAYS = 25
/** The ingest runs every 5 minutes (a lock left by a dead run expires after 15): no run for this long is an alert. */
export const INGEST_STALE_MIN = 45
export const ingestOn = (env: { INGEST_ENABLED?: string }) => (env.INGEST_ENABLED ?? '').trim() === '1'
export const DEFAULT_DIGEST_HOUR_ET = 8
export const DAILY_MARK = (day: string) => `ops:daily:${day}`
export const PROBE_TIMEOUT_MS = 20_000
const RENDER_MIN_BYTES = 3000
/** Where the cron's render probe pretends to be when SITE_ORIGIN is unset (it is set in wrangler.jsonc). */
export const DEFAULT_ORIGIN = 'https://dharmatube.tv'

export type ProbeOpts = {
  render?: Renderer
  /** origin of the rendered page; on localhost (wrangler dev) the AI probes are skipped (the mock answers there) */
  origin?: string
  /** run the daily checks too */
  daily?: boolean
  now?: number
  /** per probe (default PROBE_TIMEOUT_MS); a probe asked twice gets it twice */
  timeoutMs?: number
  /** wait before the second try of a failed probe (default 2000) */
  retryDelayMs?: number
}

// ---------------------------------------------------------------- helpers

const timeoutError = (ms: number) => Object.assign(new Error(`timeout after ${Math.round(ms / 1000)} s`), { name: 'TimeoutError' })
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(timeoutError(ms)), ms)))])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** An error as a short, safe line: no URL, no key-looking string, no upstream body beyond 120 characters. */
export function errLine(err: unknown): string {
  if (err instanceof Error && err.name === 'TimeoutError') return err.message.startsWith('timeout') ? `超时（${err.message.replace('timeout after ', '')}）` : '超时'
  const m = (err instanceof Error ? err.message : String(err))
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(sk-|Bearer\s+|key[=:]\s*|bot)[A-Za-z0-9:._-]{6,}/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  return m.length > 120 ? `${m.slice(0, 119)}…` : m || 'error'
}
const RUNBOOK = (k: string) => `docs/RUNBOOK.md#${k}`

type Partial_ = Omit<Check, 'key' | 'ms'> & { retry?: boolean }
const skip = (detail: string): Partial_ => ({ ok: null, detail, problems: [] })

/** One probe: timed out at `ms`, never throws; a failure is asked again once after `delay` unless it says retry: false. */
async function probe(key: string, o: { ms: number; delay: number; retry: boolean }, fn: () => Promise<Partial_>, onError: (detail: string) => Problem): Promise<Check> {
  const t0 = Date.now()
  const once = async (): Promise<Partial_> => {
    try {
      return await withTimeout(fn(), o.ms)
    } catch (err) {
      const detail = errLine(err)
      return { ok: false, detail, problems: [onError(detail)] }
    }
  }
  let r = await once()
  if (r.ok === false && o.retry && r.retry !== false) {
    await sleep(o.delay)
    r = await once()
  }
  const { retry: _r, ...rest } = r
  return { key, ms: Date.now() - t0, ...rest }
}

// ---------------------------------------------------------------- AI

type Mode = 'workers-ai' | 'openai-compat' | 'mock' | 'none'
/** The provider getProvider() would pick, without building it (ai/provider.ts header). */
function providerMode(env: HealthEnv, host: string): Mode {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  if (mode === 'mock') return 'mock'
  if (mode === 'openai' || mode === 'openai-compat') return env.AI_API_KEY ? 'openai-compat' : 'none'
  if (mode === 'workers-ai') return env.AI ? 'workers-ai' : 'none'
  if (isLocalHost(host)) return 'mock'
  if (env.AI_API_KEY) return 'openai-compat'
  return env.AI ? 'workers-ai' : 'none'
}
/** The embedding and Vectorize probes follow the same rule as search (ai/vector.ts isMockMode). */
const aiOff = (env: HealthEnv, host: string) => {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  return mode === 'mock' || (mode === 'auto' && isLocalHost(host))
}

/** One tiny completion on one Workers AI model, its thinking off. A reply in a known envelope counts, even if empty. */
async function tinyChat(env: HealthEnv, model: string, ms: number): Promise<string> {
  const system = /qwen3/i.test(model) ? 'Answer with one word.\n/no_think' : 'Answer with one word.'
  const out = (await withTimeout(
    env.AI!.run(model, { messages: [{ role: 'system', content: system }, { role: 'user', content: 'Say ok.' }], max_tokens: 16, temperature: 0, ...reasoningInput(model, { reasoning: 'none' }, env) }),
    ms,
  )) as Parameters<typeof cfText>[0]
  if (!out || typeof out !== 'object' || !('response' in out || 'choices' in out)) throw new Error('reply without a known envelope')
  return cfText(out)
}

const primaryOf = (env: HealthEnv) => env.AI_CF_MODEL || CF_DEFAULT_MODEL

async function chatCheck(env: HealthEnv, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>> & { host: string }): Promise<Check> {
  const t0 = Date.now()
  const mode = providerMode(env, o.host)
  const done = (r: Partial_): Check => ({ key: 'ai_chat', ms: Date.now() - t0, ok: r.ok, detail: r.detail, data: r.data, problems: r.problems })
  if (mode === 'mock' || mode === 'none') return done(skip(mode === 'mock' ? 'mock provider here: no model to ask' : 'no AI provider configured'))
  if (mode === 'openai-compat') {
    // the optional upgrade: no fallback chain, so the probe is just the provider
    const c = await probe('ai_chat', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
      const p = getProvider(env, o.host)
      await p.complete({ system: 'Answer with one word.', messages: [{ role: 'user', content: 'Say ok.' }], maxTokens: 16, temperature: 0 })
      return { ok: true, detail: `${p.model} answered`, data: { provider: p.name, model: p.model }, problems: [] }
    }, (detail) => ({ key: 'ai_chat', title: 'AI 模型（外部接口）不回答', detail, visitors: 'AI 问答、摘要、翻译都失败（页面其余照常）', fix: `查 AI_API_KEY 和对方服务状态（${RUNBOOK('ai_chat')}）` }))
    return { ...c, ms: Date.now() - t0 }
  }
  const primary = primaryOf(env)
  let err: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await tinyChat(env, primary, o.timeoutMs)
      return done({ ok: true, detail: `${primary} answered${text ? '' : ' (empty text)'}`, data: { model: primary }, problems: [] })
    } catch (e) {
      err = e
      if (isRetiredError(errLine(e))) break // retired is final: no second try
      if (attempt === 0) await sleep(o.retryDelayMs)
    }
  }
  const detail = errLine(err)
  const retired = isRetiredError(detail)
  // what visitors get meanwhile: the first fallback that answers
  let standIn: string | null = null
  for (const m of fallbackModels(env)) {
    try {
      await tinyChat(env, m, o.timeoutMs)
      standIn = m
      break
    } catch {
      /* the next one */
    }
  }
  return done({
    ok: false,
    detail: `${primary}: ${detail}`,
    data: { model: primary, retired, fallback_answering: standIn },
    problems: [
      {
        key: 'ai_chat',
        title: retired ? 'AI 主模型已被 Cloudflare 下线（退役）' : 'AI 主模型不回答',
        detail: `${primary}：${detail}`,
        visitors: standIn ? `备用模型 ${standIn} 在回答，访客照常能问答（质量和速度可能不同）` : 'AI 问答、摘要、翻译全部失败（备用模型也不通）；页面其余照常',
        fix: `${retired ? '在 wrangler.jsonc 把 AI_CF_MODEL 换成在售的模型并部署' : '看 Workers AI 状态；持续失败就换主模型'}（${RUNBOOK('ai_chat')}）`,
      },
    ],
  })
}

/** The circuit breaker's records for every model in the chain. */
async function breakerCheck(env: HealthEnv, host: string, chat: Check, now: number): Promise<Check> {
  const t0 = Date.now()
  if (providerMode(env, host) !== 'workers-ai') return { key: 'ai_breaker', ms: 0, ...skip('not on Workers AI') }
  const primary = primaryOf(env)
  const chain = [primary, ...fallbackModels(env)]
  const problems: Problem[] = []
  const states: Record<string, string> = {}
  try {
    const recs = await Promise.all(chain.map((m) => env.RL.get<ModelHealth>(modelKey(m), 'json').catch(() => null)))
    chain.forEach((m, i) => {
      const h = recs[i]
      states[m] = h?.state ?? 'ok'
      if (!h || h.state === 'ok') return
      const recent = now - (Date.parse(h.at) || 0) < 2 * 3600_000
      const isPrimary = m === primary
      // the primary: the probe above speaks for it when it failed; when it answered, an old "retired" is stale, while a
      // recent "failing" means real requests (longer than the probe's) keep failing
      if (isPrimary && (chat.ok === false || h.state === 'retired' || !recent)) return
      if (!isPrimary && h.state !== 'retired' && !recent) return
      problems.push({
        key: `ai_breaker:${m}`,
        title: `${isPrimary ? 'AI 主模型' : '备用 AI 模型'} ${h.state === 'retired' ? '已退役' : '连续失败'}：${m}`,
        detail: `熔断记录：${h.state}，连续失败 ${h.fails} 次，原因 ${h.reason ?? '-'}，记录于 ${h.at}`,
        visitors: isPrimary ? '部分 AI 回答改由备用模型给出，或等很久后失败' : '暂时没有影响；但主模型出问题时，这个备用顶不上',
        fix: `${h.state === 'retired' ? '在 wrangler.jsonc 的备用模型列表里换掉它并部署' : '看 wrangler tail 里 workers-ai error 的原因'}（${RUNBOOK('ai_breaker')}）`,
      })
    })
  } catch (err) {
    return { key: 'ai_breaker', ms: Date.now() - t0, ok: null, detail: `KV unreadable: ${errLine(err)}`, problems: [] }
  }
  return { key: 'ai_breaker', ms: Date.now() - t0, ok: problems.length === 0, detail: chain.map((m) => `${m}=${states[m]}`).join(', '), data: { states }, problems }
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0)

/** Embeds the canary; returns its vector for the Vectorize probe. */
async function embedCheck(env: HealthEnv, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>> & { host: string }, out: { vec?: number[] }): Promise<Check> {
  if (!env.AI || aiOff(env, o.host)) return { key: 'embed', ms: 0, ...skip(env.AI ? 'mock mode here' : 'no AI binding') }
  return probe('embed', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
    const vec = (await embedDocuments(env.AI!, [CANARY])).vectors[0]
    out.vec = vec
    const stored = await env.RL.get<number[]>(CANARY_KEY, 'json').catch(() => null)
    if (!Array.isArray(stored) || stored.length !== vec.length) {
      await env.RL.put(CANARY_KEY, JSON.stringify(vec.map((x) => Math.round(x * 1e6) / 1e6)))
      return { ok: true, detail: `${EMBED_MODEL}: canary stored as the baseline`, data: { dims: vec.length }, problems: [] }
    }
    const cos = dot(vec, stored)
    if (cos >= CANARY_MIN_COS) return { ok: true, detail: `${EMBED_MODEL}: canary cosine ${cos.toFixed(4)}`, data: { cos }, problems: [] }
    return {
      ok: false,
      retry: false,
      detail: `canary cosine ${cos.toFixed(4)} < ${CANARY_MIN_COS}`,
      data: { cos },
      problems: [{ key: 'embed', title: '向量模型的输出变了', detail: `${EMBED_MODEL} 对同一句话给出的向量和上次不同（余弦 ${cos.toFixed(3)}）`, visitors: '语义搜索和相关视频变差：新查询和库里的向量对不上', fix: `查 Cloudflare 是否改了这个模型；确认后重建向量索引（${RUNBOOK('embed')}）` }],
    }
  }, (detail) => ({ key: 'embed', title: '向量模型不回答', detail: `${EMBED_MODEL}：${detail}`, visitors: '搜索退回只按关键词；相关视频退回按标签', fix: `看 Workers AI 状态和模型是否退役（${RUNBOOK('embed')}）` }))
}

async function vectorizeCheck(env: HealthEnv, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>> & { host: string }, canary: { vec?: number[] }): Promise<Check> {
  if (!env.VEC || aiOff(env, o.host)) return { key: 'vectorize', ms: 0, ...skip(env.VEC ? 'mock mode here' : 'no VEC binding') }
  const vec = env.VEC
  return probe('vectorize', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
    const info = (await vec.describe()) as { vectorCount?: number; vectorsCount?: number }
    const count = Number(info.vectorCount ?? info.vectorsCount)
    if (!Number.isFinite(count)) throw new Error('describe() without a vector count')
    const q = canary.vec ?? (await env.RL.get<number[]>(CANARY_KEY, 'json').catch(() => null)) ?? null
    let matches: number | null = null
    if (Array.isArray(q) && q.length) matches = (await vec.query(q, { topK: 1 })).matches?.length ?? 0
    const base = await env.RL.get<{ n: number; at: string }>(VEC_COUNT_KEY, 'json').catch(() => null)
    const drop = base ? base.n - count : 0
    const tolerance = base ? Math.max(1000, Math.floor(base.n * 0.01)) : 0
    const data = { count, baseline: base?.n ?? null, matches }
    if (base && drop > tolerance) {
      return {
        ok: false,
        retry: false,
        detail: `vectors ${base.n} -> ${count}`,
        data,
        problems: [{ key: 'vectorize', title: `向量数减少了 ${drop.toLocaleString('en')} 条`, detail: `向量索引 ${base.n.toLocaleString('en')} → ${count.toLocaleString('en')} 条（${base.at} 以来）`, visitors: '少掉的视频搜不到语义结果、也不出现在相关视频里', fix: `查是谁删的（重新导入？）；确认无误就 POST /admin/health?rebaseline=1（${RUNBOOK('vectorize')}）` }],
      }
    }
    if (matches === 0) {
      return { ok: false, detail: 'query returned no match', data, problems: [{ key: 'vectorize', title: '向量索引查询返回空', detail: `索引有 ${count.toLocaleString('en')} 条，但查询一条也不返回`, visitors: '搜索退回只按关键词；相关视频退回按标签', fix: `看 Vectorize 状态（${RUNBOOK('vectorize')}）` }] }
    }
    if (!base || count > base.n) await env.RL.put(VEC_COUNT_KEY, JSON.stringify({ n: count, at: new Date().toISOString().slice(0, 16) + 'Z' }))
    return { ok: true, detail: `${count} vectors${matches == null ? '' : `, query ok`}`, data, problems: [] }
  }, (detail) => ({ key: 'vectorize', title: '向量索引 Vectorize 不回答', detail, visitors: '搜索退回只按关键词；相关视频退回按标签', fix: `看 Cloudflare 状态页的 Vectorize（${RUNBOOK('vectorize')}）` }))
}

/** Accept the current vector count as the baseline (after a deliberate removal). */
export async function rebaselineVectors(env: HealthEnv): Promise<number | null> {
  if (!env.VEC) return null
  const info = (await env.VEC.describe()) as { vectorCount?: number; vectorsCount?: number }
  const n = Number(info.vectorCount ?? info.vectorsCount)
  if (!Number.isFinite(n)) return null
  await env.RL.put(VEC_COUNT_KEY, JSON.stringify({ n, at: new Date().toISOString().slice(0, 16) + 'Z' }))
  return n
}

// ---------------------------------------------------------------- database, pages

async function dbCheck(env: HealthEnv, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>>, out: { id?: string }): Promise<Check> {
  return probe('db', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
    // max(rowid) is one step down the table's b-tree; the second read seeks a rowid and joins its channel by key
    const top = await env.DB.prepare('SELECT max(rowid) AS n FROM videos').first<{ n: number | null }>()
    const n = Number(top?.n ?? 0)
    if (!n) return { ok: false, retry: false, detail: 'videos table is empty', problems: [{ key: 'db', title: '数据库里没有视频', detail: 'videos 表是空的', visitors: '视频页全部 404', fix: `用 D1 Time Travel 恢复（${RUNBOOK('db')}）` }] }
    const pick = (from: number) => env.DB.prepare('SELECT v.video_id FROM videos v JOIN channels c ON c.channel_id = v.channel_id WHERE v.rowid >= ?1 ORDER BY v.rowid LIMIT 1').bind(from).first<{ video_id: string }>()
    const row = (await pick(1 + Math.floor(Math.random() * n))) ?? (await pick(1))
    if (!row) return { ok: false, retry: false, detail: 'no video joins a channel', problems: [{ key: 'db', title: '数据库里的视频找不到频道', detail: 'videos 和 channels 对不上', visitors: '视频页 404', fix: `查最近一次导入（${RUNBOOK('db')}）` }] }
    out.id = row.video_id
    return { ok: true, detail: `read ${row.video_id}`, data: { video_id: row.video_id, max_rowid: n }, problems: [] }
  }, (detail) => ({ key: 'db', title: '数据库读不出来', detail: `D1：${detail}`, visitors: '没缓存的页面显示“忙，请稍后再试”；缓存里的页面照常', fix: `看 Cloudflare D1 状态；数据坏了就用 Time Travel 恢复（${RUNBOOK('db')}）` }))
}

async function busyCheck(env: HealthEnv, now: number): Promise<Check> {
  const t0 = Date.now()
  try {
    const [d1, guard] = await Promise.all([busyMinutes(env.RL, 'd1', now - 3600_000, now), busyMinutes(env.RL, 'guard', now - 3600_000, now)])
    const bad = d1 >= 1 || guard >= GUARD_BUSY_MIN
    return {
      key: 'db_busy',
      ms: Date.now() - t0,
      ok: !bad,
      detail: `last hour: D1 overloaded ${d1} min, site guard refused ${guard} min`,
      data: { d1_minutes: d1, guard_minutes: guard },
      problems: bad
        ? [{ key: 'db_busy', title: d1 ? `过去一小时数据库过载 ${d1} 分钟` : `过去一小时限流拦下请求 ${guard} 分钟`, detail: `D1 自己报过载 ${d1} 分钟；站点限流拒绝 ${guard} 分钟`, visitors: '没缓存的页面有时显示“忙”或旧版本', fix: `看流量来源（爬虫？）和 wrangler d1 insights（${RUNBOOK('db_busy')}）` }]
        : [],
    }
  } catch (err) {
    return { key: 'db_busy', ms: Date.now() - t0, ok: null, detail: `KV list failed: ${errLine(err)}`, problems: [] }
  }
}

async function homeCheck(env: HealthEnv, now: number, ms: number): Promise<Check> {
  if (!env.PAGE_DATA || /^(off|0)$/i.test((env.PAGE_DATA_KV ?? '').trim())) return { key: 'home', ms: 0, ...skip('PAGE_DATA_KV off') }
  const kv = env.PAGE_DATA
  return probe('home', { ms, delay: 0, retry: false }, async () => {
    const raw = await kv.get(HOME_KEY)
    // the box is {"at":<ms>,"v":…} (lib/kv-swr.ts): the time is read without parsing the whole value
    const at = raw == null ? null : Number(/^\{"at":(\d+)/.exec(raw)?.[1] ?? (JSON.parse(raw) as { at?: number }).at)
    if (at == null || !Number.isFinite(at)) return { ok: false, detail: 'missing', problems: [{ key: 'home', title: '首页数据不在 KV 里', detail: `${HOME_KEY} 不存在`, visitors: '首页由访客请求现算，数据库压力大、首页慢', fix: `看定时任务日志里的 home refresh 错误（${RUNBOOK('home')}）` }] }
    const age = now - at
    if (age <= HOME_MAX_AGE_MS) return { ok: true, detail: `${Math.round(age / 60_000)} min old`, data: { age_min: Math.round(age / 60_000) }, problems: [] }
    return { ok: false, detail: `${Math.round(age / 60_000)} min old`, data: { age_min: Math.round(age / 60_000) }, problems: [{ key: 'home', title: `首页数据 ${Math.round(age / 60_000)} 分钟没更新`, detail: '定时任务每 5 分钟写一次首页数据，现在停了', visitors: '首页停在旧内容；超过 10 分钟后访客请求会自己算首页，拖慢数据库', fix: `看定时任务是否在跑、home refresh 是否报错（${RUNBOOK('home')}）` }] }
  }, (detail) => ({ key: 'home', title: '首页数据读不出来', detail: `KV：${detail}`, visitors: '首页可能变慢或报错', fix: `看 KV 状态（${RUNBOOK('home')}）` }))
}

async function renderCheck(render: Renderer | undefined, origin: string, id: string | undefined, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>>): Promise<Check> {
  if (!render) return { key: 'render', ms: 0, ...skip('no renderer') }
  if (!id) return { key: 'render', ms: 0, ...skip('no video id (the database probe failed)') }
  const problem = (title: string, detail: string): Problem => ({ key: 'render', title, detail, visitors: '没缓存的视频页报错或显示“忙”；缓存里的页面照常', fix: `wrangler tail 看错误；刚部署过就回滚（${RUNBOOK('render')}）` })
  return probe('render', { ms: o.timeoutMs + 10_000, delay: o.retryDelayMs, retry: true }, async () => {
    const t0 = Date.now()
    // ?lang= makes the page uncacheable (index.tsx CACHEABLE), so the app renders it now, as for a first visitor
    const res = await render(new Request(`${origin}/v/${id}?lang=en`, { headers: { 'accept-language': 'en' } }))
    const body = await res.text()
    const ms = Date.now() - t0
    const bytes = new TextEncoder().encode(body).length
    const data = { path: `/v/${id}`, status: res.status, bytes, ms }
    if (res.status !== 200) return { ok: false, detail: `/v/${id}: ${res.status} in ${ms} ms`, data, problems: [problem(`视频页打不开（${res.status}）`, `/v/${id} 返回 ${res.status}，用时 ${ms} ms`)] }
    if (bytes < RENDER_MIN_BYTES || !body.includes(id)) return { ok: false, detail: `/v/${id}: ${bytes} bytes`, data, problems: [problem('视频页内容不对', `/v/${id} 只有 ${bytes} 字节${body.includes(id) ? '' : '，页面里没有视频 id'}`)] }
    return { ok: true, detail: `/v/${id}: 200, ${bytes} bytes, ${ms} ms`, data, problems: [] }
  }, (detail) => problem('视频页渲染失败', `/v/${id}：${detail}`))
}

async function libraryCheck(env: HealthEnv, now: number, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>>): Promise<Check> {
  const set = numVar(env.HEALTH_LIBRARY_MAX_DAYS, DEFAULT_LIBRARY_MAX_DAYS)
  const max = ingestOn(env) ? Math.min(set, INGEST_LIBRARY_MAX_DAYS) : set
  return probe('library', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
    // idx_videos_recent: a seek to the bound and one step back (scheduled streams can be dated in the future)
    const row = await env.DB.prepare('SELECT published_at FROM videos WHERE published_at <= ?1 ORDER BY published_at DESC LIMIT 1').bind(new Date(now).toISOString().slice(0, 19) + 'Z').first<{ published_at: string }>()
    const at = Date.parse(row?.published_at ?? '')
    if (!Number.isFinite(at)) return { ok: false, retry: false, detail: 'no dated video', problems: [{ key: 'library', title: '片库里没有带日期的视频', detail: 'published_at 全空', visitors: '首页和列表可能是空的', fix: `查最近一次导入（${RUNBOOK('library')}）` }] }
    const days = Math.floor((now - at) / 86_400_000)
    const data = { newest: row!.published_at, days, max_days: max }
    if (days <= max) return { ok: true, detail: `newest video ${days} days old (alert past ${max})`, data, problems: [] }
    return { ok: false, retry: false, detail: `newest video ${days} days old`, data, problems: [{ key: 'library', title: `片库 ${days} 天没有新视频`, detail: `最新一条发布于 ${row!.published_at.slice(0, 10)}（超过 ${max} 天就报警）`, visitors: '看不到最近上传的讲座', fix: `在 Mac 上跑增量拉取、导出、导入（${RUNBOOK('library')}）` }] }
  }, (detail) => ({ key: 'library', title: '读不出片库最新视频的日期', detail: `D1：${detail}`, visitors: '看不出影响（数据库可能有问题）', fix: `看 db 检查（${RUNBOOK('library')}）` }))
}

export async function ingestCheck(env: HealthEnv, now: number, ms: number): Promise<Check | null> {
  if (!ingestOn(env)) return null
  const problem = (title: string, detail: string, fix: string): Problem => ({ key: 'ingest', title, detail, visitors: '新上传的讲座不会出现在站上（已有内容照常）', fix: `${fix}（${RUNBOOK('ingest')}）` })
  return probe('ingest', { ms, delay: 0, retry: false }, async () => {
    const st = await ingestState(env.DB)
    const last = st?.last
    if (!last) return { ok: null, detail: 'no run recorded yet', problems: [] }
    const age = Math.round((now - Date.parse(last.at)) / 60_000)
    const err = st.last_err
    const errAge = err ? Math.round((now - Date.parse(err.at)) / 60_000) : Infinity
    const data = { last, last_ok_at: st.last_ok?.at ?? null, last_err: err ?? null, age_min: age }
    if (!(age <= INGEST_STALE_MIN)) return { ok: false, detail: `last run ${age} min ago`, data, problems: [problem(`自动收录 ${age} 分钟没跑`, `上一次 ${last.at}（每 5 分钟一次）`, '看定时任务是否在跑、wrangler tail 里的 ingest 日志')] }
    if (errAge <= 65) {
      const why = err!.error ?? err!.stopped ?? 'error'
      const key = !err!.error && err!.stopped
      return { ok: false, detail: `failed ${errAge} min ago: ${why}`, data, problems: [problem(key ? '自动收录：YouTube 拒绝了 API 密钥' : '自动收录出错', errLine(why), key ? '检查 DHARMATUBE_YOUTUBE_API_KEY 和 Google Cloud 项目' : 'wrangler tail 看 ingest 日志；要停就把 INGEST_ENABLED 改成 "0"')] }
    }
    return { ok: true, detail: `last run ${age} min ago${last.stopped ? ` (${last.stopped})` : ''}`, data, problems: [] }
  }, (detail) => problem('读不出自动收录的状态', `D1：${detail}`, '看 db 检查'))
}

/** The library's export date (meta.exported_at, one primary-key read) against HEALTH_REFRESH_MAX_DAYS. */
async function refreshCheck(env: HealthEnv, now: number, o: Required<Pick<ProbeOpts, 'timeoutMs' | 'retryDelayMs'>>): Promise<Check> {
  const max = numVar(env.HEALTH_REFRESH_MAX_DAYS, DEFAULT_REFRESH_MAX_DAYS)
  const fix = `在 Mac 上跑 pull_videos.py --refresh-stale 25 --loop，再导出、导入（${RUNBOOK('refresh')}）`
  return probe('refresh', { ms: o.timeoutMs, delay: o.retryDelayMs, retry: true }, async () => {
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'exported_at'").first<{ value: string }>()
    const at = Date.parse(row?.value ?? '')
    if (!Number.isFinite(at)) return { ok: null, detail: 'no exported_at in meta', problems: [] }
    const days = Math.floor((now - at) / 86_400_000)
    const data = { exported_at: row!.value, days, max_days: max }
    if (days <= max) return { ok: true, detail: `export ${days} days old (alert past ${max})`, data, problems: [] }
    return { ok: false, retry: false, detail: `export ${days} days old`, data, problems: [{ key: 'refresh', title: `片库导出已 ${days} 天，YouTube 数据快到 30 天`, detail: `最近一次导出 ${row!.value.slice(0, 10)}（超过 ${max} 天就报警）。YouTube API 政策要求存的数据 30 天内刷新或删除`, visitors: '看不出影响；超过 30 天不合 YouTube API 政策', fix }] }
  }, (detail) => ({ key: 'refresh', title: '读不出片库的导出日期', detail: `D1：${detail}`, visitors: '看不出影响（数据库可能有问题）', fix }))
}

// ---------------------------------------------------------------- the run

/** Every probe, side by side (embed -> vectorize and db -> render in order). Never throws. */
export async function runProbes(env: HealthEnv, o: ProbeOpts = {}): Promise<Check[]> {
  const now = o.now ?? Date.now()
  const origin = (o.origin ?? DEFAULT_ORIGIN).replace(/\/+$/, '')
  const host = new URL(origin).hostname
  const t = { timeoutMs: o.timeoutMs ?? PROBE_TIMEOUT_MS, retryDelayMs: o.retryDelayMs ?? 2000 }
  const canary: { vec?: number[] } = {}
  const pick: { id?: string } = {}
  const [chat, vecs, pages, busy, home, library, refresh, ingest] = await Promise.all([
    chatCheck(env, { ...t, host }),
    embedCheck(env, { ...t, host }, canary).then(async (e) => [e, await vectorizeCheck(env, { ...t, host }, canary)] as const),
    dbCheck(env, t, pick).then(async (d) => [d, await renderCheck(o.render, origin, pick.id, t)] as const),
    busyCheck(env, now),
    homeCheck(env, now, t.timeoutMs),
    o.daily ? libraryCheck(env, now, t) : Promise.resolve(null),
    o.daily ? refreshCheck(env, now, t) : Promise.resolve(null),
    ingestCheck(env, now, t.timeoutMs),
  ])
  const breaker = await breakerCheck(env, host, chat, now)
  return [chat, breaker, ...vecs, ...pages, busy, home, ...(library ? [library] : []), ...(refresh ? [refresh] : []), ...(ingest ? [ingest] : [])]
}

export function report(checks: Check[], daily: boolean, now: number): HealthReport {
  return { at: new Date(now).toISOString(), ok: checks.every((c) => c.ok !== false), daily, checks }
}

const ET_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' })
export const etHour = (now: number) => Number(ET_HOUR.format(new Date(now))) % 24
export const digestHour = (env: HealthEnv) => Math.min(23, Math.floor(numVar(env.OPS_DIGEST_HOUR_ET, DEFAULT_DIGEST_HOUR_ET)))

/** The daily part is due: at or after the digest hour (ET) and not yet done today. */
export async function dailyDue(env: HealthEnv, now: number): Promise<boolean> {
  if (etHour(now) < digestHour(env)) return false
  return !(await env.RL.get(DAILY_MARK(etDay(new Date(now)))).catch(() => null))
}

/** The cron's hourly run: probes, alerts, and once a day the daily checks and the digest (lib/digest.ts). Never throws. */
export async function hourlyHealth(env: HealthEnv, o: ProbeOpts = {}): Promise<HealthReport> {
  const now = o.now ?? Date.now()
  const t0 = Date.now()
  try {
    const daily = await dailyDue(env, now)
    const checks = await runProbes(env, { ...o, now, daily })
    const rep = report(checks, daily, now)
    const families = ['health', ...checks.filter((c) => c.ok !== null).map((c) => c.key)]
    rep.alerts = await syncAlerts(env, checks.flatMap((c) => c.problems), families, now)
    if (daily) {
      // the digest (lib/digest.ts); a digest Telegram refused is tried again next hour (the daily checks run again too)
      const d = await dailyDigest(env, now, rep.alerts.open).catch((err) => (console.error('digest', errLine(err)), null))
      rep.digest = d
      if (d?.sent !== false) await env.RL.put(DAILY_MARK(etDay(new Date(now))), '1', { expirationTtl: 3 * 86_400 }).catch(() => undefined)
    }
    console.log(JSON.stringify({ evt: 'health', ok: rep.ok, daily, failing: checks.filter((c) => c.ok === false).map((c) => c.key), alerts: rep.alerts.actions, ms: Date.now() - t0 }))
    return rep
  } catch (err) {
    console.error('health', errLine(err))
    const problem: Problem = { key: 'health', title: '健康检查自己出错了', detail: errLine(err), visitors: '不确定（检查没跑完）', fix: `wrangler tail 看 health 日志（${RUNBOOK('health')}）` }
    await syncAlerts(env, [problem], ['health'], now).catch(() => undefined)
    return { at: new Date(now).toISOString(), ok: false, daily: false, checks: [] }
  }
}

// ---------------------------------------------------------------- POST /admin/health (ai/router.ts)

/**
 * The same probes as the hourly run, daily ones included, as a report: nothing is pushed and no alert state changes
 * (the hourly run owns those). `alert`: also a test message on every channel that is on. `rebaseline`: accept the
 * vector index's current count (after a deliberate removal) before the probes run.
 */
export async function adminHealth(env: HealthEnv, o: { ctx: ExecutionContext; origin: string; alert?: boolean; rebaseline?: boolean }) {
  const t0 = Date.now()
  const rebaselined = o.rebaseline ? await rebaselineVectors(env).catch((err) => `failed: ${errLine(err)}`) : undefined
  const checks = await runProbes(env, { render: appRenderer(env, o.ctx), origin: siteOrigin(env, o.origin), daily: true })
  const open = await openAlerts(env.RL).catch(() => new Map())
  let test: Sent | undefined
  if (o.alert) {
    const m = testMessage()
    test = await send(env, m.title, m.body)
  }
  return {
    ...report(checks, true, t0),
    ms: Date.now() - t0,
    channels: channels(env),
    open_alerts: [...open].map(([key, st]) => ({ key, title: st.title, since: new Date(st.since).toISOString(), delivered: st.ok === 1 })),
    ...(rebaselined !== undefined ? { rebaselined } : {}),
    ...(test ? { test_alert: test } : {}),
  }
}
