// The online rows of a new upload, as pipeline/export_d1.py writes them, and the D1 statements that add or take down
// videos without a re-export, keeping every count that depends on them right.
//
// exportRow()      one video's loop body of export_d1.main(): the inclusion rules of real_videos() (public, embeddable,
//                  channel on the curated list, a stream with a status, not commercial, dharma relevance above 1), the
//                  excluded teachers (talk_of), spoken language, the essence cap, rank_score / rank_trad, the series
//                  name and id, the entity links (glossary slug, else slugify; teacher_slug; excluded pages left out) and
//                  the FTS row with the entities' multilingual names. Pure: returns the row or why the video is left out.
// addVideos()      writes rows the way an incremental export plus fixup_sync.py would leave D1: videos (UPSERT: an
//                  existing row keeps ai_langs; its vector is redone, embedded_at NULL), video_fts (same rowid hash),
//                  video_entities with rank_score, entities (a new page with the glossary's names, search terms, glosses,
//                  tradition; counts, n_traditions, majority tradition for teachers and texts outside the glossary),
//                  entity_traditions, channels.site_videos, series (created or recomputed from its videos; a series named
//                  only for its format is detached: data_rules.detach_series), meta videos / entities / series /
//                  language_stats / tradition_stats.
// removeVideos()   the reverse, with the statements of pipeline/fixup_sync.py removal_batch / series_stmts / entity_stmts.
// Every statement batch reports D1's rows_written (index entries included), which the caller counts against INGEST_ROWS_DAY.
import { cpSlice, pyJson, strip } from './py'
import {
  asBoolInt, asInt, BAND_RANK, cappedEssence, channelAllowed, detachSeries, excludedEntity, ftsRowid, ftsSplit, genericSeries, glossAliases, glossField,
  glossNames, glossResolve, layerBoost, majorityTradition, rankScore, seriesIdOf, slugify, spokenLang, talkOf, teacherSlug, type GlossKind,
} from './rules'

export const DESC_MAX = 1500 // export_d1 --desc-max
export const FTS_DESC_MAX = 600 // export_d1 --fts-desc-max
const FTS_ENTITY_CHARS = 400
const NAME_MAX = 120
/** label key -> entity type (export_d1.ENTITY_KEYS) and entity type -> glossary kind (GLOSSARY_KIND) */
export const ENTITY_KEYS: [string, string][] = [['teachers', 'teacher'], ['texts', 'text'], ['topics', 'topic'], ['practices', 'practice']]
const GLOSSARY_KIND: Record<string, GlossKind> = { teacher: 'teacher', text: 'text', topic: 'term', practice: 'term' }

/** A channel row as D1 has it (the export wrote it from the pipeline's channels table). */
export type Channel = { channel_id: string; name: string | null; school: string | null; content: string | null; layer: string | null; band: string | null
  band_rank: number | null; tradition: string | null; language: string | null; category: string | null; region: string | null }

/** The fields of one videos.list item the export reads (pull_videos.apply_details stores them). */
export type ApiVideo = {
  video_id: string
  channel_id: string
  title: string | null
  description: string | null
  published_at: string | null
  duration_sec: number | null
  view_count: number | null
  has_caption: number
  privacy: string | null
  embeddable: number | null
  made_for_kids: number | null
  live_broadcast: string
  is_live: number
  scheduled_start: string | null
  actual_start: string | null
  default_language: string | null
  default_audio_language: string | null
}

export const VCOLS = ['video_id', 'channel_id', 'title', 'description', 'published_at', 'duration_sec', 'view_count', 'has_caption', 'school', 'content', 'layer',
  'band_rank', 'tradition', 'content_type', 'is_commercial', 'dharma_relevance', 'evergreen', 'quality', 'essence', 'level', 'restricted', 'orig_lang', 'title_zh',
  'title_en', 'summary_en', 'summary_zh', 'series', 'series_part', 'series_id', 'rank_score', 'rank_trad', 'sub_langs', 'live_status', 'scheduled_start',
  'actual_start', 'fts_rowid', 'made_for_kids'] as const
export type VideoRow = Record<(typeof VCOLS)[number], string | number | null>
export type EntityLink = { type: string; slug: string; name: string }
export type Exported = { row: VideoRow; fts: (string | null)[]; links: EntityLink[] }
export type Verdict = { ok: true; out: Exported } | { ok: false; reason: string; detail?: string }

const s = (v: unknown) => (typeof v === 'string' ? v : null)

/** export_d1's loop body for one video. `status` is live_status() of the video (null = not exported). */
export function exportRow(v: ApiVideo, ch: Channel | null | undefined, label: Record<string, unknown> | null, status: string | null): Verdict {
  // real_videos(): what never reaches the loop
  if (v.privacy !== 'public') return { ok: false, reason: 'private' }
  if (!ch || !channelAllowed(v.channel_id)) return { ok: false, reason: 'channel' }
  if (asInt(v.embeddable) === 0) return { ok: false, reason: 'not_embeddable' }
  if (status === null) return { ok: false, reason: 'processing' }
  if (label) {
    if (asBoolInt(label.is_commercial) === 1) return { ok: false, reason: 'commercial' }
    const dr = asInt(label.dharma_relevance)
    if (dr !== null && dr <= 1) return { ok: false, reason: 'relevance' }
  }
  let lab: Record<string, unknown> = label ?? {}
  const desc = cpSlice(v.description ?? '', DESC_MAX)
  // excluded teachers (channels/excluded-teachers.jsonl): their talks on any channel, by title or by a linked page + description
  let names = lab.teachers ?? []
  if (typeof names === 'string') names = [names]
  const linked = new Set<string>()
  for (const x of Array.isArray(names) ? names : []) {
    if (typeof x !== 'string' || !strip(x)) continue
    const n = cpSlice(strip(x), NAME_MAX)
    const t = excludedEntity('teacher', glossResolve('teachers', n) || slugify(n))
    if (t) linked.add(t)
  }
  const hit = talkOf(v.title, desc, linked, ch.name)
  if (hit) return { ok: false, reason: 'excluded_teacher', detail: `${hit[0]}: ${hit[1]}` }
  const orig = spokenLang(lab, v, ch.language)
  const cap = cappedEssence(lab, v.duration_sec, v.title, orig)
  if (cap !== asInt(lab.essence)) lab = { ...lab, essence: cap }
  const bandRank = BAND_RANK[ch.band ?? ''] ?? 3
  const score = rankScore(lab, bandRank)
  const labSeries = lab.series
  const seriesName = typeof labSeries === 'string' && strip(labSeries) ? strip(labSeries) : null
  const seriesPart = seriesName ? asInt(lab.series_part) : null
  const vid = v.video_id
  const rowid = ftsRowid(vid)
  const row: VideoRow = {
    video_id: vid, channel_id: v.channel_id, title: v.title, description: desc, published_at: v.published_at, duration_sec: asInt(v.duration_sec),
    view_count: asInt(v.view_count), has_caption: asInt(v.has_caption), school: ch.school, content: ch.content, layer: ch.layer, band_rank: bandRank,
    tradition: ch.tradition, content_type: s(lab.content_type), is_commercial: asBoolInt(lab.is_commercial), dharma_relevance: asInt(lab.dharma_relevance),
    evergreen: asInt(lab.evergreen), quality: asInt(lab.quality), essence: asInt(lab.essence), level: asInt(lab.level), restricted: asBoolInt(lab.restricted) || 0,
    orig_lang: orig, title_zh: s(lab.title_zh) || null, title_en: s(lab.title_en) || null, summary_en: s(lab.summary_en) || null, summary_zh: s(lab.summary_zh) || null,
    series: seriesName, series_part: seriesPart, series_id: seriesName ? seriesIdOf(v.channel_id, seriesName) : null, rank_score: score,
    rank_trad: score + layerBoost(ch.layer), sub_langs: null, live_status: status || 'none', scheduled_start: v.scheduled_start, actual_start: v.actual_start,
    fts_rowid: rowid, made_for_kids: asInt(v.made_for_kids),
  }
  const links: EntityLink[] = []
  const seen = new Set<string>()
  const ftsNames: string[] = []
  for (const [key, etype] of ENTITY_KEYS) {
    let vals = lab[key] ?? []
    if (typeof vals === 'string') vals = [vals]
    for (const raw of Array.isArray(vals) ? vals : []) {
      if (typeof raw !== 'string' || !strip(raw)) continue
      const name = cpSlice(strip(raw), NAME_MAX)
      let slug: string | null = glossResolve(key, name) || slugify(name)
      if (etype === 'teacher' && slug) slug = teacherSlug(slug)
      if (!slug || seen.has(`${etype}\0${slug}`) || excludedEntity(etype, slug)) continue
      seen.add(`${etype}\0${slug}`)
      links.push({ type: etype, slug, name })
      const gnames = glossNames(GLOSSARY_KIND[etype], slug).filter(([lang]) => lang !== 'wylie').map(([, x]) => x)
      ftsNames.push(...(gnames.length ? gnames : [name]))
    }
  }
  const fts = [rowid, ftsSplit(v.title), ftsSplit(cpSlice(desc, FTS_DESC_MAX)), ftsSplit(s(lab.summary_en)), ftsSplit(s(lab.summary_zh)), ftsSplit(s(lab.title_zh)),
    ftsSplit(s(lab.title_en)), ftsSplit(cpSlice([...new Set(ftsNames)].join(' '), FTS_ENTITY_CHARS))]
  return { ok: true, out: { row, fts, links } }
}

// ---------------------------------------------------------------- D1 helpers

type Row = Record<string, unknown>
const all = async <T = Row>(db: D1Database, sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).all<T>()).results ?? []
const ids = (xs: string[]) => JSON.stringify(xs)
const IN_IDS = '(SELECT value FROM json_each(?1))'
const pairKey = (type: string, slug: string) => `${type}\0${slug}`

/** One D1 batch; returns D1's rows_written (index entries included). */
export async function runBatch(db: D1Database, stmts: D1PreparedStatement[]): Promise<number> {
  if (!stmts.length) return 0
  const res = await db.batch(stmts)
  return res.reduce((n, r) => n + (Number(r?.meta?.rows_written) || 0), 0)
}

// meta: counts the export writes once and the fix-ups adjust (fixup_sync.py removal_batch)
type Stats = Record<string, { videos: number; channels: number }>
async function readMeta(db: D1Database) {
  const rows = await all<{ key: string; value: string }>(db, `SELECT key, value FROM meta WHERE key IN ('videos', 'entities', 'series', 'language_stats', 'tradition_stats')`)
  const m = new Map(rows.map((r) => [r.key, r.value]))
  const json = (k: string): Stats => {
    try {
      const o = JSON.parse(m.get(k) ?? '{}')
      return o && typeof o === 'object' ? o : {}
    } catch {
      return {}
    }
  }
  return { has: m, videos: Number(m.get('videos') ?? 0) || 0, entities: Number(m.get('entities') ?? 0) || 0, series: Number(m.get('series') ?? 0) || 0,
    lang: json('language_stats'), trad: json('tradition_stats') }
}
type Meta = Awaited<ReturnType<typeof readMeta>>
function bumpStat(st: Stats, key: string, by: number) {
  const e = st[key]
  if (e) {
    e.videos = (Number(e.videos) || 0) + by
    if (e.videos <= 0 && by < 0) delete st[key]
  } else if (by > 0) st[key] = { videos: by, channels: 1 }
}
function metaStmts(db: D1Database, m: Meta, before: { videos: number; entities: number; series: number; lang: string; trad: string }): D1PreparedStatement[] {
  const put = (k: string, v: string) => db.prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(k, v)
  const out: D1PreparedStatement[] = []
  if (m.videos !== before.videos) out.push(put('videos', String(m.videos)))
  if (m.entities !== before.entities) out.push(put('entities', String(m.entities)))
  if (m.series !== before.series) out.push(put('series', String(m.series)))
  const lang = pyJson(m.lang)
  const trad = pyJson(m.trad)
  if (lang !== before.lang) out.push(put('language_stats', lang))
  if (trad !== before.trad) out.push(put('tradition_stats', trad))
  return out
}
const metaBefore = (m: Meta) => ({ videos: m.videos, entities: m.entities, series: m.series, lang: pyJson(m.lang), trad: pyJson(m.trad) })

// series: the columns export_d1 computes per series, as SQL over its videos (fixup_sync.py SERIES_AGG)
const SERIES_AGG: Record<string, string> = {
  n_videos: '(SELECT count(*) FROM videos v WHERE v.series_id = s.series_id)',
  rank_score: '(SELECT max(v.rank_score) FROM videos v WHERE v.series_id = s.series_id)',
  total_sec: '(SELECT sum(coalesce(v.duration_sec, 0)) FROM videos v WHERE v.series_id = s.series_id)',
  first_published: '(SELECT min(v.published_at) FROM videos v WHERE v.series_id = s.series_id)',
  last_published: '(SELECT max(v.published_at) FROM videos v WHERE v.series_id = s.series_id)',
  cover_video_id: `(SELECT v.video_id FROM videos v WHERE v.series_id = s.series_id ORDER BY coalesce(v.series_part, 1000000), coalesce(v.published_at, '') LIMIT 1)`,
  orig_lang: '(SELECT v.orig_lang FROM videos v WHERE v.series_id = s.series_id GROUP BY v.orig_lang ORDER BY count(*) DESC, max(v.published_at) DESC LIMIT 1)',
}
// one UPDATE per indexed column (only rows where it changes rewrite index entries), one for the unindexed rest
const SERIES_STEPS = [['n_videos'], ['rank_score'], ['orig_lang'], ['total_sec', 'first_published', 'last_published', 'cover_video_id']]
function seriesStmts(db: D1Database, sids: string[]): D1PreparedStatement[] {
  if (!sids.length) return []
  const out = SERIES_STEPS.map((cols) => {
    const sel = cols.map((c) => `${SERIES_AGG[c]} AS ${c}`).join(', ')
    const sets = cols.map((c) => `${c} = x.${c}`).join(', ')
    const guard = cols.map((c) => `series.${c} IS NOT x.${c}`).join(' OR ')
    return db.prepare(`UPDATE series SET ${sets} FROM (SELECT s.series_id AS sid, ${sel} FROM series s WHERE s.series_id IN ${IN_IDS}) AS x
      WHERE series.series_id = x.sid AND EXISTS (SELECT 1 FROM videos v WHERE v.series_id = x.sid) AND (${guard})`).bind(ids(sids))
  })
  out.push(db.prepare(`DELETE FROM series WHERE series_id IN ${IN_IDS} AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.series_id = series.series_id)`).bind(ids(sids)))
  return out
}

type EntRow = { type: string; slug: string; name: string; search: string | null; tradition: string | null; count: number; n_traditions: number }
type EtRow = { type: string; slug: string; tradition: string; count: number }
async function readEntities(db: D1Database, keys: [string, string][]) {
  const ents = new Map<string, EntRow>()
  const ets = new Map<string, Map<string, number>>()
  for (let i = 0; i < keys.length; i += 400) {
    const part = JSON.stringify(keys.slice(i, i + 400))
    const [a, b] = await db.batch([
      db.prepare(`SELECT e.type, e.slug, e.name, e.search, e.tradition, e.count, e.n_traditions FROM json_each(?1) j
        JOIN entities e ON e.type = json_extract(j.value, '$[0]') AND e.slug = json_extract(j.value, '$[1]')`).bind(part),
      db.prepare(`SELECT et.type, et.slug, et.tradition, et.count FROM json_each(?1) j
        JOIN entity_traditions et ON et.type = json_extract(j.value, '$[0]') AND et.slug = json_extract(j.value, '$[1]')`).bind(part),
    ])
    for (const r of (a.results ?? []) as EntRow[]) ents.set(pairKey(r.type, r.slug), r)
    for (const r of (b.results ?? []) as EtRow[]) {
      const k = pairKey(r.type, r.slug)
      if (!ets.has(k)) ets.set(k, new Map())
      ets.get(k)!.set(r.tradition, r.count)
    }
  }
  return { ents, ets }
}
/** The tradition an entity page shows: the glossary's, else (teachers, texts) the one holding >= 80 % of its videos. */
function pageTradition(type: string, slug: string, traditions: Map<string, number>): string | null {
  const g = glossField(GLOSSARY_KIND[type], slug, 'tradition')
  if (g) return g
  return type === 'teacher' || type === 'text' ? majorityTradition(traditions) : null
}

// ---------------------------------------------------------------- add / rewrite

export type AddResult = { added: number; updated: number; entities_new: number; series_new: number; detached: number; rows: number }

/** Write exported rows. A row already in D1 (a stream written before it was labelled) is rewritten: its old links and
 *  counts are taken off first, so nothing counts twice. */
export async function addVideos(db: D1Database, items: Exported[]): Promise<AddResult> {
  const res: AddResult = { added: 0, updated: 0, entities_new: 0, series_new: 0, detached: 0, rows: 0 }
  if (!items.length) return res
  const vids = items.map((i) => i.row.video_id as string)
  const known = await all<{ video_id: string; orig_lang: string | null; tradition: string | null; series_id: string | null }>(db,
    `SELECT video_id, orig_lang, tradition, series_id FROM videos WHERE video_id IN ${IN_IDS}`, ids(vids))
  const old = new Map(known.map((r) => [r.video_id, r]))
  const oldLinks = old.size
    ? await all<{ video_id: string; type: string; slug: string }>(db, `SELECT video_id, type, slug FROM video_entities WHERE video_id IN ${IN_IDS}`, ids([...old.keys()]))
    : []
  const m = await readMeta(db)
  const before = metaBefore(m)
  // every entity page this batch touches, before any change
  const touched = new Map<string, [string, string]>()
  for (const l of oldLinks) touched.set(pairKey(l.type, l.slug), [l.type, l.slug])
  for (const i of items) for (const l of i.links) touched.set(pairKey(l.type, l.slug), [l.type, l.slug])
  const { ents, ets } = await readEntities(db, [...touched.values()])
  // the counts after this batch, per page and per (page, tradition)
  const count = new Map<string, number>()
  const tradCounts = new Map<string, Map<string, number>>()
  for (const [k] of touched) {
    count.set(k, ents.get(k)?.count ?? 0)
    tradCounts.set(k, new Map(ets.get(k) ?? []))
  }
  const bump = (k: string, tradition: string, by: number) => {
    count.set(k, (count.get(k) ?? 0) + by)
    const t = tradCounts.get(k)!
    t.set(tradition, (t.get(tradition) ?? 0) + by)
  }
  for (const l of oldLinks) bump(pairKey(l.type, l.slug), old.get(l.video_id)?.tradition || 'pan', -1)
  for (const r of old.values()) bumpStat(m.lang, r.orig_lang || 'und', -1)
  // new pages: display name, names, search terms as export_d1 writes them for the names this batch carries
  const written = new Map<string, Map<string, number>>() // page -> written name -> videos (in first-seen order)
  for (const i of items) {
    const row = i.row
    for (const l of i.links) {
      const k = pairKey(l.type, l.slug)
      bump(k, (row.tradition as string | null) || 'pan', 1)
      if (!written.has(k)) written.set(k, new Map())
      const w = written.get(k)!
      w.set(l.name, (w.get(l.name) ?? 0) + 1)
    }
    bumpStat(m.lang, (row.orig_lang as string | null) || 'und', 1)
    if (!old.has(row.video_id as string)) {
      bumpStat(m.trad, (row.tradition as string | null) || 'pan', 1)
      m.videos++
    }
  }
  const entRows: unknown[][] = []
  const entUpd: unknown[][] = []
  for (const [k, [type, slug]] of touched) {
    const kind = GLOSSARY_KIND[type]
    const trads = new Map([...tradCounts.get(k)!].filter(([, n]) => n > 0))
    const n = count.get(k) ?? 0
    const e = ents.get(k)
    const names = glossNames(kind, slug)
    if (!e) {
      if (n <= 0) continue
      const w = written.get(k) ?? new Map<string, number>()
      let top = ''
      let best = 0
      for (const [name, c] of w) if (c > best) [top, best] = [name, c]
      const nm = new Map(names)
      const display = nm.get('en') || nm.get('zh') || top
      const terms = [...new Set([slug, ...names.map(([, x]) => x), ...glossAliases(kind, slug), ...w.keys()])]
      entRows.push([type, slug, display, names.length ? pyJson(Object.fromEntries(names)) : null, terms.join(' ').toLowerCase(), glossField(kind, slug, 'gloss_zh'),
        glossField(kind, slug, 'gloss_en'), glossField(kind, slug, 'note'), pageTradition(type, slug, trads), glossField(kind, slug, 'school'), glossField(kind, slug, 'years'),
        n, trads.size])
      res.entities_new++
      m.entities++
      continue
    }
    // an existing page: a name written a new way joins its search terms (the export lists every written form)
    let search = e.search ?? ''
    const have = new Set(search.split(' '))
    for (const name of written.get(k)?.keys() ?? []) {
      const low = name.toLowerCase()
      if (!low.split(' ').every((t) => have.has(t))) {
        search = search ? `${search} ${low}` : low
        for (const t of low.split(' ')) have.add(t)
      }
    }
    entUpd.push([type, slug, n, trads.size, pageTradition(type, slug, trads), search])
  }
  // series this batch touches: new ones are created, all are recomputed from their videos after the rows are in
  const sids = new Set<string>()
  for (const r of old.values()) if (r.series_id) sids.add(r.series_id)
  const newSeries: unknown[][] = []
  for (const i of items) {
    const sid = i.row.series_id as string | null
    if (!sid || sids.has(sid)) continue
    sids.add(sid)
    newSeries.push([sid, i.row.channel_id, i.row.series, i.row.tradition])
  }
  const sidList = [...sids]
  const existingSeries = sidList.length
    ? new Set((await all<{ series_id: string }>(db, `SELECT series_id FROM series WHERE series_id IN ${IN_IDS}`, ids(sidList))).map((r) => r.series_id))
    : new Set<string>()
  const created = newSeries.filter((r) => !existingSeries.has(r[0] as string))
  res.series_new = created.length
  m.series += created.length
  const rowsJson = JSON.stringify(items.map((i) => i.row))
  const newVids = vids.filter((v) => !old.has(v))
  const perChannel = new Map<string, number>()
  for (const i of items) if (!old.has(i.row.video_id as string)) perChannel.set(i.row.channel_id as string, (perChannel.get(i.row.channel_id as string) ?? 0) + 1)
  const cols = VCOLS.filter((c) => c !== 'fts_rowid')
  const stmts: D1PreparedStatement[] = [
    // the export's UPSERT (keeps ai_langs); embedded_at NULL so the embedding job redoes a rewritten row's vector
    db.prepare(`INSERT INTO videos (${[...cols, 'fts_rowid'].join(', ')}) SELECT ${cols.map((c) => `json_extract(value, '$.${c}')`).join(', ')},
      CAST(json_extract(value, '$.fts_rowid') AS INTEGER) FROM json_each(?1) WHERE true
      ON CONFLICT(video_id) DO UPDATE SET ${VCOLS.filter((c) => c !== 'video_id').map((c) => `${c} = excluded.${c}`).join(', ')}, embedded_at = NULL`).bind(rowsJson),
    db.prepare(`INSERT OR REPLACE INTO video_fts (rowid, title, description, summary_en, summary_zh, title_zh, title_en, entities)
      SELECT CAST(json_extract(value, '$[0]') AS INTEGER), ${[1, 2, 3, 4, 5, 6, 7].map((n) => `json_extract(value, '$[${n}]')`).join(', ')} FROM json_each(?1)`)
      .bind(JSON.stringify(items.map((i) => i.fts))),
  ]
  if (old.size) stmts.push(db.prepare(`DELETE FROM video_entities WHERE video_id IN ${IN_IDS}`).bind(ids([...old.keys()])))
  const links = items.flatMap((i) => i.links.map((l) => [l.type, l.slug, i.row.video_id, i.row.rank_score]))
  if (links.length) {
    stmts.push(db.prepare(`INSERT OR REPLACE INTO video_entities (type, slug, video_id, rank_score) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?1)`).bind(JSON.stringify(links)))
  }
  if (entRows.length) {
    stmts.push(db.prepare(`INSERT OR REPLACE INTO entities (type, slug, name, names, search, gloss_zh, gloss_en, note, tradition, school, years, count, n_traditions)
      SELECT ${Array.from({ length: 13 }, (_, n) => `json_extract(value, '$[${n}]')`).join(', ')} FROM json_each(?1)`).bind(JSON.stringify(entRows)))
  }
  if (entUpd.length) {
    stmts.push(db.prepare(`UPDATE entities SET count = j.n, n_traditions = j.nt, tradition = j.tr, search = j.search
      FROM (SELECT json_extract(value, '$[0]') AS type, json_extract(value, '$[1]') AS slug, json_extract(value, '$[2]') AS n, json_extract(value, '$[3]') AS nt,
        json_extract(value, '$[4]') AS tr, json_extract(value, '$[5]') AS search FROM json_each(?1)) AS j
      WHERE entities.type = j.type AND entities.slug = j.slug
        AND (entities.count IS NOT j.n OR entities.n_traditions IS NOT j.nt OR entities.tradition IS NOT j.tr OR entities.search IS NOT j.search)`)
      .bind(JSON.stringify(entUpd)))
  }
  // entity_traditions: absolute counts for every (page, tradition) this batch changed; emptied ones go
  const etRows: unknown[][] = []
  const etGone: unknown[][] = []
  for (const [k, [type, slug]] of touched) {
    const was = ets.get(k) ?? new Map<string, number>()
    for (const [tr, n] of tradCounts.get(k)!) {
      if ((was.get(tr) ?? 0) === n) continue
      if (n > 0) etRows.push([type, slug, tr, n])
      else etGone.push([type, slug, tr])
    }
  }
  if (etRows.length) {
    stmts.push(db.prepare(`INSERT INTO entity_traditions (type, slug, tradition, count) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?1) WHERE true ON CONFLICT(type, slug, tradition) DO UPDATE SET count = excluded.count`)
      .bind(JSON.stringify(etRows)))
  }
  if (etGone.length) {
    stmts.push(db.prepare(`DELETE FROM entity_traditions WHERE (type, slug, tradition) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]') FROM json_each(?1))`).bind(JSON.stringify(etGone)))
  }
  // pages a rewrite emptied (fixup_sync entity_stmts: count <= 0 and no link left)
  const emptied = [...touched].filter(([k]) => ents.has(k) && (count.get(k) ?? 0) <= 0).map(([, p]) => p)
  if (emptied.length) {
    stmts.push(db.prepare(`DELETE FROM entities WHERE (type, slug) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))
      AND NOT EXISTS (SELECT 1 FROM video_entities ve WHERE ve.type = entities.type AND ve.slug = entities.slug)`).bind(JSON.stringify(emptied)))
    m.entities -= emptied.length
  }
  if (perChannel.size) {
    stmts.push(db.prepare(`UPDATE channels SET site_videos = channels.site_videos + j.n FROM (SELECT json_extract(value, '$[0]') AS cid, json_extract(value, '$[1]') AS n
      FROM json_each(?1)) AS j WHERE channels.channel_id = j.cid`).bind(JSON.stringify([...perChannel])))
  }
  if (created.length) {
    stmts.push(db.prepare(`INSERT INTO series (series_id, channel_id, title, tradition) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?1) WHERE true ON CONFLICT(series_id) DO NOTHING`).bind(JSON.stringify(created)))
  }
  stmts.push(...seriesStmts(db, sidList))
  stmts.push(...metaStmts(db, m, before))
  res.rows += await runBatch(db, stmts)
  res.added = newVids.length
  res.updated = vids.length - newVids.length
  // a series named only for its format ("Dharma Talk"), not one session in parts or a numbered run: its videos stay,
  // not as a series (export_d1: data_rules.detach_series after every video file)
  let detached: string[] = []
  const generic = sidList.filter((sid) => genericSeries(items.find((i) => i.row.series_id === sid)?.row.series as string | null ?? null))
  if (generic.length) {
    const rows = await all<{ series_id: string; title: string; n: number; first: string | null; last: string | null; parts: number; playlist_id: string | null }>(db,
      `SELECT s.series_id, s.title, s.playlist_id, count(v.video_id) AS n, min(v.published_at) AS first, max(v.published_at) AS last,
        count(DISTINCT v.series_part) AS parts FROM series s JOIN videos v ON v.series_id = s.series_id WHERE s.series_id IN ${IN_IDS} GROUP BY s.series_id`, ids(generic))
    detached = rows.filter((r) => detachSeries(r.title, r.n, r.first, r.last, r.parts, !!r.playlist_id)).map((r) => r.series_id)
    if (detached.length) {
      const m2 = await readMeta(db)
      const b2 = metaBefore(m2)
      m2.series -= detached.length
      res.rows += await runBatch(db, [
        db.prepare(`UPDATE videos SET series = NULL, series_part = NULL, series_id = NULL WHERE series_id IN ${IN_IDS}`).bind(ids(detached)),
        db.prepare(`DELETE FROM series WHERE series_id IN ${IN_IDS}`).bind(ids(detached)),
        ...metaStmts(db, m2, b2),
      ])
      res.detached = detached.length
    }
  }
  // a series the batch emptied (a rewritten video left it): seriesStmts deleted the row, the meta count follows
  if (old.size && sidList.length) {
    const left = new Set((await all<{ series_id: string }>(db, `SELECT series_id FROM series WHERE series_id IN ${IN_IDS}`, ids(sidList))).map((r) => r.series_id))
    const gone = [...existingSeries].filter((sid) => !left.has(sid) && !detached.includes(sid))
    if (gone.length) {
      const m3 = await readMeta(db)
      const b3 = metaBefore(m3)
      m3.series -= gone.length
      res.rows += await runBatch(db, metaStmts(db, m3, b3))
    }
  }
  return res
}

// ---------------------------------------------------------------- take down

export type RemoveResult = { removed: number; entities_gone: number; series_gone: number; rows: number }

/** Take videos off the site the way pipeline/fixup_sync.py does (counts lowered by what is still there, then the rows
 *  go; touched series recomputed, emptied series and pages deleted). Vectors and R2 objects: purgeDerived (ai/purge.ts). */
export async function removeVideos(db: D1Database, videoIds: string[]): Promise<RemoveResult> {
  const res: RemoveResult = { removed: 0, entities_gone: 0, series_gone: 0, rows: 0 }
  if (!videoIds.length) return res
  const rows = await all<{ video_id: string; orig_lang: string | null; tradition: string | null; series_id: string | null; fts_rowid: string }>(db,
    `SELECT video_id, orig_lang, tradition, series_id, CAST(fts_rowid AS TEXT) AS fts_rowid FROM videos WHERE video_id IN ${IN_IDS}`, ids(videoIds))
  if (!rows.length) return res
  const present = rows.map((r) => r.video_id)
  const links = await all<{ video_id: string; type: string; slug: string }>(db, `SELECT video_id, type, slug FROM video_entities WHERE video_id IN ${IN_IDS}`, ids(present))
  const touched = new Map<string, [string, string]>()
  for (const l of links) touched.set(pairKey(l.type, l.slug), [l.type, l.slug])
  const { ents, ets } = await readEntities(db, [...touched.values()])
  const trOf = new Map(rows.map((r) => [r.video_id, r.tradition || 'pan']))
  const count = new Map<string, number>()
  const tradCounts = new Map<string, Map<string, number>>()
  for (const [k] of touched) {
    count.set(k, ents.get(k)?.count ?? 0)
    tradCounts.set(k, new Map(ets.get(k) ?? []))
  }
  for (const l of links) {
    const k = pairKey(l.type, l.slug)
    count.set(k, (count.get(k) ?? 0) - 1)
    const t = tradCounts.get(k)!
    const tr = trOf.get(l.video_id)!
    t.set(tr, (t.get(tr) ?? 0) - 1)
  }
  const m = await readMeta(db)
  const before = metaBefore(m)
  m.videos -= rows.length
  for (const r of rows) {
    bumpStat(m.lang, r.orig_lang || 'und', -1)
    bumpStat(m.trad, r.tradition || 'pan', -1)
  }
  const entUpd: unknown[][] = []
  const gone: [string, string][] = []
  const etRows: unknown[][] = []
  const etGone: unknown[][] = []
  for (const [k, [type, slug]] of touched) {
    const e = ents.get(k)
    if (!e) continue
    const n = count.get(k) ?? 0
    const trads = new Map([...tradCounts.get(k)!].filter(([, x]) => x > 0))
    const was = ets.get(k) ?? new Map<string, number>()
    for (const [tr, x] of tradCounts.get(k)!) {
      if ((was.get(tr) ?? 0) === x) continue
      if (x > 0) etRows.push([type, slug, tr, x])
      else etGone.push([type, slug, tr])
    }
    if (n <= 0) gone.push([type, slug])
    else entUpd.push([type, slug, n, trads.size, pageTradition(type, slug, trads)])
  }
  const sids = [...new Set(rows.map((r) => r.series_id).filter((x): x is string => !!x))]
  const perChannel = await all<{ channel_id: string; n: number }>(db, `SELECT channel_id, count(*) AS n FROM videos WHERE video_id IN ${IN_IDS} GROUP BY 1`, ids(present))
  const stmts: D1PreparedStatement[] = []
  if (entUpd.length) {
    stmts.push(db.prepare(`UPDATE entities SET count = j.n, n_traditions = j.nt, tradition = j.tr
      FROM (SELECT json_extract(value, '$[0]') AS type, json_extract(value, '$[1]') AS slug, json_extract(value, '$[2]') AS n, json_extract(value, '$[3]') AS nt,
        json_extract(value, '$[4]') AS tr FROM json_each(?1)) AS j
      WHERE entities.type = j.type AND entities.slug = j.slug AND (entities.count IS NOT j.n OR entities.n_traditions IS NOT j.nt OR entities.tradition IS NOT j.tr)`)
      .bind(JSON.stringify(entUpd)))
  }
  if (etRows.length) {
    stmts.push(db.prepare(`UPDATE entity_traditions SET count = j.n FROM (SELECT json_extract(value, '$[0]') AS type, json_extract(value, '$[1]') AS slug,
      json_extract(value, '$[2]') AS tr, json_extract(value, '$[3]') AS n FROM json_each(?1)) AS j
      WHERE entity_traditions.type = j.type AND entity_traditions.slug = j.slug AND entity_traditions.tradition = j.tr`).bind(JSON.stringify(etRows)))
  }
  if (etGone.length) {
    stmts.push(db.prepare(`DELETE FROM entity_traditions WHERE (type, slug, tradition) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
      json_extract(value, '$[2]') FROM json_each(?1))`).bind(JSON.stringify(etGone)))
  }
  if (perChannel.length) {
    stmts.push(db.prepare(`UPDATE channels SET site_videos = MAX(0, channels.site_videos - j.n) FROM (SELECT json_extract(value, '$[0]') AS cid,
      json_extract(value, '$[1]') AS n FROM json_each(?1)) AS j WHERE channels.channel_id = j.cid`).bind(JSON.stringify(perChannel.map((r) => [r.channel_id, r.n]))))
  }
  stmts.push(
    db.prepare(`DELETE FROM video_entities WHERE video_id IN ${IN_IDS}`).bind(ids(present)),
    db.prepare(`DELETE FROM video_fts WHERE rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))`).bind(JSON.stringify(rows.map((r) => r.fts_rowid))),
    db.prepare(`DELETE FROM playlist_videos WHERE video_id IN ${IN_IDS}`).bind(ids(present)),
    db.prepare(`DELETE FROM video_i18n WHERE video_id IN ${IN_IDS}`).bind(ids(present)),
    db.prepare(`DELETE FROM videos WHERE video_id IN ${IN_IDS}`).bind(ids(present)),
  )
  if (gone.length) {
    stmts.push(db.prepare(`DELETE FROM entity_traditions WHERE (type, slug) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))`)
      .bind(JSON.stringify(gone)))
    stmts.push(db.prepare(`DELETE FROM entities WHERE (type, slug) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))
      AND NOT EXISTS (SELECT 1 FROM video_entities ve WHERE ve.type = entities.type AND ve.slug = entities.slug)`).bind(JSON.stringify(gone)))
    m.entities -= gone.length
  }
  let seriesLeft = 0
  if (sids.length) {
    stmts.push(...seriesStmts(db, sids))
    seriesLeft = sids.length
  }
  res.rows += await runBatch(db, [...stmts, ...metaStmts(db, m, before)])
  if (seriesLeft) {
    const left = (await all<{ series_id: string }>(db, `SELECT series_id FROM series WHERE series_id IN ${IN_IDS}`, ids(sids))).length
    res.series_gone = sids.length - left
    if (res.series_gone) {
      const m2 = await readMeta(db)
      const b2 = metaBefore(m2)
      m2.series -= res.series_gone
      res.rows += await runBatch(db, metaStmts(db, m2, b2))
    }
  }
  res.removed = rows.length
  res.entities_gone = gone.length
  return res
}

