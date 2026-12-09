// Agent access: the 9 tools' reads. No language model is called here (the connecting agent's own model reasons); the
// only model call is a query embedding for search by meaning, through the path the /search page uses (ai/qvec.ts:
// edge-cached 30 days, the daily cap SEARCH_VECTOR_DAILY_MAX shared with /search, a 2-second budget; ai/vector.ts
// getIndex with `capped`).
//
// D1 has little headroom (docs/RUNBOOK.md), so every read below is an existing bounded, index-driven statement (lib/db.ts,
// ai/retrieve.ts, learn/build.ts) and every result is kept in KV (PAGE_DATA, else RL) by its normalized arguments
// (lib/kv-swr.ts): a repeated call costs D1 nothing. The router (./router.tsx) runs each call through the site guard
// (lib/guard.ts) with its own weight.
//   tool            reads                                                                  KV key               fresh / kept
//   search_videos   the curator's hybrid search (FTS bounded + Vectorize, ai/vector.ts),     ag1:s:<emb>:<hash>   10 min / 6 h
//                   hydrate ≤ 120 by pk                                                     (not kept: vector late or failed)
//   get_video       videoFull (pk), videoEntities (≤ 24), related (the watch page's, 8),     ag1:v:<id>           6 h / 2 d
//                   seriesById (pk)
//   get_name        resolve: a slug by pk, the glossary (memory), searchEntities (≤ 8, LIKE  ag1:nr:<hash>        1 d / 2 d
//                   under 50 bytes); data: entityTraditions (≤ 16), nameSampleStmt (≤ 2 x    ag1:n:<type>:<slug>  6 h / 2 d
//                   60 rows by the rank index), videosByIds (≤ 24 by pk)                    (large names share a refresh slot)
//   list_names      topEntities | entitiesOfTradition | searchEntities (≤ 40)                ag1:ln:<hash>        6 h / 2 d
//   get_channel     channel by id / handle / name; channelBest (≤ 12)                        ag1:c2:<hash>        1 h / 1 d
//   get_series      seriesById (pk), seriesVideos (≤ 60 by idx_videos_series)                 ag1:sr:<id>          6 h / 2 d
//   define_term     the glossary (memory); the entity by pk; nameSampleStmt (≤ 2 x 12 rows)  ag1:t:<hash>         1 d / 2 d
//   learning_path   learn/build.ts buildCourse, the /learn page's own planner (bounded,      ag1:lp:<emb>:<hash>  12 h / 3 d
//                   one search); at most AGENT_PATHS_DAY new plans a day (limits.ts)         (not kept: capped)
//   library_guide   meta (cached per isolate), taxonomyStats (one GROUP BY over channels,    ag1:guide            1 d / 2 d
//                   cached per isolate)
// Lists keep up to MAX_RESULTS in KV; the call's `limit` cuts the answer. Never YouTube views or likes (shape.ts).
//
// Safety, before any read and before the cache (the rules of the site's own AI, ai/safety.ts): a crisis message gets the
// help text and nothing else (no talks, no cache, no demand record); distress keeps talks about death and dying out of
// the answer and puts the help lines first; medication, quotes and restricted practice get the fixed notes. A request
// that names a teacher or group the library leaves out (ai/sources/excluded.ts) gets no talks. Restricted videos (they
// need empowerment or transmission) are never listed, as the curator never shows them; get_video says only that one is.
// Rows that name an excluded teacher or group in their titles or channel are dropped everywhere (learn/build.ts
// excludedRow, the second fence after the export's).
import { SITE_NAME as LIBRARY_NAME } from '../lib/brand'
import * as q from '../lib/db'
import { VIDEO_TYPES } from '../lib/ctype'
import { SCHOOLS } from '../lib/format'
import { keyHash, swr, type SwrCtx } from '../lib/kv-swr'
import { anchorsOf, isRelevant } from '../ai/ask-terms'
import { CONTENT_NAMES, SCHOOL_NAMES } from '../ai/embed-text'
import { EMBED_DIMS, EMBED_MODEL } from '../ai/embed-model'
import { fold, lookupEntry, renderingOf, type GlossaryEntry } from '../ai/glossary'
import { diversify, ownFirst, rerankByEssence } from '../ai/rank'
import { hydrate, passesFilters, type Filters, type VideoRow } from '../ai/retrieve'
import { answerLang, classifyMessage, crisisText, deathTitled, helpLang, noticesFor } from '../ai/safety'
import { mentionsExcluded } from '../ai/sources/excluded'
import { ownSpoken } from '../ai/tools'
import type { AiBindings } from '../ai/types'
import { getIndex, VectorizeIndex } from '../ai/vector'
import { buildCourse, excludedRow } from '../learn/build'
import type { Stage } from '../learn/logic'
import { MAX_RESULTS, TRADITION_SLUGS, type ChannelArgs, type ListNamesArgs, type NameArgs, type PathArgs, type SearchArgs, type SeriesArgs, type TermArgs, type VideoArgs } from './defs'
import { agentLimits, takePathBuild, type LimitCtx, type Limits, type WantedKind } from './limits'
import { channelOut, channelUrl, LEVEL_WORDS, nameOut, publicVideo, seriesOut, subtitleLangs, SUMMARY_LIST, SUMMARY_MAX, videoOut, type VideoIn, type VideoOut } from './shape'

/** env: the bindings (DB already guarded by the router); site: the public origin every link is written on; kv: where
 *  results are kept (PAGE_DATA, else RL); limits: the counters' KV (RL) for the daily cap on new study plans. */
export type Ctx = { env: AiBindings; host: string; site: string; now: number; kv: KVNamespace; limits: LimitCtx; waitUntil(p: Promise<unknown>): void }
/** data = the tool's answer; status 404 = "not in the library" (a normal answer for the model, 404 on the HTTP API);
 *  wanted = a question the library answered poorly (the demand list, limits.ts). */
export type RunOut = { data: Record<string, unknown>; status?: 200 | 404; wanted?: { kind: WantedKind; term: string } }

const H = 3600
const sctx = (c: Ctx): SwrCtx => ({ kv: c.kv, waitUntil: c.waitUntil })
const norm = (s: string | undefined) => (s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
const hashOf = (v: unknown) => keyHash(JSON.stringify(v))

/** D1 refused the work (overloaded, or the site guard said so): the call answers "busy" instead of "nothing found". */
const BUSY = /D1 DB is overloaded|Too many requests queued|queued for too long|Network connection lost|D1 DB reset/i
export class AgentBusy extends Error {
  constructor(why: string) {
    super(`D1 DB is overloaded (agent access: ${why})`)
    this.name = 'AgentBusy'
  }
}
/** The same database, remembering whether a read failed because D1 was busy (reads some callers swallow). */
function watched(db: D1Database) {
  const seen = { busy: false }
  return { db: q.watchD1(db, (err) => void (BUSY.test(String((err as Error)?.message ?? err)) && (seen.busy = true))), seen }
}

// ---------------------------------------------------------------- safety and the second fence

const CRISIS_NOTE = 'Give this text to the person now, exactly as it is. No talks are offered for this message.'
const EXCLUDED_NOTE = `${LIBRARY_NAME} leaves this teacher or group out of its library on purpose (its written standard), so it offers no talks by or about them. Do not recommend them.`
const RESTRICTED_NOTE =
  'This talk teaches a practice that needs a qualified teacher and the proper empowerment or transmission. DharmaTube does not offer it to agents beyond this line: point the person to public introductory talks and to a qualified teacher.'

type Screened = { stop?: RunOut; distress: boolean; notices: string[] }
/** What the words ask for, before any read: a crisis (help, nothing else), an excluded teacher or group (no talks), or
 *  the notes and the distress filter for the answer (ai/safety.ts, as the site's own AI applies them). */
function screen(text: string): Screened {
  const f = classifyMessage(text)
  if (f.crisis) return { stop: { data: { safety: 'crisis', help: crisisText(helpLang(text, 'en')), note: CRISIS_NOTE } }, distress: false, notices: [] }
  if (mentionsExcluded(text).length) return { stop: { data: { excluded: true, note: EXCLUDED_NOTE } }, distress: false, notices: [] }
  return { distress: f.distress, notices: noticesFor(f, answerLang(text, 'en')) }
}
/** The notes a screened request carries in its answer. */
const notes = (s: Screened) => ({ ...(s.distress ? { safety: 'distress' } : {}), ...(s.notices.length ? { notices: s.notices } : {}) })
/** The demand list's record of words the library answered poorly; never words that got help lines (distress). */
const wanted = (s: Screened, thin: boolean, kind: WantedKind, term: string) => (thin && !s.distress ? { wanted: { kind, term } } : {})

/** A row an agent may be shown: not restricted, not naming an excluded teacher or group. */
const listable = (r: { restricted?: number | null; title?: string | null; title_en?: string | null; channel_name?: string | null }) => !r.restricted && !excludedRow(r)
/** About death or dying by its titles (kept from a caller in distress, as agent.ts aboutDeath). */
const aboutDeath = (r: { title?: string | null; title_en?: string | null; title_zh?: string | null }) => deathTitled([r.title, r.title_en, r.title_zh].filter(Boolean).join('\n'))
/** The stored list as it leaves: in distress without the talks about death, and without the KV-only marks. */
const out = (list: VideoOut[], distress: boolean) => list.filter((v) => !(distress && v._d)).map(publicVideo)

const SITE_NAME = (e: q.Entity) => q.entityName(e, 'en')

// ---------------------------------------------------------------- channels

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/

/** A channel by id, @handle, a YouTube or DharmaTube channel link, a bare handle, or (last) its name. */
export async function resolveChannel(db: D1Database, input: string): Promise<q.Channel | null> {
  let t = input.trim()
  try {
    t = decodeURIComponent(t)
  } catch {
    /* keep as typed */
  }
  const fromUrl = /(?:youtube\.com\/channel|\/c)\/(UC[A-Za-z0-9_-]{22})/i.exec(t)?.[1] ?? /(?:youtube\.com|\/c)\/(@[\w.-]+)/i.exec(t)?.[1]
  if (fromUrl) t = fromUrl
  if (CHANNEL_ID.test(t)) return q.channelById(db, t)
  if (t.startsWith('@')) return q.channelByHandle(db, t)
  if (/^[\w.-]{3,40}$/.test(t)) {
    const h = await q.channelByHandle(db, t)
    if (h) return h
  }
  return (await q.searchChannels(db, t, undefined, 1))[0] ?? null
}

/** get_channel's KV key. ag1:c: until 12-08: a channel kept under it still carries its band, so it is never read again
 *  (it expires within a day of the change). */
const CHANNEL_KEY = 'ag1:c2:'

export async function runChannel(c: Ctx, a: ChannelArgs): Promise<RunOut> {
  type D = { found: boolean; channel?: ReturnType<typeof channelOut>; best?: VideoOut[] }
  const d = await swr<D>(sctx(c), `${CHANNEL_KEY}${await hashOf(norm(a.channel))}`, { freshS: H, keepS: 24 * H, keep: (x) => x.found }, async () => {
    const ch = await resolveChannel(c.env.DB, a.channel)
    if (!ch || excludedRow({ channel_name: ch.name })) return { found: false }
    const best = (await q.channelBest(c.env.DB, ch.channel_id, 12)).filter(listable)
    return { found: true, channel: channelOut(c.site, ch), best: best.map((v) => videoOut(c.site, v, { summary: SUMMARY_LIST, death: aboutDeath(v) })) }
  })
  if (!d.found || !d.channel) return { status: 404, data: { found: false, channel: a.channel, note: `Not a channel in the ${LIBRARY_NAME} library. search_videos with the channel filter, or get_name for a teacher, may still help.` } }
  return { data: { found: true, ...d.channel, best: out(d.best ?? [], false).slice(0, a.limit) } }
}

// ---------------------------------------------------------------- search

type SearchData = { search: string; results: VideoOut[]; note?: string; complete: boolean }

export async function runSearch(c: Ctx, a: SearchArgs): Promise<RunOut> {
  const s = screen(a.query)
  if (s.stop) return s.stop
  const key = `ag1:s:${EMBED_MODEL}:${EMBED_DIMS}:${await hashOf([norm(a.query), a.tradition ?? '', a.school ?? '', a.type ?? '', a.spoken ?? '', norm(a.channel), a.beginner ? 1 : 0, a.since ?? 0])}`
  const d = await swr<SearchData>(sctx(c), key, { freshS: 600, keepS: 6 * H, keep: (x) => x.complete }, () => loadSearch(c, a))
  const results = out(d.results, s.distress).slice(0, a.limit)
  return {
    data: { query: a.query, search: d.search, ...notes(s), results, ...(d.note ? { note: d.note } : {}) },
    // the demand list: what the library found fewer than 3 talks for (whatever limit the caller asked for)
    ...wanted(s, d.results.length < 3, 'search', a.query),
  }
}

/**
 * The curator's search (ai/tools.ts search_videos) with the query vector capped: keywords in the asker's language (the
 * query's script) and meaning, fused (ai/vector.ts), the asker's spoken language three places in four (rank.ts
 * ownFirst), ranked by relevance and the library's essence labels, then only the talks on the question (ask-terms.ts
 * isRelevant: close in meaning, or naming the subject), at most two per channel.
 */
async function loadSearch(c: Ctx, a: SearchArgs): Promise<SearchData> {
  const w = watched(c.env.DB)
  const db = w.db
  const f: Filters = { noRestricted: true }
  if (a.tradition) f.tradition = a.tradition
  if (a.school) f.schools = [a.school]
  if (a.spoken) f.origLang = a.spoken
  if (a.since) f.since = a.since
  if (a.beginner) f.maxLevel = 1
  if (a.channel) {
    const ch = await resolveChannel(db, a.channel)
    if (!ch || excludedRow({ channel_name: ch.name })) return { search: 'none', results: [], note: `The channel "${a.channel}" is not in the library (get_channel finds channels by name).`, complete: true }
    f.channelId = ch.channel_id
  }
  const index = getIndex({ ...c.env, DB: db }, c.host, { waitUntil: c.waitUntil })
  const lang = answerLang(a.query, 'en')
  const own = f.origLang || f.channelId ? '' : ownSpoken(lang)
  const res = await index.search(a.query, f, MAX_RESULTS, { embedTokens: 0 }, { lang, bounded: true, ...(own ? { own } : {}) })
  if (w.seen.busy) throw new AgentBusy('search read refused')
  // keyword hits that only matched the filters (no word matched) say nothing about the question: kept only beside
  // meaning hits, where the relevance check below decides
  const ids = res.note && !res.scores ? [] : res.ids
  const ownIds = res.note ? [] : (res.own ?? [])
  const rows = await hydrate(db, [...ids, ...ownIds])
  if (w.seen.busy) throw new AgentBusy('rows refused')
  for (const [id, r] of rows) if (!listable(r) || !passesFilters(r, f) || (a.type && r.content_type !== a.type)) rows.delete(id)
  const ranked = (list: string[]) => rerankByEssence(list, rows)
  const merged = ownIds.length ? ownFirst(ranked(ownIds), ranked(ids), (r) => r.video_id) : ranked(ids)
  const anchors = anchorsOf(a.query)
  const gated = anchors.phrases.length > 0 || anchors.words.length > 0 || (anchors.teachers?.length ?? 0) > 0
  const close = (r: VideoRow) => res.scores?.[r.video_id] != null && res.floor != null && res.scores[r.video_id] >= res.floor
  const kept = gated ? merged.filter((r) => isRelevant(r, anchors, res.scores?.[r.video_id], res.floor)) : merged
  const picked = diversify(kept, (r) => r.channel_id, f.channelId ? MAX_RESULTS : 2, MAX_RESULTS)
  const why = (r: VideoRow) => [close(r) ? 'close in meaning' : '', gated && isRelevant(r, anchors) ? 'names the subject' : ''].filter(Boolean).join('; ') || 'matches the words'
  const state = index instanceof VectorizeIndex ? (index.vectorState ?? (res.scores ? 'ok' : 'empty')) : 'off'
  return {
    search: res.scores ? 'keyword + meaning' : 'keyword',
    results: picked.map((r) => videoOut(c.site, r, { summary: SUMMARY_LIST, why: why(r), death: aboutDeath(r) })),
    ...(picked.length ? {} : { note: merged.length ? 'No talk in the library is clearly about this (the nearest ones are about other things).' : 'Nothing in the library matches this.' }),
    complete: state !== 'timeout' && state !== 'error',
  }
}

// ---------------------------------------------------------------- one video

const ENTITY_KEYS: Record<string, 'teachers' | 'texts' | 'topics' | 'practices'> = { teacher: 'teachers', text: 'texts', topic: 'topics', practice: 'practices' }

export async function runVideo(c: Ctx, a: VideoArgs): Promise<RunOut> {
  type D = { found: boolean; partial?: boolean; video?: Record<string, unknown> }
  const d = await swr<D>(sctx(c), `ag1:v:${a.id}`, { freshS: 6 * H, keepS: 48 * H, keep: (x) => x.found && !x.partial }, async () => {
    const db = c.env.DB
    const v = await q.videoFull(db, a.id)
    if (!v || excludedRow(v)) return { found: false }
    const base = videoOut(c.site, v)
    if (v.restricted) return { found: true, video: { found: true, id: base.id, title: base.title, url: base.url, youtube: base.youtube, ...(base.channel ? { channel: base.channel } : {}), restricted: true, note: RESTRICTED_NOTE } }
    let partial = false
    const [ents, rel, series] = await Promise.all([
      q.videoEntities(db, a.id),
      q.related(db, a.id, v.channel_id, 8, v).catch((err) => {
        console.error('agent related', a.id, String(err).slice(0, 160))
        partial = true
        return [] as q.VideoCard[]
      }),
      v.series_id ? q.seriesById(db, v.series_id).catch(() => null) : Promise.resolve(null),
    ])
    const names: Record<string, { name: string; slug: string; url: string }[]> = {}
    for (const e of ents) {
      if (mentionsExcluded(`${e.name} ${e.names ?? ''}`).length) continue
      const k = ENTITY_KEYS[e.type]
      if (k) (names[k] ??= []).push({ name: SITE_NAME(e), slug: e.slug, url: nameOut(c.site, e).url })
    }
    return {
      found: true,
      partial,
      video: {
        found: true,
        ...videoOut(c.site, v, { summary: SUMMARY_MAX }),
        channel_url: channelUrl(c.site, { handle: v.channel_handle, channel_id: v.channel_id }),
        ...subtitleLangs(v),
        ...names,
        ...(series && !excludedRow({ title: series.title, channel_name: series.channel_name }) && series.n_videos > 1
          ? { series: { ...seriesOut(c.site, series), ...(v.series_part != null ? { part: v.series_part } : {}) } }
          : {}),
        related: rel.filter(listable).map((r) => publicVideo(videoOut(c.site, r))),
      },
    }
  })
  if (!d.found || !d.video) return { status: 404, data: { found: false, id: a.id, note: `This video is not in the ${LIBRARY_NAME} library (it may well be on YouTube: the library holds chosen channels only).` } }
  return { data: d.video }
}

// ---------------------------------------------------------------- names: teachers, texts, topics, practices

type Resolved = { best: q.Entity | null; others: q.Entity[] }
/** Any of the name's spellings (its stored name and its name in each language), folded (case and accents). */
const spellings = (e: q.Entity) => {
  const all = [e.name]
  try {
    const m = e.names ? (JSON.parse(e.names) as Record<string, unknown>) : {}
    for (const v of Object.values(m)) if (typeof v === 'string') all.push(v)
  } catch {
    /* the stored name only */
  }
  return all.map((s) => fold(s).replace(/\s+/g, ' ').trim()).filter(Boolean)
}
const allowedName = (e: q.Entity) => !mentionsExcluded(`${e.name} ${e.names ?? ''}`).length

/**
 * The name the words mean: a slug as written (by primary key), the glossary's entry for them (the same name in any
 * language or script), or a name in the names table whose spelling is the words; failing those, the names that contain
 * the words are other_matches (the caller asks the user, or calls again with a slug).
 */
async function resolveName(c: Ctx, name: string, type?: string): Promise<Resolved> {
  return swr<Resolved>(sctx(c), `ag1:nr:${await hashOf([norm(name), type ?? ''])}`, { freshS: 24 * H, keepS: 48 * H }, async () => {
    const db = c.env.DB
    const t = name.normalize('NFC').trim()
    const fits = (e: q.Entity | null): e is q.Entity => !!e && (!type || e.type === type) && e.count >= 1 && allowedName(e)
    if (/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(t) && t.length <= 80) {
      const e = type ? await q.entity(db, type, t) : await q.entityBySlug(db, t)
      if (fits(e)) return { best: e, others: [] }
    }
    const g = lookupEntry(t)
    const found = await q.searchEntities(db, t, 8, type)
    if (g) {
      const e = g.kind === 'text' ? await q.entity(db, 'text', g.slug) : g.kind === 'teacher' ? await q.entity(db, 'teacher', g.slug) : type ? await q.entity(db, type, g.slug) : await q.entityBySlug(db, g.slug)
      // the glossary matched the words as a whole, not one word inside a longer name
      if (fits(e) && spellingsOfEntry(g).includes(fold(t).replace(/\s+/g, ' '))) return { best: e, others: found.filter((x) => fits(x) && !(x.type === e.type && x.slug === e.slug)).slice(0, 5) }
    }
    const want = fold(t).replace(/\s+/g, ' ')
    const ok = found.filter(fits)
    const best = ok.find((e) => spellings(e).includes(want)) ?? null
    return { best, others: ok.filter((e) => e !== best).slice(0, 5) }
  })
}
/** A glossary entry's spellings, folded as the names are. */
const spellingsOfEntry = (g: GlossaryEntry) => [g.skt, g.pali, ...g.renderings, ...g.extra.map((x) => x.replace(/^(vi|ja|es):/, ''))].filter(Boolean).map((s) => fold(s).replace(/\s+/g, ' ').trim())

type NameData = { head: Record<string, unknown>; top: VideoOut[] }
/** The name's best talks: its best links by rank (db.nameSampleStmt: the rank index, unrestricted and published), at
 *  most two per channel, then their cards by primary key. */
async function bestOf(c: Ctx, e: { type: string; slug: string }, sample: number, n: number): Promise<VideoOut[]> {
  const db = c.env.DB
  const rows = ((await q.nameSampleStmt(db, e.type, e.slug, sample).all<{ video_id: string; channel_id: string; rank_score: number; published_at: string | null }>()).results ?? []).sort(
    (x, y) => (y.rank_score ?? 0) - (x.rank_score ?? 0) || String(y.published_at ?? '').localeCompare(String(x.published_at ?? '')),
  )
  const ids = diversify(rows, (r) => r.channel_id, 2, n * 2).map((r) => r.video_id)
  const cards = (await q.videosByIds(db, ids)).filter(listable).slice(0, n)
  return cards.map((v) => videoOut(c.site, v, { summary: SUMMARY_LIST, death: aboutDeath(v) }))
}

async function nameData(c: Ctx, e: q.Entity): Promise<NameData> {
  const spacing = e.count > 1000 ? { name: 'agent-name', everyS: 20 } : undefined
  return swr<NameData>(sctx(c), `ag1:n:${e.type}:${e.slug}`, { freshS: 6 * H, keepS: 48 * H, spacing }, async () => {
    const [traditions, top] = await Promise.all([q.entityTraditions(c.env.DB, e.type, e.slug), bestOf(c, e, 60, 12)])
    const definition = (e.gloss_en || e.gloss_zh || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    return {
      head: {
        found: true,
        ...nameOut(c.site, e),
        ...(e.type === 'teacher' || e.type === 'text' ? { ...(e.tradition ? { tradition: e.tradition } : {}), ...(e.school ? { school: e.school } : {}) } : {}),
        ...(e.type === 'teacher' && e.years ? { years: e.years } : {}),
        ...(definition ? { definition, definition_from: e.gloss_en ? 'the glossary (English)' : 'the glossary (Chinese)' } : {}),
        traditions: traditions.filter((x) => x.count > 0).map((x) => ({ tradition: x.tradition, videos: x.count })),
      },
      top,
    }
  })
}

/** found: false, and the names closest to the words when there are some (the caller can ask the user or call one). */
function nameNotFound(c: Ctx, s: Screened, name: string, r: Resolved, more = ''): RunOut {
  const note = r.others.length ? `Not one name in the library; other_matches are the closest names. Ask the user which one they meant, or call again with its slug.${more}` : `Not a name in the library.${more}`
  return { status: 404, data: { found: false, name, note, ...notes(s), ...(r.others.length ? { other_matches: r.others.map((e) => nameOut(c.site, e, {}, false)) } : {}) }, ...wanted(s, true, 'name', name) }
}

export async function runName(c: Ctx, a: NameArgs): Promise<RunOut> {
  const s = screen(a.name)
  if (s.stop) return s.stop.data.excluded ? { status: 404, data: { found: false, name: a.name, ...s.stop.data } } : s.stop
  const r = await resolveName(c, a.name, a.type)
  if (!r.best) return nameNotFound(c, s, a.name, r, ' search_videos may still find talks that mention it.')
  const d = await nameData(c, r.best)
  return { data: { ...d.head, ...notes(s), top: out(d.top, s.distress).slice(0, a.limit), ...(r.others.length ? { other_matches: r.others.map((e) => nameOut(c.site, e, {}, false)) } : {}) } }
}

export async function runListNames(c: Ctx, a: ListNamesArgs): Promise<RunOut> {
  if (a.query) {
    const s = screen(a.query)
    if (s.stop) return s.stop
  }
  type D = { names: ReturnType<typeof nameOut>[] }
  const key = `ag1:ln:${await hashOf([a.type, a.tradition ?? '', norm(a.query)])}`
  const d = await swr<D>(sctx(c), key, { freshS: 6 * H, keepS: 48 * H }, async () => {
    const db = c.env.DB
    const rows = a.query
      ? (await q.searchEntities(db, a.query, 40, a.type)).filter((e) => !a.tradition || !e.tradition || e.tradition === a.tradition)
      : a.tradition
        ? (await q.entitiesOfTradition(db, a.tradition, a.type, 40)).map((e) => ({ ...e, count: e.tradition_count ?? e.count }))
        : await q.topEntities(db, a.type, 40)
    return { names: rows.filter(allowedName).slice(0, MAX_RESULTS).map((e) => nameOut(c.site, e, {}, false)) }
  })
  return {
    data: {
      type: a.type,
      ...(a.tradition ? { tradition: a.tradition } : {}),
      ...(a.query ? { query: a.query } : {}),
      order: a.tradition && !a.query ? 'most talks in this tradition first' : 'most talks first',
      names: d.names.slice(0, a.limit),
      ...(d.names.length ? {} : { note: 'No names found. get_name and search_videos take other spellings.' }),
    },
  }
}

// ---------------------------------------------------------------- series

export async function runSeries(c: Ctx, a: SeriesArgs): Promise<RunOut> {
  type D = { found: boolean; series?: ReturnType<typeof seriesOut>; parts?: VideoOut[]; left?: number }
  const d = await swr<D>(sctx(c), `ag1:sr:${a.id}`, { freshS: 6 * H, keepS: 48 * H, keep: (x) => x.found }, async () => {
    const db = c.env.DB
    const s = await q.seriesById(db, a.id)
    if (!s || excludedRow({ title: s.title, channel_name: s.channel_name })) return { found: false }
    const parts = await q.seriesVideos(db, a.id, 60)
    const shown = parts.filter(listable)
    return {
      found: true,
      series: seriesOut(c.site, s),
      parts: shown.slice(0, MAX_RESULTS).map((v) => videoOut(c.site, v, { summary: SUMMARY_LIST, part: v.series_part, death: aboutDeath(v) })),
      left: parts.length - shown.length,
    }
  })
  if (!d.found || !d.series) return { status: 404, data: { found: false, series: a.id, note: `Not a series in the ${LIBRARY_NAME} library. get_video gives the series of a talk.` } }
  const more = (d.series.parts ?? 0) > (d.parts?.length ?? 0) + (d.left ?? 0)
  return {
    data: {
      found: true,
      ...d.series,
      order: 'teaching order: part number, then date',
      parts_shown: out(d.parts ?? [], false).slice(0, a.limit),
      ...(d.left ? { note: `${d.left} of its first parts are left out: they teach a practice that needs empowerment or transmission.` } : more ? { note: `The rest of the series is on its page (${d.series.url}).` } : {}),
    },
  }
}

// ---------------------------------------------------------------- terms (the glossary)

const UI_LANGS = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']

export async function runTerm(c: Ctx, a: TermArgs): Promise<RunOut> {
  const s = screen(a.term)
  if (s.stop) return s.stop
  type D = { found: boolean; data: Record<string, unknown>; top: VideoOut[] }
  const d = await swr<D>(sctx(c), `ag1:t:${await hashOf(fold(a.term).replace(/\s+/g, ' ').trim())}`, { freshS: 24 * H, keepS: 48 * H }, async () => {
    const db = c.env.DB
    const g = lookupEntry(a.term)
    if (!g) {
      const near = (await q.searchEntities(db, a.term, 3)).filter(allowedName)
      return { found: false, data: near.length ? { see: near.map((e) => nameOut(c.site, e, {}, false)) } : {}, top: [] }
    }
    const e = g.kind === 'text' ? await q.entity(db, 'text', g.slug) : g.kind === 'teacher' ? await q.entity(db, 'teacher', g.slug) : await q.entityBySlug(db, g.slug)
    const ent = e && allowedName(e) ? e : null
    const renderings = Object.fromEntries(UI_LANGS.map((l) => [l, renderingOf(g, l)]).filter(([, v]) => v))
    const definition = (g.gloss_en || g.gloss_zh || '').replace(/\s+/g, ' ').trim()
    return {
      found: true,
      data: {
        term: renderingOf(g, 'en') || g.skt || g.pali || a.term,
        kind: g.kind,
        ...(g.skt ? { sanskrit: g.skt } : {}),
        ...(g.pali ? { pali: g.pali } : {}),
        renderings,
        ...(definition ? { definition, definition_from: g.gloss_en ? 'the glossary (English)' : 'the glossary (Chinese)' } : {}),
        ...(g.context ? { context: 'The word also has an ordinary sense, or its meaning depends on the context.' } : {}),
        ...(ent ? { in_library: nameOut(c.site, ent, {}, false) } : {}),
      },
      top: ent ? await bestOf(c, ent, 12, 3) : [],
    }
  })
  if (!d.found) return { status: 404, data: { found: false, term: a.term, note: `Not in the glossary, so ${LIBRARY_NAME} gives no definition of it. Do not define it from ${LIBRARY_NAME}; search_videos may find talks on it.`, ...notes(s), ...d.data }, ...wanted(s, true, 'term', a.term) }
  return { data: { found: true, ...d.data, ...notes(s), talks: out(d.top, s.distress) } }
}

// ---------------------------------------------------------------- study plan (the /learn planner, no model)

const STAGE_LABEL: Record<Stage, string> = {
  intro: 'intro: start here',
  core: 'core: the main teaching',
  deeper: 'deeper: more advanced, so it comes later',
  other: 'other: another teacher or tradition on it',
}

export async function runPath(c: Ctx, a: PathArgs): Promise<RunOut> {
  const s = screen(a.topic)
  if (s.stop) return s.stop
  type D = { capped?: boolean; label?: string; steps: VideoOut[]; spine?: Record<string, unknown> | null; thin?: boolean; excluded?: boolean }
  const key = `ag1:lp:${EMBED_MODEL}:${EMBED_DIMS}:${await hashOf(norm(a.topic))}`
  const d = await swr<D>(sctx(c), key, { freshS: 12 * H, keepS: 72 * H, keep: (x) => !x.capped }, async () => {
    if (!(await takePathBuild(c.limits, c.env))) return { capped: true, steps: [] }
    const w = watched(c.env.DB)
    const index = getIndex({ ...c.env, DB: w.db }, c.host, { waitUntil: c.waitUntil })
    const b = await buildCourse({ db: w.db, index, lang: 'en', usage: { embedTokens: 0 } }, a.topic, null)
    if (w.seen.busy) throw new AgentBusy('study plan read refused')
    if (b.excluded) return { excluded: true, steps: [] }
    const steps = b.plan.steps.flatMap((st) => {
      const r = b.rows.get(st.id)
      return r && listable(r) ? [videoOut(c.site, r, { summary: SUMMARY_LIST, stage: STAGE_LABEL[st.stage], part: st.part ?? null, death: aboutDeath(r) })] : []
    })
    const sp = b.spine
    return {
      label: b.label,
      steps,
      thin: b.plan.thin,
      spine: sp ? { id: sp.id, title: sp.title, parts: sp.n, url: `${c.site}/series/${encodeURIComponent(sp.id)}`, ...(sp.channel_name ? { channel: sp.channel_name } : {}) } : null,
    }
  })
  if (d.excluded) return { status: 404, data: { topic: a.topic, excluded: true, note: EXCLUDED_NOTE, steps: [] } }
  const page = `${c.site}/learn?q=${encodeURIComponent(a.topic)}`
  if (d.capped) {
    return { data: { topic: a.topic, steps: [], note: `Today's new study plans for agents (${agentLimits(c.env).pathsDay}) are made; plans made before are still answered. Use search_videos now, or try again after midnight New York time.`, page } }
  }
  const steps = out(d.steps, s.distress).map((x, i) => ({ step: i + 1, ...x }))
  const thin = !!d.thin || steps.length < 3
  return {
    data: {
      topic: a.topic,
      ...(d.label && d.label !== a.topic ? { subject: d.label } : {}),
      ...notes(s),
      order: 'introduction first, then the core teaching, then deeper talks; a series, when there is one, in its own order',
      ...(d.spine ? { series: d.spine } : {}),
      steps,
      ...(thin ? { thin: true, note: 'The library is thin on this subject: these are all the talks that fit. Say so, and do not fill the plan from your own knowledge.' } : {}),
      page,
    },
    ...wanted(s, thin, 'path', a.topic),
  }
}

// ---------------------------------------------------------------- library guide

const TYPE_NOTES: Record<string, string> = {
  teaching: 'a Dharma talk',
  commentary: 'a commentary on a text, line by line',
  qa: 'questions and answers',
  'guided-meditation': 'a guided meditation',
  retreat: 'a retreat recording',
  chanting: 'chanting or liturgy',
  ritual: 'a ceremony or ritual',
  lecture: 'an academic lecture',
  interview: 'an interview or conversation',
  story: 'a story (Jataka tales, lives of the teachers)',
  documentary: 'a documentary or pilgrimage film',
  news: 'news of a community or event',
  other: 'anything else',
}

/** The counts in words, from the meta row the About page reads, as About writes them. */
export function guideCounts(m: { videos?: number; channels?: number }): { videos: string; channels: string } {
  const videos = m.videos ? `${new Intl.NumberFormat('en', { notation: 'compact', compactDisplay: 'long', maximumSignificantDigits: 2 }).format(m.videos)} talks` : 'talks'
  return { videos, channels: m.channels ? `${m.channels.toLocaleString('en')} YouTube channels` : 'YouTube channels' }
}

export async function runGuide(c: Ctx, limits: Limits): Promise<RunOut> {
  type D = { videos?: number; channels?: number; traditions: Record<string, q.ReachStat>; schools: Record<string, q.TaxStat>; languages: { lang: string; videos: number }[] }
  const d = await swr<D>(sctx(c), 'ag1:guide', { freshS: 24 * H, keepS: 48 * H }, async () => {
    const [m, stats, traditions, languages] = await Promise.all([q.meta(c.env.DB), q.taxonomyStats(c.env.DB), q.traditionStats(c.env.DB), q.languageStats(c.env.DB)])
    return {
      videos: Number(m.videos ?? 0) || undefined,
      channels: Number(m.channels ?? 0) || undefined,
      traditions,
      schools: stats.school,
      languages: languages.slice(0, 30).map((l) => ({ lang: l.lang, videos: l.videos })),
    }
  })
  const n = guideCounts(d)
  const site = c.site
  return {
    data: {
      about: `DharmaTube is an index of Buddhist teaching videos on YouTube from every tradition and language: ${n.videos} from ${n.channels} chosen by a written standard (monasteries, lineages, teachers and scholars), each labeled with its tradition, school, teachers, texts, topics, practices, spoken language and level, searchable by meaning. Talks play in YouTube's own player, on YouTube or on dharmatube.tv; nothing needs a login.`,
      traditions: TRADITION_SLUGS.map((t) => ({ tradition: t, ...(d.traditions[t] ? { videos: d.traditions[t].videos, channels: d.traditions[t].channels } : {}) })),
      traditions_note: 'pan = across traditions or none in particular; secular = secular Dharma.',
      schools: Object.keys(SCHOOLS).map((s) => ({ school: s, name: SCHOOL_NAMES[s] ?? s, tradition: SCHOOLS[s], ...(d.schools[s] ? { channels: d.schools[s].channels, videos: d.schools[s].videos } : {}) })),
      schools_note: "A channel's school; channels with no single school belong to their tradition only.",
      types: Object.fromEntries(VIDEO_TYPES.map((t) => [t, TYPE_NOTES[t] ?? t])),
      channel_content: Object.fromEntries(Object.entries(CONTENT_NAMES)),
      levels: { [LEVEL_WORDS[0]]: 'for newcomers', [LEVEL_WORDS[1]]: 'some background helps', [LEVEL_WORDS[2]]: 'for practitioners who know the ground', [LEVEL_WORDS[3]]: "needs a teacher's guidance" },
      spoken_languages: d.languages,
      written_by_ai: 'title_en and summary are written by AI from the talk (as are the AI subtitles); they are not the teacher\'s words.',
      left_out: 'Talks that need empowerment or transmission are never listed. Some teachers and groups, and channels built on fortune-telling, paid rituals, attacks on other traditions or hatred, are left out of the library on purpose.',
      links: {
        video: `${site}/v/<id>`,
        teacher: `${site}/teacher/<slug>`,
        text: `${site}/text/<slug>`,
        topic: `${site}/topic/<slug>`,
        practice: `${site}/practice/<slug>`,
        tradition: `${site}/tradition/<tradition>`,
        channel: `${site}/c/@<handle>`,
        series: `${site}/series/<id>`,
        study_plan: `${site}/learn?q=<words>`,
        search: `${site}/search?q=<words>`,
        youtube: 'https://www.youtube.com/watch?v=<id>',
        other_language: 'add ?lang=<zh|zh-Hant|en|ja|ko|vi|th|es> to any page',
      },
      ranking: 'Never by YouTube views or likes: by relevance (keywords and meaning) and the library\'s own labels, such as how essential and lasting a talk is.',
      limits: { per_ip_per_minute: limits.ipMinute, per_ip_per_day: limits.ipDay, site_per_day: limits.globalDay, results_per_call: MAX_RESULTS },
    },
  }
}
