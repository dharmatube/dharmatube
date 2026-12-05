// The home page's name shelves: texts, teachers and subjects as picture tiles (2026-12-04, after FashionTube's
// lib/home-names.ts). The home page used to open with a block of large text names, each followed by its names in
// Sanskrit, Pali, Tibetan, Chinese and Korean and a table of videos per tradition, and to end in walls of name pills.
// The lines in other scripts at the top broke the page's tone. Now the page is pictures throughout, as on
// FashionTube: each shelf is a row of tiles, a tile is a cover taken from one of the name's own talks, the name in the
// visitor's language (one line) and its count. The counts per tradition stay on /texts and on each text's own page.
//
//   which names  texts and teachers by count (idx_entities_type); subjects: topics and practices by count, one tile per
//                slug (a term can be both: meditation, Buddha recitation), the words that name the site's own format
//                rather than a subject left out (SKIP_TOPICS).
//   the cover    the best of a bounded sample of the name's best talks (pickCover): long enough to be a talk, on the
//                subject (a title that names it in any of its names, the teacher's for a teacher), a teaching, from a
//                core channel, not from before 2014 (4:3 pictures, soft), not shouting. Chosen once per UI language
//                group (home-mix LANG_GROUPS), a talk the reader can follow scoring more (home-pick readable): a
//                Japanese reader's Heart Sutra tile shows a Japanese talk where the sample has a good one. No video is the cover of two
//                tiles for the same reader, and a shelf avoids two covers from one channel while it can.
//   the reads    index.tsx loadNames: the candidates (one read per type), then one sample per name (db.nameSampleStmt:
//                the name's first NAME_SAMPLE links by rank, their video rows by primary key). Computed by the cron with
//                the rest of the home data (KV pd3:home), only every NAMES_EVERY_MS: in between, the cron keeps the
//                names of the value stored before. A visitor's request reads no D1 for them.
import { LANG_GROUPS, uiGroup } from './home-mix'
import { baseLang, readable } from './home-pick'

/** One tile: the name (entities row; `names` cut to what the UI languages show) and its covers. `cover` is the 'en'
 *  group's; `by` holds another group's cover where it differs. */
export type NameCard = { type: string; slug: string; name: string; names: string | null; count: number; cover: string; by?: Record<string, string> }
/** The three shelves, and when they were computed (ms). Missing in values stored before 2026-12-04: the page then
 *  shows the teacher and subject pills of the stored lists, as before. */
export type HomeNames = { at: number; texts: NameCard[]; teachers: NameCard[]; topics: NameCard[] }
/** A name as the candidate statements return it. */
export type NameRow = { type: string; slug: string; name: string; names: string | null; count: number }
/** One video of a name's sample (db.nameSampleStmt): unrestricted, published (no live or upcoming stream). */
export type NameSample = {
  video_id: string
  channel_id: string
  title: string | null
  title_en: string | null
  title_zh: string | null
  published_at: string | null
  duration_sec: number | null
  content_type: string | null
  rank_score: number | null
  orig_lang: string | null
  layer: string | null
}

/** Names per shelf: about three desktop rows' worth, two screens on a phone. */
export const NAMES_PER_SHELF = 15
/** A shelf with fewer names is not drawn (the stored pills stand in for teachers and subjects). */
export const NAMES_MIN = 4
/** The cron recomputes the names this often; in between it keeps those of the value stored before. */
export const NAMES_EVERY_MS = 6 * 3_600_000
/** Candidates read per type (more than a shelf shows: a name without a usable cover is left out). */
export const NAME_CANDIDATES = { text: 24, teacher: 24, topic: 24, practice: 8 } as const
/** Links sampled per name, best first (video_entities.rank_score; equal scores in video id order, so a large name's
 *  sample is a spread of its best talks). 120: the Lotus Sutra's first 60 held no talk in English, its first 120 three
 *  (local copy, 2026-12-04). */
export const NAME_SAMPLE = 120
/** Subjects that are the site's format rather than a subject of their own: every talk is about the Dharma, and a
 *  Dharma talk is what the library holds. */
export const SKIP_TOPICS = new Set(['dharma', 'dharma-talk'])
/** The reader group whose covers are `cover` (the others' differ only where `by` says so). */
export const BASE_GROUP = 'en'

/** The highest rank_score (db: essence*100 + evergreen*30 + quality*20 + band bonus). */
const RANK_MAX = 465
/** Shorter than this is a clip, not a talk. */
const CLIP_SEC = 240
/** Longer than this is a day's stream or a whole retreat: its picture is often a static card. */
const LONG_SEC = 5 * 3600
/** YouTube's pictures of older uploads are 4:3 with black bars and soft. */
const SHARP_FROM = Date.parse('2014-01-01T00:00:00Z')

/** What each format adds: a teaching of the text or by the teacher first; chanting is on the subject for a text. */
const FORMAT: Record<string, number> = { teaching: 1, commentary: 1, lecture: 1, qa: 0.5, retreat: 0.5, 'guided-meditation': 0.5, interview: 0.5, documentary: 0.5 }
const FORMAT_TEXT: Record<string, number> = { ...FORMAT, chanting: 0.5 }
const LAYER: Record<string, number> = { core: 0.5, major: 0.25, watch: -1 }

/** Lower case, compatibility forms folded (full-width letters), diacritics and spacing dropped: how a name is looked
 *  for in a title. Marks are dropped from both sides alike, so Thai or Tibetan names still match their titles. */
export const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')

/** Every name of an entity, folded, at least 2 letters (the stored name, each of `names`, the slug as words). */
export function foldedNames(e: Pick<NameRow, 'name' | 'names' | 'slug'>): string[] {
  const all = [e.name, e.slug.replace(/-/g, ' ')]
  if (e.names) {
    try {
      all.push(...Object.values(JSON.parse(e.names) as Record<string, string>))
    } catch {
      /* a malformed names column: the stored name and slug only */
    }
  }
  return [...new Set(all.map((n) => fold(String(n ?? ''))).filter((n) => [...n].length >= 2))]
}

/** A shouted title ("THE MOST POWERFUL MANTRA!!", "BẠN CÓ BIẾT"): an exclamation mark, or mostly capitals over at least
 *  12 Latin letters. Such videos nearly always carry the same words in big letters on their picture. */
export function shouts(title: string): boolean {
  if (/[!！]/.test(title)) return true // also the full-width mark
  const letters = title.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g) ?? []
  return letters.length >= 12 && letters.filter((c) => c !== c.toLowerCase()).length / letters.length > 0.6
}

/** Does any of the video's titles (its own, the English and Chinese ones) name the entity? */
export function titleNames(x: Pick<NameSample, 'title' | 'title_en' | 'title_zh'>, names: string[]): boolean {
  const titles = [x.title, x.title_en, x.title_zh].filter((s): s is string => !!s).map(fold)
  return names.some((n) => titles.some((t) => t.includes(n)))
}

/** A cover's score, or null when the video cannot be one (a clip, or no id). `channels`: channels this shelf's earlier
 *  tiles took their covers from (a second cover from one of them costs 1.5). */
export function coverScore(x: NameSample, e: Pick<NameRow, 'type'>, names: string[], channels: Set<string>): number | null {
  if (!x.video_id || (x.duration_sec ?? 0) < CLIP_SEC) return null
  const named = titleNames(x, names)
  const at = Date.parse(x.published_at ?? '') || 0
  const fmt = (e.type === 'text' ? FORMAT_TEXT : FORMAT)[x.content_type ?? ''] ?? 0
  return (
    (Math.max(0, Math.min(RANK_MAX, x.rank_score ?? 0)) / RANK_MAX) * 2 +
    fmt +
    // on the subject first: a title that names it outweighs the reader's language (OWN_LANGUAGE), so a text's cover is
    // a talk about that text even where the only such talks are in another language (the Lotus Sutra's English talks
    // in its sample did not name it, 12-04)
    (named ? NAMED : 0) +
    (LAYER[x.layer ?? ''] ?? 0) -
    (at < SHARP_FROM ? 1 : 0) -
    ((x.duration_sec ?? 0) > LONG_SEC ? 0.5 : 0) -
    (shouts(x.title ?? '') ? 1 : 0) -
    (channels.has(x.channel_id) ? 1.5 : 0)
  )
}

/** What a title that names the subject (in any of its names) adds. */
export const NAMED = 3
/** What a talk in the reader's own language adds: more than a teaching format or a core channel, less than a title
 *  that names the subject (NAMED). */
export const OWN_LANGUAGE = 2.5
/** What a talk the reader can follow in another way adds (home-pick readable: English, or a language not known): a
 *  little less, so a Japanese reader's tile shows a Japanese talk before an English one as good. */
export const READABLE = 2

/**
 * The cover of one tile for one reader group: the best video of the sample that no earlier tile of this reader uses,
 * a talk in the group's language scoring OWN_LANGUAGE more, one it can follow otherwise READABLE more; null when no
 * video is usable. Ties: the newer upload (a sharper picture).
 */
export function pickCover(sample: NameSample[], e: NameRow, used: Set<string>, channels: Set<string>, group: string = BASE_GROUP): NameSample | null {
  const names = foldedNames(e)
  let best: { x: NameSample; score: number; at: number } | null = null
  for (const x of sample) {
    if (used.has(x.video_id)) continue
    const s = coverScore(x, e, names, channels)
    if (s == null) continue
    const score = s + (baseLang(x.orig_lang) === baseLang(group) ? OWN_LANGUAGE : readable(x.orig_lang, group) ? READABLE : 0)
    const at = Date.parse(x.published_at ?? '') || 0
    if (!best || score > best.score || (score === best.score && at > best.at)) best = { x, score, at }
  }
  return best?.x ?? null
}

/** The keys of `names` a tile can show (nameOf in views/components.tsx): the UI languages, and the stored name's own
 *  key. The rest (Sanskrit, Tibetan, Pali …) is left out of the stored value. */
const UI_KEYS = new Set(['zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'es'])
export function tileNames(e: Pick<NameRow, 'name' | 'names'>): string | null {
  if (!e.names) return null
  try {
    const m = JSON.parse(e.names) as Record<string, string>
    const keep = Object.fromEntries(Object.entries(m).filter(([k, v]) => UI_KEYS.has(k) || v === e.name))
    return Object.keys(keep).length ? JSON.stringify(keep) : null
  } catch {
    return null
  }
}

/** The subjects shelf's candidates: topics and practices merged by count, one per slug, SKIP_TOPICS left out. */
export function topicOrder(topics: NameRow[], practices: NameRow[]): NameRow[] {
  const seen = new Set<string>()
  return [...topics, ...practices]
    .sort((a, b) => b.count - a.count)
    .filter((e) => {
      if (SKIP_TOPICS.has(e.slug) || seen.has(e.slug)) return false
      seen.add(e.slug)
      return true
    })
}

/**
 * The three shelves from their candidates (in shelf order) and each name's sample. Texts choose their covers first, then
 * teachers, then subjects; per reader group one set of used videos across the shelves, one set of channels per shelf.
 * A name gets a tile when the base group finds it a cover; the other groups then take their own where they can (else
 * the base cover, unless an earlier tile of theirs holds it: then the best other one).
 */
export function homeNames(shelves: { texts: NameRow[]; teachers: NameRow[]; topics: NameRow[] }, samples: Map<string, NameSample[]>, now = Date.now()): HomeNames {
  const key = (e: NameRow) => `${e.type}:${e.slug}`
  const groups = [BASE_GROUP, ...LANG_GROUPS.filter((g) => g !== BASE_GROUP)]
  const used = new Map(groups.map((g) => [g, new Set<string>()]))
  const out: HomeNames = { at: now, texts: [], teachers: [], topics: [] }
  for (const shelf of ['texts', 'teachers', 'topics'] as const) {
    const channels = new Map(groups.map((g) => [g, new Set<string>()]))
    for (const e of shelves[shelf]) {
      if (out[shelf].length >= NAMES_PER_SHELF) break
      const sample = samples.get(key(e)) ?? []
      const base = pickCover(sample, e, used.get(BASE_GROUP)!, channels.get(BASE_GROUP)!, BASE_GROUP)
      if (!base) continue
      const card: NameCard = { type: e.type, slug: e.slug, name: e.name, names: tileNames(e), count: e.count, cover: base.video_id }
      used.get(BASE_GROUP)!.add(base.video_id)
      channels.get(BASE_GROUP)!.add(base.channel_id)
      for (const g of groups.slice(1)) {
        const u = used.get(g)!
        const x = pickCover(sample, e, u, channels.get(g)!, g) ?? base
        u.add(x.video_id)
        channels.get(g)!.add(x.channel_id)
        if (x.video_id !== base.video_id) (card.by ??= {})[g] = x.video_id
      }
      out[shelf].push(card)
    }
  }
  return out
}

/** The cover a reader of this UI language sees. */
export const coverFor = (card: Pick<NameCard, 'cover' | 'by'>, lang: string) => card.by?.[uiGroup(lang)] ?? card.cover
