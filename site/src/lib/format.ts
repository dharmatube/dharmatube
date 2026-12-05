import type { Lang, T } from '../i18n'

export function duration(sec?: number | null): string {
  if (!sec || sec < 0) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const mm = h ? String(m).padStart(2, '0') : String(m)
  return `${h ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`
}

export function compact(n: number | null | undefined, lang: Lang): string {
  if (n == null) return ''
  try {
    return new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  } catch {
    return String(n)
  }
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400],
  ['month', 30 * 86400],
  ['week', 7 * 86400],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
]

export function relTime(iso: string | null | undefined, lang: Lang, now = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const diff = (t - now) / 1000
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  for (const [unit, secs] of UNITS) {
    if (Math.abs(diff) >= secs) return rtf.format(Math.round(diff / secs), unit)
  }
  return rtf.format(0, 'minute')
}

export function shortDate(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'America/New_York' }).format(t)
}

/** Fixture ids (pipeline/export_d1.py --fixture) are not real videos: a calm local placeholder instead of a broken thumbnail. */
const FIXTURE_ID = /^fx\d{9}$/
const fixtureThumb = (id: string) => {
  const n = Number(id.slice(2))
  const hue = 24 + ((n * 47) % 60) // ochre to olive, so a grid of placeholders stays quiet
  const light = 30 + ((n * 13) % 26)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="480" height="270" fill="hsl(${hue} 16% ${light}%)"/><text x="240" y="146" font-family="sans-serif" font-size="20" text-anchor="middle" fill="hsl(${hue} 22% ${light + 34}%)">Example</text></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

export const thumb = (id: string) => (FIXTURE_ID.test(id) ? fixtureThumb(id) : `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`)
/** Sharp card pictures (from FashionTube 4864d1d, 5c7064d, 11-29): hqdefault is 480 px wide with black bars, soft on a
 *  2x screen. hq720 = 1280×720 without bars, mqdefault 320×180, both 16:9; YouTube's WebP copies (/vi_webp/) are the same
 *  pixels at about half the bytes. Not every video has hq720: public/app.js swaps a missing one (404, or a 120×90
 *  placeholder) back to hqdefault.jpg, which every video has. Link previews and structured data keep the JPEG (thumb). */
const ytWebp = (id: string, name: string) => `https://i.ytimg.com/vi_webp/${encodeURIComponent(id)}/${name}.webp`
export const thumbHi = (id: string) => (FIXTURE_ID.test(id) ? fixtureThumb(id) : ytWebp(id, 'hq720'))
/** A 16:9 picture's srcset: mqdefault 320 and hq720 1280 (sddefault and hqdefault are 4:3 frames, cropped differently:
 *  only the fallback). The browser takes mqdefault only where it is as sharp as the slot needs (a slot of up to 320 px on
 *  a 1x screen: the related column, talk rows, tiles); phones and 2x screens get hq720. None for a fixture id. */
export const thumbSet = (id: string) => (FIXTURE_ID.test(id) ? undefined : `${ytWebp(id, 'mqdefault')} 320w, ${ytWebp(id, 'hq720')} 1280w`)
/** `sizes` per container: each slot's largest drawn width (measured 2026-12-04 in Chromium from 390 to 2560 px), never
 *  less, since a slot drawn wider than its `sizes` gets a softer picture. */
export const THUMB_SIZES = {
  /** .video-grid and the home shelves: 316–560 px from 768 px */
  grid: '(max-width: 767.98px) 100vw, 560px',
  /** .video-grid--list (search results): 360 px beside the text (300 with the side column) */
  list: '(max-width: 767.98px) 100vw, 360px',
  /** .video-grid--compact (related videos beside the player): 168 px from 768 px */
  compact: '(max-width: 767.98px) 100vw, 168px',
  /** the home name rows (.tiles--row): 45vw on phones, at most 316 px */
  tiles: '(max-width: 767.98px) 45vw, 320px',
  /** the courses row (.shelf--series): 82% of a phone, at most 490 px */
  series: '(max-width: 767.98px) 82vw, 490px',
  /** a tradition's first talk on a hero page (.lead__thumb): at most 635 px */
  lead: '(max-width: 767.98px) 100vw, 640px',
  /** a talk row's small picture (.talk__thumb): 108–124 px */
  talk: '124px',
  /** the watch page's poster under the player: at most 1,286 px */
  poster: '(max-width: 767.98px) 100vw, 1290px',
} as const
export type ThumbSizes = keyof typeof THUMB_SIZES

/** A language's own name, for /languages. Primary subtags only: videos.orig_lang is the spoken language. */
export const AUTONYM: Record<string, string> = {
  en: 'English', zh: '中文', ja: '日本語', ko: '한국어', vi: 'Tiếng Việt', th: 'ไทย', my: 'မြန်မာ', si: 'සිංහල', km: 'ខ្មែរ', lo: 'ລາວ',
  bo: 'བོད་སྐད', hi: 'हिन्दी', ne: 'नेपाली', bn: 'বাংলা', id: 'Bahasa Indonesia', ms: 'Bahasa Melayu', es: 'Español', pt: 'Português', fr: 'Français',
  de: 'Deutsch', it: 'Italiano', nl: 'Nederlands', pl: 'Polski', ru: 'Русский', mn: 'Монгол', pi: 'Pāli', sa: 'संस्कृतम्', ta: 'தமிழ்', dz: 'རྫོང་ཁ', mr: 'मराठी',
  tl: 'Tagalog', tr: 'Türkçe', uk: 'Українська', cs: 'Čeština', sv: 'Svenska', ar: 'العربية', he: 'עברית', fa: 'فارسی',
  yue: '粵語', nan: '閩南語', mnw: 'ဘာသာမန်', shn: 'တႆး', new: 'नेपाल भाषा', ks: 'कॉशुर',
}

/** Spoken-language codes the export keeps apart that are one language to a reader (finding F12: "Chinese" listed
 *  twice, zh and cmn): the alias is left out of every list that also has its language, and its page goes there. */
export const SPOKEN_SAME: Record<string, string> = { cmn: 'zh' }
/** A list of spoken languages without the aliases of languages it already has. */
export function foldSpoken<T extends { lang: string }>(list: T[]): T[] {
  const has = new Set(list.map((x) => x.lang))
  return list.filter((x) => !(Object.hasOwn(SPOKEN_SAME, x.lang) && has.has(SPOKEN_SAME[x.lang])))
}

/** Name of a spoken language in the UI language: our own wording first (i18n spoken.<code>, which also covers the codes
 *  the runtime's Intl has no name for: nan, mnw, shn, dz, new, ccp, ks, ase, ab, inc, arc), then the platform's, then
 *  the code. */
export function spokenName(code: string | null | undefined, lang: Lang, t: T): string {
  if (!code) return ''
  const key = `spoken.${code}`
  const own = t(key)
  if (own !== key) return own
  try {
    return new Intl.DisplayNames([lang], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

/** What YouTube's player expects for our two Chinese UI codes; other codes pass through. */
export const youtubeHl = (lang: Lang) => (lang === 'zh' ? 'zh-CN' : lang === 'zh-Hant' ? 'zh-TW' : lang)
export const youtubeCc = (lang: Lang) => (lang === 'zh' ? 'zh-Hans' : lang)

/** JSON for <script type="application/json">: safe against </script> and U+2028/2029. */
export function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
export const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})?$/
/** The two-line taxonomy; pipeline/taxonomy.py is the source. School slug -> its tradition, in display order.
 *  A channel's school may be NULL: it belongs to its tradition but to no single school (shown as 综合 / General). */
export const SCHOOLS: Record<string, string> = {
  'thai-forest': 'theravada', 'thai-lao': 'theravada', myanmar: 'theravada', 'sri-lanka': 'theravada', cambodia: 'theravada',
  'south-asia': 'theravada', 'theravada-global': 'theravada', insight: 'theravada',
  chan: 'mahayana', 'pure-land': 'mahayana', 'chinese-doctrinal': 'mahayana', humanistic: 'mahayana',
  'japanese-zen': 'mahayana', 'japanese-pure-land': 'mahayana', 'shingon-tendai': 'mahayana', nichiren: 'mahayana',
  korean: 'mahayana', won: 'mahayana', 'plum-village': 'mahayana', vietnamese: 'mahayana',
  nyingma: 'vajrayana', kagyu: 'vajrayana', sakya: 'vajrayana', gelug: 'vajrayana', 'jonang-rime': 'vajrayana', bon: 'vajrayana', himalaya: 'vajrayana',
  secular: 'secular', navayana: 'pan', 'new-regions': 'pan', cross: 'pan',
}
export const isSchool = (v: unknown): v is string => typeof v === 'string' && Object.hasOwn(SCHOOLS, v)
export const schoolsOf = (tradition: string) => Object.keys(SCHOOLS).filter((s) => SCHOOLS[s] === tradition)
/** What a channel mostly posts. `teaching` is the default and is not shown as a pill. */
export const CONTENTS = ['teaching', 'meditation', 'canon', 'academic', 'science', 'media', 'talk', 'chant', 'art', 'beginner', 'care']
export const isContent = (v: unknown): v is string => typeof v === 'string' && CONTENTS.includes(v)
/** Ranking layers, best first. Used for ordering only (and a small 观察 marker), never as a badge. */
export const LAYERS = ['core', 'major', 'listed', 'watch']

/** Day key in America/New_York (all scheduling/storage is ET). */
export function etDay(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export function clampInt(v: string | undefined | null, def: number, min: number, max: number): number {
  const n = Number.parseInt(v ?? '', 10)
  if (Number.isNaN(n)) return def
  return Math.min(max, Math.max(min, n))
}

// ---------------------------------------------------------------- ported with the shared front end (docs/PORT-FT-2026-11-23.md)

/** A channel picture from YouTube's image host, asked for at 3× the size it is drawn (`=s108` for a 36 px avatar)
 *  instead of the stored 800 px copy: about 2 KB instead of 27 KB, and a 108 px square to decode instead of 800 px.
 *  Any other URL is returned unchanged. */
export const avatarSrc = (src: string, px: number) =>
  src.replace(/^(https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^=]+=s)\d+(?=-|$)/, `$1${Math.min(800, Math.ceil(px * 3))}`)

/** A description without the lines and sentences that hold a link (the link itself is no use in a snippet, and what is
 *  left of its sentence reads as a fragment: "Handouts for the course can be found here:"). */
export function withoutLinkSentences(text: string | null | undefined): string {
  const LINK = /https?:\/\/|www\.\S/i
  return String(text ?? '')
    .split(/\n+/)
    .filter((line) => !LINK.test(line) || line.replace(/https?:\/\/\S+|www\.\S+/gi, '').trim().length > 80)
    .map((line) => line.split(/(?<=[.!?。！？])\s+/).filter((s) => !LINK.test(s)).join(' '))
    .join('\n')
}

/** The start of a long text as one line for a meta description or link preview: whitespace collapsed, cut at a word
 *  near `max` characters with an ellipsis. Nothing useful (empty, or only links) gives undefined. */
export function previewText(text: string | null | undefined, max = 180): string | undefined {
  const line = String(text ?? '').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim()
  if (line.length < 20) return undefined
  if (line.length <= max) return line
  const cut = line.slice(0, max)
  const at = cut.lastIndexOf(' ')
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.!?，。、；：]+$/u, '') + '…'
}

/** The deepest page of a list (a deep ?page= reads about 12,000 rows): 50
 *  pages of 24 = 1,200 videos. A page past it is read as the last one, and the pager offers no "next" there. */
export const MAX_PAGE = 50
/** A channel's own pages go deeper (one index walk of 24 rows a page): 100 pages = 2,400 videos. */
export const CHANNEL_MAX_PAGE = 100
