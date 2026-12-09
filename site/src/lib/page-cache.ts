// The edge copy of rendered pages, and what a page that cannot be rendered answers. (Ported from FashionTube, 11-17.)
//
// Every page is the same for everyone with the same language and layout (later/history/For You are client-side), so
// SSR HTML is cached at the edge with the Workers Cache API, keyed by URL + resolved language + rail cookie (index.tsx).
// A copy is fresh for PAGE_FRESH_S (one video's page: VIDEO_FRESH_S); the edge keeps it for STALE_KEEP_S. A copy past its
// fresh time but younger than its "serve while updating" time is served at once and the page is rendered again behind
// the response (X-Cache: UPDATING): the visitor never waits for D1, and the next one gets the new copy. One re-render per
// page per data centre per REFRESH_SPACING_S at most (a marker in the same cache). Older than that, the page is rendered
// while the visitor waits; if that fails with a 5xx (D1 refuses every query for some seconds when it is overloaded) or
// the visitor is over a per-visitor limit (429), the kept copy is served instead, with X-Cache: STALE.
// HEAD is answered like GET (Hono runs the GET route and drops the body), from the same copy.
// Herds (finding B12): a key's fresh time is stretched by a fixed share of up to FRESH_SPREAD, so copies stored together
// do not all go stale together; and when the key's version changes (a front-end deploy), `previousKey` lets the copy
// under the old version answer as UPDATING while the page renders behind, instead of every page missing at once.
//
// No D1 read starts before the cache is checked: on a HIT the request ends at once, and a read it had started would be
// cancelled with it (see meta() in db.ts).
import { SITE_NAME } from './brand'
import type { Context, Env, MiddlewareHandler } from 'hono'
// copies stored together (after a deploy, a burst) would all go stale together: each key's fresh time is stretched by
// up to FRESH_SPREAD, the same share for a key every time, as page data in KV is
import { FRESH_SPREAD, keySpread } from './kv-swr'
import { noteBusy } from './busy'

export const PAGE_FRESH_S = 300
export const PAGE_CACHE_CONTROL = `public, max-age=60, s-maxage=${PAGE_FRESH_S}`
/** How long the edge keeps a copy to stand in for a page that cannot be rendered. */
export const STALE_KEEP_S = 86400
/** When the copy was stored (ms), on the copy only; removed before it is served. */
export const STORED_AT = 'X-Stored-At'
/** Lists change through the day: a stale copy is served while it updates for an hour at most. */
export const PAGE_UPDATING_S = 3600
/** One re-render behind a response per page per data centre per this many seconds. */
export const REFRESH_SPACING_S = 30

export type EdgeCacheOpts<E extends Env> = {
  /** Should this request be answered from / stored in the edge cache? (GET only; checked before anything else.) */
  cacheable: (c: Context<E>, url: URL) => boolean
  /** The cache key's URL: the request URL plus whatever else the page depends on (language, layout, asset version). */
  key: (c: Context<E>, url: URL) => URL
  /** The cache to use; default caches.default when the runtime has one (tests pass their own). */
  cache?: () => Cache | undefined
  /** What browsers are told on a fresh answer (HIT or MISS); default PAGE_CACHE_CONTROL. Data that changes once a day
   *  and is fetched again on every page (the suggestion index) can be kept longer in the browser. */
  cacheControl?: string
  /** Seconds a copy of this request's page is fresh, and served while updating (default PAGE_FRESH_S / PAGE_UPDATING_S;
   *  one video's page changes little, so it may be fresh for hours). */
  freshness?: (url: URL) => { freshS: number; updatingS: number; cacheControl?: string }
  /** Render the page again behind a response (a stale copy was served): the caller runs the app on `req`, a GET of the
   *  same URL that it marks so this middleware renders it instead of serving the copy. Without it, a stale copy is
   *  rendered while the visitor waits, as before. */
  refresh?: (c: Context<E>, req: Request) => Promise<unknown>
  /** Requests made by `refresh`: they skip the kept copy. */
  refreshing?: WeakSet<Request>
  /** The key the same page had under the previous page-output version (a front-end deploy changes the version): on a
   *  miss its copy is served as UPDATING while the page renders behind, as a stale copy is, so a deploy does not make
   *  every page a cold miss at once. */
  previousKey?: (c: Context<E>, key: URL) => URL | null
}


export function edgeCache<E extends Env>(o: EdgeCacheOpts<E>): MiddlewareHandler<E> {
  const cacheOf = o.cache ?? (() => (typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : undefined))
  const browserCC = o.cacheControl ?? PAGE_CACHE_CONTROL
  return async (c, next) => {
    const url = new URL(c.req.url)
    const edge = (c.req.method === 'GET' || c.req.method === 'HEAD') && o.cacheable(c, url) ? cacheOf() : undefined
    if (!edge) return next()
    const keyUrl = o.key(c, url)
    const key = new Request(keyUrl.toString(), { method: 'GET' })
    const fresh = o.freshness?.(url) ?? { freshS: PAGE_FRESH_S, updatingS: PAGE_UPDATING_S }
    const cc = fresh.cacheControl ?? browserCC
    const force = o.refreshing?.has(c.req.raw) ?? false
    let hit = await edge.match(key).catch(() => undefined)
    // nothing under this version's key: the previous version's copy stands in, past its fresh time (rendered again behind)
    let previous = false
    if (!hit && !force && o.previousKey) {
      const pk = o.previousKey(c, keyUrl)
      hit = pk ? await edge.match(new Request(pk.toString(), { method: 'GET' })).catch(() => undefined) : undefined
      previous = !!hit
    }
    /** The kept copy as a response: what the browser may do with it is ours to say, not the stored copy's long life. */
    const serve = (copy: Response, state: 'HIT' | 'UPDATING' | 'STALE') => {
      const res = new Response(copy.body, copy)
      res.headers.set('Cache-Control', state === 'HIT' ? cc : 'public, max-age=30')
      res.headers.delete(STORED_AT)
      res.headers.set('X-Cache', state) // langMiddleware adds Vary: Cookie, Accept-Language for browsers
      return res
    }
    let kept: Response | undefined
    if (hit && !force) {
      // a copy without the time (stored before 2026-11-17) expires by itself at its fresh time: it is fresh
      const at = Number(hit.headers.get(STORED_AT))
      const age = at ? Date.now() - at : 0
      if (!previous && (!at || age < fresh.freshS * 1000 * (1 + FRESH_SPREAD * keySpread(key.url)))) return serve(hit, 'HIT')
      if (o.refresh && age < fresh.updatingS * 1000) {
        const lockUrl = new URL(keyUrl)
        lockUrl.searchParams.set('__refresh', '1')
        const lock = new Request(lockUrl.toString(), { method: 'GET' })
        const raw = c.req.raw
        const refresh = o.refresh
        c.executionCtx.waitUntil(
          (async () => {
            if (await edge.match(lock)) return
            await edge.put(lock, new Response('1', { headers: { 'Cache-Control': `public, s-maxage=${REFRESH_SPACING_S}` } }))
            await refresh(c, new Request(raw.url, { method: 'GET', headers: raw.headers }))
          })().catch((err) => console.error('cache refresh', String(err).slice(0, 200))),
        )
        return serve(hit, 'UPDATING')
      }
      kept = hit
    }
    if (hit) kept = hit
    await next()
    if ((c.res.status >= 500 || c.res.status === 429) && kept) {
      c.res = undefined as never // replace, not merge (Hono copies the old response's headers into a new one)
      c.res = serve(kept, 'STALE')
      return
    }
    // a handler that says no-store (e.g. /search after its vector branch timed out) is not edge-cached
    if (c.res.status !== 200 || c.res.headers.has('Set-Cookie') || /no-store/i.test(c.res.headers.get('Cache-Control') ?? '')) return
    c.res.headers.set('Cache-Control', cc)
    c.res.headers.set('X-Cache', 'MISS')
    const stored = c.res.clone()
    const copy = new Response(stored.body, stored)
    copy.headers.delete('Vary') // the key already carries the language; Vary: Cookie would only fragment the cache
    copy.headers.set('Cache-Control', `public, s-maxage=${STALE_KEEP_S}`)
    copy.headers.set(STORED_AT, String(Date.now()))
    c.executionCtx.waitUntil(edge.put(key, copy).catch((err) => console.error('cache put', String(err))))
  }
}

/** D1 refuses queries for some seconds when it is overloaded, and resets now and then: the page is fine a moment later.
 *  Messages from developers.cloudflare.com/d1/observability/debug-d1 (errors are "D1_ERROR: …", sometimes as the cause).
 *  "Currently processing a long-running import": every query is refused while a seed file is applied (seen 2026-11-20). */
const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset|caused object to be reset|D1 DB.{0,40}(?:was|been) reset|Too many requests queued|queued for too long|processing a long-running import/i
export function isD1Busy(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (D1_BUSY.test(String((e as Error)?.message ?? e))) return true
  }
  return false
}

/** Seconds a client (crawlers included) is told to wait after a busy answer. */
export const BUSY_RETRY_AFTER_S = 10

/** The busy and error pages' words in each UI language (walkthrough 11-28: the busy page was English only). Kept here,
 *  not in i18n/*.json: these pages must render when everything else failed. */
const BARE: Record<string, { busy: string; wait: string; again: string; error: string; privacy: string; terms: string }> = {
  en: { busy: `${SITE_NAME} is busy right now`, wait: 'Please try again in a few seconds. This page reloads by itself.', again: 'Try again', error: 'Something went wrong.', privacy: 'Privacy', terms: 'Terms' },
  zh: { busy: `${SITE_NAME} 现在有点忙`, wait: '请过几秒再试，本页会自动刷新。', again: '再试一次', error: '出错了。', privacy: '隐私', terms: '条款' },
  'zh-Hant': { busy: `${SITE_NAME} 現在有點忙`, wait: '請過幾秒再試，本頁會自動重新整理。', again: '再試一次', error: '出錯了。', privacy: '隱私', terms: '條款' },
  ja: { busy: `${SITE_NAME} は只今混み合っています`, wait: '数秒後にもう一度お試しください。このページは自動で再読み込みされます。', again: 'もう一度試す', error: 'エラーが発生しました。', privacy: 'プライバシー', terms: '利用規約' },
  ko: { busy: `${SITE_NAME}가 지금 바쁩니다`, wait: '몇 초 뒤에 다시 시도해 주세요. 이 페이지는 자동으로 다시 열립니다.', again: '다시 시도', error: '문제가 생겼습니다.', privacy: '개인정보', terms: '약관' },
  vi: { busy: `${SITE_NAME} đang bận`, wait: 'Vui lòng thử lại sau vài giây. Trang sẽ tự tải lại.', again: 'Thử lại', error: 'Đã có lỗi xảy ra.', privacy: 'Quyền riêng tư', terms: 'Điều khoản' },
  th: { busy: `${SITE_NAME} กำลังมีผู้ใช้มาก`, wait: 'โปรดลองอีกครั้งในอีกไม่กี่วินาที หน้านี้จะโหลดใหม่เอง', again: 'ลองอีกครั้ง', error: 'เกิดข้อผิดพลาด', privacy: 'ความเป็นส่วนตัว', terms: 'ข้อกำหนด' },
  es: { busy: `${SITE_NAME} está muy ocupado ahora`, wait: 'Vuelve a intentarlo en unos segundos. Esta página se recarga sola.', again: 'Reintentar', error: 'Algo salió mal.', privacy: 'Privacidad', terms: 'Términos' },
}
const HTML_LANG: Record<string, string> = { zh: 'zh-Hans', 'zh-Hant': 'zh-Hant' }
/** Seconds before the busy page reloads itself (a meta refresh: the page carries no script). */
export const BUSY_RELOAD_S = 6

/** The visitor's language for a bare page: the one the language middleware chose, else ?lang=, else Accept-Language. */
export function bareLang(c: Context): string {
  let lang = ''
  try {
    lang = String((c.get as (k: string) => unknown)('lang') ?? '')
  } catch {
    lang = ''
  }
  if (BARE[lang]) return lang
  const q = new URL(c.req.url).searchParams.get('lang') ?? ''
  if (BARE[q]) return q
  for (const part of (c.req.header('accept-language') ?? '').split(',')) {
    const tag = part.split(';')[0].trim().toLowerCase()
    if (/^zh-(?:hant|tw|hk|mo)/.test(tag)) return 'zh-Hant'
    const base = tag.split('-')[0]
    if (BARE[base]) return base
  }
  return 'en'
}

const escHtml = (s: string) => s.replace(/[<&"]/g, (ch) => (ch === '<' ? '&lt;' : ch === '&' ? '&amp;' : '&quot;'))
/** The busy (503), error (500) or per-visitor limit (429) page: self-contained (inline styles, no script, no font), in
 *  the visitor's language, the legal pages one click away; the busy one reloads itself after BUSY_RELOAD_S. `limit`
 *  takes its sentence from the caller (i18n ui.too_many), escaped here. */
export function barePage(lang: string, kind: 'busy' | 'error' | 'limit', message?: string): string {
  const w = BARE[lang] ?? BARE.en
  const head = kind === 'busy' ? w.busy : kind === 'limit' ? escHtml(message || w.busy) : w.error
  const body =
    kind === 'busy'
      ? `<h1>${head}</h1><p>${w.wait}</p><p><a class="b" href="">${w.again}</a></p>`
      : kind === 'limit'
        ? `<h1>${head}</h1><p><a class="b" href="">${w.again}</a></p>`
        : `<h1>${head}</h1><p><a class="b" href="/">${SITE_NAME}</a></p>`
  return `<!doctype html><html lang="${HTML_LANG[lang] ?? lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${kind === 'busy' ? `<meta http-equiv="refresh" content="${BUSY_RELOAD_S}">` : ''}<meta name="robots" content="noindex"><title>${head} · ${SITE_NAME}</title><style>
:root{color-scheme:light dark;--bg:#faf6ee;--tx:#1d1b18;--mu:#6b645a;--ac:#c2410c;--on:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#141210;--tx:#f2ede4;--mu:#a89f92;--ac:#fb923c;--on:#141210}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--tx);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;text-align:center}
main{max-width:30rem;padding:32px 24px}.l{font-weight:700;letter-spacing:.01em;color:var(--ac);text-decoration:none;font-size:18px}
h1{font-size:22px;line-height:1.3;margin:28px 0 8px}p{margin:0 0 16px;color:var(--mu)}
.b{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border-radius:999px;background:var(--ac);color:var(--on);text-decoration:none;font-weight:600}
footer{margin-top:32px;font-size:14px}footer a{color:var(--mu);display:inline-block;padding:10px 8px}
</style><main><a class="l" href="/">${SITE_NAME}</a>${body}<footer><a href="/privacy">${w.privacy}</a> · <a href="/terms">${w.terms}</a></footer></main></html>`
}

/** app.onError: a busy D1 is 503 + Retry-After (crawlers back off, the edge serves its kept copy), anything else 500.
 *  The page is bare on purpose (the layout may be what failed: barePage), but the legal pages stay one click away. */
export function pageError(err: unknown, c: Context): Response {
  const busy = isD1Busy(err)
  const msg = String((err as Error)?.message ?? err)
  console.error(busy ? 'busy' : 'error', c.req.path, busy ? msg.slice(0, 160) : ((err as Error)?.stack ?? msg))
  if (busy) noteBusy(/site guard/.test(msg) ? 'guard' : 'd1') // minutes counted for the health check (lib/busy.ts)
  if (busy) c.header('Retry-After', String(BUSY_RETRY_AFTER_S))
  if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/admin/')) return c.json({ error: busy ? 'busy' : 'internal' }, busy ? 503 : 500)
  c.header('Cache-Control', 'no-store')
  return c.html(barePage(bareLang(c), busy ? 'busy' : 'error'), busy ? 503 : 500)
}
