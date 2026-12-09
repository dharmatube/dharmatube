import { SITE_NAME } from './lib/brand'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import type { AppEnv } from './env'
import * as q from './lib/db'
import { ctKey, isVideoType, scanPlan, spokenScanPlan, typeFromContent, VIDEO_TYPES, type VideoType } from './lib/ctype'
import { CHANNEL_MAX_PAGE, foldSpoken, isSchool, LANG_RE, MAX_PAGE, previewText, SCHOOLS, SPOKEN_SAME, spokenName, thumb, thumbHi, thumbSet, THUMB_SIZES, type ThumbSizes, VIDEO_ID_RE, withoutLinkSentences } from './lib/format'
import { canonicalPath, channelParamOf, EDGE_KEY_V, edgeKey, noindexPage, pageBeyond, pageOf, schoolOf, searchModeOf, searchQueryOf, SERIES_MAX_PAGE, SPOKEN_RE, spokenOf, traditionOf, typeOf } from './lib/params'
import { etDay, uiGroup } from './lib/home-mix'
import { pickForReader } from './lib/home-pick'
import { type HomeNames, homeNames, NAME_CANDIDATES, NAME_SAMPLE, type NameRow, type NameSample, NAMES_EVERY_MS, topicOrder } from './lib/home-names'
import { hasTranscript, readerFirst, understands } from './lib/reader-first'
import { keyHash, swr, swrPut, type SwrCtx, type SwrOpts } from './lib/kv-swr'
import { barePage, edgeCache, PAGE_FRESH_S, PAGE_UPDATING_S, pageError, STALE_KEEP_S } from './lib/page-cache'
import { guardD1, siteUnitsPerMin } from './lib/guard'
import { httpsOnly } from './lib/https'
import { publicOrigin } from './lib/origin'
import { trailingSlash } from './lib/paths'
import { botOver, overRate, RATE_PERIOD_S, rateClasses, type RateClass } from './lib/rate'
import { canonicalUrl, channelLd, channelShareImage, entityLd, homeLd, videoLd, breadcrumbLd, videoShareImage } from './lib/seo'
import { robotsTxt } from './lib/robots'
import { toHant } from './lib/zh-hant'
import { BUILD_RE, FILE_RE, fileKey, indexXml, published as publishedSitemap, type Published, withOrigin } from './lib/sitemap'
import textGloss from './i18n/text-gloss.json'
import { langMiddleware } from './middleware/lang'
import { aiRouter } from './ai/router'
import { channelAsks, companionGate, floatGate, gateTag, homeAsks, nameAsks, traditionAsks, videoQuestions } from './ai/entry'
import { accountRouter } from './account/router'
import { passesRouter } from './passes/router'
import { passesGate } from './passes/gate'
import { learnRouter } from './learn/router'
import { accessRouter } from './access/router'
import { accessOn, isAgentPath } from './access/switch'
import { accountsOpen } from './account/session'
import { FOLLOW_KEY } from './account/sync'
import { subsStateRoute } from './ai/subs'
import { EMBED_DIMS, EMBED_MODEL } from './ai/embed-model'
import { restoreVietnamese } from './ai/glossary'
import { DEFAULT_SEARCH_VECTOR_DAILY_MAX, keywordWindowIds, searchVideosHybrid } from './ai/search'
import { queryVectorWithin } from './ai/qvec'
import type { Filters } from './ai/retrieve'
import { getIndex, vectorFloor, VectorizeIndex } from './ai/vector'
import { entityAbout, recentWalk, resolveQueryEntity, searchTopics } from './search/data'
import { arrangeResults, ASK_KEYS, askable, askKind, isClip, isConceptQuery, isDefaultMode, isQuestion, modeKey, namesOf, searchHead, semanticHits, titleNamesEntity } from './search/logic'
import { SearchPage } from './views/search'
import { aiEnv, numVar } from './ai/types'
import { htmlLang, LANGS, type Lang } from './i18n'
import { channelHref, glossOf, NAV_TRADITIONS, nameOf, originalName, VideoCardView } from './views/components'
import { ASSET_VERSION, type Brand, Layout, type LayoutProps } from './views/layout'
import {
  AboutPage,
  BrowsePage,
  ChannelPage,
  type CoEntity,
  EntityPage,
  type HomeShelf,
  HomePage,
  LanguagePage,
  LanguagesPage,
  LimitPage,
  LivePage,
  LocalPage,
  NotFoundPage,
  PrivacyPage,
  SeriesPage,
  type SpokenCount,
  type Subject,
  TeachersPage,
  TermsPage,
  TextsPage,
  TaxPage,
  TopicsPage,
  TraditionPageView,
  TypePage,
  type WatchOthers,
  type WatchSeries,
  WatchPage,
} from './views/pages'
import { claimKey } from './lib/claims'
import { beaconRoute, statsRoute } from './lib/stats-routes'
import { pageKindOf, statsOn } from './lib/behavior'
import { repoUrl } from './lib/repo'

const app = new Hono<AppEnv>()

// https only (http -> https 308, HSTS on every https answer; not in local development) and, once the site has a domain,
// that one host (SITE_ORIGIN, lib/origin.ts): lib/https.ts
app.use('*', httpsOnly)
// /about/ -> /about (301): one address per page (lib/paths.ts)
app.use('*', trailingSlash)
// X-Frame-Options, nosniff and the referrer rule on every answer (the JSON APIs too: security audit P2-2), also on
// copies the edge kept from before the CSP said frame-ancestors; a route that sets its own keeps it.
// Launch audit 12-04 (FashionTube's d1af349): browser features no page of ours uses are switched off (the YouTube player
// and Turnstile use none of them), and an answer that is not a page (JSON, card markup, the limit page, R2 docs) gets a
// CSP that lets nothing load or run; pages set their own in render(), which this never replaces.
const ALWAYS: [string, string][] = [
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), magnetometer=(), display-capture=(), payment=()'],
  // inline styles only: the busy, error and limit pages (lib/page-cache barePage) carry their own <style>, never a script
  ['Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"],
]
app.use('*', async (c, next) => {
  await next()
  const missing = ALWAYS.filter(([k]) => !c.res.headers.has(k))
  if (!missing.length) return
  try {
    for (const [k, v] of missing) c.res.headers.set(k, v)
  } catch {
    // a response whose headers cannot change: a copy that can
    c.res = new Response(c.res.body, c.res)
    for (const [k, v] of missing) c.res.headers.set(k, v)
  }
})

type C = Context<AppEnv>

const PAGE_SIZE = 24
const CHANNEL_PAGE_SIZE = 60
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: https://i.ytimg.com https://yt3.ggpht.com https://yt3.googleusercontent.com",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://challenges.cloudflare.com",
  "script-src 'self' https://www.youtube.com https://s.ytimg.com https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // no page of ours is shown inside another site's frame (a hidden frame elsewhere could drive the AI features)
  "frame-ancestors 'self'",
].join('; ')

app.use('*', langMiddleware)

// ------------------------------------------------------------------ edge HTML cache (src/lib/page-cache.ts)
// Every page is the same for everyone with the same language (later/history/ForYou are client-side), so SSR HTML
// is cached at the edge with the Workers Cache API, keyed by URL + resolved language + rail cookie: fresh 5 minutes,
// kept a day to stand in (X-Cache: STALE) when a page cannot be rendered (D1 busy).
// Never cached: /api/* and the AI routes (/ask), local-state pages, non-GET, non-200. ?lang=<code> is cached: it is the
// address of a language version (finding F1), and the key carries the resolved language, so it shares its copy with the
// bare address read in that language; its cookie is added outside the cache (middleware/lang.ts).
// No early q.meta() here: on a HIT this request would end with the read still pending (see meta() in db.ts).
const CACHEABLE = /^\/(?:$|s\/[a-z-]+$|browse$|live$|texts$|teachers$|topics$|languages$|about$|c\/[^/]+$|(?:text|topic|practice|teacher|tradition|language|series)\/[^/]+$|search$|v\/[A-Za-z0-9_-]{11}$)/
const VIDEO_PAGE = /^\/v\/[A-Za-z0-9_-]{11}$/
// One video's page changes only when its data is re-exported or its related list moves: fresh for 6 hours at the edge,
// so crawlers and repeat visits do not reach D1 each time (the long tail is ~1.6M pages), served while updating for a day.
const VIDEO_FRESH_S = 21600
/** The page-output version before this one ("15" -> "14"), or null when it is not a number. */
const previousVersion = (v: string) => (/^\d+$/.test(v) && Number(v) > 0 ? String(Number(v) - 1) : null)
/** Requests this Worker made to itself to render a page again behind a response: they skip the kept copy and the
 *  per-visitor limits. Marked here, not by a header, so nobody outside can ask for it. */
const refreshing = new WeakSet<Request>()
app.use(
  '*',
  edgeCache<AppEnv>({
    cacheable: (_c, url) => CACHEABLE.test(url.pathname),
    // only the parameters the page's route reads, normalized (lib/seo.ts canonicalUrl: the same rule as the canonical
    // address): ?fbclid=, ?utm_*, ?ref= or ?x=1 find the same copy as the plain address
    // (lib/params.ts edgeKey: built with the same functions the routes read their parameters with)
    // accounts open or not changes what every page shows (the account button and /account.js): a copy made under the
    // other switch is never served (lib/params edgeKey: the key is unchanged while accounts are closed)
    // the statistics' switch too (BEHAVIOR_LOG: a page made with the beacon is never served without it, nor the reverse).
    // REPO_URL is left out on purpose: its footer link appears as each kept copy is rendered again (5 minutes, video
    // pages 6 hours), instead of every page missing the cache at once on the day it is set
    key: (c, url) => edgeKey(url, { lang: c.get('lang'), rail: getCookie(c, 'rail') === 'mini' ? 'mini' : 'full', v: ASSET_VERSION, accounts: accountsOpen(c.env), ai: gateTag(c.env), stats: statsOn(c.env) }),
    // The key's version is the page output's (views/layout ASSET_VERSION, bumped only with a front-end change: a deploy
    // of queries or data keeps every stored page). After a bump, a page not yet rendered under the new version is
    // answered from its copy under the previous one (UPDATING) and rendered again behind, one render per page per data
    // centre (lib/page-cache), instead of every page of the site being a cold miss at once (finding B12).
    previousKey: (_c, k) => {
      const prev = previousVersion(ASSET_VERSION)
      if (!prev) return null
      const u = new URL(k)
      u.searchParams.set('__v', `${EDGE_KEY_V}.${prev}`)
      // the version before the AI entrances' switches had no __ai part: its copy stands in all the same (re-rendered behind)
      u.searchParams.delete('__ai')
      return u
    },
    freshness: (url) => (VIDEO_PAGE.test(url.pathname) ? { freshS: VIDEO_FRESH_S, updatingS: STALE_KEEP_S, cacheControl: `public, max-age=60, s-maxage=${VIDEO_FRESH_S}` } : { freshS: PAGE_FRESH_S, updatingS: PAGE_UPDATING_S }),
    refresh: async (c, req) => {
      refreshing.add(req)
      await app.fetch(req, c.env, c.executionCtx)
    },
    refreshing,
  }),
)

/** /mcp and /api/v1/* while AGENT_ACCESS is on: the access router (src/access/) applies its own limits and site guard.
 *  Off, they are ordinary addresses (404) and go through the limits below like any other. */
const agentRoute = (env: { AGENT_ACCESS?: string }, path: string) => accessOn(env) && isAgentPath(path)

// ------------------------------------------------------------------ per-visitor limits (lib/rate.ts)
// Only what the edge cache could not answer reaches this: a cached page never counts. The edge cache's own re-render
// behind a response (refreshing) is not a visitor's request and is not counted.
app.use('*', async (c, next) => {
  if (refreshing.has(c.req.raw)) return next()
  const url = new URL(c.req.url)
  // the agent access counts its own calls (access/limits.ts: hosted agents share a few addresses) while it is on
  if (agentRoute(c.env, url.pathname)) return next()
  const classes = rateClasses(c.req.method, url.pathname, url.searchParams)
  if (classes.length && (await botOver(c.env.RL, c.env, c.req.header('user-agent')))) return rateLimited(c, 'pages')
  const over = await overRate(c.env.RATE, c.env, c.req.header('cf-connecting-ip') ?? '', classes, c.req.header('user-agent'))
  return over ? rateLimited(c, over) : next()
})

// ------------------------------------------------------------------ site-wide D1 admission (lib/guard.ts)
// Every request the per-visitor limits count (and the edge cache's own re-renders) reads D1 through a guard: its first
// statement spends from one site-wide budget, and a refused request answers as a busy D1 does (503 + Retry-After, or
// the edge's kept copy). A page served from KV spends nothing.
app.use('*', async (c, next) => {
  const url = new URL(c.req.url)
  // the agent access guards each tool call by what it reads (access/router.tsx TOOL_CLASS) while it is on
  if (agentRoute(c.env, url.pathname)) return next()
  const cls = rateClasses(c.req.method, url.pathname, url.searchParams)[0]
  if (!cls) return next()
  const g = guardD1(c.env.DB, { rate: c.env.RATE, unitsPerMin: siteUnitsPerMin(c.env.SITE_D1_UNITS_PER_MIN), cls })
  c.env = { ...c.env, DB: g.db }
  c.set('admit', g.admit)
  return next()
})

/** A browser opening a page: a navigation (Sec-Fetch-Dest: document), or, without that header (older browsers,
 *  crawlers), a GET that accepts HTML. Not the API, not a script's fetch, not a form post. (FashionTube 83f9d8b.) */
function opensPage(c: C): boolean {
  if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || c.req.path.startsWith('/api/') || !c.get('t')) return false
  const dest = c.req.header('sec-fetch-dest')
  return dest ? dest === 'document' : /text\/html/i.test(c.req.header('accept') ?? '')
}

/** Over a per-visitor limit: 429 with Retry-After, never stored. A page opened in a browser gets the limit page in the
 *  site's layout and the visitor's language (views/pages.tsx LimitPage: what happened, "Try again", the way home),
 *  rendered without any D1 or KV read; /api/* a JSON line (not the AI limit's {error: "limit"}, so the browser does not
 *  remember it as one); anything else (a script's fetch) the short line. The edge cache serves its kept copy of the page
 *  instead, when it has one. (The busy page, 503, is lib/page-cache barePage: it must render when the layout fails.) */
function rateLimited(c: C, scope: RateClass): Response | Promise<Response> {
  c.header('Retry-After', String(RATE_PERIOD_S))
  c.header('Cache-Control', 'no-store')
  const t = c.get('t')
  if (c.req.path.startsWith('/api/') || c.req.method !== 'GET') return c.json({ error: 'rate_limited', scope, retry_after_s: RATE_PERIOD_S, message: t('ui.too_many') }, 429)
  if (opensPage(c)) {
    const url = new URL(c.req.url)
    return brand(c).then((b) =>
      layoutPage(c, { page: 'limit', title: t('wait.limit.title'), description: t('wait.limit.body'), canonical: false, noindex: true, children: <LimitPage t={t} again={url.pathname + url.search} /> }, 429, b, false),
    )
  }
  // the busy page's look (lib/page-cache barePage: inline styles, no D1 or KV read), in the visitor's language
  return c.html(barePage(c.get('lang'), 'limit', t('ui.too_many')), 429)
}

// ------------------------------------------------------------------ page data in KV (src/lib/kv-swr.ts)
// Data that is the same for every visitor, language and layout is read from the PAGE_DATA namespace and refreshed
// behind the response; the page still renders per request (language, rail). Keys carry no language: the data does not
// differ by language (the home page keeps what differs, its per-language shelves and translated titles, inside its one value).
// PAGE_DATA_KV: "off" reads D1 directly everywhere (kill switch; also how the KV path is checked byte for byte against
// the direct one), "all" also keeps small entities (a test aid: the rehearsal database has no large ones).
/** Bump to drop every stored copy at once (a re-export that removed videos; a change of a stored shape). */
const PAGE_DATA_V = 'pd3'
type KvMode = 'on' | 'off' | 'all'
const kvMode = (c: { env: { PAGE_DATA?: KVNamespace; PAGE_DATA_KV?: string } }): KvMode => {
  if (!c.env.PAGE_DATA) return 'off'
  const v = (c.env.PAGE_DATA_KV ?? '').trim().toLowerCase()
  return v === 'off' || v === '0' ? 'off' : v === 'all' ? 'all' : 'on'
}
/** One page's data: from KV (fresh, or stale while a refresh runs behind the response), else load() from D1. */
function pageData<T>(c: C, key: string, o: SwrOpts<T>, load: () => Promise<T>): Promise<T> {
  if (kvMode(c) === 'off') return load()
  return swr({ kv: c.env.PAGE_DATA!, waitUntil: (p) => c.executionCtx.waitUntil(p) }, `${PAGE_DATA_V}:${key}`, o, load)
}
/** Lists (tradition, school, content type, spoken language, series): the data changes only when the library is
 *  re-exported, so a stored copy is served as it is for an hour and kept two days. */
const LIST_KV = { freshS: 3600, keepS: 2 * 86400 }
/** A list narrowed by a filter robots.txt keeps crawlers out of (?type=, ?tradition= on a language): served as it is for
 *  a day, kept three. Crawlers that ignore robots.txt walk every filter and page of them; each is a bounded read of its
 *  own (lib/db scanCandSql), and once a day is often enough for a view nobody links to from outside. */
const FILTERED_KV = { freshS: 86400, keepS: 3 * 86400 }
/** Entities with more videos than this keep their page data in KV. An entity page reads a window of up to 5,000 of its
 *  videos three times over (spoken languages, co-entities, best per tradition); spread over the whole videos table,
 *  those reads are what made FashionTube's D1 refuse work (a large entity cold: 0.35-0.55 s of D1). Small ones read a
 *  few hundred rows and stay uncached. */
const ENTITY_KV_MIN = 100
/** Stored entity data is served as it is for a day (it changes only with an export or the daily ingest; was 6 hours
 *  until 12-08), kept three days; the largest share one refresh slot every 20 s. */
const ENTITY_KV = { freshS: 86400, keepS: 3 * 86400 }
const ENTITY_HEAVY_MIN = 1000
const ENTITY_REFRESH_EVERY_S = 20
const entityKv = (count: number) => ({
  ...ENTITY_KV,
  spacing: count > ENTITY_HEAVY_MIN ? { name: 'entity', everyS: ENTITY_REFRESH_EVERY_S } : undefined,
})
const bigEntity = (c: C, count: number) => count > ENTITY_KV_MIN || kvMode(c) === 'all'

/** public/brand/logo.svg (+ logo-dark.svg) present? Checked once per isolate: static assets are fixed per deploy.
 *  The answer is kept, not the promise: a pending promise must not outlive its request (see meta() in db.ts). */
let brandCheck: Brand | null = null
async function brand(c: C): Promise<Brand> {
  if (brandCheck) return brandCheck
  const has = (path: string) =>
    c.env.ASSETS.fetch(new URL(path, c.req.url))
      .then((r) => r.ok && (r.headers.get('content-type') ?? '').includes('svg'))
      .catch(() => false)
  const [logo, logoDark] = await Promise.all([has('/brand/logo.svg'), has('/brand/logo-dark.svg')])
  return (brandCheck = { logo, logoDark })
}

async function render(c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status: 200 | 404 | 500 = 200) {
  const [m, b] = await Promise.all([q.meta(c.env.DB), brand(c)])
  return layoutPage(c, props, status, b, m.fixture === '1')
}

/** A page in the site's layout from what the request already has: `render` without its meta read (the limit page). */
async function layoutPage(c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status: 200 | 404 | 429 | 500, b: Brand, fixture: boolean) {
  const railCollapsed = getCookie(c, 'rail') === 'mini'
  const url = new URL(c.req.url)
  // here: the language links keep the page's own parameters (not ?lang=, which they set); origin: absolute URLs for the
  // canonical address and link previews
  url.searchParams.delete('lang')
  // a page the edge keeps is shared by every URL with its key: it must not echo parameters the key leaves out
  const here = CACHEABLE.test(url.pathname) ? canonicalPath(url.pathname + url.search) : url.pathname + url.search
  // search results, answers, the visitor's own pages and filtered views say noindex (lib/params noindexPage, finding F7)
  const noindex = props.noindex ?? noindexPage(url.pathname, url.searchParams)
  // the usage statistics' beacon and the kind of page it counts (lib/behavior.ts), while BEHAVIOR_LOG is on
  const stats = statsOn(c.env) ? pageKindOf(props.page, url.pathname) : undefined
  const el = <Layout lang={c.get('lang')} dir={c.get('dir')} t={c.get('t')} askFloat={floatGate(c.env)} fixture={fixture} brand={b} railCollapsed={railCollapsed} here={here} origin={publicOrigin(c.env, url)} accounts={accountsOpen(c.env)} agents={accessOn(c.env)} repo={repoUrl(c.env)} stats={stats} {...props} noindex={noindex} />
  c.header('Content-Security-Policy', CSP)
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  // a page another site opened (window.open, a link with an opener) gets a window of its own: the opener cannot reach it.
  // No page of ours needs to talk to a window it opened (links to other sites are plain navigations or new tabs).
  c.header('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
  return c.html('<!doctype html>' + (await el.toString()), status)
}

const v = (c: C) => ({ lang: c.get('lang'), t: c.get('t') })
/** What the companion's questions are made from (ai/entry.ts): the talk's format, whether it has a transcript, its
 *  teachers, texts, subjects and practices with their names in the reader's language. The watch page and /api/ask-video
 *  (which checks a ready question before keeping its answer) build the same facts. */
export const videoFacts = (video: q.VideoFull, entities: q.Entity[], lang: Lang) => ({
  video_id: video.video_id,
  content_type: video.content_type,
  transcript: hasTranscript(video),
  entities: entities.map((e) => ({ type: e.type, name: nameOf(e, lang).text })),
})
/** A page's main picture for the head's preload: the file its <img> will take (the srcset and sizes of a Thumb). */
const posterPreload = (id: string, sizes: ThumbSizes = 'poster') => {
  const srcset = thumbSet(id)
  return srcset ? { href: thumbHi(id), srcset, sizes: THUMB_SIZES[sizes] } : thumbHi(id)
}
/** v() plus the stored title and summary translations for these cards. zh and en live on the video itself.
 *  The translations are the one D1 read of a page whose data came from KV (finding B7): when D1 cannot answer, the page
 *  is drawn without them (each card shows its English or original title, as for a title not translated yet, and
 *  public/titles.js fills them in later) rather than turning a stored page into the "busy" page. */
async function vCards(c: C, ...lists: q.VideoCard[][]) {
  const lang = c.get('lang')
  const base = v(c)
  if (lang === 'zh' || lang === 'en') return base
  const i18n = await q.videoI18n(c.env.DB, lists.flat().map((x) => x.video_id), lang).catch((err) => {
    console.error('i18n titles', String(err).slice(0, 160))
    return new Map<string, q.VideoI18n>()
  })
  return { ...base, i18n }
}
/** Channels and videos per school, content and tradition (db taxonomyStats: per isolate for 10 minutes, else one D1
 *  read). When D1 cannot answer, the copy inside the stored home data (the cron's, at most minutes old) stands in, so
 *  a list or search page whose own data is in KV still renders. */
async function taxStats(c: C): Promise<q.TaxStats> {
  try {
    return await q.taxonomyStats(c.env.DB)
  } catch (err) {
    if (kvMode(c) === 'off') throw err
    const box = (await c.env.PAGE_DATA!.get(`${PAGE_DATA_V}:${HOME_KEY}`, 'json').catch(() => null)) as { v?: Pick<HomeData, 'stats'> } | null
    if (box?.v?.stats) return box.v.stats
    throw err
  }
}
const notFound = (c: C) => render(c, { page: 'notfound', title: c.get('t')('notfound.title'), canonical: false, children: <NotFoundPage {...v(c)} /> }, 404)

// ------------------------------------------------------------------ queries only these pages need (db.ts stays the shared list)

const ENTITY_COLS = `e.type, e.slug, e.name, e.names, e.gloss_zh, e.gloss_en, e.note, e.tradition, e.school, e.years, e.count, e.n_traditions`

/** Spoken languages of one entity's videos, most first, over the same 5000-video window as entityByTradition, and which
 *  content types that window holds (for the type row: no empty choices on a small subject). One read grouped by both:
 *  the same rows as the spoken counts alone; the type counts are not shown. */
async function spokenAndTypes(db: D1Database, type: string, slug: string): Promise<{ spoken: SpokenCount[]; types: string[] }> {
  const rows =
    (
      await db
        .prepare(`SELECT orig_lang AS lang, content_type AS ct, COUNT(*) AS n FROM (
        SELECT v.orig_lang, v.content_type FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
        WHERE ve.type = ?1 AND ve.slug = ?2 AND ${q.feedSql('v.')} AND v.orig_lang IS NOT NULL
        ORDER BY ve.rank_score DESC LIMIT 5000) GROUP BY orig_lang, content_type LIMIT 1000`)
        .bind(type, slug)
        .all<{ lang: string; ct: string | null; n: number }>()
    ).results ?? []
  const byLang = new Map<string, number>()
  const types = new Set<string>()
  for (const r of rows) {
    byLang.set(r.lang, (byLang.get(r.lang) ?? 0) + r.n)
    if (r.ct) types.add(r.ct)
  }
  const spoken = foldSpoken([...byLang].map(([lang, n]) => ({ lang, n })).sort((a, b) => b.n - a.n || (a.lang < b.lang ? -1 : 1))).slice(0, 40)
  return { spoken, types: VIDEO_TYPES.filter((x) => types.has(x)) }
}

/** What else this entity's videos are about: a text's teachers and topics, a teacher's texts and topics. */
const coEntities = async (db: D1Database, type: string, slug: string): Promise<CoEntity[]> =>
  (
    await db
      .prepare(`WITH m AS (SELECT video_id FROM video_entities WHERE type = ?1 AND slug = ?2 LIMIT 3000)
        SELECT ${ENTITY_COLS}, COUNT(*) AS shared FROM m JOIN video_entities o ON o.video_id = m.video_id
        JOIN entities e ON e.type = o.type AND e.slug = o.slug
        WHERE NOT (o.type = ?1 AND o.slug = ?2) GROUP BY o.type, o.slug ORDER BY shared DESC LIMIT 60`)
      .bind(type, slug)
      .all<CoEntity>()
  ).results ?? []

/** Tradition counts for several entities in one read: the home shelf and the /texts shelf. */
async function withTraditionRows(db: D1Database, entities: q.Entity[]): Promise<Subject[]> {
  if (!entities.length) return []
  // (type, slug) pairs: primary-key searches, a few rows each (slug alone has no index of its own here: it read all
  // 95,058 rows, 80% of every row D1 read on live, every five minutes from the cron; finding B8)
  const rows = (
    await db
      .prepare(`SELECT type, slug, tradition, count FROM entity_traditions WHERE (type, slug) IN (VALUES ${entities.map((_, i) => `(?${2 * i + 1}, ?${2 * i + 2})`).join(', ')}) LIMIT 400`)
      .bind(...entities.flatMap((e) => [e.type, e.slug]))
      .all<{ type: string; slug: string; tradition: string; count: number }>()
  ).results ?? []
  const order = (x: string) => {
    const i = (q.TRADITIONS as readonly string[]).indexOf(x)
    return i < 0 ? 99 : i
  }
  return entities.map((e) => ({
    e,
    rows: rows.filter((r) => r.type === e.type && r.slug === e.slug).sort((a, b) => order(a.tradition) - order(b.tradition)),
  }))
}

// The watch page's "how other traditions teach this": one entity's best two videos in each other tradition. The same
// for every video of that entity, and it changes only with an export, so it is kept in KV per entity and export for a
// month (all traditions, read deep: lib/db traditionPicks with OTHERS_DEEP_CAP). Until that copy exists, a page shows the
// bounded read (traditionPicks: at most PICK_WALK_CAP rows per tradition, a few hundred in all) and the deep read runs
// behind the response, one at a time site-wide (OTHERS_FILL_EVERY_S). It used to be a 5,000-video window per new entity
// (250 ms and 43.6k rows read on live, 11-26: the main reason watch pages overloaded D1). An entity small enough to read
// whole (lib/db PICK_FULL) is read directly: exact, at most a few hundred rows.
const OTHERS_KV = { freshS: 30 * 86400, keepS: 30 * 86400 }
const OTHERS_FILL_EVERY_S = 10
const OTHERS_DEEP_CAP = 5000
async function otherTraditions(c: C, e: q.Entity, own: string): Promise<q.TraditionGroup[]> {
  const db = c.env.DB
  const pick = (o: { except?: string; cap?: number }) => q.traditionPicks(db, e.type, e.slug, { per: 2, perChannel: 1, ...o })
  if (e.count <= q.PICK_FULL || kvMode(c) === 'off') return pick({ except: own })
  const key = `others:${e.type}:${e.slug}:${(await q.meta(db)).exported_at ?? ''}`
  return pageData(c, key, { ...OTHERS_KV, spacing: { name: 'others-fill', everyS: OTHERS_FILL_EVERY_S }, standIn: () => pick({ except: own }) }, () => pick({ cap: OTHERS_DEEP_CAP }))
}

// The watch page's related videos (lib/db related): each large entity's candidate list (its best 201 unrestricted videos,
// the same for every video of it) is kept a day, so a watch page reads its few small entities and its channel only. On
// live that read ran 248k times a day, about three per watch page (12-08). One write per list a day: a list is written
// when a page found none (as lib/kv-swr does on a miss), and not refreshed behind (a day-old list is read again).
const RELATED_KV_S = 86400
function relatedLists(c: C): q.RelatedLists | undefined {
  if (kvMode(c) === 'off') return undefined
  const kv = c.env.PAGE_DATA!
  const key = (type: string, slug: string) => `${PAGE_DATA_V}:rel:${type}:${slug}`
  return {
    get: async (type, slug) => ((await kv.get(key(type, slug), 'json').catch(() => null)) as { v?: q.RelatedRow[] } | null)?.v ?? null,
    put: (type, slug, rows) => c.executionCtx.waitUntil(swrPut(kv, key(type, slug), rows, RELATED_KV_S)),
  }
}

// ------------------------------------------------------------------ meta descriptions (finding F6: one generic sentence on most pages)

/** "Theravada, Mahayana and Vajrayana": up to three traditions as a list in the UI language ("across traditions" alone
 *  when there is none). */
function traditionList(c: C, ts: (string | null | undefined)[]): string {
  const t = c.get('t')
  const names = [...new Set(ts.filter((x): x is string => !!x && x !== 'pan'))].slice(0, 3).map((x) => t(`tradition.${x}`))
  if (!names.length) return t('tradition.pan')
  try {
    return new Intl.ListFormat(htmlLang(c.get('lang')), { type: 'conjunction' }).format(names)
  } catch {
    return names.join(', ')
  }
}
const num = (c: C, n: number | null | undefined) => (n ?? 0).toLocaleString(htmlLang(c.get('lang')))
/** A school's name, else its tradition's: what a channel belongs to. */
const channelSchool = (c: C, ch: { school: string | null; tradition: string | null }) => (isSchool(ch.school) ? c.get('t')(`school.${ch.school}`) : traditionList(c, [ch.tradition]))

/** Plain line about an entity. Terms carry their gloss; the glossary has none for texts yet, so those come from text-gloss.json. */
function entityGloss(e: q.Entity, lang: Lang) {
  const own = glossOf(e, lang)
  if (own) return own
  const g = (textGloss as Record<string, { zh?: string; zh_Hant?: string; en?: string }>)[e.slug]
  if (!g || e.type !== 'text') return null
  if (lang === 'zh' && g.zh) return { text: g.zh, lang: 'zh' }
  if (lang === 'zh-Hant' && (g.zh_Hant || g.zh)) return { text: (g.zh_Hant ?? g.zh)!, lang: g.zh_Hant ? 'zh-Hant' : 'zh' }
  return g.en ? { text: g.en, lang: 'en' } : g.zh ? { text: g.zh, lang: 'zh' } : null
}

// Query parameters: read with lib/params.ts, the same functions the canonical address and the edge-cache key use.
const spokenParam = (c: C) => spokenOf(c.req.query('spoken'))
const traditionParam = (c: C) => traditionOf(c.req.query('tradition'))
/** ?type=: one of the 13 per-video content types (lib/ctype); anything else is no filter. */
const typeParam = (c: C): VideoType | undefined => typeOf(c.req.query('type'))
const pageParam = (c: C, max = MAX_PAGE) => pageOf(c.req.query('page'), max)
/** ?page= past the list's last page (finding F5): the route answers 404 at once, before any read. */
const beyond = (c: C, max = MAX_PAGE) => pageBeyond(c.req.query('page'), max)
/** A page after the first with nothing on it (a list shorter than the page asked for) is not a page either. */
const emptyPage = (page: number, ...lists: unknown[][]) => page > 1 && lists.every((l) => !l.length)
/** This page's path and the parameters it reads (lib/params canonicalPath), what the filter rows build their links
 *  from (lib/ctype withParam): the stored copy is shared by every URL with the same key, so nothing else may show. */
const currentUrl = (c: C) => {
  const u = new URL(c.req.url)
  return canonicalPath(u.pathname + u.search)
}

// ------------------------------------------------------------------ videos per content type (the cron's, lib/db countTypes)
// Counted by the cron once per export into PAGE_DATA (refreshTypeCounts) and only read here: shown on the content-type
// line, and the sizes lib/ctype scanPlan compares. A request never counts; without the stored copy (before the first cron
// run, PAGE_DATA_KV off) there are no counts and every filtered list reads its own side, which is never the costly one.
const TYPE_COUNTS_KEEP_S = 14 * 86400
const typeCountsKey = (exportedAt: string | undefined) => `${PAGE_DATA_V}:type-counts:${exportedAt ?? ''}`
type TypeCounts = Record<string, number>
/** The finished value only, per isolate (see meta() in db.ts): 10 minutes, a missing one 1 minute. */
let typeCountsCache: { at: number; key: string; value: TypeCounts | null } | null = null
async function typeCounts(c: { env: { DB: D1Database; PAGE_DATA?: KVNamespace; PAGE_DATA_KV?: string } }): Promise<TypeCounts | null> {
  if (kvMode(c) === 'off') return null
  const key = typeCountsKey((await q.meta(c.env.DB)).exported_at)
  const hit = typeCountsCache
  if (hit && hit.key === key && Date.now() - hit.at < (hit.value ? 600_000 : 60_000)) return hit.value
  const box = (await c.env.PAGE_DATA!.get(key, 'json').catch(() => null)) as { v?: TypeCounts } | null
  const value = box?.v && typeof box.v === 'object' ? box.v : null
  typeCountsCache = { at: Date.now(), key, value }
  return value
}
/** The cron's part: count once per export (the key carries exported_at), thirteen index-only reads one after another. */
export async function refreshTypeCounts(env: { DB: D1Database; PAGE_DATA?: KVNamespace; PAGE_DATA_KV?: string }): Promise<void> {
  if (kvMode({ env }) === 'off') return
  const key = typeCountsKey((await q.meta(env.DB)).exported_at)
  if (await env.PAGE_DATA!.get(key)) return
  await swrPut(env.PAGE_DATA!, key, await q.countTypes(env.DB), TYPE_COUNTS_KEEP_S)
}
/** Which index drives a type-filtered list (lib/ctype scanPlan), from the page's own size and the type's stored count. */
const planFor = (counts: TypeCounts | null, type: string, own: number | null | undefined) => scanPlan({ own, type: counts?.[type] })

// ------------------------------------------------------------------ pages

/** Cards per home shelf: 6 on desktop (2 rows of 3); CSS shows the first 4 on phones. */
const SHELF_SIZE = 6
/** Pick up to n cards not already used by an earlier shelf. */
function takeUnseen(list: q.VideoCard[], seen: Set<string>, n: number) {
  const out: q.VideoCard[] = []
  for (const x of list) {
    if (out.length >= n) break
    if (seen.has(x.video_id)) continue
    seen.add(x.video_id)
    out.push(x)
  }
  return out
}

// The home page's data is the same for every visitor of one UI language, and its shelf queries read tens of thousands
// of rows. The cron computes it every 5 minutes into KV (refreshHome, called from ai/worker.ts); requests read it from
// there and compute it themselves only when nothing is stored or the cron has been silent for 10 minutes. One stored
// value serves all eight languages: the essentials and series per language group, the other shelves as candidates that
// homeView() trims per language (pure, no D1), and the translated titles of each language's cards (video_i18n, the six
// languages that are not on the video itself). A visitor's request reads no D1 at all for this page.
// The shelves that rotate daily (essentials, the tradition sections, series: db.ts homeDaily) are heavier still; they
// are stored per New York day under their own key and computed by the first refresh of the day.
const HOME_KEY = 'home'
const HOME_KV = { freshS: 600, keepS: 86400 }
const HOME_DAILY_KEEP_S = 2 * 86400
const I18N_LANGS = LANGS.map((l) => l.code).filter((l) => l !== 'zh' && l !== 'en')
const LATEST_N = 12
const HOME_SERIES_N = 10
/** Candidates kept per section and for latest: a language's essentials may take a few of them, and each reader's shelf
 *  takes the talks they can follow first (homeView). */
const SECTION_KEEP = SHELF_SIZE * 2
const LATEST_KEEP = LATEST_N * 3
type HomeData = {
  day: string
  /** per language group (home-mix uiGroup) */
  essentials: Record<string, q.VideoCard[]>
  live: q.VideoCard[]
  /** candidates; homeView() takes SHELF_SIZE of each that the language's essentials did not */
  shelves: HomeShelf[]
  /** candidates, as for shelves */
  latest: q.VideoCard[]
  /** per language group */
  series: Record<string, q.Series[]>
  /** The pills of teachers and subjects: what the page shows when `names` is missing (a value stored before it). */
  teachers: q.Entity[]
  topics: q.Entity[]
  /** The name shelves (lib/home-names.ts): picture tiles of texts, teachers and subjects. Missing in values stored
   *  before 2026-12-04. */
  names?: HomeNames
  stats: q.TaxStats
  /** videos per content type (the stored counts; absent in a copy stored before they existed) */
  types?: TypeCounts | null
  /** video_i18n rows of the cards each UI language other than zh and en shows (what vCards() would read) */
  i18n: Record<string, q.VideoI18n[]>
}
type HomeView = { essentials: q.VideoCard[]; live: q.VideoCard[]; shelves: HomeShelf[]; latest: q.VideoCard[]; series: q.Series[] }

/** What one UI language shows, in page order, each shelf without the cards an earlier one already has. Each shelf takes
 *  first the talks the reader can follow (lib/home-pick.ts: spoken in their language or English), the others only fill;
 *  Live takes followable streams only. The essentials have their own per-language mix (home-mix.ts). */
function homeView(d: Pick<HomeData, 'essentials' | 'live' | 'shelves' | 'latest' | 'series'>, lang: Lang): HomeView {
  const g = uiGroup(lang)
  const seen = new Set<string>()
  const fresh = (list: q.VideoCard[]) => list.filter((x) => !seen.has(x.video_id))
  const essentials = takeUnseen(d.essentials[g] ?? [], seen, SHELF_SIZE)
  const live = takeUnseen(pickForReader(fresh(d.live), lang, SHELF_SIZE, false), seen, SHELF_SIZE)
  const shelves = d.shelves.map((s) => ({ ...s, videos: takeUnseen(pickForReader(fresh(s.videos), lang, SHELF_SIZE, true), seen, SHELF_SIZE) }))
  const latest = takeUnseen(pickForReader(fresh(d.latest), lang, LATEST_N, true), seen, LATEST_N)
  return { essentials, live, shelves, latest, series: d.series[g] ?? [] }
}

/** The daily part, from KV when this day's copy (of this export) is there, else computed and stored. */
async function homeDailyCached(db: D1Database, kv: KVNamespace | undefined, day: string): Promise<q.HomeDaily> {
  const load = () => q.homeDaily(db, day, { shelf: SHELF_SIZE, sectionCands: SHELF_SIZE * 2, series: HOME_SERIES_N })
  if (!kv) return load()
  // a re-export (videos removed) starts a new copy instead of serving the old picks until midnight
  const key = `${PAGE_DATA_V}:home-daily:${day}:${(await q.meta(db)).exported_at ?? ''}`
  const box = (await kv.get(key, 'json').catch(() => null)) as { v?: q.HomeDaily } | null
  if (box?.v?.day === day) return box.v
  const v = await load()
  await swrPut(kv, key, v, HOME_DAILY_KEEP_S)
  return v
}

/** The home page's name shelves (lib/home-names.ts): two D1 round trips. The candidates (one indexed read per type, in
 *  count order: 80 rows), then one sample per name in one batch (db.nameSampleStmt: 80 x <= 240 rows, at most about
 *  19,000; 1.7 s for the whole home value on the local copy), every NAMES_EVERY_MS (loadHome keeps the stored names in
 *  between). */
async function loadNames(db: D1Database): Promise<HomeNames> {
  const types = Object.keys(NAME_CANDIDATES) as (keyof typeof NAME_CANDIDATES)[]
  const lists = (await db.batch<NameRow>(types.map((t) => q.topEntitiesStmt(db, t, NAME_CANDIDATES[t])))).map((r) => r.results ?? [])
  const by = Object.fromEntries(types.map((t, i) => [t, lists[i]])) as Record<keyof typeof NAME_CANDIDATES, NameRow[]>
  const shelves = { texts: by.text, teachers: by.teacher, topics: topicOrder(by.topic, by.practice) }
  const all = [...shelves.texts, ...shelves.teachers, ...shelves.topics]
  const res = await db.batch<NameSample>(all.map((e) => q.nameSampleStmt(db, e.type, e.slug, NAME_SAMPLE)))
  const samples = new Map(all.map((e, i) => [`${e.type}:${e.slug}`, res[i]?.results ?? []]))
  return homeNames(shelves, samples)
}
/** The names of the value stored now (one KV read): recomputed every NAMES_EVERY_MS, not on every refresh. */
const storedNames = async (kv: KVNamespace) => ((await kv.get(`${PAGE_DATA_V}:${HOME_KEY}`, 'json').catch(() => null)) as { v?: Partial<HomeData> } | null)?.v?.names

async function loadHome(db: D1Database, kv?: KVNamespace): Promise<HomeData> {
  const now = Date.now()
  const day = etDay(now)
  // the name shelves: those stored before while younger than NAMES_EVERY_MS, and when computing them fails (the rest of
  // the page is still stored)
  const prevNames = kv ? await storedNames(kv) : undefined
  const keepNames = prevNames && typeof prevNames.at === 'number' && now - prevNames.at < NAMES_EVERY_MS
  // one D1 round trip for the shelves that change by the minute: live, upcoming, latest
  const stmts = [
    q.liveNowStmt(db, SHELF_SIZE * 2, now, 24 * 3_600_000), // home: only streams that started within 24 h
    q.upcomingStmt(db, SHELF_SIZE * 2, now),
    q.latestFeaturedDiverseStmt(db, 36, 1),
  ]
  const [rows, daily, stats, teachers, topics, names] = await Promise.all([
    q.batchCards(db, stmts),
    homeDailyCached(db, kv, day),
    q.taxonomyStats(db),
    q.topEntities(db, 'teacher', 24),
    q.topEntitiesOfTypes(db, ['topic', 'practice'], 32), // a term can be both (禅修, 念佛): one chip per name at render, 24 shown
    keepNames ? prevNames : loadNames(db).catch((err) => (console.error('home names', String(err).slice(0, 160)), prevNames)),
  ])
  const [liveRows, upcoming, latestRows] = rows
  // the part every language shares, in page order (the essentials, which differ, come first in homeView)
  const seen = new Set<string>()
  const live = takeUnseen([...liveRows, ...upcoming], seen, SHELF_SIZE * 2)
  const shelves: HomeShelf[] = q.HOME_SECTIONS.map((s, i) => ({ key: s.key, href: s.href, videos: takeUnseen(daily.sections[i] ?? [], seen, SECTION_KEEP) }))
  const latest = takeUnseen(latestRows, seen, LATEST_KEEP)
  const base = { essentials: daily.essentials, live, shelves, latest, series: daily.series }
  const shownIds = (l: Lang) => {
    const x = homeView(base, l)
    return [x.essentials, x.live, x.latest, ...x.shelves.map((s) => s.videos)].flat().map((c) => c.video_id)
  }
  const [types, ...maps] = await Promise.all([
    kv ? typeCounts({ env: { DB: db, PAGE_DATA: kv } }) : Promise.resolve(null),
    ...I18N_LANGS.map((l) => q.videoI18n(db, shownIds(l), l)),
  ])
  const i18n = Object.fromEntries(I18N_LANGS.map((l, i) => [l, [...(maps[i] as Map<string, q.VideoI18n>).values()]]))
  return { day, ...base, teachers, topics, ...(names ? { names } : {}), stats, types: types as TypeCounts | null, i18n }
}
/** The cron's part: compute the home page's data and store it, so that no visitor's request has to. */
export async function refreshHome(env: { DB: D1Database; PAGE_DATA?: KVNamespace; PAGE_DATA_KV?: string }): Promise<void> {
  if (kvMode({ env }) === 'off') return
  await swrPut(env.PAGE_DATA!, `${PAGE_DATA_V}:${HOME_KEY}`, await loadHome(env.DB, env.PAGE_DATA), HOME_KV.keepS)
}

app.get('/', async (c) => {
  // the cron stores this every 5 minutes; a request computes it only when nothing is stored or the cron has been silent,
  // and then at most once a minute site-wide (while D1 refuses work the cron fails, and every edge miss would run loadHome)
  const d = await pageData(c, HOME_KEY, { ...HOME_KV, spacing: { name: 'home', everyS: 60 } }, () => loadHome(c.env.DB, kvMode(c) === 'off' ? undefined : c.env.PAGE_DATA))
  const lang = c.get('lang')
  const h = homeView(d, lang)
  // what vCards() gives, from the stored rows: zh and en read the video itself
  const vv = lang === 'zh' || lang === 'en' ? v(c) : { ...v(c), i18n: new Map((d.i18n[lang] ?? []).map((r) => [r.video_id, r] as const)) }
  const origin = publicOrigin(c.env, c.req.url)
  return render(c, {
    page: 'home',
    docTitle: c.get('t')('site.home_title'),
    scripts: ['/continue.js', '/learn-state.js'],
    jsonLd: homeLd(origin, c.get('t')(claimKey('site.description')), c.env.CONTACT_EMAIL || undefined),
    // the Ask button's questions (ai/entry.ts): where to start, meditation, one of the texts the home page shows
    ask: { kind: 'home', qs: homeAsks(c.get('t'), (d.names?.texts ?? []).map((e) => nameOf(e, lang).text)) },
    children: (
      <HomePage {...vv} essentials={h.essentials} live={h.live} shelves={h.shelves} latest={h.latest} series={h.series} teachers={d.teachers} topics={uniqueByName(d.topics, lang, 24)} names={d.names} stats={d.stats} types={d.types} nChannels={d.stats.channels} />
    ),
  })
})

app.get('/browse', async (c) => {
  const [stats, types] = await Promise.all([taxStats(c), typeCounts(c)])
  return render(c, { page: 'browse', title: c.get('t')('browse.title'), description: c.get('t')('browse.lede'), children: <BrowsePage {...v(c)} stats={stats} types={types} accounts={accountsOpen(c.env)} /> })
})

// iOS (and some crawlers) ask the site's root for /apple-touch-icon.png and its -precomposed twin by convention, whatever
// the page's own <link rel="apple-touch-icon"> says: the brand's icon (public/brand/apple-touch-icon.png), not a 404
// (FashionTube 5d9aefc)
for (const path of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
  app.get(path, async (c) => {
    const r = await c.env.ASSETS.fetch(new URL('/brand/apple-touch-icon.png', c.req.url))
    if (!r.ok) return notFound(c)
    return new Response(r.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' } })
  })
}

app.get('/live', async (c) => {
  const now = Date.now()
  const db = c.env.DB
  const [live, upcoming, archive] = await q.batchCards(db, [q.liveNowStmt(db, 24, now), q.upcomingStmt(db, 24, now), q.streamArchiveStmt(db, 30, 48, now)])
  const vv = await vCards(c, live, upcoming, archive)
  return render(c, { page: 'live', title: c.get('t')('live.title'), description: c.get('t')('live.lede'), children: <LivePage {...vv} live={live} upcoming={upcoming} archive={archive} /> })
})

// The A–Z tiers are gone (docs/STANDARD.md): old links land on /browse.
app.get('/t', (c) => c.redirect('/browse', 301))
app.get('/t/*', (c) => c.redirect('/browse', 301))

/** /s/<school>: best videos (or ?view=channels), like a tradition page but narrower; ?type= filters the videos. */
async function schoolPage(c: C, slug: string) {
  if (beyond(c)) return notFound(c)
  const view = c.req.query('view') === 'channels' ? 'channels' : 'videos'
  const type = view === 'videos' ? typeParam(c) : undefined
  const page = pageParam(c)
  const limit = view === 'channels' ? CHANNEL_PAGE_SIZE : PAGE_SIZE
  const db = c.env.DB
  const [stats, counts] = await Promise.all([taxStats(c), type ? typeCounts(c) : Promise.resolve(null)])
  // the school's own size is its channels' exported videos (channels.site_videos): the same number its chip shows
  const scan = type ? planFor(counts, type, stats.school[slug]?.videos) : undefined
  const { videos, channels } = await pageData(c, ctKey(`tax:school:${slug}:${view}:${page}`, type), type ? FILTERED_KV : LIST_KV, async () => {
    const [videos, channels] = await Promise.all([
      view === 'videos' ? q.ranked(db, { school: slug, contentType: type, scan, limit, offset: (page - 1) * limit, perChannel: 3 }) : Promise.resolve([] as q.VideoCard[]),
      view === 'channels' ? q.channelsOf(db, 'school', slug, limit, (page - 1) * limit) : Promise.resolve([] as q.Channel[]),
    ])
    return { videos, channels }
  })
  if (emptyPage(page, videos, channels)) return notFound(c)
  const t = c.get('t')
  const vv = await vCards(c, videos)
  return render(c, {
    page: 'school',
    nav: `tradition:${SCHOOLS[slug]}`,
    title: t(`school.${slug}`),
    description: t('desc.school', { n: num(c, stats.school[slug]?.videos), name: t(`school.${slug}`), tradition: t(`tradition.${SCHOOLS[slug]}`) }),
    children: <TaxPage {...vv} slug={slug} view={view} videos={videos} channels={channels} stats={stats} page={page} limit={limit} type={type} current={currentUrl(c)} />,
  })
}

app.get('/s/:school', (c) => {
  const school = c.req.param('school')
  return isSchool(school) ? schoolPage(c, school) : notFound(c)
})

/** /c/<type>: one per-video content type across every tradition, best first (rank_score, idx_videos_type_rank). */
async function typePage(c: C, slug: VideoType) {
  if (beyond(c)) return notFound(c)
  const page = pageParam(c)
  const db = c.env.DB
  const [videos, counts] = await Promise.all([
    pageData(c, `type:${slug}:${page}`, LIST_KV, () => q.ranked(db, { contentType: slug, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, perChannel: 3 })),
    typeCounts(c),
  ])
  if (emptyPage(page, videos)) return notFound(c)
  const vv = await vCards(c, videos)
  return render(c, {
    page: 'content',
    nav: 'browse',
    title: c.get('t')(`ctp.${slug}`),
    description: counts?.[slug] ? c.get('t')('desc.type', { name: c.get('t')(`ctp.${slug}`), n: num(c, counts[slug]) }) : undefined,
    children: <TypePage {...vv} slug={slug} videos={videos} counts={counts} page={page} limit={PAGE_SIZE} />,
  })
}

app.get('/c/:handle', async (c) => {
  const h = c.req.param('handle')
  // channel links are always /c/@handle or /c/UC…, so a bare word is the content-type line
  if (isVideoType(h)) return c.req.query('view') ? c.redirect(`/c/${h}`, 301) : typePage(c, h)
  // the old channel-level content pages (11 slugs) open the per-video type closest to them (lib/ctype CONTENT_TO_TYPE)
  const moved = typeFromContent(h)
  if (moved) return c.redirect(`/c/${moved}`, 301)
  const ch = CHANNEL_ID_RE.test(h) ? await q.channelById(c.env.DB, h) : await q.channelByHandle(c.env.DB, h)
  if (!ch) return notFound(c)
  if (beyond(c, CHANNEL_MAX_PAGE)) return notFound(c)
  const page = pageParam(c, CHANNEL_MAX_PAGE)
  const type = typeParam(c)
  // newest first: the channel's own range (at most 17,208 videos, under the cap) or a smaller type's range, sorted
  const filter = type ? { contentType: type, scan: planFor(await typeCounts(c), type, ch.site_videos) } : undefined
  const [videos, series] = await Promise.all([
    q.channelVideos(c.env.DB, ch.channel_id, PAGE_SIZE, (page - 1) * PAGE_SIZE, filter),
    page === 1 && !type ? q.channelSeries(c.env.DB, ch.channel_id, 12) : Promise.resolve([]),
  ])
  if (emptyPage(page, videos)) return notFound(c)
  const vv = await vCards(c, videos)
  const name = ch.name ?? ch.handle ?? ''
  const description = c.get('t')('desc.channel', { n: num(c, ch.site_videos), name, school: channelSchool(c, ch) })
  // the link preview and the structured data from the channel row the page has: its picture, its YouTube address
  const u = new URL(c.req.url)
  const origin = publicOrigin(c.env, u)
  const image = channelShareImage(ch.api_thumbnail, name)
  const youtube = ch.handle ? `https://www.youtube.com/@${ch.handle.replace(/^@/, '')}` : `https://www.youtube.com/channel/${ch.channel_id}`
  return render(c, {
    page: 'channel',
    title: name,
    description,
    image,
    jsonLd: channelLd(origin, canonicalUrl(origin, u.pathname + u.search, c.get('lang')), { name, description, image: image?.url, youtube }),
    ...(name ? { ask: { kind: 'channel' as const, subject: name, qs: channelAsks(c.get('t'), name) } } : {}),
    children: <ChannelPage {...vv} ch={ch} videos={videos} series={series} page={page} limit={PAGE_SIZE} type={type} current={currentUrl(c)} />,
  })
})

app.get('/v/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return notFound(c)
  const db = c.env.DB
  const video = await q.videoFull(db, id)
  if (!video) return notFound(c)
  const lang = c.get('lang')
  const [entities, related, seriesRow, seriesList, ownI18n] = await Promise.all([
    q.videoEntities(db, id),
    q.related(db, id, video.channel_id, 12, video, lang, relatedLists(c)),
    video.series_id ? q.seriesById(db, video.series_id) : Promise.resolve(null),
    video.series_id ? q.seriesVideos(db, video.series_id, 200) : Promise.resolve([] as q.VideoCard[]),
    // zh / en: a summary generated at run time lives in video_i18n (the other languages read it through vCards)
    lang === 'zh' || lang === 'en' ? q.videoI18n(db, [id], lang) : Promise.resolve(null),
  ])
  // "How other traditions teach this": the video's text if it has one, else its most-taught subject.
  const focus = entities.find((e) => e.type === 'text') ?? entities.find((e) => e.type === 'topic' && e.n_traditions > 1) ?? entities.find((e) => e.type === 'practice' && e.n_traditions > 1)
  let others: WatchOthers | undefined
  if (focus) {
    const groups = (await otherTraditions(c, focus, video.tradition ?? 'pan'))
      .filter((g) => g.tradition !== (video.tradition ?? 'pan'))
      .map((g) => ({ ...g, videos: g.videos.filter((x) => x.video_id !== id) }))
      .filter((g) => g.videos.length)
    if (groups.length) others = { e: focus, groups }
  }
  let series: WatchSeries | undefined
  if (seriesRow) {
    const index = seriesList.findIndex((x) => x.video_id === id)
    // a "series" of one (24.5k of them in the export) is not a series: no "Part 1 of 1" box
    if (index >= 0 && seriesList.length > 1) series = { s: seriesRow, index, total: seriesList.length, prev: seriesList[index - 1], next: seriesList[index + 1] }
  }
  const cards = await vCards(c, [video], related, others?.groups.flatMap((g) => g.videos) ?? [], [series?.prev, series?.next].filter((x): x is q.VideoCard => !!x))
  const i18n: Map<string, q.VideoI18n> | undefined = ownI18n?.size ? ownI18n : 'i18n' in cards ? (cards.i18n as Map<string, q.VideoI18n>) : undefined
  const vv = { ...cards, i18n }
  const loc = q.localized(video, lang, i18n)
  // what search engines and link previews read (lib/seo.ts): the video's thumbnail, VideoObject + breadcrumbs
  const origin = publicOrigin(c.env, c.req.url)
  const pageUrl = canonicalUrl(origin, `/v/${id}`, lang)
  const chUrl = `${origin}${channelHref(video.channel_handle, video.channel_id)}`
  const title = loc.title ?? video.title ?? id
  // the summary (in the reader's language when there is one); else the description without the sentences that only
  // carried a link ("Handouts can be found here: https://…" left a dangling "here:", finding F6)
  const description = previewText(loc.summary ?? withoutLinkSentences(video.description)) ?? undefined
  // the companion's ready questions (ai/entry.ts): from the entities the page has read already, no read of its own
  const cg = companionGate(c.env)
  const ready = videoQuestions(videoFacts(video, entities, lang), c.get('t'))
  return render(c, {
    page: 'watch',
    title,
    description,
    ogType: 'video.other',
    image: videoShareImage(id, null, title),
    // the poster under the player is the page's largest paint: the same file its <img> takes (views/pages.tsx WatchPage)
    preload: posterPreload(id),
    jsonLd: [
      videoLd({ url: pageUrl, id, title, description, published: video.published_at, durationSec: video.duration_sec, thumbnails: [thumb(id)], channel: { name: video.channel_name, url: chUrl } }),
      breadcrumbLd([
        { name: SITE_NAME, url: `${origin}/` },
        { name: video.channel_name ?? video.channel_id, url: chUrl },
        { name: title, url: pageUrl },
      ]),
    ],
    scripts: ['/watch.js', '/ai.js', '/learn-state.js'],
    // the Ask button calls the companion here; where the companion is not shown, its questions about the talk's subject
    ask: { kind: 'watch', qs: ready.filter((x) => x.route === 'expert').slice(0, 3) },
    children: <WatchPage {...vv} v={video} entities={entities} related={related} origin={new URL(c.req.url).origin} series={series} others={others} companion={cg === 'off' ? undefined : { gate: cg, qs: ready }} />,
  })
})

// The hero pages. One handler: the type comes from the URL.
const ENTITY_PAGE_SIZE = 24
const PER_TRADITION = 8
/** types: content types among the entity's videos (absent in copies stored before the type row existed: then all 13) */
type EntityData = { e: q.Entity; spoken: SpokenCount[]; types?: string[]; co: CoEntity[]; groups: q.TraditionGroup[]; list?: q.VideoCard[] }
/** What a filtered view of an entity page adds to the entity's own data: its groups or one tradition's list. */
type EntityView = Pick<EntityData, 'groups' | 'list'>
/**
 * An entity page's data, unfiltered: the entity, its spoken languages and content types, the names its videos share
 * (co-entities) and its best videos per tradition, or null. The filtered views (?spoken=, ?type=, ?tradition=&page=)
 * take the entity, its languages, types and co-entities from this same value (the unfiltered view's KV copy) and read
 * only their own list (loadEntityView): those three reads (a 5,000-video and a 3,000-video window) ran once per view
 * and page before, 31k times a day on live, for crawlers walking every filter of every large name (12-08).
 */
async function loadEntity(db: D1Database, type: string, slug: string): Promise<EntityData | null> {
  const e = await q.entity(db, type, slug)
  if (!e) return null
  const [{ spoken, types }, co, view] = await Promise.all([spokenAndTypes(db, type, slug), coEntities(db, type, slug), loadEntityView(db, type, slug, { page: 1 })])
  return { e, spoken, types, co, ...view }
}

/** One view's own part of an entity page: unfiltered, one spoken language and/or content type, or one tradition's page. */
async function loadEntityView(db: D1Database, type: string, slug: string, o: { spokenActive?: string; traditionActive?: string; typeActive?: string; page: number }): Promise<EntityView> {
  const { spokenActive, traditionActive, typeActive, page } = o
  let groups: q.TraditionGroup[] = []
  let list: q.VideoCard[] | undefined
  if (traditionActive) {
    list = await q.entityVideos(db, type, slug, { tradition: traditionActive, origLang: spokenActive, contentType: typeActive, limit: ENTITY_PAGE_SIZE, offset: (page - 1) * ENTITY_PAGE_SIZE })
  } else if (spokenActive || typeActive) {
    // the filtered view: every talk in this spoken language and/or of this type, grouped the same way
    const rows = await q.entityVideos(db, type, slug, { origLang: spokenActive, contentType: typeActive, limit: 200 })
    const m = new Map<string, q.TraditionGroup>()
    for (const x of rows) {
      const k = x.tradition ?? 'pan'
      if (!m.has(k)) m.set(k, { tradition: k, total: 0, videos: [] })
      const g = m.get(k)!
      g.total++
      if (g.videos.length < PER_TRADITION) g.videos.push(x)
    }
    const order = (x: string) => (q.TRADITIONS as readonly string[]).indexOf(x)
    groups = [...m.values()].sort((a, b) => order(a.tradition) - order(b.tradition))
  } else {
    // entityByTradition counts within its window of the best 5,000 videos; an entity larger than that showed e.g.
    // "Theravada 5,000" for an 18k-video teacher. The exporter's per-tradition counts are the real ones.
    const [g, counts] = await Promise.all([q.entityByTradition(db, type, slug, PER_TRADITION, 2), q.entityTraditions(db, type, slug)])
    const real = new Map(counts.map((r) => [r.tradition, r.count] as const))
    groups = g.map((x) => ({ ...x, total: Math.max(x.total, real.get(x.tradition) ?? 0) }))
  }
  return { groups, ...(list ? { list } : {}) }
}

for (const type of q.ENTITY_TYPES) {
  app.get(`/${type}/:slug`, async (c) => {
    const slug = c.req.param('slug').normalize('NFC') // stored slugs are NFC (export_d1.py slugify); a decomposed URL is the same name
    if (slug.length > 80) return notFound(c)
    const spokenActive = spokenParam(c)
    const traditionActive = traditionParam(c)
    const typeActive = typeParam(c)
    // only one tradition's list has pages
    if (traditionActive && beyond(c)) return notFound(c)
    const page = traditionActive ? pageParam(c) : 1
    // Large entities from KV: the unfiltered view's value (the entity, its languages, types and co-entities, its groups),
    // and for a filtered view (the page number counts only in a tradition's list) a value of its own list on top. The
    // entity's size is known only after the read, so a small one costs a KV miss and is not stored.
    const kv: SwrOpts<EntityData | null> = { ...ENTITY_KV, keep: (x) => !!x && bigEntity(c, x.e.count), spacing: (x) => (x ? entityKv(x.e.count).spacing : undefined) }
    const base = await pageData(c, `ent:${type}:${slug}:::1`, kv, () => loadEntity(c.env.DB, type, slug))
    if (!base) return notFound(c)
    const filtered = !!(spokenActive || traditionActive || typeActive)
    const key = ctKey(`ent:${type}:${slug}:${traditionActive ?? ''}:${spokenActive ?? ''}:${traditionActive ? page : 1}`, typeActive)
    // (a filtered value stored before 12-08 holds the whole page's data; its groups and list are the view's own)
    const view: EntityView = filtered
      ? await pageData<EntityView>(c, key, { ...entityKv(base.e.count), keep: () => bigEntity(c, base.e.count) }, () =>
          loadEntityView(c.env.DB, type, slug, { spokenActive, traditionActive, typeActive, page }),
        )
      : base
    const d: EntityData = { ...base, groups: view.groups, list: view.list }
    if (d.list && emptyPage(page, d.list)) return notFound(c)
    const { e, spoken, types, co, groups, list } = d
    const lang = c.get('lang')
    const vv = await vCards(c, list ?? [], groups.flatMap((g) => g.videos))
    const gloss = entityGloss(e, lang)
    // its gloss when it is in the reader's language, then how many talks and from which traditions
    const name = nameOf(e, lang).text
    const counted = c.get('t')(type === 'teacher' ? 'desc.teacher' : 'desc.subject', { n: num(c, e.count), name, traditions: traditionList(c, [e.tradition, ...groups.map((g) => g.tradition)]) })
    const ownGloss = !gloss ? null : gloss.lang === lang ? gloss.text : lang === 'zh-Hant' && gloss.lang === 'zh' ? toHant(gloss.text) : null
    const description = previewText(ownGloss ? `${ownGloss} ${counted}` : counted, 200)
    const u = new URL(c.req.url)
    const origin = publicOrigin(c.env, u)
    // the link preview: the picture of the page's first talk (hqdefault, which every video has), else the share card
    const lead = (list ?? [])[0] ?? groups[0]?.videos[0]
    const index = c.get('t')(type === 'teacher' ? 'nav.teachers' : type === 'text' ? 'nav.texts' : 'nav.topics')
    return render(c, {
      page: 'entity',
      nav: type === 'teacher' ? 'teachers' : type === 'text' ? 'texts' : 'topics',
      title: name,
      description,
      image: lead ? videoShareImage(lead.video_id, null, name) : undefined,
      jsonLd: entityLd(origin, canonicalUrl(origin, u.pathname + u.search, lang), { name, type, description, alternateName: originalName(e, lang)?.text, index }),
      ask: { kind: 'entity', subject: name, qs: nameAsks(c.get('t'), name, type) },
      children: (
        <EntityPage
          {...vv}
          e={e}
          gloss={gloss}
          groups={groups}
          spoken={spoken}
          spokenActive={spokenActive}
          traditionActive={traditionActive}
          typeActive={typeActive}
          types={types}
          current={currentUrl(c)}
          list={list}
          page={page}
          limit={ENTITY_PAGE_SIZE}
          co={co}
        />
      ),
    })
  })
}

// Old links did not say which type an entity is.
app.get('/e/:slug', async (c) => {
  const slug = c.req.param('slug').normalize('NFC')
  const e = slug.length <= 80 ? await q.entityBySlug(c.env.DB, slug) : null
  if (!e) return notFound(c)
  const query = new URL(c.req.url).search
  return c.redirect(`/${e.type}/${encodeURIComponent(e.slug)}${query}`, 301)
})

const INDEX_LIMIT = 800

app.get('/texts', async (c) => {
  const db = c.env.DB
  const [cross, texts] = await Promise.all([q.crossTraditionEntities(db, 'text', 8), q.topEntities(db, 'text', INDEX_LIMIT)])
  const subjects = await withTraditionRows(db, cross)
  return render(c, { page: 'texts', title: c.get('t')('nav.texts'), description: c.get('t')('texts.lede'), children: <TextsPage {...v(c)} subjects={subjects} texts={texts} /> })
})

app.get('/teachers', async (c) => {
  const teachers = await q.topEntities(c.env.DB, 'teacher', INDEX_LIMIT)
  return render(c, { page: 'teachers', title: c.get('t')('nav.teachers'), description: c.get('t')('teachers.lede'), children: <TeachersPage {...v(c)} teachers={teachers} /> })
})

app.get('/topics', async (c) => {
  const [topics, practices] = await Promise.all([q.topEntities(c.env.DB, 'topic', INDEX_LIMIT), q.topEntities(c.env.DB, 'practice', 200)])
  return render(c, { page: 'topics', title: c.get('t')('nav.topics'), description: c.get('t')('topics.lede'), children: <TopicsPage {...v(c)} topics={topics} practices={practices} /> })
})

const EMPTY_TRADITION_PAGE: q.TraditionPage = { videos: [], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] }

app.get('/tradition/:slug', async (c) => {
  const tradition = c.req.param('slug')
  if (!q.isTradition(tradition)) return notFound(c)
  if (beyond(c)) return notFound(c)
  const page = pageParam(c)
  const type = typeParam(c)
  const db = c.env.DB
  const [stats, counts] = await Promise.all([q.traditionStats(db), type ? typeCounts(c) : Promise.resolve(null)])
  const data = type
    ? // filtered: the list alone (the page's other shelves do not change with the type)
      await pageData(c, ctKey(`trad:${tradition}:${page}`, type), FILTERED_KV, async () => ({
        ...EMPTY_TRADITION_PAGE,
        videos: await q.ranked(db, { tradition, contentType: type, scan: planFor(counts, type, stats[tradition]?.videos), limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, perChannel: 2 }),
      }))
    : await pageData(c, `trad:${tradition}:${page}`, LIST_KV, () => q.traditionPage(db, tradition, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, perChannel: 2 }))
  if (emptyPage(page, data.videos)) return notFound(c)
  const t = c.get('t')
  const vv = await vCards(c, data.videos)
  return render(c, {
    page: 'tradition',
    nav: (NAV_TRADITIONS as readonly string[]).includes(tradition) ? `tradition:${tradition}` : 'browse',
    title: t(`tradition.${tradition}.long`),
    description: t(`tradition.${tradition}.lede`),
    ask: { kind: 'tradition', subject: t(`tradition.${tradition}`), qs: traditionAsks(t, t(`tradition.${tradition}`)) },
    children: <TraditionPageView {...vv} tradition={tradition} data={data} stat={stats[tradition]} page={page} limit={PAGE_SIZE} type={type} current={currentUrl(c)} />,
  })
})

app.get('/languages', async (c) => {
  const stats = await q.languageStats(c.env.DB)
  return render(c, { page: 'languages', title: c.get('t')('nav.languages'), description: c.get('t')('languages.lede'), children: <LanguagesPage {...v(c)} stats={stats} /> })
})

app.get('/language/:code', async (c) => {
  const code = c.req.param('code')
  // an alias (cmn) is its language's page (format.ts SPOKEN_SAME)
  if (Object.hasOwn(SPOKEN_SAME, code)) return c.redirect(`/language/${SPOKEN_SAME[code]}${new URL(c.req.url).search}`, 301)
  if (!SPOKEN_RE.test(code) || beyond(c)) return notFound(c)
  const db = c.env.DB
  const stats = await q.languageStats(db)
  const stat = stats.find((s) => s.lang === code)
  if (!stat) return notFound(c)
  const tradition = traditionParam(c)
  const type = typeParam(c)
  const page = pageParam(c)
  // with a tradition the list is in rank_trad order and the tradition's range drives it (db.ts scanCandSql); without a
  // type, the smaller of the language's and the tradition's ranges drives a bounded read (lib/ctype spokenScanPlan)
  const tradVideos = tradition ? (await q.traditionStats(db))[tradition]?.videos : undefined
  const scan = type
    ? planFor(await typeCounts(c), type, tradition ? tradVideos : stat.videos)
    : tradition
      ? spokenScanPlan({ own: tradVideos, spoken: stat.videos })
      : undefined
  const { videos, channels, series } = await pageData(c, ctKey(`lang:${code}:${tradition ?? ''}:${page}`, type), tradition || type ? FILTERED_KV : LIST_KV, async () => {
    const [videos, channels, series] = await Promise.all([
      q.videosByLanguage(db, code, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, tradition, contentType: type, scan }),
      page === 1 ? q.channelsByLanguage(db, code, 24) : Promise.resolve([] as q.Channel[]),
      page === 1 ? q.topSeries(db, { origLang: code, tradition, limit: 8 }) : Promise.resolve([] as q.Series[]),
    ])
    return { videos, channels, series }
  })
  if (emptyPage(page, videos)) return notFound(c)
  const vv = await vCards(c, videos)
  return render(c, {
    page: 'language',
    nav: 'languages',
    title: spokenName(code, c.get('lang'), c.get('t')),
    description: c.get('t')('desc.language', { n: num(c, stat.videos), name: spokenName(code, c.get('lang'), c.get('t')), channels: num(c, stat.channels) }),
    children: <LanguagePage {...vv} code={code} stat={stat} videos={videos} channels={channels} series={series} tradition={tradition} type={type} current={currentUrl(c)} page={page} limit={PAGE_SIZE} />,
  })
})

app.get('/series/:id', async (c) => {
  const id = c.req.param('id')
  if (id.length > 64 || beyond(c, SERIES_MAX_PAGE)) return notFound(c)
  const page = pageParam(c, SERIES_MAX_PAGE)
  const limit = 60
  const d = await pageData(c, `ser:${id}:${page}`, { ...LIST_KV, keep: (x) => !!x }, async () => {
    const s = await q.seriesById(c.env.DB, id)
    return s ? { s, videos: await q.seriesVideos(c.env.DB, id, limit, (page - 1) * limit) } : null
  })
  if (!d || emptyPage(page, d.videos)) return notFound(c)
  const { s, videos } = d
  const vv = await vCards(c, videos)
  return render(c, {
    page: 'series',
    title: s.title,
    description: c.get('t')('desc.series', { title: s.title, n: num(c, s.n_videos), channel: s.channel_name ?? s.channel_handle ?? '' }),
    children: <SeriesPage {...vv} s={s} videos={videos} page={page} limit={limit} />,
  })
})

/** One card per display name: a term can be both a topic and a practice (禅修, 内观). The list comes most videos first,
 *  so the one kept is the one with more videos. */
function uniqueByName(list: q.Entity[], lang: Lang, n: number) {
  const seen = new Set<string>()
  return list
    .filter((e) => {
      const k = nameOf(e, lang).text.trim().toLowerCase()
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .slice(0, n)
}

/** The "Ask" chips of a keyword query: questions in the UI language about the entity it names, or the query itself. */
const askQuestions = (t: (k: string, v?: Record<string, string | number>) => string, name: string, type: string | null) =>
  ASK_KEYS[askKind(type)].map((k) => t(k, { name }))

/** How many terms the query has for full text (lib/db ftsQuery: at most 8). */
const ftsTerms = (query: string) => (q.ftsQuery(query)?.match(/"[^"]*"\*?/g) ?? []).length

/** KV for page data the route reads through lib/kv-swr directly (the recent walk). */
const swrCtx = (c: C): SwrCtx => ({ kv: (c.env.PAGE_DATA ?? c.env.RL) as KVNamespace, waitUntil: (p) => c.executionCtx.waitUntil(p) })

app.get('/search', async (c) => {
  const db = c.env.DB
  const t = c.get('t')
  const lang = c.get('lang')
  const query = searchQueryOf(c.req.query('q'))
  if (query && beyond(c)) return notFound(c)
  const school = schoolOf(c.req.query('school'))
  const handle = channelParamOf(c.req.query('channel'))
  const tradition = traditionParam(c)
  const spoken = spokenParam(c)
  const type = typeParam(c)
  const page = pageParam(c)
  // ?sort=new ?date=week|month|year ?len=under4|4-20|over20 (search/logic.ts; unknown values = the default)
  const mode = searchModeOf({ get: (k) => c.req.query(k) ?? null })
  const plain = isDefaultMode(mode) && !type
  const u = new URL(c.req.url)
  u.searchParams.delete('lang')
  const [stats, languages, types] = await Promise.all([taxStats(c), q.languageStats(db), query && !type ? Promise.resolve(null) : typeCounts(c)])
  const allVideos = types ? Object.values(types).reduce((a, b) => a + b, 0) : 0
  const typeShare = type && types?.[type] != null && allVideos ? types[type] / allVideos : undefined
  // videos per filter value: a narrow filter drives a search's every-match pass (lib/db searchRows)
  const sizes = {
    school: school ? stats.school[school]?.videos : undefined,
    tradition: tradition ? (await q.traditionStats(db))[tradition]?.videos : undefined,
    origLang: spoken ? languages.find((l) => l.lang === spoken)?.videos : undefined,
  }
  const view = {
    q: query,
    school,
    handle,
    tradition,
    spoken,
    type,
    page,
    limit: PAGE_SIZE,
    base: canonicalPath(u.pathname + u.search),
    mode,
    languages,
    stats,
    types,
    texts: [] as q.Entity[],
    videos: [] as q.VideoCard[],
    channels: [] as q.Channel[],
    entity: null as q.Entity | null,
    about: null as Awaited<ReturnType<typeof entityAbout>> | null,
    topics: [] as Awaited<ReturnType<typeof searchTopics>>,
    question: false,
    asks: [] as string[],
    thin: false,
    late: false,
    hasNext: undefined as boolean | undefined,
    partial: false,
    nothing: false,
  }
  if (!query) view.texts = await q.topEntities(db, 'text', 24)
  if (query) {
    const load = async () => {
      // the side reads below each fall back to "none": a search refused by the site guard must fail as a whole instead
      await c.var.admit?.()
      // Videos: keyword hits fused with vector hits when the index is available (src/ai/search.ts), then put in the
      // page's order (src/search/logic.arrangeResults; the same order on every page, so the entity is resolved on every
      // page from the entity matches, one bounded LIKE read). Channels stay keyword-only. Every read is bounded and
      // index-driven (src/lib/db.ts); they run side by side.
      // Every read below falls back to "none" when it fails, so that a page still answers; a result built that way is
      // incomplete and is neither kept in KV nor at the edge (finding B7): `failed` notes any failed D1 read.
      let failed = false
      const db = q.watchD1(c.env.DB, () => (failed = true))
      const ctx = { env: { ...aiEnv(c), DB: db }, hostname: u.hostname, waitUntil: (p: Promise<unknown>) => c.executionCtx.waitUntil(p) }
      // names are stored with their accents: Vietnamese typed without them looks them up restored (finding F9)
      const named = restoreVietnamese(query) ?? query
      const entitiesP = q.searchEntities(db, named, 16).catch(() => [] as q.Entity[])
      const entityP = entitiesP.then((list) => resolveQueryEntity(named, list))
      // which of these videos carry the resolved entity (primary-key probes, ≤ 150 ids)
      const taggedAmong = async (e: q.Entity | null, ids: string[]) =>
        e && ids.length
          ? new Set(((await q.taggedAmongStmt(db, e.type, e.slug, ids).all<{ video_id: string }>().catch(() => null))?.results ?? []).map((r) => r.video_id))
          : new Set<string>()
      const arrange = async (cards: q.VideoCard[]) => {
        const e = await entityP
        const tagged = await taggedAmong(e, cards.map((x) => x.video_id))
        return arrangeResults(cards, { concept: isConceptQuery(e?.type), signals: { tagged, named: e ? titleNamesEntity(namesOf(e)) : undefined } })
      }
      const aboutP = entityP.then((e) => (e && page === 1 ? entityAbout(db, e).catch(() => null) : null))
      // a long Chinese, Japanese or Thai sentence is searched by its words, and when they never all meet, by its rarest
      // few that do (lib/db keywordQuery; walkthrough 11-28: such questions found nothing); the vector half still embeds
      // the whole question. Any other query is searched as typed.
      const kwq = await q.keywordQuery(db, query)
      const [found, channels] = await Promise.all([
        searchVideosHybrid(ctx, kwq, { vecQuery: kwq === query ? undefined : query, school, handle, tradition, origLang: spoken, contentType: type, typeShare, sizes, page, size: PAGE_SIZE, arrange, mode, walk: () => recentWalk(db, swrCtx(c), c.req.raw) }),
        page === 1 && !handle ? q.searchChannels(db, query, school, 8).catch(() => [] as q.Channel[]) : Promise.resolve([] as q.Channel[]),
      ])
      // Nothing matches (finding F11): no video has every term, the query names no entity or channel, and no single
      // term occurs anywhere ("zzqxwvjjkq"). The vector half still returns its nearest talks, which are then unrelated:
      // the page says plainly that nothing matched instead of presenting them as results (and offers no "Ask" chips made
      // of the query). A query with one term needs no second look; a failed read counts as "something matched".
      const entityNow = await entityP
      const nothing =
        page === 1 &&
        found.keywordHits === 0 &&
        !entityNow &&
        !channels.length &&
        (ftsTerms(query) <= 1 || !(await q.anyTermMatches(db, query).catch(() => true)))
      const [entity, about, topicRows] = await Promise.all([
        entityP,
        aboutP,
        page === 1 && !nothing && found.videos.length >= 3 ? searchTopics(db, found.videos.slice(0, 24).map((x) => x.video_id), new Set(), 30).catch(() => []) : Promise.resolve([]),
      ])
      return {
        ...(nothing ? { nothing: true } : {}),
        videos: nothing ? [] : found.videos,
        channels,
        entity,
        about,
        // related names: not the entity itself
        topics: topicRows.filter((r) => !(entity && r.type === entity.type && r.slug === entity.slug)).slice(0, 10),
        vector: found.vector as string,
        ...(found.hasNext != null ? { hasNext: found.hasNext } : {}),
        ...(found.partial ? { partial: true } : {}),
        ...(failed ? { incomplete: true } : {}),
      }
    }
    // One search's data is the same in every language and data centre: kept in KV, served as it is for 10 minutes and
    // up to 6 hours while a refresh runs behind the response, at most one refresh a minute per query. A result whose
    // vector branch failed is not kept. The embedding model is in the key: a new model must not serve results ranked by
    // the old one. A sort, filter or type adds its own part (none for a plain search).
    const mk = modeKey(mode)
    const key = `sr:${EMBED_MODEL}:${EMBED_DIMS}:${page}:${await keyHash([query, school ?? '', handle ?? '', tradition ?? '', spoken ?? '', ...(type ? [type] : [])].join('\n'))}${mk ? `:${mk}` : ''}`
    const transient = (d: { vector: string; incomplete?: boolean }) => d.vector === 'timeout' || d.vector === 'error' || !!d.incomplete
    const found = await pageData(c, key, { freshS: 600, keepS: 21600, keep: (d) => !transient(d), spacing: { name: `search:${key}`, everyS: 60 } }, load)
    // The cached order is the same for every reader. In relevance order the reader's language then picks the first cards
    // of page 1 from that page (lib/reader-first.ts: the best 3 they can follow, under the page's channel rules, no very
    // short clips), and the page's head rules run again; elsewhere it only settles ties. Pages never trade videos, so
    // paging stays stable.
    view.videos =
      mode.sort !== 'relevance'
        ? found.videos
        : page === 1
          ? searchHead(readerFirst(found.videos, { understood: (x) => understands(x, lang), translatable: hasTranscript, lift: (x) => !isClip(x), key: (x) => x.channel_id, apart: true }), isConceptQuery(found.entity?.type))
          : readerFirst(found.videos, { understood: (x) => understands(x, lang), translatable: hasTranscript, top: 0 })
    view.channels = found.channels
    view.entity = found.entity
    view.about = found.about
    view.topics = found.topics
    view.hasNext = 'hasNext' in found ? found.hasNext : undefined
    view.partial = 'partial' in found ? !!found.partial : false
    // the answer, its "Ask" chips and the late "More matches" belong to the plain search: a sort or a filter is the
    // viewer working through the list (and an answer opened again would count against their daily AI limit)
    view.nothing = 'nothing' in found && !!found.nothing
    view.question = plain && page === 1 && !view.nothing && isQuestion(query)
    if (plain && page === 1 && !view.question && !view.nothing) {
      const e = found.entity
      // no chips made of a query without a letter or digit, or one that reads as markup (search/logic askable)
      view.asks = e || askable(query) ? askQuestions(t, e ? nameOf(e, lang).text : query, e?.type ?? null) : []
      view.thin = view.videos.length < 3
    }
    view.late = plain && page === 1 && !view.nothing && (found.vector === 'timeout' || found.vector === 'error')
    c.header('X-Search-Vector', found.vector)
    if (transient(found)) c.header('Cache-Control', 'no-store') // transient (a vector timeout, a failed D1 read): do not edge-cache
  }
  if (query && emptyPage(page, view.videos)) return notFound(c)
  const vv = await vCards(c, view.videos)
  return render(c, {
    page: 'search',
    title: query || t('search.title'),
    q: query,
    // /ai.js before /search.js: module scripts run in order, so window.DTAnswer is there when search.js looks. The
    // answer's stylesheet is not in the head (nothing on the page uses it at load): DTAnswer.mount loads it and shows the
    // answer once it is there.
    scripts: query ? ['/ai.js', '/search.js'] : undefined,
    // the first result's picture is the page's largest paint on phones and desktops
    // the same file the first list card takes (its srcset and sizes, views/components.tsx)
    preload: view.videos[0] ? posterPreload(view.videos[0].video_id, 'list') : undefined,
    // the Ask button: three questions about the query (the name it is, or its words), as the page's own chips
    ...(view.asks?.length && query ? { ask: { kind: 'search' as const, subject: view.entity ? nameOf(view.entity, lang).text : query, qs: nameAsks(t, view.entity ? nameOf(view.entity, lang).text : query, view.entity?.type ?? null) } } : {}),
    children: <SearchPage {...vv} {...view} />,
  })
})

/**
 * GET /api/search/semantic?q=&tradition=&school=&spoken=&channel=&type= — the late vector results of a /search page whose
 * vector branch timed out (public/search.js shows them as "More matches"). Waits up to SEMANTIC_WAIT_MS for the query
 * vector (ai/qvec: the same edge cache and daily cap SEARCH_VECTOR_DAILY_MAX as the page; a late embedding is still
 * cached), queries Vectorize with the page's filters, keeps hits over the floor (vectorFloor) that are not among the
 * page's keyword window (ai/search keywordWindowIds), ≤ 12, in vector order.
 * -> {state: "ok"|"empty"|"off"|"cap"|"timeout"|"error", ids: [video_id], html: card markup in the UI language}.
 * ok / empty are edge-cached for an hour (key = URL + language + ASSET_VERSION); the rest is no-store.
 */
const SEMANTIC_WAIT_MS = 10_000
const SEMANTIC_MAX = 12
app.get('/api/search/semantic', async (c) => {
  const url = new URL(c.req.url)
  const query = searchQueryOf(c.req.query('q'))
  if (!query) return c.json({ error: 'bad_request', field: 'q' }, 400)
  const schoolRaw = c.req.query('school') ?? ''
  const school = isSchool(schoolRaw) ? schoolRaw : undefined
  const tradition = traditionParam(c)
  const spoken = spokenParam(c)
  const type = typeParam(c)
  const handle = (c.req.query('channel') ?? '').trim().slice(0, 100) || undefined
  const edge = typeof caches !== 'undefined' ? caches.default : null
  const env = aiEnv(c)
  const keyUrl = new URL(url)
  keyUrl.searchParams.delete('lang')
  keyUrl.searchParams.set('__lang', c.get('lang'))
  keyUrl.searchParams.set('__v', ASSET_VERSION)
  const key = new Request(keyUrl.toString(), { method: 'GET' })
  const hit = edge ? await edge.match(key).catch(() => undefined) : undefined
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('X-Cache', 'HIT')
    return res
  }
  const index = getIndex(env, url.hostname)
  const max = numVar(env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX)
  const off = () => {
    c.header('Cache-Control', 'no-store')
    return c.json({ state: 'off', ids: [], html: '' })
  }
  if (!(index instanceof VectorizeIndex) || max <= 0) return off()
  const f: Filters = {}
  if (school) f.schools = [school]
  if (tradition) f.tradition = tradition
  if (spoken) f.origLang = spoken
  if (handle) {
    const ch = await q.channelByHandle(c.env.DB, handle).catch(() => null)
    if (!ch) return off()
    f.channelId = ch.channel_id
  }
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)
  const r = await semanticHits({
    // the same text the page's own vector half embedded (Vietnamese accents restored: ai/glossary restoreVietnamese)
    vector: () => queryVectorWithin({ env, hostname: url.hostname, profile: index.profile }, restoreVietnamese(query) ?? query, { max, timeoutMs: SEMANTIC_WAIT_MS, waitUntil }),
    query: (vec, n) => index.queryScored(vec, f, n),
    shown: async () => keywordWindowIds(c.env.DB, await q.keywordQuery(c.env.DB, query), { school, handle, tradition, origLang: spoken, contentType: type }),
    floor: vectorFloor(env, index.profile),
    limit: SEMANTIC_MAX,
  })
  const lang = c.get('lang')
  // the reader's order (lib/reader-first.ts): the best talks they can follow lead, as on the page above it
  const cards = r.ids.length
    ? readerFirst(
        (await q.videosByIds(c.env.DB, r.ids).catch(() => [] as q.VideoCard[])).filter((x) => !type || x.content_type === type),
        { understood: (x) => understands(x, lang), translatable: hasTranscript, key: (x) => x.channel_id },
      ).slice(0, SEMANTIC_MAX)
    : []
  const vv = await vCards(c, cards)
  // search.js puts them in a list grid (video-grid--list)
  const html = (await Promise.all(cards.map((x) => (<VideoCardView v={x} {...vv} sizes="list" />).toString()))).join('')
  const state = r.state === 'ok' && !cards.length ? 'empty' : r.state
  const res = c.json({ state, ids: cards.map((x) => x.video_id), html })
  if (state === 'ok' || state === 'empty') {
    res.headers.set('Cache-Control', 'public, max-age=300')
    const copy = res.clone()
    const stored = new Response(copy.body, copy)
    stored.headers.set('Cache-Control', 'public, max-age=300, s-maxage=3600')
    if (edge) c.executionCtx.waitUntil(edge.put(key, stored).catch((err) => console.error('cache put', String(err))))
  } else res.headers.set('Cache-Control', 'no-store')
  return res
})

for (const kind of ['foryou', 'later', 'history'] as const) {
  app.get(`/${kind}`, (c) => render(c, { page: kind, title: c.get('t')(`local.${kind}.title`), description: c.get('t')(kind === 'foryou' ? (accountsOpen(c.env) ? 'local.foryou.intro_account' : 'local.foryou.intro') : accountsOpen(c.env) ? 'about.local_account' : 'about.local'), scripts: ['/local.js'], children: <LocalPage {...v(c)} kind={kind} accounts={accountsOpen(c.env)} /> }))
}

app.get('/about', async (c) => {
  const m = await q.meta(c.env.DB)
  return render(c, { page: 'about', title: c.get('t')('about.title'), description: c.get('t')(claimKey('site.description')) /* about.what starts mid-thought ("That is what this site is for."): the site's own line instead (launch audit 12-04) */, children: <AboutPage {...v(c)} meta={m} accounts={accountsOpen(c.env)} agents={accessOn(c.env)} repo={repoUrl(c.env)} /> })
})

// Legal pages (required by the YouTube API Services terms). Static text; nav 'about' keeps the rail / More tab on About.
// CONTACT_EMAIL and OPERATOR_IDENTITY are the owner's to set (wrangler.jsonc); empty, the pages promise neither
const legal = (c: C) => ({ ...v(c), contact: c.env.CONTACT_EMAIL?.trim() || undefined, operator: c.env.OPERATOR_IDENTITY?.trim() || undefined, accounts: accountsOpen(c.env), passes: passesGate(c.env) !== 'off', agents: accessOn(c.env), stats: statsOn(c.env) })
app.get('/privacy', (c) => render(c, { page: 'privacy', nav: 'about', title: c.get('t')('privacy.title'), description: c.get('t')('privacy.what.p'), children: <PrivacyPage {...legal(c)} /> }))
app.get('/terms', (c) => render(c, { page: 'terms', nav: 'about', title: c.get('t')('terms.title'), description: c.get('t')('terms.links.p'), children: <TermsPage {...legal(c)} /> }))

// ------------------------------------------------------------------ JSON APIs

const cache = (c: C, seconds: number) => c.header('Cache-Control', `public, max-age=${seconds}`)

async function cardsResponse(c: C, videos: q.VideoCard[]) {
  if (c.req.query('format') === 'html') {
    const { lang, t, i18n } = (await vCards(c, videos)) as ReturnType<typeof v> & { i18n?: Map<string, q.VideoI18n> }
    const parts = await Promise.all(videos.map((x) => (<VideoCardView v={x} lang={lang} t={t} i18n={i18n} />).toString()))
    return c.html(parts.join(''))
  }
  return c.json({ videos: videos.map(q.publicCard) })
}

/** GET /api/follows?keys=teacher:<slug>,tradition:<slug>,series:<id> — names and links of what a browser follows (the For
 *  You page's "Following" row; public/local.js). The keys come from the visitor's own list (state.js follows); the answer
 *  is the same for everyone who asks for those keys, so it is cached like the cards. At most 60 keys; teachers by their
 *  primary key, series by theirs, traditions from the strings. */
app.get('/api/follows', async (c) => {
  const keys = [...new Set((c.req.query('keys') ?? '').split(','))].filter((k) => FOLLOW_KEY.test(k)).slice(0, 60)
  const t = c.get('t')
  const lang = c.get('lang')
  const teachers = keys.filter((k) => k.startsWith('teacher:')).map((k) => k.slice(8))
  const series = keys.filter((k) => k.startsWith('series:')).map((k) => k.slice(7))
  const db = c.env.DB
  const [es, ss] = await Promise.all([
    teachers.length
      ? db
          .prepare(`SELECT type, slug, name, names FROM entities WHERE type = 'teacher' AND slug IN (SELECT value FROM json_each(?1)) LIMIT 60`)
          .bind(JSON.stringify(teachers))
          .all<Pick<q.Entity, 'type' | 'slug' | 'name' | 'names'>>()
          .then((r) => r.results ?? [])
      : Promise.resolve([]),
    series.length
      ? db
          .prepare(`SELECT series_id, title, orig_lang FROM series WHERE series_id IN (SELECT value FROM json_each(?1)) LIMIT 60`)
          .bind(JSON.stringify(series))
          .all<{ series_id: string; title: string; orig_lang: string | null }>()
          .then((r) => r.results ?? [])
      : Promise.resolve([]),
  ])
  const out = keys.flatMap((k) => {
    const [kind, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)]
    if (kind === 'tradition') return [{ k, kind, name: t(`tradition.${id}`), href: `/tradition/${id}` }]
    if (kind === 'teacher') {
      const e = es.find((x) => x.slug === id)
      if (!e) return []
      const n = nameOf(e, lang)
      return [{ k, kind, name: n.text, lang: n.lang, href: `/teacher/${encodeURIComponent(id)}` }]
    }
    const s = ss.find((x) => x.series_id === id)
    return s ? [{ k, kind, name: s.title, lang: s.orig_lang ?? undefined, href: `/series/${encodeURIComponent(id)}` }] : []
  })
  cache(c, 600)
  return c.json({ follows: out })
})

/** GET /api/videos?ids=a,b,c[&format=html] — cards for local lists (max 100 ids, order kept). */
app.get('/api/videos', async (c) => {
  const ids = (c.req.query('ids') ?? '').split(',').filter((id) => VIDEO_ID_RE.test(id)).slice(0, 100)
  const videos = await q.videosByIds(c.env.DB, ids)
  cache(c, 300)
  return cardsResponse(c, videos)
})

/** GET /api/foryou?channels=UC…:2.5,UC…:1&entities=slug:1.2[&format=html] — the best candidates, in order (the order is
 *  the answer: no score, and no card field that grades a channel, q.publicCard). */
app.get('/api/foryou', async (c) => {
  const parse = (s: string | undefined, ok: (k: string) => boolean) => {
    const m = new Map<string, number>()
    for (const part of (s ?? '').split(',').slice(0, 16)) {
      const i = part.lastIndexOf(':')
      const k = decodeURIComponent(i > 0 ? part.slice(0, i) : part)
      const w = i > 0 ? Number(part.slice(i + 1)) : 1
      if (k && ok(k) && Number.isFinite(w) && w > 0) m.set(k, Math.min(w, 100))
    }
    return m
  }
  let channels: Map<string, number>
  let entities: Map<string, number>
  try {
    channels = parse(c.req.query('channels'), (k) => CHANNEL_ID_RE.test(k))
    entities = parse(c.req.query('entities'), (k) => k.length <= 80)
  } catch {
    // a malformed percent-encoding (?entities=%E0%A4%A) is the client's mistake: 400, not 500 (security audit P2-6)
    return c.json({ error: 'bad_request', field: 'channels/entities' }, 400)
  }
  const videos = await q.forYou(c.env.DB, channels, entities, 60)
  return cardsResponse(c, videos)
})

app.get('/api/video/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_id' }, 400)
  const video = await q.videoFull(c.env.DB, id)
  if (!video) return c.json({ error: 'not_found' }, 404)
  const entities = await q.videoEntities(c.env.DB, id)
  cache(c, 300)
  return c.json({ video: { ...q.publicCard(video), sub_langs: (video.sub_langs ?? '').split(',').filter(Boolean) }, entities })
})

app.get('/api/related/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_id' }, 400)
  const video = await q.videoFull(c.env.DB, id)
  if (!video) return c.json({ error: 'not_found' }, 404)
  const videos = await q.related(c.env.DB, id, video.channel_id, 12, video, undefined, relatedLists(c))
  cache(c, 300)
  return c.json({ videos: videos.map(q.publicCard) })
})

/** How long a browser keeps a finished subtitle doc. A fix or a grown transcript rewrites the doc in place, so this is
 *  minutes, not a day; the ETag makes the check after it a 304 without the body. */
const SUBS_DOC_MAX_AGE_S = 300

/** R2 JSON reader: subs/<id>/<lang>.json (404 if missing) or tr/<id>/<lang>.json (204 if not translated yet).
 *  Accepts gzip bytes (pipeline .json.gz uploaded as-is). Caching follows the doc: one still being written (partial:
 *  true, a translation part-way or a transcript made while it is watched) and a missing one are never stored by the
 *  browser, so the next look sees the new lines; a finished one is kept SUBS_DOC_MAX_AGE_S, with the object's ETag. */
async function r2Json(c: C, prefix: 'subs' | 'tr') {
  const id = c.req.param('id') ?? ''
  const lang = c.req.param('lang') ?? ''
  if (!VIDEO_ID_RE.test(id) || !LANG_RE.test(lang)) return c.json({ error: 'bad_request' }, 400)
  const obj = (await c.env.SUBS.get(`${prefix}/${id}/${lang}.json`)) ?? (await c.env.SUBS.get(`${prefix}/${id}/${lang}.json.gz`))
  if (!obj) {
    c.header('Cache-Control', 'no-store')
    return prefix === 'tr' ? c.body(null, 204) : c.json({ error: 'not_found' }, 404)
  }
  const etag = obj.httpEtag
  if (etag && c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': `public, max-age=${SUBS_DOC_MAX_AGE_S}` } })
  let buf = new Uint8Array(await obj.arrayBuffer())
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
  }
  let partial = true // unreadable: not worth keeping either
  try {
    partial = (JSON.parse(new TextDecoder().decode(buf)) as { partial?: unknown })?.partial === true
  } catch {}
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': partial ? 'no-store' : `public, max-age=${SUBS_DOC_MAX_AGE_S}` }
  if (etag && !partial) headers.ETag = etag
  return new Response(buf, { headers })
}
// GET /api/sub-state/:id: whether a transcript was registered after this video's (edge-cached) page was rendered (ai/subs.ts)
app.get('/api/sub-state/:id', (c) => subsStateRoute(c))
app.get('/api/subs/:id/:lang', (c) => r2Json(c, 'subs'))
app.get('/api/tr/:id/:lang', (c) => r2Json(c, 'tr'))

// ------------------------------------------------------------------ robots.txt and the sitemap (lib/robots.ts, lib/sitemap.ts)
// The sitemap is built by the cron into R2 (lib/sitemap.ts sitemapStep); these routes only read it: no D1.

app.get('/robots.txt', (c) => {
  c.header('Cache-Control', 'public, max-age=3600')
  return c.text(robotsTxt(publicOrigin(c.env, c.req.url)))
})

// ------------------------------------------------------------------ icons asked for by name at the root
// Browsers, iOS and crawlers ask for /favicon.ico and /apple-touch-icon(-precomposed).png whatever the page names; each
// used to cost a whole 404 page (a D1 read for the layout). The brand files answer instead, from the static assets.
app.get('/favicon.ico', (c) => {
  c.header('Cache-Control', 'public, max-age=86400')
  return c.redirect('/favicon.svg', 301)
})
for (const path of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
  app.get(path, async (c) => {
    const r = await c.env.ASSETS.fetch(new URL('/brand/apple-touch-icon.png', c.req.url))
    if (!r.ok) return c.body(null, 404)
    return new Response(r.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' } })
  })
}

// ------------------------------------------------------------------ security.txt (RFC 9116)
// Where to report a security problem: CONTACT_EMAIL (wrangler.jsonc, the address /privacy and /terms give). Expires is
// always about half a year ahead (the RFC asks for less than a year), so the file is as current as the deploy. No
// contact address: no file. Launch audit 12-04 (FashionTube's ce7aefc). While REPO_URL is set (lib/repo.ts), a Policy
// line points at the repository's security policy (GitHub shows SECURITY.md there).
app.get('/.well-known/security.txt', (c) => {
  const contact = (c.env.CONTACT_EMAIL ?? '').trim()
  if (!contact) return c.text('Not found', 404, { 'Cache-Control': 'no-store' })
  const expires = new Date(Date.now() + 180 * 86_400_000)
  expires.setUTCHours(0, 0, 0, 0)
  const lines = [
    `Contact: mailto:${contact}`,
    `Expires: ${expires.toISOString().replace('.000Z', 'Z')}`,
    'Preferred-Languages: en, zh',
    `Canonical: ${publicOrigin(c.env, c.req.url)}/.well-known/security.txt`,
  ]
  const repo = repoUrl(c.env)
  if (repo) lines.push(`Policy: ${repo}/security/policy`)
  c.header('Cache-Control', 'public, max-age=86400')
  return c.text(lines.join('\n') + '\n')
})

/** The published build, per isolate for 5 minutes (none yet: 1 minute) (the value only, never a pending read: see meta() in db.ts). */
let sitemapCache: { at: number; value: Published | null } | null = null
async function currentSitemap(c: C): Promise<Published | null> {
  if (sitemapCache && Date.now() - sitemapCache.at < (sitemapCache.value ? 300_000 : 60_000)) return sitemapCache.value
  const value = await publishedSitemap(c.env.SUBS)
  sitemapCache = { at: Date.now(), value }
  return value
}
const xml = (c: C, body: string, maxAge: number) =>
  c.body(body, 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': `public, max-age=${maxAge}`, 'X-Content-Type-Options': 'nosniff' })

/** GET /sitemap.xml: the index of the published build (404 until the first build is done). */
app.get('/sitemap.xml', async (c) => {
  const p = await currentSitemap(c)
  if (!p) return c.text('not built yet', 404, { 'Cache-Control': 'no-store' })
  return xml(c, indexXml(publicOrigin(c.env, c.req.url), p), 3600)
})

/** GET /sitemaps/<build>/<name>.xml: one child file. A build's files never change; the build before the current one is
 *  kept a day for crawlers holding the older index. */
app.get('/sitemaps/:build/:file', async (c) => {
  const build = c.req.param('build')
  const name = c.req.param('file').replace(/\.xml$/, '')
  if (!BUILD_RE.test(build) || !FILE_RE.test(name)) return c.text('not found', 404)
  const obj = await c.env.SUBS.get(fileKey(build, name))
  if (!obj) return c.text('not found', 404, { 'Cache-Control': 'no-store' })
  return xml(c, withOrigin(await obj.text(), publicOrigin(c.env, c.req.url)), 86400)
})

// ------------------------------------------------------------------ anonymous usage statistics (src/lib/behavior.ts)
// POST /api/b (the browser's beacon, public/beacon.js: always 204) · POST /admin/stats?days=N (the operator's numbers).
// Both use the USERS database only. Mounted before the AI routes, whose /api/* check wants JSON bodies (a beacon is
// text/plain, which needs no preflight).

app.post('/api/b', beaconRoute)
app.post('/admin/stats', statsRoute)

// ------------------------------------------------------------------ agent access (src/access/router.tsx), off unless AGENT_ACCESS=1
// POST /mcp (MCP, Streamable HTTP, stateless) · GET /api/v1/* (the same tools as JSON) · GET /agents · GET /llms.txt
// (the file with the access added) · POST /admin/agent-usage. Off, every one of them steps aside: the 404s as before.
// Mounted before the AI routes, whose /api/* check of POST bodies would otherwise answer a POST to /api/v1 first.

app.route('/', accessRouter(render))

// ------------------------------------------------------------------ accounts (src/account/router.tsx)
// GET /account · GET /api/me · POST /api/auth/start|verify|signout · /api/me/state|export|delete|signout-all. Their own
// database (USERS); nothing there reads DB. While ACCOUNTS_OPEN is not "1" only /api/me answers ({signed_in: false}).

app.route('/', accountRouter(render))

// ------------------------------------------------------------------ passes and invitations (src/passes/router.tsx)
// GET /api/me/pass · POST /api/me/redeem · GET /api/pass/peek · GET /redeem/<code> · GET /i/<code> (POST /admin/passes is
// in ai/router.ts with the other admin routes). 404 while PASSES_OPEN keeps them from this request (passes/gate.ts).

app.route('/', passesRouter(render))

// ------------------------------------------------------------------ Study a subject (src/learn/router.tsx)
// GET /learn · POST /api/learn · GET /learn/c/<id>

app.route('/', learnRouter(render))

// ------------------------------------------------------------------ AI (src/ai/router.ts)
// POST /api/translate · GET /api/summary/:id · POST /api/ask-video · POST /api/ask · GET /ask (page)

app.route('/', aiRouter(render))

// ------------------------------------------------------------------ fallbacks

app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not_found' }, 404) : notFound(c)))
// A busy D1 is 503 + Retry-After, anything else 500 (src/lib/page-cache.ts); the edge cache then serves its kept copy.
app.onError(pageError)

export default app
