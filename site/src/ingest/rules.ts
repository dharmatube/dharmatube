// What pipeline/export_d1.py does to a labelled video before it goes online, ported line by line so a row the Worker
// writes is the row the export would write:
//   export_d1.py        slugify, fts_split, fts_rowid, capped_essence, rank_score, series_id_of, spoken_lang,
//                       live_status, majority_tradition, as_int / as_bool_int, BAND_BONUS
//   data_rules.py       teacher_slug, generic_series / detach_series, si_all_night_sermon
//   script_lang.py      script_lang, overrides
//   subs_util.py        base_lang
//   excluded_teachers   talk_of, entity_keys, PROTECTED_CHANNEL
//   glossary.py         norm_key, resolve, names, aliases, field, hints
// The data (glossary keys and entries, the excluded teachers, the generic series names, the channel list) is generated
// from the pipeline by build_rules_data.py into rules-data.ts and parsed on first use. Pure module: node's test runner
// loads it directly (src/ingest/ingest.test.mjs).
import { casefold, combining, cpLen, cpSlice, isAlnum, isMark, rstrip, squash, strip, stripChars, WS } from './py'
import { GLOSSARY_ENTRIES_JSON, GLOSSARY_KEYS_JSON, RULES_JSON, RULES_VERSION } from './rules-data'

export { RULES_VERSION }

type TeacherRule = { name: string; entities: [string, string][]; speaker: [string, string] | null; desc_speaker: [string, string] | null; not: [string, string] | null }
type Rules = {
  prompt_system: string
  prompt_user: string
  content_types: string[]
  content_type_aliases: Record<string, string>
  band_en: Record<string, string>
  school_names: Record<string, string>
  content_names: Record<string, string>
  layer_boost: Record<string, number>
  bare_title_teachers: string[]
  teacher_merge: Record<string, string>
  generic_series: string[]
  excluded_teachers: TeacherRule[]
  channels: string[]
}
type Compiled = Rules & {
  bare: Set<string>
  generic: Set<string>
  channelSet: Set<string>
  teachers: { name: string; speaker: RegExp | null; desc: RegExp | null; not: RegExp | null }[]
  exKeys: Map<string, string> // "type\0slug" -> teacher name
}
// finished values only (never a promise): parsed once per isolate
let rules: Compiled | null = null
export function R(): Compiled {
  if (rules) return rules
  const r = JSON.parse(RULES_JSON) as Rules
  const re = (x: [string, string] | null) => (x ? new RegExp(x[0], x[1]) : null)
  rules = {
    ...r,
    bare: new Set(r.bare_title_teachers),
    generic: new Set(r.generic_series),
    channelSet: new Set(r.channels),
    teachers: r.excluded_teachers.map((t) => ({ name: t.name, speaker: re(t.speaker), desc: re(t.desc_speaker), not: re(t.not) })),
    exKeys: new Map(r.excluded_teachers.flatMap((t) => t.entities.map(([type, slug]) => [`${type}\0${slug}`, t.name] as [string, string]))),
  }
  return rules
}

// ---------------------------------------------------------------- small export helpers

/** export_d1.as_int */
export function asInt(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v === 'string') {
    const t = strip(v)
    return /^[+-]?\d+(?:_\d+)*$/.test(t) ? Number(t.replace(/_/g, '')) : null
  }
  return null
}
/** export_d1.as_bool_int */
export function asBoolInt(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return ['1', 'true', 'yes'].includes(strip(v).toLowerCase()) ? 1 : 0
  if (Array.isArray(v)) return v.length ? 1 : 0
  if (typeof v === 'object') return Object.keys(v as object).length ? 1 : 0
  return v ? 1 : 0
}

export const BAND_BONUS: Record<number, number> = { 0: 15, 1: 5 }
export const BAND_RANK: Record<string, number> = { 主推: 0, 收录: 1, 候补: 2 }
export const layerBoost = (layer: string | null | undefined) => (layer ? R().layer_boost[layer] ?? 0 : 0)

// ---------------------------------------------------------------- slugs, FTS text, rowids

const JOINERS = '‌‍' // ZWNJ / ZWJ
const SLUG_MAX = 80
/** export_d1._latin_base: accents on these fold away; marks on anything else are spelling. */
const latinBase = (ch: string) => ch < 'ɐ' || (/^\p{sc=Latin}$/u.test(ch) && !/^\p{Lm}$/u.test(ch))

/** export_d1.slugify */
export function slugify(name: string): string {
  const kept: string[] = []
  let base = ''
  for (const ch of name.normalize('NFKD')) {
    if (isMark(ch)) {
      if (isAlnum(base) && !latinBase(base)) kept.push(ch)
      else if (!combining(ch)) kept.push(' ')
      continue
    }
    if (JOINERS.includes(ch)) {
      const last = kept[kept.length - 1]
      const joins = isAlnum(base) && !latinBase(base) && kept.length > 0 && (isAlnum(last) || isMark(last))
      kept.push(joins ? ch : ' ')
      continue
    }
    base = ch
    kept.push(ch)
  }
  let s = kept.join('').toLowerCase().replaceAll('đ', 'd')
  s = Array.from(s).map((ch) => (isAlnum(ch) || ch === '_' || isMark(ch) || JOINERS.includes(ch) ? ch : '\0')).join('')
  s = stripChars(s.split(/\0+/).map((p) => stripChars(p, JOINERS)).join('-'), '-_')
  s = s.normalize('NFC')
  const a = Array.from(s)
  if (a.length <= SLUG_MAX) return s
  let cut = SLUG_MAX
  while (cut > 0 && (isMark(a[cut]) || JOINERS.includes(a[cut]) || JOINERS.includes(a[cut - 1]))) cut--
  if (cut === SLUG_MAX) return a.slice(0, cut).join('')
  return cut ? stripRight(a.slice(0, cut).join(''), '-_' + JOINERS).normalize('NFC') : a.slice(0, SLUG_MAX).join('')
}
function stripRight(s: string, chars: string): string {
  const a = Array.from(s)
  let j = a.length
  while (j > 0 && chars.includes(a[j - 1])) j--
  return a.slice(0, j).join('')
}

// Han, kana, Thai, Lao, Burmese, Khmer: one FTS token per character (export_d1.NOSPACE_RE; src/lib/db.ts ftsQuery)
const NOSPACE_RE = /([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ฀-๿຀-໿က-႟ក-៿])/g
/** export_d1.fts_split */
export const ftsSplit = (s: string | null | undefined) => (s ? strip(squash(s.replace(NOSPACE_RE, ' $1 '))) : '')

const M64 = (1n << 64n) - 1n
const B2_IV = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n]
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]
const rotr = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & M64

/** BLAKE2b (RFC 7693), unkeyed, digest of `outlen` bytes: hashlib.blake2b(data, digest_size=outlen). */
export function blake2b(data: Uint8Array, outlen: number): Uint8Array {
  const h = B2_IV.slice()
  h[0] ^= 0x01010000n ^ BigInt(outlen)
  const blocks = Math.max(1, Math.ceil(data.length / 128))
  let t = 0n
  for (let b = 0; b < blocks; b++) {
    const chunk = data.subarray(b * 128, b * 128 + 128)
    t += BigInt(chunk.length)
    const buf = new Uint8Array(128)
    buf.set(chunk)
    const dv = new DataView(buf.buffer)
    const m = Array.from({ length: 16 }, (_, i) => dv.getBigUint64(i * 8, true))
    const v = [...h, ...B2_IV]
    v[12] ^= t & M64
    v[13] ^= t >> 64n
    if (b === blocks - 1) v[14] ^= M64
    const G = (a: number, bb: number, c: number, d: number, x: bigint, y: bigint) => {
      v[a] = (v[a] + v[bb] + x) & M64
      v[d] = rotr(v[d] ^ v[a], 32n)
      v[c] = (v[c] + v[d]) & M64
      v[bb] = rotr(v[bb] ^ v[c], 24n)
      v[a] = (v[a] + v[bb] + y) & M64
      v[d] = rotr(v[d] ^ v[a], 16n)
      v[c] = (v[c] + v[d]) & M64
      v[bb] = rotr(v[bb] ^ v[c], 63n)
    }
    for (let r = 0; r < 12; r++) {
      const s = B2_SIGMA[r % 10]
      G(0, 4, 8, 12, m[s[0]], m[s[1]])
      G(1, 5, 9, 13, m[s[2]], m[s[3]])
      G(2, 6, 10, 14, m[s[4]], m[s[5]])
      G(3, 7, 11, 15, m[s[6]], m[s[7]])
      G(0, 5, 10, 15, m[s[8]], m[s[9]])
      G(1, 6, 11, 12, m[s[10]], m[s[11]])
      G(2, 7, 8, 13, m[s[12]], m[s[13]])
      G(3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
  }
  const out = new Uint8Array(64)
  const dv = new DataView(out.buffer)
  h.forEach((x, i) => dv.setBigUint64(i * 8, x, true))
  return out.slice(0, outlen)
}

/** export_d1.fts_rowid: blake2b(video_id, 8 bytes) big-endian >> 1, as a decimal string (63 bits: past JS's safe ints). */
export function ftsRowid(videoId: string): string {
  let n = 0n
  for (const byte of blake2b(new TextEncoder().encode(videoId), 8)) n = (n << 8n) | BigInt(byte)
  return String(n >> 1n)
}

/** export_d1.series_id_of: blake2b(channel_id NUL key, 6 bytes) hex; key = NFKC, \s+ -> " ", strip, casefold. */
export function seriesIdOf(channelId: string, title: string): string {
  const key = casefold(strip(squash(title.normalize('NFKC'))))
  return Array.from(blake2b(new TextEncoder().encode(`${channelId}\0${key}`), 6), (b) => b.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------- scores

const ESSENCE_CAP_TYPES = ['ritual', 'chanting', 'news']
const ESSENCE_CAP_SHORT = 120
const ESSENCE_CAP_LONG = 21600
const ESSENCE_CAP_LONG_OK = ['retreat', 'commentary']

/** export_d1.capped_essence */
export function cappedEssence(lab: Record<string, unknown>, durationSec: unknown, title: string | null, lang: string | null): number | null {
  const e = asInt(lab.essence)
  if (e === null || e <= 1) return e
  const ct = lab.content_type
  const d = asInt(durationSec)
  if (ESSENCE_CAP_TYPES.includes(ct as string) || (d && d > 0 && d < ESSENCE_CAP_SHORT)) return 1
  if (d && d >= ESSENCE_CAP_LONG && !ESSENCE_CAP_LONG_OK.includes(ct as string) && !siAllNightSermon(ct as string, title, lang)) return 1
  return e
}

/** export_d1.rank_score */
export const rankScore = (lab: Record<string, unknown>, bandRank: number) =>
  (asInt(lab.essence) || 0) * 100 + (asInt(lab.evergreen) || 0) * 30 + (asInt(lab.quality) || 0) * 20 + (BAND_BONUS[bandRank] ?? 0)

// ---------------------------------------------------------------- data_rules.py

/** data_rules.teacher_slug: null for a bare title, the merged slug for a known alias, else the slug. */
export function teacherSlug(slug: string): string | null {
  const r = R()
  if (r.bare.has(slug)) return null
  return Object.hasOwn(r.teacher_merge, slug) ? r.teacher_merge[slug] : slug
}

/** data_rules.series_key: NFKC, casefold, ZWJ/ZWNJ dropped, punctuation / symbols / separators / controls -> spaces. */
export function seriesKey(name: string | null | undefined): string {
  const s = casefold((name ?? '').normalize('NFKC')).replace(/[‍‌]/g, '')
  return Array.from(s).map((ch) => (/^[\p{P}\p{S}\p{Z}\p{C}]$/u.test(ch) ? ' ' : ch)).join('').split(/\s+/).filter(Boolean).join(' ')
}
export const genericSeries = (name: string | null | undefined) => R().generic.has(seriesKey(name))

const SESSION_DAYS = 7
const NUMBERED_SHARE = 0.8
function withinDays(first: string | null, last: string | null, days: number): boolean {
  const a = Date.parse(first ?? '')
  const b = Date.parse(last ?? '')
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(b - a) <= days * 86_400_000
}
/** data_rules.detach_series */
export function detachSeries(name: string | null, nVideos: number, first: string | null, last: string | null, distinctParts: number, fromPlaylist: boolean): boolean {
  if (!genericSeries(name)) return false
  if (nVideos < 2) return true
  if (withinDays(first, last, SESSION_DAYS)) return false
  return fromPlaylist || distinctParts < NUMBERED_SHARE * nVideos
}

const SI_ALL_NIGHT_TYPES = ['teaching', 'lecture', 'story']
const SI_ALL_NIGHT = /දේශනා|දේශනය|දෙසුම|සර්ව\s*ර[ාැ]?ත්රික|තුන්\s*ය[ාැ]?ම|(රාත්රිය|රැය)(ක්)?\s*(පු|පූ)රා/u
const SI_ALL_NIGHT_LATIN = /sermon|deshana|all[- ]?night|overnight/i
/** data_rules.si_all_night_sermon */
export function siAllNightSermon(contentType: string | null | undefined, title: string | null, lang: string | null): boolean {
  if (lang !== 'si' || !SI_ALL_NIGHT_TYPES.includes(contentType ?? '')) return false
  const t = (title ?? '').replace(/[‍‌]/g, '')
  return SI_ALL_NIGHT.test(t) || SI_ALL_NIGHT_LATIN.test(t)
}

// ---------------------------------------------------------------- spoken language (script_lang.py, subs_util.base_lang)

const LANG_ALIASES: Record<string, string> = { iw: 'he', in: 'id', jw: 'jv', fil: 'tl' }
/** subs_util.base_lang: 'en-US' -> 'en', 'a.en' -> 'en', 'iw' -> 'he'; null for multi / und / zxx / mul / -. */
export function baseLang(code: string | null | undefined): string | null {
  if (!code) return null
  let c = strip(code).toLowerCase()
  for (const p of ['a.', 'a-', '.']) if (c.startsWith(p)) c = c.slice(p.length)
  c = c.split(/[-_.]/, 1)[0]
  if (!c || ['multi', 'und', 'zxx', 'mul', '-'].includes(c)) return null
  return LANG_ALIASES[c] ?? c
}

const LATIN_LANGS = new Set('en es pt fr de it id vi nl pl ms tl cs sv da no nb fi tr ro hu hr sk sl et lv lt ca eo af sq'.split(' '))
const SCRIPT_LANG: Record<string, string> = { THAI: 'th', TIBETAN: 'bo', MYANMAR: 'my', HANGUL: 'ko', KHMER: 'km', SINHALA: 'si', KANA: 'ja' }
const TITLE_MIN = 4
const TITLE_SHARE = 0.7
const DESC_CHARS = 1500
const TITLE_ENGLISH = /english|ภาษาอังกฤษ|영어|英語|英语|အင်္ဂလိပ်|ඉංග්‍රීසි|ඉංග්රීසි|អង់គ្លេស|\(en\)|\[en\]/i
// Python's \b is Unicode-aware: a word boundary is between a letter, number or _ of any script and anything else
const DESC_ENGLISH = /(?<![\p{L}\p{N}_])in english(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])english (dhamma|dharma)? ?(talk|teaching|session|class|version|translation|interpret)|translated (in)?to english|ภาคภาษาอังกฤษ|บรรยายภาษาอังกฤษ|영어로|英語で|英文講|英语讲|英語講/iu

function scriptOf(o: number): string | null {
  if (o < 0x80) return (o >= 65 && o <= 90) || (o >= 97 && o <= 122) ? 'LATIN' : null
  if ((o >= 0xc0 && o <= 0x24f) || (o >= 0x1e00 && o <= 0x1eff)) return 'LATIN'
  if (o >= 0x0e00 && o <= 0x0e7f) return 'THAI'
  if (o >= 0x0e80 && o <= 0x0eff) return 'LAO'
  if (o >= 0x0f00 && o <= 0x0fff) return 'TIBETAN'
  if ((o >= 0x1000 && o <= 0x109f) || (o >= 0xa9e0 && o <= 0xa9ff) || (o >= 0xaa60 && o <= 0xaa7f)) return 'MYANMAR'
  if ((o >= 0xac00 && o <= 0xd7af) || (o >= 0x1100 && o <= 0x11ff) || (o >= 0x3130 && o <= 0x318f)) return 'HANGUL'
  if ((o >= 0x1780 && o <= 0x17ff) || (o >= 0x19e0 && o <= 0x19ff)) return 'KHMER'
  if (o >= 0x0d80 && o <= 0x0dff) return 'SINHALA'
  if ((o >= 0x3040 && o <= 0x30ff) || (o >= 0x31f0 && o <= 0x31ff) || (o >= 0xff66 && o <= 0xff9f)) return 'KANA'
  if ((o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3400 && o <= 0x4dbf) || (o >= 0xf900 && o <= 0xfaff)) return 'HAN'
  if (o >= 0x0400 && o <= 0x04ff) return 'CYRILLIC'
  return 'OTHER'
}
function scriptCounts(text: string | null): Map<string, number> {
  const out = new Map<string, number>()
  for (const ch of text ?? '') {
    if (!/^[\p{L}\p{M}]$/u.test(ch)) continue
    const s = scriptOf(ch.codePointAt(0)!)
    if (s) out.set(s, (out.get(s) ?? 0) + 1)
  }
  return out
}
/** script_lang.script_lang */
export function scriptLang(title: string | null, description: string | null = null): string | null {
  const c = scriptCounts(title)
  let total = 0
  for (const n of c.values()) total += n
  if (!total) return null
  let best: [string, number] | null = null
  for (const s of Object.keys(SCRIPT_LANG)) {
    const n = (c.get(s) ?? 0) + (s === 'KANA' && (c.get('KANA') ?? 0) >= 2 ? c.get('HAN') ?? 0 : 0)
    if (n && (best === null || n > best[1])) best = [s, n]
  }
  if (!best || best[1] / total < TITLE_SHARE || best[1] < TITLE_MIN) return null
  if (TITLE_ENGLISH.test(title ?? '') || DESC_ENGLISH.test(cpSlice(description ?? '', DESC_CHARS))) return null
  return SCRIPT_LANG[best[0]]
}
const scriptBase = (lang: string | null | undefined) => (lang ? strip(lang).split('-')[0].split('_')[0].toLowerCase() || null : null)
/** script_lang.overrides */
export function scriptOverrides(labelLang: string | null | undefined, title: string | null, description: string | null = null): string | null {
  const b = scriptBase(labelLang)
  if (!b || !LATIN_LANGS.has(b)) return null
  return scriptLang(title, description)
}

/** export_d1.spoken_lang: label, else what YouTube declares, else the channel's language; a script can overrule a Latin one. */
export function spokenLang(lab: Record<string, unknown>, v: { default_audio_language?: string | null; default_language?: string | null; title?: string | null; description?: string | null }, chLanguage: string | null): string | null {
  const ol = typeof lab.orig_lang === 'string' ? baseLang(lab.orig_lang) : null
  const declared = baseLang(v.default_audio_language) || baseLang(v.default_language)
  const ch = baseLang(chLanguage)
  // No label yet (a stream still running): "en" is the uploader's untouched default more often than the truth. On a
  // channel listed in another language, a title with letters outside ASCII takes the channel's language.
  const lang = ol || (declared === 'en' && ch && ch !== 'en' && NON_ASCII_LETTER.test(v.title ?? '') ? ch : declared) || ch
  return scriptOverrides(lang, v.title ?? null, v.description ?? null) || lang
}
const NON_ASCII_LETTER = /(?![\x00-\x7F])\p{L}/u

// ---------------------------------------------------------------- live status (export_d1.live_status)

const LIVE_GUESS_DAYS = 2
export type LiveInput = { live_broadcast: string | null; duration_sec: number | null; is_live: number | null; published_at: string | null; actual_start: string | null }
/** 'live' | 'upcoming' | 'archive' | 'none', or null = not exported (a stream that ended and is still processing). The
 *  Worker reads uploads playlists (UU), never the live tab (UULV), so a finished stream is known by actual_start. */
export function liveStatus(v: LiveInput, nowMs: number): string | null {
  const lb = (v.live_broadcast ?? '').toLowerCase() || null
  const dur = asInt(v.duration_sec)
  if (lb === 'live' || lb === 'upcoming') return lb
  if (asInt(v.is_live) === 1) {
    if (lb !== null) return null
    const cutoff = new Date(nowMs - LIVE_GUESS_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    if ((v.published_at ?? '') >= cutoff) return dur === 0 ? 'live' : 'upcoming'
    return null
  }
  if (dur && dur > 0 && v.actual_start) return 'archive'
  return 'none'
}

// ---------------------------------------------------------------- entity tradition (export_d1.majority_tradition)

const TRADITION_PCT = 80
const TRADITION_MIN_VIDEOS = 3
export function majorityTradition(traditions: Map<string, number>): string | null {
  let total = 0
  for (const c of traditions.values()) if (c) total += c
  if (total < TRADITION_MIN_VIDEOS) return null
  let best: [string, number] | null = null
  for (const [t, c] of traditions) if (t && t !== 'pan' && c && (best === null || c > best[1])) best = [t, c]
  return best && best[1] * 100 >= total * TRADITION_PCT ? best[0] : null
}

// ---------------------------------------------------------------- excluded teachers (pipeline/excluded_teachers.py)

const PROTECTED_CHANNEL = /example protected channel/iu
/** (type, slug) of an excluded teacher's page -> the teacher's name (excluded_teachers.entity_keys) */
export const excludedEntity = (type: string, slug: string) => R().exKeys.get(`${type}\0${slug}`)
/** excluded_teachers.talk_of: [teacher name, why] for the first excluded teacher whose talk this is, else null. */
export function talkOf(title: string | null, desc: string | null, linkedNames: Set<string>, channelName: string | null): [string, string] | null {
  if (channelName && PROTECTED_CHANNEL.test(channelName)) return null
  const text = `${title ?? ''}\n${desc ?? ''}`
  for (const t of R().teachers) {
    const linked = linkedNames.has(t.name)
    if (t.not && t.not.test(text)) continue
    if (t.speaker && t.speaker.test(title ?? '')) return [t.name, 'title names him as speaker' + (linked ? ' + linked' : '')]
    if (linked && t.desc && t.desc.test(desc ?? '')) return [t.name, 'linked + description names him as speaker']
  }
  return null
}

/** The channel is on the curated list (channels/channels-v1.jsonl); exclude_channels.py removes excluded ones from it. */
export const channelAllowed = (channelId: string) => R().channelSet.has(channelId)

// ---------------------------------------------------------------- glossary (pipeline/glossary.py)

export type GlossKind = 'teacher' | 'text' | 'term'
type GEntry = { n: [string, string][]; a?: string[]; f?: Record<string, string> }
type Gloss = { keys: Record<GlossKind, Map<string, string>>; entries: Record<GlossKind, Record<string, GEntry>>; hintKeys: { key: string; kind: GlossKind; slug: string }[] }
let gloss: Gloss | null = null
function G(): Gloss {
  if (gloss) return gloss
  const k = JSON.parse(GLOSSARY_KEYS_JSON) as Record<GlossKind, [string, string][]>
  const keys = { teacher: new Map(k.teacher), text: new Map(k.text), term: new Map(k.term) }
  const hintKeys: Gloss['hintKeys'] = []
  for (const kind of ['teacher', 'text', 'term'] as GlossKind[]) {
    for (const [key, slug] of keys[kind]) {
      // glossary.hints: shorter Latin aliases ("chan", "zen") match inside unrelated words
      if (cpLen(key) >= (/^[\x00-\x7f]*$/.test(key) ? HINT_MIN_LATIN : HINT_MIN_OTHER)) hintKeys.push({ key, kind, slug })
    }
  }
  gloss = { keys, entries: JSON.parse(GLOSSARY_ENTRIES_JSON), hintKeys }
  return gloss
}
const HINT_MIN_LATIN = 5
const HINT_MIN_OTHER = 2
export const FIELD_KIND: Record<string, GlossKind> = { teachers: 'teacher', texts: 'text', topics: 'term', practices: 'term' }
const HONORIFIC = new RegExp(`^(?:ven(?:erable)?\\.?|rev(?:erend)?\\.?|dr\\.?|prof(?:essor)?\\.?|the)[${WS}]+`, 'i')

/** glossary.norm_key: case, spacing, punctuation and Latin diacritics do not matter; marks in other scripts stay. */
export function normKey(s: unknown): string {
  const t = casefold(String(s ?? '').normalize('NFKC')).replaceAll('đ', 'd')
  const out: string[] = []
  for (const ch of t.normalize('NFD')) {
    if (combining(ch) && out.length && out[out.length - 1] < 'ɐ') continue
    out.push(ch)
  }
  return Array.from(out.join('').normalize('NFC')).filter((ch) => isAlnum(ch) || isMark(ch)).join('')
}
function stripHonorific(s: string): string {
  let t = strip(s)
  for (;;) {
    const u = t.replace(HONORIFIC, '')
    if (u === t) return t
    t = u
  }
}
/** glossary.resolve: the slug when the glossary knows the value, else null. field: teachers | texts | topics | practices */
export function glossResolve(field: string, value: unknown): string | null {
  const kind = FIELD_KIND[field]
  if (!kind || typeof value !== 'string' || !strip(value)) return null
  const table = G().keys[kind]
  return table.get(normKey(value)) ?? table.get(normKey(stripHonorific(value))) ?? null
}
/** glossary.names: [lang, name] in the glossary's order ('zh-Hant' as the site writes it); [] when it has no entry. */
export const glossNames = (kind: GlossKind, slug: string): [string, string][] => (Object.hasOwn(G().entries[kind], slug) ? G().entries[kind][slug].n : [])
export const glossHas = (kind: GlossKind, slug: string) => Object.hasOwn(G().entries[kind], slug)
export const glossAliases = (kind: GlossKind, slug: string): string[] => (glossHas(kind, slug) ? G().entries[kind][slug].a ?? [] : [])
export const glossField = (kind: GlossKind, slug: string, key: string): string | null => (glossHas(kind, slug) ? G().entries[kind][slug].f?.[key] ?? null : null)

export type Hint = { kind: GlossKind; slug: string; zh: string | null; en: string | null }
/** glossary.hints: entries whose names appear in `text`, longest match first, one per slug. */
export function glossHints(text: string, limit = 12): Hint[] {
  const hay = normKey(text)
  if (!hay) return []
  const hits: [number, GlossKind, string][] = []
  for (const h of G().hintKeys) if (hay.includes(h.key)) hits.push([cpLen(h.key), h.kind, h.slug])
  hits.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0))
  const out: Hint[] = []
  const seen = new Set<string>()
  for (const [, kind, slug] of hits) {
    const k = `${kind}\0${slug}`
    if (seen.has(k)) continue
    seen.add(k)
    const names = new Map(glossNames(kind, slug))
    out.push({ kind, slug, zh: names.get('zh') ?? null, en: names.get('en') ?? null })
    if (out.length >= limit) break
  }
  return out
}

// re-exported for label.ts
export { cpSlice, rstrip, squash, strip }
