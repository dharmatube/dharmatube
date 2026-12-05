// /search: the pure part (only erasable TypeScript, no imports, so `node --test src/search/search.test.mjs` runs it
// directly).
//   isQuestion        a query that reads as a question: the search page mounts the AI answer at once
//   askKind/ASK_KEYS  the "Ask" chips for a keyword query (i18n keys with {name}), by the entity's type
//   pickQueryEntity   the entity the whole query names (any of its names, any language), from the page's entity matches
//   arrangeResults    one ordered result window -> duplicates collapsed, re-ranked with the data's priors (entity tag and
//                     name, the label's essence, a core channel, length), the first 12 composed (searchHead): ≤ 2 per
//                     channel, no channel back to back, very short clips held back (deterministic, so paging stays
//                     stable). The same for every reader: the reader's language orders page 1 after it (index.tsx)
//   rankTopics        the names most common among the top results
//   semanticHits      the late vector results of /api/search/semantic, with its I/O injected (tested with fakes)
//   parseSearchMode   /search ?sort=new &date=week|month|year &len=under4|4-20|over20 (unknown values: the default)
//   walkPick / packWalk   the recent walk the date filters and "Newest" search inside (search/data.ts recentWalk)
//   mergeNewest       candidate lists -> one list, newest first
//   fitsD1Pattern     D1 refuses a LIKE or GLOB pattern over 50 bytes: every pattern built from a visitor's text passes it
// Nothing here looks at YouTube view or like counts (Developer Policies III.E.4): there is no "most viewed" sort.

const ACCENTS = /[\u0300-\u036f]/g

// ---------------------------------------------------------------- question or keywords

/** Words that open a question, per UI language (lower case, compared at the start of the query): en, es, vi. */
const Q_START = [
  // en
  'who', 'what', "what's", 'whats', 'when', 'where', "where's", 'why', 'how', "how's", 'is', 'are', 'was', 'were', 'can', 'could', 'should',
  'which', 'whose', 'does', 'do', 'did', 'will', 'would', 'tell me', 'explain', 'teach me', 'show me',
  // es
  'qué', 'que', 'cómo', 'como', 'cuál', 'cuáles', 'quién', 'quiénes', 'dónde', 'cuándo', 'por qué', 'explica', 'enséñame',
  // vi
  'tại sao', 'vì sao', 'làm sao', 'làm thế nào', 'thế nào', 'ai là', 'cái gì', 'giải thích',
]
const Q_START_RE = new RegExp(`^(?:${Q_START.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=[\\s,]|$)`, 'iu')
/** Question words inside the text (no spaces in CJK and Thai): zh, zh-Hant, ja, ko, th; vi phrases that end a question. */
const Q_INSIDE =
  /怎么|怎麼|如何|什么|什麼|为什么|為什麼|为何|為何|哪|吗|嗎|谁|誰|是否|呢[?？]?$|どう|なぜ|何(?:が|を|は|で|の|か)|どこ|いつ|ですか|ますか|でしょう|とは[?？]?$|무엇|뭐|어떻게|왜|누구|어디|언제|인가요|나요|까요|일까|อะไร|อย่างไร|ทำไม|ไหม|หรือไม่|ใคร|ที่ไหน|เมื่อไร|là gì|thế nào|ra sao/u
const CJK_CHAR = /[぀-ヿ㐀-鿿가-힯฀-๿]/gu

/** Does the query read like a question? It ends with a question mark (also full-width), starts with a question word,
 *  carries a CJK, Thai or Vietnamese question word, or is long (6+ words; 16+ CJK or Thai characters count the same). */
export function isQuestion(raw: string): boolean {
  const q = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/^[¿¡"“'‘(«]+\s*/, '')
  if (!q) return false
  if (/[?？؟]\s*$/.test(q)) return true
  if (Q_START_RE.test(q)) return true
  if (Q_INSIDE.test(q)) return true
  const cjk = q.match(CJK_CHAR)?.length ?? 0
  const words = q.replace(CJK_CHAR, ' ').split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  return words + Math.floor(cjk / 3) >= 6
}

// ---------------------------------------------------------------- "Ask" chips

export type AskKind = 'text' | 'teacher' | 'term' | 'other'
/** Kinds of name with their own chips: a text, a teacher, a subject or practice; anything else (or no entity) is "other". */
export const askKind = (type: string | null | undefined): AskKind =>
  type === 'text' ? 'text' : type === 'teacher' ? 'teacher' : type === 'topic' || type === 'practice' ? 'term' : 'other'

/** May a query become "Ask" chips? Not when it has no letter or digit in any script ("What is 🙏✨?" says nothing), and
 *  not when it reads as markup (a tag, a character reference, a script address): those chips only repeat the noise. The
 *  search itself is unchanged. (FashionTube 45b6467.) */
export function askable(raw: string): boolean {
  const q = String(raw ?? '').normalize('NFKC')
  if (!/[\p{L}\p{N}]/u.test(q)) return false
  return !/[<>]|&#?[a-z0-9]+;|javascript:/i.test(q)
}

/** i18n keys (each with {name}) of the chips for a keyword query, by what the query is. */
export const ASK_KEYS: Record<AskKind, string[]> = {
  text: ['ask.text_about', 'ask.text_traditions', 'ask.text_start'],
  teacher: ['ask.teacher_start', 'ask.teacher_known'],
  term: ['ask.what', 'ask.term_practice'],
  other: ['ask.what', 'ask.start', 'ask.traditions'],
}

// ---------------------------------------------------------------- entity named by the whole query

/** A name or query as compared: NFKC, lower case, accents kept (IAST and Vietnamese marks distinguish names), letters
 *  and digits only, single spaces. */
export const normName = (s: string | null | undefined) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()

export type EntityRow = { slug: string; type: string; name: string; names?: string | null; count: number }

/** Every name an entity row goes by (its display name, its slug as words, each language's name). */
export function namesOf(e: EntityRow): string[] {
  const out = [e.name, e.slug.replace(/-/g, ' ')]
  try {
    const m = e.names ? (JSON.parse(e.names) as Record<string, unknown>) : {}
    for (const v of Object.values(m)) if (typeof v === 'string') out.push(v)
  } catch {
    /* a broken names value: the display name is enough */
  }
  return out
}

/** The entity the whole query names: one of the page's entity matches with a name equal to the query (any language),
 *  with 3+ videos; the most videos first. Nothing for a query that only contains a name among other words. */
export function pickQueryEntity<T extends EntityRow>(query: string, found: T[]): T | null {
  const q = normName(String(query ?? '').replace(/[?？!！.。]+$/, ''))
  if (!q || q.length > 80) return null
  let best: T | null = null
  for (const e of found) {
    if (e.count < 3 || !namesOf(e).some((n) => normName(n) === q)) continue
    if (!best || e.count > best.count) best = e
  }
  return best
}

/** A teacher may lead with their own short clips; for everything else (a text, a subject, no entity) the query is a
 *  concept, and very short clips wait behind substantial talks. */
export const isConceptQuery = (entityType: string | null | undefined) => entityType !== 'teacher'

// ---------------------------------------------------------------- result order

export type Arrangeable = {
  video_id: string
  channel_id: string
  title: string | null
  duration_sec: number | null
  content_type?: string | null
  live_status?: string | null
  /** the channel's layer within its tradition: core | major | listed | watch */
  layer?: string | null
  rank_score?: number | null
  /** the label's essence, 0-3 (3 = essential teaching) */
  essence?: number | null
}

/** Title key for duplicate detection: NFKC, lower case, letters and digits only, single spaces. */
export const normTitle = (s: string | null | undefined) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

const LAYER_RANK: Record<string, number> = { core: 0, major: 1, listed: 2, watch: 3 }
/** b is the better copy of the same video: a channel of a higher layer (core over major …), then the higher rank_score.
 *  Ties keep the one ranked first. */
const betterCopy = (b: Arrangeable, a: Arrangeable) => {
  const ra = LAYER_RANK[a.layer ?? ''] ?? 4
  const rb = LAYER_RANK[b.layer ?? ''] ?? 4
  if (rb !== ra) return rb < ra
  return (b.rank_score ?? 0) > (a.rank_score ?? 0)
}

/**
 * One card per video seen twice: the same channel with the same title (two uploads of one campaign), or the same
 * title and length (±1 s) on two channels (a re-upload). The better channel's copy stays, at the first copy's place.
 */
export function collapseDuplicates<T extends Arrangeable>(list: T[]): T[] {
  const out: T[] = []
  const at = new Map<string, number>()
  for (const v of list) {
    const t = normTitle(v.title)
    const keys = t ? [`c|${v.channel_id}|${t}`] : [`id|${v.video_id}`]
    const d = v.duration_sec ?? 0
    const cross = t.length >= 8 && d > 0 ? [d - 1, d, d + 1].map((x) => `d|${t}|${x}`) : []
    const hit = [...keys, ...cross].map((k) => at.get(k)).find((i) => i != null)
    const own = [...keys, ...(t.length >= 8 && d > 0 ? [`d|${t}|${d}`] : [])]
    if (hit == null) {
      const i = out.push(v) - 1
      for (const k of own) at.set(k, i)
      continue
    }
    if (betterCopy(v, out[hit])) out[hit] = v
    for (const k of own) at.set(k, hit)
  }
  return out
}

/** A very short clip: under 60 s and not a stream. A teaching in under a minute is a quotation, an announcement or a
 *  trailer: it may stay in the results, but substantial talks lead. */
export const isClip = (v: Arrangeable) =>
  (v.duration_sec ?? 0) > 0 && (v.duration_sec ?? 0) < 60 && v.live_status !== 'live' && v.live_status !== 'upcoming'

/** A kind of video held back at the head of a list: it waits until `lead` videos of other kinds are placed. */
export type Hold<T> = { held: (v: T) => boolean; lead: number }

/**
 * The first `first` cards of a ranked list, picked greedily in rank order under four rules: at most `perChannel` per
 * channel, never two of one channel back to back, and each hold (very short clips) waits for its lead.
 * When nothing left fits, the rules give way one by one: back to back first, then the holds, then the channel cap.
 * The rest follows in rank order. Deterministic for the same list, so paging stays stable.
 */
export function composeHead<T extends { channel_id: string }>(list: T[], o: { first?: number; perChannel?: number; holds?: Hold<T>[] } = {}): T[] {
  const first = o.first ?? 12
  const per = o.perChannel ?? 2
  const holds = o.holds ?? []
  const pool = [...list]
  const out: T[] = []
  const n = new Map<string, number>()
  const fits = (v: T, relax: number) => {
    if (relax < 3 && (n.get(v.channel_id) ?? 0) >= per) return false
    if (relax < 1 && out.length && out[out.length - 1].channel_id === v.channel_id) return false
    if (relax < 2) for (const h of holds) if (h.held(v) && out.filter((x) => !h.held(x)).length < h.lead) return false
    return true
  }
  while (out.length < first && pool.length) {
    let i = -1
    for (let relax = 0; relax <= 3 && i < 0; relax++) i = pool.findIndex((v) => fits(v, relax))
    const [v] = pool.splice(Math.max(0, i), 1)
    n.set(v.channel_id, (n.get(v.channel_id) ?? 0) + 1)
    out.push(v)
  }
  return [...out, ...pool]
}

export type RankSignals = {
  /** videos of the window that carry the resolved entity's tag */
  tagged?: Set<string>
  /** the title names the resolved entity (titleNamesEntity) */
  named?: (title: string | null) => boolean
}

/**
 * Re-rank one result window with priors the data has (keyword rank alone favours short titles): the relevance order
 * as a decaying base, plus the resolved entity's tag and its name in the title (the video is about it), the label's
 * essence (3 = an essential teaching), a core channel, a substantial length (3 min+); short clips lose a little.
 * Deterministic for the same window, so paging stays stable. Never YouTube views or likes.
 */
export function rerankWindow<T extends Arrangeable>(list: T[], sig: RankSignals = {}): T[] {
  return list
    .map((v, i) => {
      const tagged = sig.tagged?.has(v.video_id) ?? false
      const named = sig.named?.(v.title) ?? false
      const d = v.duration_sec ?? 0
      const s =
        1 / (1 + i / 8) +
        (tagged && named ? 0.6 : tagged || named ? 0.3 : 0) +
        (v.essence === 3 ? 0.25 : v.essence === 2 ? 0.08 : 0) +
        (v.layer === 'core' ? 0.15 : 0) +
        (d >= 180 ? 0.2 : d > 0 && d < 60 ? -0.35 : 0)
      return { v, i, s }
    })
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.v)
}

/**
 * The search page's order for one result window: duplicates collapsed; re-ranked with the priors above; then the first
 * 12 composed (composeHead): at most 2 per channel, never two of one channel back to back, very short clips held back
 * behind 6 substantial videos (concept queries) or 4 (a teacher).
 */
export function arrangeResults<T extends Arrangeable>(list: T[], o: { concept: boolean; signals?: RankSignals }): T[] {
  return searchHead(rerankWindow(collapseDuplicates(list), o.signals), o.concept)
}

/** The page's head rules (composeHead): the first 12 with at most 2 per channel, never two of one channel back to back,
 *  very short clips behind 6 substantial videos (concept queries) or 4 (a teacher). Run again on page 1 once the
 *  reader's language has chosen its first cards (lib/reader-first.ts, index.tsx): a list already composed stays as it is. */
export const searchHead = <T extends Arrangeable>(list: T[], concept: boolean): T[] =>
  composeHead(list, { first: 12, perChannel: 2, holds: [{ held: isClip, lead: concept ? 6 : 4 }] })

/** Does a title name an entity (any of its names; whole words, accents and case folded; scripts without word spaces
 *  as a substring)? */
export function titleNamesEntity(names: string[]): (title: string | null) => boolean {
  const fold = (x: string) => ` ${x.normalize('NFKD').replace(ACCENTS, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const needles = [...new Set(names.map((n) => fold(n).trim()).filter((n) => n.length >= 2))]
  const NOSPACE = /[぀-ヿ㐀-鿿가-힯฀-๿຀-໿က-႟ក-៿]/u
  return (title) => {
    if (!needles.length) return false
    const t = fold(title ?? '')
    for (const n of needles) if (NOSPACE.test(n) ? t.includes(n) : t.includes(` ${n} `)) return true
    return false
  }
}

// ---------------------------------------------------------------- related names

export type CoRow = EntityRow & { n: number }

/** Names common among the top results (rows: n = how many of them carry it), minus the ones already shown. A name on
 *  half the library (a very broad subject) counts for less than a specific one. */
export function rankTopics<T extends CoRow>(rows: T[], o: { skip: Set<string>; max: number }): T[] {
  const ok = new Set(['teacher', 'text', 'topic', 'practice'])
  return rows
    .filter((r) => r.n >= 2 && ok.has(r.type) && !o.skip.has(r.slug))
    .map((r) => ({ r, s: r.n / Math.pow(Math.max(1, r.count), 0.25) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, o.max)
    .map((x) => x.r)
}

// ---------------------------------------------------------------- D1 pattern limit

/** D1's limit for a LIKE or GLOB pattern, in bytes: a longer one fails the whole query live ("LIKE or GLOB pattern too
 *  complex"; local SQLite has no such limit, so a test against the local copy never shows it). */
export const D1_PATTERN_MAX_BYTES = 50
export const fitsD1Pattern = (pattern: string) => new TextEncoder().encode(pattern).length <= D1_PATTERN_MAX_BYTES

// ---------------------------------------------------------------- late semantic results

export type SemanticState = 'ok' | 'empty' | 'off' | 'cap' | 'timeout' | 'error'
export type SemanticDeps = {
  /** the query vector, waited for up to the route's budget (qvec.queryVectorWithin) */
  vector(): Promise<{ v: number[] | null; state: 'ok' | 'cap' | 'timeout' | 'error' }>
  /** nearest neighbours of a vector (Vectorize, with the page's filters) */
  query(v: number[], n: number): Promise<{ id: string; score: number }[]>
  /** ids the page already shows as cards (its keyword window) */
  shown(): Promise<string[]>
  floor: number
  limit: number
}

/** Vector hits over the relevance floor that the page does not show yet, best first (≤ 2 × limit: the caller drops
 *  unlisted ones while turning them into cards). Never throws. */
export async function semanticHits(d: SemanticDeps): Promise<{ state: SemanticState; ids: string[] }> {
  const [vec, shown] = await Promise.all([d.vector().catch(() => ({ v: null, state: 'error' as const })), d.shown().catch(() => [] as string[])])
  if (!vec.v) return { state: vec.state === 'ok' ? 'error' : vec.state, ids: [] }
  let hits: { id: string; score: number }[]
  try {
    hits = await d.query(vec.v, Math.min(100, Math.max(d.limit * 3, 24)))
  } catch {
    return { state: 'error', ids: [] }
  }
  const skip = new Set(shown)
  const ids: string[] = []
  for (const h of hits) {
    if (h.score < d.floor || skip.has(h.id) || ids.includes(h.id)) continue
    ids.push(h.id)
    if (ids.length >= d.limit * 2) break
  }
  return { state: ids.length ? 'ok' : 'empty', ids }
}

// ---------------------------------------------------------------- sort and filters (/search?sort=&date=&len=)

/** Relevance (the page's composed order, the default) or newest first. Never views or likes (III.E.4). */
export type SearchSort = 'relevance' | 'new'
/** Upload date, rolling: the last 7, 30 or 365 days. */
export type SearchDate = 'any' | 'week' | 'month' | 'year'
/** Length: under 4 minutes, 4 to 20, over 20 (YouTube's buckets). */
export type SearchLen = 'any' | 'under4' | '4-20' | 'over20'
export type SearchMode = { sort: SearchSort; date: SearchDate; len: SearchLen }

export const SEARCH_DATES = ['week', 'month', 'year'] as const
export const SEARCH_LENS = ['under4', '4-20', 'over20'] as const
export const DEFAULT_MODE: SearchMode = { sort: 'relevance', date: 'any', len: 'any' }

const oneOf = <T extends string>(raw: unknown, allowed: readonly T[]): T | null => {
  const s = String(raw ?? '').trim().toLowerCase()
  return (allowed as readonly string[]).includes(s) ? (s as T) : null
}

/** The URL's ?sort= ?date= ?len=; a missing or unknown value is the default (no error). */
export function parseSearchMode(p: { sort?: string | null; date?: string | null; len?: string | null }): SearchMode {
  return { sort: oneOf(p.sort, ['new'] as const) ?? 'relevance', date: oneOf(p.date, SEARCH_DATES) ?? 'any', len: oneOf(p.len, SEARCH_LENS) ?? 'any' }
}
export const isDefaultMode = (m: SearchMode) => m.sort === 'relevance' && m.date === 'any' && m.len === 'any'
export const hasFilter = (m: SearchMode) => m.date !== 'any' || m.len !== 'any'
/** The mode's part of a cache key: '' for the default, so the keys of plain searches stay what they were. */
export const modeKey = (m: SearchMode) => (isDefaultMode(m) ? '' : `${m.sort}.${m.date}.${m.len}`)

/** The page's other filters (tradition, school, spoken language, channel, content type), kept by every link. */
export type SearchFilters = { tradition?: string; school?: string; spoken?: string; handle?: string; type?: string }

/** A /search URL with these filters (the page number dropped: a new order starts at page 1). */
export function searchHref(o: { q: string } & SearchFilters, m: SearchMode): string {
  const sp = new URLSearchParams({ q: o.q })
  if (o.tradition) sp.set('tradition', o.tradition)
  if (o.school) sp.set('school', o.school)
  if (o.spoken) sp.set('spoken', o.spoken)
  if (o.handle) sp.set('channel', o.handle)
  if (o.type) sp.set('type', o.type)
  if (m.sort !== 'relevance') sp.set('sort', m.sort)
  if (m.date !== 'any') sp.set('date', m.date)
  if (m.len !== 'any') sp.set('len', m.len)
  return `/search?${sp}`
}

const DAY_MS = 86_400_000
export const DATE_DAYS: Record<Exclude<SearchDate, 'any'>, number> = { week: 7, month: 30, year: 365 }
/** The upload-date filter's lower bound as videos.published_at stores it (ISO 8601 UTC), or null for any time. */
export const sinceIso = (date: SearchDate, now = Date.now()): string | null =>
  date === 'any' ? null : new Date(now - DATE_DAYS[date] * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z')
/** The same bound in Vectorize metadata (published_at YYYYMMDD): a day wider; cards are checked again. */
export const sinceDayNum = (iso: string) => Number(iso.slice(0, 10).replace(/-/g, ''))

/** Seconds, both ends included. A video without a known length (a live stream) fits no length filter. */
export const LEN_RANGE: Record<Exclude<SearchLen, 'any'>, [number, number]> = { under4: [1, 239], '4-20': [240, 1200], over20: [1201, 1_000_000_000] }
export const lenRange = (len: SearchLen): [number, number] | undefined => (len === 'any' ? undefined : LEN_RANGE[len])
export function fitsLen(sec: number | null | undefined, len: SearchLen): boolean {
  const r = lenRange(len)
  return !r || (sec != null && sec >= r[0] && sec <= r[1])
}
/** A card or candidate inside the upload-date and length filters. */
export const fitsFilters = (v: { published_at: string | null; duration_sec: number | null }, since: string | null, len: SearchLen) =>
  (!since || (v.published_at ?? '') >= since) && fitsLen(v.duration_sec, len)

export type Dated = { video_id: string; published_at: string | null }
export const newestFirst = (a: Dated, b: Dated) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.video_id.localeCompare(b.video_id)
/** Candidate lists -> one list, each video once (its first copy), newest first; ties by id, so paging is stable. */
export function mergeNewest<T extends Dated>(...lists: T[][]): T[] {
  const by = new Map<string, T>()
  for (const list of lists) for (const x of list) if (!by.has(x.video_id)) by.set(x.video_id, x)
  return [...by.values()].sort(newestFirst)
}

// ---- the recent walk: the newest videos (≤ WALK_MAX, the last WALK_DAYS days), the same for every query and kept in KV
// (search/data.ts recentWalk). Date filters and "Newest" find a query's matches among them by FTS rowid, which needs
// only the query's doclist (no rank, no row reads; db.ftsAmongStmt), so they are exact for that span and cheaper than an
// ordinary search. Older matches come from the query's best keyword matches (db.searchPool). The rowid is the exporter's
// 63-bit hash (videos.fts_rowid): it travels as a decimal string, never as a JS number. The walk carries no taxonomy:
// with a tradition, school, spoken-language or type filter the capped keyword search answers instead.

export type WalkRow = { video_id: string; rid: string; published_at: string; duration_sec: number | null; channel_id: string }
/** rows newest first; `from` = the oldest upload time the walk holds every video since */
export type Walk = { at: number; from: string; rows: WalkRow[] }
type PackedWalk = { v: 1; at: number; from: string; ids: string; rid: string[]; t: number[]; d: number[]; ch: number[]; chans: string[] }

const isoOfSec = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
/** Rows as arrays (ids joined: a video id is 11 characters; channels by index): about a third of the objects' size. */
export function packWalk(w: Walk): PackedWalk {
  const rows = w.rows.filter((r) => r.video_id.length === 11 && /^\d+$/.test(r.rid))
  const chans: string[] = []
  const at = new Map<string, number>()
  const ch = rows.map((r) => {
    let i = at.get(r.channel_id)
    if (i == null) at.set(r.channel_id, (i = chans.push(r.channel_id) - 1))
    return i
  })
  return {
    v: 1,
    at: w.at,
    from: w.from,
    ids: rows.map((r) => r.video_id).join(''),
    rid: rows.map((r) => r.rid),
    t: rows.map((r) => Math.floor(Date.parse(r.published_at) / 1000)),
    d: rows.map((r) => r.duration_sec ?? -1),
    ch,
    chans,
  }
}
export function unpackWalk(x: unknown): Walk | null {
  const p = x as Partial<PackedWalk> | null
  if (!p || p.v !== 1 || typeof p.ids !== 'string' || !Array.isArray(p.rid) || !Array.isArray(p.t) || !Array.isArray(p.d) || !Array.isArray(p.ch) || !Array.isArray(p.chans)) return null
  const n = p.rid.length
  if (p.ids.length !== n * 11 || p.t.length !== n || p.d.length !== n || p.ch.length !== n) return null
  const rows: WalkRow[] = []
  for (let i = 0; i < n; i++)
    rows.push({ video_id: p.ids.slice(i * 11, i * 11 + 11), rid: p.rid[i], published_at: isoOfSec(p.t[i]), duration_sec: p.d[i] < 0 ? null : p.d[i], channel_id: p.chans[p.ch[i]] ?? '' })
  return { at: Number(p.at) || 0, from: String(p.from ?? ''), rows }
}

/** The walk's videos inside the page's filters (upload date, length, channel). */
export const walkPick = (w: Walk, o: { since: string | null; len: SearchLen; channelId?: string }): WalkRow[] =>
  w.rows.filter((r) => fitsFilters(r, o.since, o.len) && (!o.channelId || r.channel_id === o.channelId))
/** Does the walk hold every video since `since` (a date filter it can answer alone)? */
export const walkCovers = (w: Walk, since: string | null) => !!since && !!w.from && since >= w.from
