// Study a subject (/learn): a request -> a course of library videos (logic.ts planCourse), no model call. write.ts then adds one
// line per step (one small model call, or the fixed lines).
//   subject   the glossary's teacher and topic (text, term) named in the request, or what the button says (from=
//             text:<slug> | teacher:<slug> | topic:<slug> | practice:<slug> | series:<id>), looked up in `entities`
//   spine     the subject's series (series table, written by the exporter from the labels and the channels'
//             playlists: more reliable than guessing from titles): the series with the most parts tagged with the
//             subject among its 2,500 best-ranked links (a teacher and a topic: the teacher's series, counted by the
//             parts also tagged with the topic), scored by logic.scoreSeries; its parts in part order
//   candidates  the subject's best videos (entities' rank, the asker's spoken language apart), and the curator's own
//             search (hybrid, or keywords in dev) on the topic in the asker's language, kept only when on the topic
//             (ask-terms isRelevant) or tagged with it
// Every candidate: nothing restricted (needs empowerment or transmission), nothing over level 2, no excluded teacher or
// group (ai/sources/excluded.ts: their talks never reach the library, this is the second fence), nothing live or
// upcoming. Ranking never uses view or like counts.
// D1, bounded: SERIES_SQL walks at most 2,500 links of one entity by its rank index (idx_video_entities_rank) and joins
// each video by primary key; the series by primary key and their restricted check by idx_videos_series; PARTS_SQL by
// idx_videos_series; entityVideos as the entity page reads it; hydrate by primary key.
import type { Lang } from '../i18n'
import * as q from '../lib/db'
import { understands } from '../lib/reader-first'
import { anchorsOf, isRelevant, questionTerms } from '../ai/ask-terms'
import { entryBySlug, renderingOf } from '../ai/glossary'
import { ownFirst } from '../ai/rank'
import { hydrate, type VideoRow } from '../ai/retrieve'
import { answerLang } from '../ai/safety'
import { mentionsExcluded } from '../ai/sources/excluded'
import { ownSpoken } from '../ai/tools'
import type { VectorIndex } from '../ai/vector'
import { type Cand, MIN_FIT, mixedParts, parseLearn, type Parsed, partsFit, pickSpine, planCourse, type Plan, rankSpines, type SeriesInfo } from './logic'

export type From = { kind: 'text' | 'teacher' | 'topic' | 'practice' | 'series'; key: string }
const FROM_RE = /^(text|teacher|topic|practice|series):([^\s/?#&,:%<>"'\\]{1,120})$/u
export function parseFrom(v: unknown): From | null {
  const m = typeof v === 'string' ? FROM_RE.exec(v.normalize('NFC')) : null
  return m ? { kind: m[1] as From['kind'], key: m[2] } : null
}

export type BuildCtx = { db: D1Database; index: VectorIndex; lang: Lang; usage: { embedTokens: number } }

export type Subject = { type: string; slug: string; name: string } | null
export type Built = {
  parsed: Parsed
  /** what the course is on, as the page names it */
  label: string
  subject: Subject
  teacher: Subject
  plan: Plan
  spine: (SeriesInfo & { channel_name: string | null }) | null
  rows: Map<string, VideoRow>
  /** the asker's language (the question's script, else the UI's) */
  readerLang: string
  excluded?: boolean
}

const entityOf = async (db: D1Database, slug: string, kind: string): Promise<q.Entity | null> =>
  kind === 'teacher' ? q.entity(db, 'teacher', slug) : kind === 'text' ? q.entity(db, 'text', slug) : q.entityBySlug(db, slug)

/** The parts of each series tagged with one entity (or, with `on`, also with a second one) among its best 2,500 links,
 *  most first; with the series row (2–400 parts, none restricted) and its channel's name. */
export const SERIES_SQL = `WITH h AS (
    SELECT v.series_id AS id, COUNT(*) AS hits,
      SUM(EXISTS (SELECT 1 FROM video_entities t WHERE t.type = ?3 AND t.slug = ?4 AND t.video_id = v.video_id)) AS on_topic
    FROM (SELECT video_id FROM video_entities WHERE type = ?1 AND slug = ?2 ORDER BY rank_score DESC LIMIT 2500) ve
    CROSS JOIN videos v ON v.video_id = ve.video_id
    WHERE v.series_id IS NOT NULL AND v.restricted = 0
    GROUP BY v.series_id ORDER BY hits DESC LIMIT 60)
  SELECT s.series_id AS id, s.title, s.n_videos AS n, s.channel_id, c.name AS channel_name, s.orig_lang, s.tradition, s.rank_score, h.hits, h.on_topic
  FROM h CROSS JOIN series s ON s.series_id = h.id JOIN channels c ON c.channel_id = s.channel_id
  WHERE s.n_videos BETWEEN 2 AND 400 AND NOT EXISTS (SELECT 1 FROM videos r WHERE r.series_id = s.series_id AND r.restricted = 1)
  ORDER BY h.hits DESC LIMIT 40`

/** Series by id (the search's candidates' series), same columns; hits are counted by the caller. */
export const SERIES_BY_IDS_SQL = `SELECT s.series_id AS id, s.title, s.n_videos AS n, s.channel_id, c.name AS channel_name, s.orig_lang, s.tradition, s.rank_score
  FROM series s JOIN channels c ON c.channel_id = s.channel_id
  WHERE s.series_id IN (SELECT value FROM json_each(?1)) AND s.n_videos BETWEEN 2 AND 400
    AND NOT EXISTS (SELECT 1 FROM videos r WHERE r.series_id = s.series_id AND r.restricted = 1) LIMIT 40`

/** A series' parts in teaching order (part number, then date). */
export const PARTS_SQL = `SELECT video_id, series_part, level, published_at FROM videos WHERE series_id = ?1 ORDER BY series_part IS NULL, series_part, published_at LIMIT ?2`

/** The subject's introductory talks (level 0, 5–90 minutes, nothing restricted) among its best 3,000 links, in rank
 *  order; ?3 = a spoken language or '' for any. The entity lists rank by essence, where an introduction rarely leads. */
export const INTRO_SQL = `SELECT v.video_id FROM (SELECT video_id FROM video_entities WHERE type = ?1 AND slug = ?2 ORDER BY rank_score DESC LIMIT 3000) ve
  CROSS JOIN videos v ON v.video_id = ve.video_id
  WHERE v.level = 0 AND v.restricted = 0 AND v.duration_sec BETWEEN 300 AND 5400 AND (?3 = '' OR v.orig_lang = ?3) LIMIT 30`

type SeriesRow = { id: string; title: string; n: number; channel_id: string; channel_name: string | null; orig_lang: string | null; tradition: string | null; rank_score: number; hits?: number; on_topic?: number }

/** A video that names an excluded teacher or group in its title or channel (the library leaves their talks out). */
export const excludedRow = (r: { title?: string | null; channel_name?: string | null; title_en?: string | null }) => mentionsExcluded(`${r.title ?? ''} \n ${r.title_en ?? ''} \n ${r.channel_name ?? ''}`).length > 0

/** What a course may hold: nothing restricted, nothing past level 2, nothing excluded, nothing live. */
export const allowed = (r: VideoRow) => !r.restricted && (r.level == null || r.level <= 2) && !excludedRow(r) && r.live_status !== 'live' && r.live_status !== 'upcoming'

const toCand = (r: VideoRow, reader: string, onTitle?: (r: VideoRow) => boolean): Cand => ({
  video_id: r.video_id,
  title: r.title,
  channel_id: r.channel_id,
  channel_name: r.channel_name,
  orig_lang: r.orig_lang,
  tradition: r.tradition,
  level: r.level,
  duration_sec: r.duration_sec,
  content_type: r.content_type,
  series_id: r.series_id ?? null,
  series_part: r.series_part ?? null,
  restricted: r.restricted,
  live_status: r.live_status,
  own: understands(r, reader),
  ...(onTitle ? { onTitle: onTitle(r) } : {}),
})

const nameIn = (e: q.Entity, lang: string) => {
  const g = entryBySlug(e.slug)
  const n = (g && renderingOf(g, lang)) || q.entityName(e, lang) || e.name
  // a name in Latin letters starts with a capital ("mindfulness" -> "Mindfulness")
  return /^[a-z]/.test(n) ? n[0].toUpperCase() + n.slice(1) : n
}

export async function buildCourse(ctx: BuildCtx, raw: string, from: From | null): Promise<Built> {
  const { db, lang } = ctx
  const parsed = parseLearn(raw)
  const readerLang = answerLang(raw, lang)
  const own = ownSpoken(readerLang)
  const rows = new Map<string, VideoRow>()
  const empty = (label: string, excluded = false): Built => ({ parsed, label, subject: null, teacher: null, plan: { steps: [], spine: null, thin: true }, spine: null, rows, readerLang, ...(excluded ? { excluded } : {}) })
  if (mentionsExcluded(raw).length) return empty(parsed.topic, true)

  // ---- a series asked for by its page's button: that series is the course
  if (from?.kind === 'series') {
    const s = (await db.prepare(SERIES_BY_IDS_SQL).bind(JSON.stringify([from.key])).first<SeriesRow>()) ?? null
    if (!s || excludedRow({ title: s.title, channel_name: s.channel_name })) return empty(parsed.topic)
    const ids = ((await db.prepare(PARTS_SQL).bind(s.id, 40).all<{ video_id: string }>()).results ?? []).map((x) => x.video_id)
    for (const [id, r] of await hydrate(db, ids)) rows.set(id, r)
    const parts = ids.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r && allowed(r)).map((r) => toCand(r, readerLang))
    const info: SeriesInfo = { ...s, hits: s.n, titleTie: true, own: s.orig_lang === own }
    const plan = planCourse([], { beginner: parsed.beginner, spine: { info, parts } })
    return { parsed, label: s.title, subject: null, teacher: null, plan, spine: { ...info, channel_name: s.channel_name }, rows, readerLang }
  }

  // ---- the subject
  let subject: q.Entity | null = null
  let teacher: q.Entity | null = null
  if (from) {
    const e = await q.entity(db, from.kind, from.key)
    if (e?.type === 'teacher') teacher = e
    else subject = e
  } else {
    const t = questionTerms(parsed.topic)
    const t2 = t.teachers.length || t.topics.length ? t : questionTerms(raw)
    const [te, to] = await Promise.all([
      t2.teachers[0] ? entityOf(db, t2.teachers[0].slug, 'teacher').catch(() => null) : null,
      t2.topics[0] ? entityOf(db, t2.topics[0].slug, t2.topics[0].kind).catch(() => null) : null,
    ])
    teacher = te
    subject = to
  }
  if ((subject && excludedRow({ title: subject.name })) || (teacher && excludedRow({ title: teacher.name }))) return empty(parsed.topic, true)
  // the series come from the teacher when one is named (theirs, counted by the parts also on the topic)
  const main = teacher ?? subject
  const label = [teacher ? nameIn(teacher, lang) : '', subject ? nameIn(subject, lang) : ''].filter(Boolean).join(' · ') || parsed.topic
  // what a video must name to be on the course: the topic's spellings in any language (the glossary's), else the
  // request's own words; a teacher alone: their name
  const anchors = anchorsOf(subject ? `${nameIn(subject, 'en')} ${nameIn(subject, 'zh')}` : teacher ? nameIn(teacher, 'en') : parsed.topic)
  if (teacher && subject) anchors.teachers = [] // a talk by the teacher must still be on the topic

  // ---- candidates: the subject's best (all languages, and the asker's apart), and the search
  const query = [teacher ? nameIn(teacher, readerLang) : '', subject ? nameIn(subject, readerLang) : parsed.topic].filter(Boolean).join(' ')
  const intros = (lang2: string) =>
    subject
      ? db
          .prepare(INTRO_SQL)
          .bind(subject.type, subject.slug, lang2)
          .all<{ video_id: string }>()
          .then((r) => (r.results ?? []).map((x) => x.video_id))
          .catch(() => [] as string[])
      : Promise.resolve([] as string[])
  const [seriesRows, best, bestOwn, teacherBest, found, introOwn, introAll] = await Promise.all([
    main
      ? db
          .prepare(SERIES_SQL)
          .bind(main.type, main.slug, (subject ?? main).type, (subject ?? main).slug)
          .all<SeriesRow>()
          .then((r) => r.results ?? [])
          .catch((err) => (console.error('learn series', String(err).slice(0, 160)), [] as SeriesRow[]))
      : Promise.resolve([] as SeriesRow[]),
    subject ? q.entityVideos(db, subject.type, subject.slug, { limit: 40, perChannel: 2 }).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
    subject && own ? q.entityVideos(db, subject.type, subject.slug, { limit: 24, perChannel: 2, origLang: own }).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
    teacher ? q.entityVideos(db, 'teacher', teacher.slug, { limit: 60, perChannel: 6 }).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
    ctx.index.search(query, { noRestricted: true, maxLevel: 2 }, 16, ctx.usage, { lang: readerLang, ...(own ? { own } : {}) }).catch((err) => (console.error('learn search', String(err).slice(0, 160)), { ids: [] as string[] })),
    own ? intros(own) : Promise.resolve([] as string[]),
    intros(''),
  ])
  const searchIds = 'note' in found && found.note ? [] : found.ids
  const searchOwn = ('own' in found && found.own) || []

  // ---- the spine
  const sInfo = (s: SeriesRow): SeriesInfo & { channel_name: string | null } => ({
    id: s.id,
    title: s.title,
    n: s.n,
    channel_id: s.channel_id,
    channel_name: s.channel_name,
    orig_lang: s.orig_lang,
    tradition: s.tradition,
    rank_score: s.rank_score,
    // a teacher and a topic: the teacher's parts that are also on the topic
    hits: subject && teacher ? (s.on_topic ?? 0) : (s.hits ?? 0),
    titleTie: !!subject && isRelevant({ title: s.title }, { phrases: anchors.phrases, words: anchors.words }),
    shared: !!subject && questionTerms(s.title).topics.some((h) => h.kind === 'text' && h.slug !== subject.slug),
    own: !!own && s.orig_lang === own,
  })
  let infos = seriesRows.filter((s) => !excludedRow({ title: s.title, channel_name: s.channel_name })).map(sInfo)
  // no entity (a free request): the series of the search's candidates, counted among them
  if (!main) {
    const pre = await hydrate(db, [...searchOwn, ...searchIds])
    const count = new Map<string, number>()
    for (const r of pre.values()) if (r.series_id && allowed(r) && isRelevant(r, anchors)) count.set(r.series_id, (count.get(r.series_id) ?? 0) + 1)
    for (const [id, r] of pre) rows.set(id, r)
    if (count.size) {
      const got = ((await db.prepare(SERIES_BY_IDS_SQL).bind(JSON.stringify([...count.keys()].slice(0, 40))).all<SeriesRow>()).results ?? []) as SeriesRow[]
      infos = got.filter((s) => !excludedRow({ title: s.title, channel_name: s.channel_name })).map((s) => sInfo({ ...s, hits: count.get(s.id) ?? 0 }))
      // found by the words, so the title must carry the topic
      for (const i of infos) i.titleTie = isRelevant({ title: i.title }, { phrases: anchors.phrases, words: anchors.words })
    }
  }
  // a teacher alone: any of their series can be the spine (their talks are the subject); with a topic, the series
  // must be on it
  if (teacher && !subject) for (const i of infos) i.titleTie = i.hits >= Math.min(i.n, 3)
  // the best few, then how whole each one's run of parts is (parts 5–8 that never reached the library count against it)
  type PartRow = { video_id: string; series_part: number | null; level: number | null; published_at: string | null }
  // the asker's language first: a series they cannot follow is a spine only when none in their language is
  const ranked0 = rankSpines(infos, 8)
  const top = (ranked0.some((s) => s.own) ? ranked0.filter((s) => s.own) : ranked0).slice(0, 5)
  const partsOf = new Map<string, PartRow[]>()
  await Promise.all(top.map(async (s) => partsOf.set(s.id, ((await db.prepare(PARTS_SQL).bind(s.id, 40).all<PartRow>()).results ?? []) as PartRow[])))
  const fit = new Map(top.map((s) => [s.id, partsFit((partsOf.get(s.id) ?? []).map((x) => ({ part: x.series_part, level: x.level })), parsed.beginner)]))
  // a run that serves badly (begins in the middle, gaps, all advanced for a beginner): no spine, the plan by level
  const spine = pickSpine(top.filter((s) => (fit.get(s.id) ?? 0) >= MIN_FIT), fit)
  let spineParts: Cand[] = []
  const spineRows = spine ? (partsOf.get(spine.id) ?? []) : []
  // several courses filed as one series: upload order, not the clashing part numbers
  const mixed = mixedParts(spineRows.map((x) => ({ part: x.series_part })))
  if (mixed) spineRows.sort((a, b) => String(a.published_at ?? '').localeCompare(String(b.published_at ?? '')))
  const partIds = spineRows.map((x) => x.video_id)

  // ---- rows for everything, then the planner
  const ids = [...new Set([...bestOwn, ...best, ...teacherBest].map((v) => v.video_id).concat(introOwn, introAll, searchOwn, searchIds, partIds))].filter((id) => !rows.has(id))
  for (const [id, r] of await hydrate(db, ids)) rows.set(id, r)
  if (spine) spineParts = partIds.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r && allowed(r)).map((r) => toCand(r, readerLang))
  // their numbers clash: a part is its place in the course
  if (mixed) spineParts = spineParts.map((r, i) => ({ ...r, series_part: i + 1 }))
  const subjectTagged = new Set([...best, ...bestOwn].map((v) => v.video_id).concat(introOwn, introAll))
  const teacherTagged = new Set(teacherBest.map((v) => v.video_id))
  // tagged with the topic, or naming it; a teacher alone: their talks
  // a teacher and a topic: their talks (tagged with them, or naming them) that are on the topic
  const teacherAnchors = teacher ? anchorsOf(nameIn(teacher, 'en')) : null
  const byTeacher = (r: VideoRow) => teacherTagged.has(r.video_id) || (!!teacherAnchors && isRelevant(r, { phrases: [], words: [], teachers: teacherAnchors.teachers }))
  const onTopic = (r: VideoRow) =>
    teacher && subject ? byTeacher(r) && (subjectTagged.has(r.video_id) || isRelevant(r, anchors)) : subjectTagged.has(r.video_id) || (!subject && teacherTagged.has(r.video_id)) || isRelevant(r, anchors)
  const listOf = (list: string[]) => list.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r && allowed(r) && onTopic(r))
  const allList = listOf([...best.map((v) => v.video_id), ...teacherBest.map((v) => v.video_id), ...searchIds, ...introAll])
  const ownList = listOf([...bestOwn.map((v) => v.video_id), ...searchOwn, ...introOwn])
  // the asker's language first (three places in four), then the rest
  // the title (any of its languages) names the subject; a teacher alone: every talk of theirs counts
  const named = (r: VideoRow) => (!subject && teacher ? true : isRelevant({ title: r.title, title_zh: r.title_zh, title_en: r.title_en }, { phrases: anchors.phrases, words: anchors.words, teachers: [] }))
  const ranked = ownFirst(ownList, allList, (r) => r.video_id).map((r) => toCand(r, readerLang, named))
  const plan = planCourse(ranked, { beginner: parsed.beginner, spine: spine && spineParts.length >= 3 ? { info: spine, parts: spineParts } : null })
  const spineOut = plan.spine ? (infos.find((i) => i.id === plan.spine!.id) as (SeriesInfo & { channel_name: string | null }) | undefined) ?? null : null
  return {
    parsed,
    label,
    subject: subject ? { type: subject.type, slug: subject.slug, name: nameIn(subject, lang) } : null,
    teacher: teacher ? { type: 'teacher', slug: teacher.slug, name: nameIn(teacher, lang) } : null,
    plan,
    spine: spineOut,
    rows,
    readerLang,
  }
}
