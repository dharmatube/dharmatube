// Per-visitor limits on the work that reaches D1 uncached. Counted only for requests the edge cache could not answer
// (index.tsx runs this after the edge cache), so a cached page never counts.
//
// The Workers Rate Limiting binding (wrangler.jsonc "ratelimits", binding RATE): free, no added latency, no D1 write.
// It counts per Cloudflare instance and syncs slowly (a local count, as Cloudflare documents it): it stops a browser or
// a script on one kept-alive connection, but a client that opens a new connection per request reaches other instances
// and passes. Its limit is fixed in the config (RATE_UNITS units per 60 s per key); each class weighs a request at
// RATE_UNITS / its limit (`delta`), so the limits themselves are vars that can be raised during the day:
//   RATE_SEARCH_PER_MIN   new searches: /search with a query, /api/search/*                         default 60
//   RATE_HEAVY_PER_MIN    /api/foryou, entity and list pages with filters (?spoken= ?tradition= ?type=)  default 60
//   RATE_PAGES_PER_MIN    everything else that misses the edge cache (a search counts here too)     default 180
//   RATE_BEACON_PER_MIN   POST /api/b, the anonymous usage statistics (lib/stats-routes.ts counts it   default 30
//                         in the route itself, under its own key prefix; over it the beacon is dropped with the usual 204)
// per visitor (CF-Connecting-IP; IPv6 per /64, ai/guard.ts ipBucket) per minute; "0" = that class is not limited.
// The site-wide budget for work that reaches D1 (all visitors together) is lib/guard.ts. An exact per-visitor count (for
// clients that open a new connection per request) would need a counter of its own (docs/PORT-FT-2026-11-23.md).
// A person browsing and searching fast does well under 20 misses a minute, a classroom of 30 behind one address about
// 100; one script at three requests a second is cut within the minute. Not counted here: the AI endpoints (their own daily
// limits, ai/guard.ts), the beacon (only its own class above: a beacon is not a page) and /admin/*.
import { ipBucket } from '../ai/guard'

/** The binding as the runtime gives it (delta: how many units this request counts). */
export type RateBinding = { limit(o: { key: string; delta?: number }): Promise<{ success: boolean }> }
export type RateClass = 'search' | 'heavy' | 'pages' | 'beacon'
export type RateVars = { RATE_SEARCH_PER_MIN?: string; RATE_HEAVY_PER_MIN?: string; RATE_PAGES_PER_MIN?: string; RATE_BEACON_PER_MIN?: string }

/** The binding's limit per 60 s per key, in units (wrangler.jsonc ratelimits[RATE].simple.limit: keep the two equal). */
export const RATE_UNITS = 6000
export const RATE_PERIOD_S = 60
/** beacon: a browser sends one per page view, one when a page is hidden or left, and one after a click on a name of a
 *  watch page (public/beacon.js): a few a minute. */
export const DEFAULT_RATES: Record<RateClass, number> = { search: 60, heavy: 60, pages: 180, beacon: 30 }
const VAR: Record<RateClass, keyof RateVars> = { search: 'RATE_SEARCH_PER_MIN', heavy: 'RATE_HEAVY_PER_MIN', pages: 'RATE_PAGES_PER_MIN', beacon: 'RATE_BEACON_PER_MIN' }

/** Requests a minute for this class (0 = not limited). */
export function rateLimitOf(env: RateVars, cls: RateClass): number {
  const raw = env[VAR[cls]]
  const n = raw == null || String(raw).trim() === '' ? DEFAULT_RATES[cls] : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}
/** Units one request counts so that RATE_UNITS a minute is `perMinute` requests (rounded so the limit is never lower
 *  than asked; at most RATE_UNITS requests a minute). 0 = not limited. */
export const deltaFor = (perMinute: number) => (perMinute > 0 ? Math.max(1, Math.floor(RATE_UNITS / perMinute)) : 0)

/** The AI endpoints keep their own daily limits (ai/guard.ts); admin routes have a bearer token; the beacon (POST /api/b)
 *  counts in its own class, in its route. */
const NOT_LIMITED = /^\/(?:admin\/|api\/(?:b$|agent|ask|ask-video|translate|summary\/|i18n\/))/
/** List and entity pages narrowed by a filter: each filter value is a read of its own. */
const HEAVY_PAGE = /^\/(?:text|topic|practice|teacher|tradition|language|s|c)\/[^/]+$/
const FILTERS = ['spoken', 'tradition', 'type']

/** The classes a request that missed the edge cache counts in, most specific first ([] = not limited). */
export function rateClasses(method: string, path: string, sp: URLSearchParams): RateClass[] {
  if (method === 'OPTIONS' || NOT_LIMITED.test(path)) return []
  if ((path === '/search' && (sp.get('q') ?? '').trim()) || path.startsWith('/api/search/')) return ['search', 'pages']
  if (path === '/api/foryou' || (HEAVY_PAGE.test(path) && FILTERS.some((f) => sp.has(f)))) return ['heavy', 'pages']
  return ['pages']
}

/** The first class this visitor is over (that request is refused), or null. Counts in each class until one refuses.
 *  Never throws: a binding that fails lets the request through. */
/** A crawler that names itself (AI crawlers, search engines, SEO bots), lower-cased, or null. They come from many
 *  addresses, so the per-visitor count never sees them: on 2026-12-07 ClaudeBot and GPTBot together read ~2.5 uncached
 *  /v/ pages a second and D1 reported overload 7 minutes in an hour. Each crawler gets one count of its own. */
const BOT_RE = /\b(GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-SearchBot|Claude-User|anthropic-ai|PerplexityBot|Perplexity-User|CCBot|Bytespider|Amazonbot|Applebot|meta-externalagent|FacebookBot|Googlebot|Google-Extended|GoogleOther|bingbot|YandexBot|Baiduspider|PetalBot|DuckDuckBot|SemrushBot|AhrefsBot|MJ12bot|DotBot|DataForSeoBot|Sogou|YisouSpider|ImagesiftBot|Diffbot|omgili|Timpibot)\b/i
export const botOf = (ua: string | undefined | null): string | null => BOT_RE.exec(ua ?? '')?.[1].toLowerCase() ?? null
/** Uncached pages a minute for one named crawler (var RATE_BOT_PER_MIN; default 20; "0" = crawlers are counted per address like anyone). */
export const botLimitOf = (env: { RATE_BOT_PER_MIN?: string }): number => {
  const raw = env.RATE_BOT_PER_MIN
  const n = raw == null || String(raw).trim() === '' ? 20 : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export async function overRate(rate: RateBinding | undefined, env: RateVars & { RATE_BOT_PER_MIN?: string }, ip: string, classes: RateClass[], ua?: string | null): Promise<RateClass | null> {
  if (!rate || !classes.length) return null
  const bot = botOf(ua)
  const botDelta = bot ? deltaFor(botLimitOf(env)) : 0
  if (bot && botDelta) {
    try {
      const { success } = await rate.limit({ key: `bot:${bot}`, delta: botDelta })
      if (!success) return 'pages'
    } catch (err) {
      console.error('rate limit', String(err).slice(0, 160))
    }
  }
  const who = ipBucket(ip || '0.0.0.0')
  for (const cls of classes) {
    const delta = deltaFor(rateLimitOf(env, cls))
    if (!delta) continue
    try {
      const { success } = await rate.limit({ key: `${cls}:${who}`, delta })
      if (!success) return cls
    } catch (err) {
      console.error('rate limit', String(err).slice(0, 160))
      return null
    }
  }
  return null
}

/** The exact count for named crawlers. The Rate Limiting binding counts per instance, and a crawler opens a new connection
 *  (often from a new address) for each page, so it never reaches the binding's limit (measured 2026-12-07: 16 uncached
 *  pages in a row with a crawler's name all passed). This one is a slot in KV: one uncached page per 60 / limit seconds
 *  for each crawler name, everywhere. KV settles in about a second in one place and up to a minute across places, so a
 *  few more can pass; it is a brake, not a meter. true = refuse (429 + Retry-After). Never throws. */
export async function botOver(kv: Pick<KVNamespace, 'get' | 'put'> | undefined, env: { RATE_BOT_PER_MIN?: string }, ua: string | undefined | null, now = Date.now()): Promise<boolean> {
  const bot = botOf(ua)
  const limit = bot ? botLimitOf(env) : 0
  if (!kv || !bot || !limit) return false
  const slotS = Math.max(1, Math.round(60 / limit))
  const key = `rate:bot:${bot}:${Math.floor(now / 1000 / slotS)}`
  try {
    if (await kv.get(key)) return true
    await kv.put(key, '1', { expirationTtl: 60 })
    return false
  } catch (err) {
    console.error('bot rate', String(err).slice(0, 160))
    return false
  }
}
