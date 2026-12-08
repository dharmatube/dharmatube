// What an agent gets back: compact objects built field by field from D1 rows (a whitelist, never a spread), so nothing
// the YouTube API Services policies keep out can slip through:
//   - no view, like or subscriber counts, and no order built on them (Developer Policies III.E.4);
//   - every video carries its DharmaTube link (/v/<id>) and its YouTube link;
//   - no description and no transcript or subtitle text: a video says which subtitle languages exist, and its summary
//     is the library's own (written by AI from the talk, marked so in the guide), cut to SUMMARY_MAX characters.
import { duration } from '../lib/format'
import { entityHref, channelHref } from '../lib/paths'
import { aiLangs } from '../lib/reader-first'

/** The site's address when SITE_ORIGIN is not set (lib/origin.ts siteOrigin gives the configured one). */
export const DEFAULT_SITE = 'https://dharmatube.tv'
export const SUMMARY_MAX = 300
/** Summary length in lists (search results, a channel's talks, a study plan). */
export const SUMMARY_LIST = 160

export const videoUrl = (site: string, id: string) => `${site}/v/${id}`
export const youtubeUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`
export const channelUrl = (site: string, c: { handle?: string | null; channel_id: string }) => `${site}${channelHref(c.handle, c.channel_id)}`
export const youtubeChannelUrl = (id: string) => `https://www.youtube.com/channel/${id}`
export const nameUrl = (site: string, e: { type: string; slug: string }) => `${site}${entityHref(e)}`
export const seriesUrl = (site: string, id: string) => `${site}/series/${encodeURIComponent(id)}`

/** videos.level as a word: 0 beginner … 3 needs a teacher's guidance (docs/LABELS.md). */
export const LEVEL_WORDS = ['beginner', 'foundation', 'advanced', 'needs a teacher'] as const
export const levelWord = (n: number | null | undefined) => (n != null && n >= 0 && n <= 3 ? LEVEL_WORDS[n] : undefined)
export const BANDS = ['featured', 'included', 'candidate'] as const
export const bandOf = (rank: number | null | undefined) => (rank != null && rank >= 0 && rank <= 2 ? BANDS[rank] : undefined)

const one = (s: string | null | undefined, max: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
/** Drop undefined, null, '' and false (keeps objects small; a missing field means "not known" or "no"). */
const compact = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)) as T
const list = (s: string | null | undefined) => [...new Set(String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean))]

/** The fields a video shape reads (VideoCard of lib/db.ts and VideoRow of ai/retrieve.ts both have them). */
export type VideoIn = {
  video_id: string
  title: string | null
  title_en?: string | null
  published_at: string | null
  duration_sec: number | null
  tradition?: string | null
  school?: string | null
  content_type?: string | null
  level?: number | null
  orig_lang?: string | null
  live_status?: string | null
  scheduled_start?: string | null
  summary_en?: string | null
  summary_zh?: string | null
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
}

export type VideoOut = {
  id: string
  title: string
  title_en?: string
  url: string
  youtube: string
  channel?: string
  handle?: string
  published?: string
  duration?: string
  tradition?: string
  school?: string
  type?: string
  level?: string
  spoken?: string
  live?: 'live' | 'upcoming'
  starts?: string
  summary?: string
  why?: string
  stage?: string
  part?: number
  /** kept in KV only: the talk is about death or dying by its titles (ai/safety.ts deathTitled), so a caller in distress
   *  never gets it; publicVideo() drops it before anything leaves the server */
  _d?: true
}

/** One video. summary = max characters of the English summary (0 = none, capped at SUMMARY_MAX). */
export function videoOut(site: string, v: VideoIn, o: { summary?: number; why?: string; stage?: string; part?: number | null; death?: boolean } = {}): VideoOut {
  const live = v.live_status === 'live' || v.live_status === 'upcoming' ? v.live_status : undefined
  const n = Math.min(SUMMARY_MAX, Math.max(0, o.summary ?? 0))
  const title = one(v.title, 200) || '(untitled)'
  const en = one(v.title_en, 200)
  return compact({
    id: v.video_id,
    title,
    title_en: en && en !== title ? en : undefined,
    url: videoUrl(site, v.video_id),
    youtube: youtubeUrl(v.video_id),
    channel: one(v.channel_name, 80) || undefined,
    handle: v.channel_handle || undefined,
    published: live === 'upcoming' ? undefined : v.published_at?.slice(0, 10),
    duration: duration(v.duration_sec) || undefined,
    tradition: v.tradition || undefined,
    school: v.school || undefined,
    type: v.content_type && v.content_type !== 'other' ? v.content_type : undefined,
    level: levelWord(v.level),
    spoken: v.orig_lang || undefined,
    live,
    starts: live === 'upcoming' ? (v.scheduled_start ?? undefined) : undefined,
    summary: n ? one(v.summary_en || v.summary_zh, n) || undefined : undefined,
    why: o.why || undefined,
    stage: o.stage || undefined,
    part: o.part ?? undefined,
    _d: o.death ? (true as const) : undefined,
  })
}

/** A video as it leaves the server (the KV-only marks dropped). */
export function publicVideo(v: VideoOut): VideoOut {
  if (!('_d' in v)) return v
  const { _d, ...rest } = v
  return rest
}

/** Subtitle languages a video has on DharmaTube (codes only, never their text), the AI-made ones apart. */
export function subtitleLangs(v: { sub_langs?: string | null; ai_langs?: string | null }): { subtitles?: string[]; ai_subtitles?: string[] } {
  const own = list(v.sub_langs)
  const a = aiLangs(v.ai_langs)
  const ai = [...new Set([...a.subs, ...a.tr])].filter((x) => !own.includes(x))
  return compact({ subtitles: own.length ? own : undefined, ai_subtitles: ai.length ? ai : undefined })
}

export type ChannelIn = {
  channel_id: string
  handle: string | null
  name: string | null
  tradition: string | null
  school: string | null
  content: string | null
  band_rank: number
  kind: string | null
  language: string | null
  region: string | null
  site_videos: number
  why: string | null
}

/** One channel: who it is and the library's note on why it is in (written in Chinese; why_zh says so). */
export function channelOut(site: string, c: ChannelIn, o: { why?: number } = {}) {
  return compact({
    name: one(c.name, 100) || c.handle || c.channel_id,
    handle: c.handle || undefined,
    id: c.channel_id,
    url: channelUrl(site, c),
    youtube: youtubeChannelUrl(c.channel_id),
    tradition: c.tradition || undefined,
    school: c.school || undefined,
    content: c.content || undefined,
    band: bandOf(c.band_rank),
    kind: c.kind || undefined,
    language: c.language || undefined,
    region: c.region || undefined,
    videos: c.site_videos || undefined,
    why_zh: one(c.why, o.why ?? 200) || undefined,
  })
}

/** The UI languages a name is given in (entities.names), in the site's order. */
const NAME_LANGS = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']

/** A teacher, text, topic or practice (an entity) with its page. `names`: its name in each interface language (left out
 *  of lists: withNames false). */
export function nameOut(site: string, e: { type: string; slug: string; name: string; names?: string | null; count: number }, extra: Record<string, unknown> = {}, withNames = true) {
  let names: Record<string, string> | undefined
  try {
    const m = e.names ? (JSON.parse(e.names) as Record<string, unknown>) : null
    if (m && typeof m === 'object') {
      const got = Object.fromEntries(NAME_LANGS.filter((l) => typeof m[l] === 'string' && (m[l] as string).trim()).map((l) => [l, one(m[l] as string, 120)]))
      if (Object.keys(got).length) names = got
    }
  } catch {
    names = undefined
  }
  const name = one(names?.en ?? e.name, 120)
  return compact({ name, type: e.type, slug: e.slug, url: nameUrl(site, e), videos: e.count, ...(withNames && names && Object.keys(names).some((l) => l !== 'en') ? { names } : {}), ...extra })
}

export type SeriesIn = {
  series_id: string
  title: string
  n_videos: number
  tradition: string | null
  orig_lang: string | null
  first_published: string | null
  last_published: string | null
  total_sec: number | null
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
}

export function seriesOut(site: string, s: SeriesIn) {
  return compact({
    id: s.series_id,
    title: one(s.title, 200),
    url: seriesUrl(site, s.series_id),
    channel: one(s.channel_name, 80) || undefined,
    handle: s.channel_handle || undefined,
    channel_url: channelUrl(site, { handle: s.channel_handle, channel_id: s.channel_id }),
    parts: s.n_videos || undefined,
    tradition: s.tradition || undefined,
    spoken: s.orig_lang || undefined,
    first: s.first_published?.slice(0, 10),
    last: s.last_published?.slice(0, 10),
    total: duration(s.total_sec) || undefined,
  })
}

/** Every key anywhere in a value (tests: nothing named like a YouTube statistic leaves the server). */
export function allKeys(v: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) allKeys(x, acc)
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      acc.add(k)
      allKeys(x, acc)
    }
  return acc
}
