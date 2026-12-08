// What each page reads from its query string, parsed in one place. The routes (index.tsx) read their parameters with
// these functions, and lib/seo.ts builds the canonical address (and with it the edge-cache key) from the same ones, so
// a URL whose parameters a route reads differently from the key (?type=guided-meditation, ?page=2abc, ?page=99999 were
// dropped from the key while the route used them, 11-26) cannot exist. Pure: no D1, no Hono.
import { isVideoType, type VideoType } from './ctype'
import { isTradition, type Tradition } from './db'
import { CHANNEL_MAX_PAGE, clampInt, isSchool, MAX_PAGE } from './format'
import { parseSearchMode, type SearchMode } from '../search/logic'

export const SPOKEN_RE = /^[a-z]{2,3}$/
/** ?spoken=: a primary language subtag (2-3 lower-case letters); anything else is no filter. */
export const spokenOf = (s: string | null | undefined): string | undefined => (s && SPOKEN_RE.test(s) ? s : undefined)
/** ?tradition=: one of the five traditions. */
export const traditionOf = (s: string | null | undefined): Tradition | undefined => (isTradition(s) ? s : undefined)
/** ?type=: one of the 13 per-video content types (lib/ctype, guided-meditation included). */
export const typeOf = (s: string | null | undefined): VideoType | undefined => (isVideoType(s) ? s : undefined)
/** ?school= on /search: a school slug. */
export const schoolOf = (s: string | null | undefined): string | undefined => (isSchool(s) ? s : undefined)
/** ?page=: what the route shows (parseInt: "2abc" and "02" are page 2; 0 and below are page 1). */
export const pageOf = (s: string | null | undefined, max: number): number => clampInt(s, 1, 1, max)
/** ?page= past the last page a list has (finding F5): the route answers 404, and the key is one for all such values
 *  (a 404 is never stored), so ?page=9999 can never be served page 50's copy. */
export const pageBeyond = (s: string | null | undefined, max: number): boolean => Number.parseInt(s ?? '', 10) > max
/** /search ?q=, as the route reads it. */
/** /search ?q=: control characters (NUL, escapes, line breaks…) become spaces before anything reads it (a %00 was written
 *  into the page 16 times and sent to the vector side; launch audit 12-04), then trimmed and cut to 200 characters. */
export const searchQueryOf = (s: string | null | undefined): string =>
  (s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
/** /search ?channel= (a handle), as the route reads it. */
export const channelParamOf = (s: string | null | undefined): string | undefined => (s ?? '').trim().slice(0, 100) || undefined
export const searchModeOf = (sp: { get(k: string): string | null }): SearchMode => parseSearchMode({ sort: sp.get('sort'), date: sp.get('date'), len: sp.get('len') })

/** Pages of a series' list (60 a page). */
export const SERIES_MAX_PAGE = 100

type Params = { get(k: string): string | null }
type Read = (sp: Params, path: string) => [name: string, value: string | undefined][]
const pageParam = (sp: Params, max: number): [string, string | undefined] => {
  if (pageBeyond(sp.get('page'), max)) return ['page', 'beyond']
  const p = pageOf(sp.get('page'), max)
  return ['page', p > 1 ? String(p) : undefined]
}
const SEARCH: Read = (sp) => {
  const m = searchModeOf(sp)
  return [
    ['q', searchQueryOf(sp.get('q')) || undefined],
    ['school', schoolOf(sp.get('school'))],
    ['tradition', traditionOf(sp.get('tradition'))],
    ['channel', channelParamOf(sp.get('channel'))],
    ['spoken', spokenOf(sp.get('spoken'))],
    ['type', typeOf(sp.get('type'))],
    ['sort', m.sort === 'relevance' ? undefined : m.sort],
    ['date', m.date === 'any' ? undefined : m.date],
    ['len', m.len === 'any' ? undefined : m.len],
    pageParam(sp, MAX_PAGE),
  ]
}
/** An entity page: the page number counts only in one tradition's list (the other views have no pages). */
const ENTITY: Read = (sp) => {
  const tradition = traditionOf(sp.get('tradition'))
  return [['spoken', spokenOf(sp.get('spoken'))], ['tradition', tradition], ['type', typeOf(sp.get('type'))], tradition ? pageParam(sp, MAX_PAGE) : ['page', undefined]]
}
/** /s/<school>: ?view=channels lists channels (no type filter there). */
const SCHOOL: Read = (sp) => {
  const channels = sp.get('view') === 'channels'
  return [['view', channels ? 'channels' : undefined], ['type', channels ? undefined : typeOf(sp.get('type'))], pageParam(sp, MAX_PAGE)]
}
/** /c/<x>: a content type's line (any ?view= there answers a redirect, so it keeps its own key), else a channel. */
const C_PAGE: Read = (sp, path) => {
  const h = decodeURIComponent(path.slice(3))
  if (isVideoType(h)) return [['view', sp.get('view') ? '1' : undefined], pageParam(sp, MAX_PAGE)]
  return [['type', typeOf(sp.get('type'))], pageParam(sp, CHANNEL_MAX_PAGE)]
}
const NONE: Read = () => []

/** Every page the edge cache keeps, with what it reads (lib/page-cache via index.tsx CACHEABLE). Paths not listed read
 *  nothing from the query string as far as the canonical address is concerned. */
const PAGES: [RegExp, Read][] = [
  [/^\/search$/, SEARCH],
  [/^\/(?:text|topic|practice|teacher)\/[^/]+$/, ENTITY],
  [/^\/s\/[a-z-]+$/, SCHOOL],
  [/^\/c\/[^/]+$/, C_PAGE],
  [/^\/tradition\/[^/]+$/, (sp) => [['type', typeOf(sp.get('type'))], pageParam(sp, MAX_PAGE)]],
  [/^\/language\/[^/]+$/, (sp) => [['tradition', traditionOf(sp.get('tradition'))], ['type', typeOf(sp.get('type'))], pageParam(sp, MAX_PAGE)]],
  [/^\/series\/[^/]+$/, (sp) => [pageParam(sp, SERIES_MAX_PAGE)]],
]

/** The parameters this page reads, each as the route parses it, in a fixed order; defaults and anything the route
 *  ignores are left out. */
export function pageParams(path: string, sp: Params): [string, string][] {
  const read = PAGES.find(([re]) => re.test(path))?.[1] ?? NONE
  let pairs: [string, string | undefined][]
  try {
    pairs = read(sp, path)
  } catch {
    pairs = [] // a path that does not decode (a malformed %): the route answers 404 for it
  }
  return pairs.filter((p): p is [string, string] => p[1] !== undefined)
}

/** Pages search engines are asked not to index (finding F7): search results and answers, the visitor's own pages
 *  (kept in their browser), and every filtered view of a list (any parameter the page reads other than ?page=: a
 *  spoken language, a tradition, a content type, ?view=channels). Paged lists stay indexable. */
const NOINDEX_PATHS = /^\/(?:search|ask|later|history|foryou)$/
export function noindexPage(path: string, sp: Params): boolean {
  if (NOINDEX_PATHS.test(path)) return true
  return pageParams(path, sp).some(([k]) => k !== 'page')
}

/** path + only what the page reads ("/tradition/mahayana?type=qa&page=2"). */
export function canonicalPath(here: string): string {
  const u = new URL(here || '/', 'https://x')
  const qs = new URLSearchParams(pageParams(u.pathname, u.searchParams)).toString()
  return u.pathname + (qs ? `?${qs}` : '')
}

// ---------------------------------------------------------------- the language versions of a page
// One path per page; ?lang=<code> is the address of each interface language's version (finding F1). English, the
// language a visitor with no cookie and no Accept-Language (a crawler) gets, has the bare address; the other seven keep
// ?lang= in their canonical address and in the hreflang alternates. The edge-cache key carries the resolved language in
// __lang instead, so the bare address and ?lang= share one stored copy per language.

/** The interface language of the bare address. */
export const DEFAULT_LANG = 'en'

/** A canonical path (canonicalPath) as the address of one language's version: ?lang= added unless it is the default. */
export function langAddress(path: string, lang: string): string {
  if (!lang || lang === DEFAULT_LANG) return path
  return `${path}${path.includes('?') ? '&' : '?'}lang=${encodeURIComponent(lang)}`
}

/** Bumped when the key's shape changes, so copies stored under the old shape stop being found (k2, 11-27: the old key
 *  dropped ?type=guided-meditation and non-canonical ?page= values, so a plain page may hold a filtered list). */
export const EDGE_KEY_V = 'k2'

/** The edge-cache key of a page: its canonical address plus what else the HTML depends on (interface language, rail
 *  layout, the version of the page output). */
export function edgeKey(url: URL, o: { lang: string; rail: 'mini' | 'full'; v: string; accounts?: boolean; ai?: string; stats?: boolean }): URL {
  const k = new URL(url.origin + canonicalPath(url.pathname + url.search))
  k.searchParams.set('__lang', o.lang)
  k.searchParams.set('__rail', o.rail)
  k.searchParams.set('__v', `${EDGE_KEY_V}.${o.v}`)
  // accounts open: pages carry the account button (absent while closed, so the keys stay what they were)
  if (o.accounts) k.searchParams.set('__a', '1')
  // the AI's entrances (ai/entry.ts gateTag): a page made under one setting of AI_COMPANION / AI_FLOAT is never served
  // under another ('' while both are off: the keys as before)
  if (o.ai) k.searchParams.set('__ai', o.ai)
  // the usage statistics off (BEHAVIOR_LOG "off"): pages without the beacon (on, the default, keeps the keys as they were)
  if (o.stats === false) k.searchParams.set('__bh', '0')
  return k
}
