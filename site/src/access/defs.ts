// Agent access: what a connecting model sees (server instructions, the 9 tools and their input schemas) and the
// argument checks (pure; the tool runs are in ./data.ts). Arguments are read leniently (a number given as a string,
// "Tibetan" for vajrayana, "guided meditation" for guided-meditation, unknown keys ignored), out-of-range counts are
// clamped, and anything that cannot be read is a tool execution error that says what to send instead (the model can
// correct itself).
import { SITE_NAME } from '../lib/brand'
import { VIDEO_TYPES } from '../lib/ctype'
import { isSchool, SCHOOLS } from '../lib/format'
import { TRADITIONS } from '../lib/taxonomy'
import { ENTITY_TYPES } from '../lib/db'
import { sinceNum } from '../ai/embed-text'
import { spokenLangOf, traditionOf } from '../ai/tools'
import type { ToolDef } from './protocol'

export const SERVER_INFO = { name: 'dharmatube', title: SITE_NAME, version: '1.0.0' }

export const INSTRUCTIONS = `DharmaTube (https://dharmatube.tv) is an index of Buddhist teaching videos on YouTube from every tradition and language: about 1.6 million talks from about 3,600 channels chosen by a written standard (monasteries, lineages, teachers and scholars), labeled with their tradition, school, teachers, texts, topics, practices, spoken language, level and series. The tools call it the library.

Use it whenever the user asks about Buddhist teachings and talks would help: what to watch on a text, a practice or a subject, a teacher's talks, what a term means, or where to begin studying something.
- search_videos: find talks on any subject, in any language (filters: tradition, school, type, spoken language, channel, beginner, date).
- get_name: a teacher, text, topic or practice: its names in eight languages, how many talks per tradition, and its best talks.
- list_names: the teachers, texts, topics or practices with the most talks, in one tradition or matching some words.
- get_video: one talk's labels, teachers, texts, topics, series and related talks (takes an id or a YouTube link).
- get_channel and get_series: who a channel is, and a lecture series in teaching order.
- define_term: a Buddhist term from the library's glossary, with its renderings in eight languages and talks on it.
- learning_path: an ordered study plan on a subject, beginner first (the same plan as https://dharmatube.tv/learn).
- library_guide: the traditions, schools, video types, levels and spoken languages, to choose filters well.

Cite every talk you mention with its DharmaTube link (the "url" field); you may add its YouTube link. The library holds chosen channels, not all of YouTube: an empty result means the library has nothing on it, not that nothing exists; say so. Results carry no view or like counts, so never call a talk popular. title_en and summary are written by AI from the talk: they are not the teacher's words, and you must not quote them as such. Write no quotations for a teacher. Talks that need empowerment or transmission are never listed. When a result carries "help", give that text to the person first, as it is. Some teachers and groups are left out of the library on purpose: when a result says so, do not recommend them.`

/** The video types (videos.content_type), as the site's ?type= filter. */
export const TYPES = [...VIDEO_TYPES]
export const NAME_TYPES = [...ENTITY_TYPES]
export const TRADITION_SLUGS: string[] = [...TRADITIONS]
export const MAX_RESULTS = 20

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const limit = (def: number, max: number, what = 'talks') => ({ type: 'integer', minimum: 1, maximum: max, default: def, description: `How many ${what} (1–${max}).` })
const traditionProp = { type: 'string', enum: TRADITION_SLUGS, description: 'Only this tradition: theravada, mahayana, vajrayana, secular, or pan (across traditions).' }

export const TOOLS: ToolDef[] = [
  {
    name: 'search_videos',
    title: 'Search talks',
    description:
      'Search the library by keywords and meaning, in any language. Returns the best matching talks with title, channel, date, duration, tradition, school, type, level, spoken language, a short summary, why it matched, and DharmaTube and YouTube links. Add filters only when the user asks for them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: "What to find, as the person asked it: 'Heart Sutra commentary', 'how to practice metta', 'Ajahn Chah on fear', '念佛'." },
        tradition: traditionProp,
        school: { type: 'string', description: 'Only this school, e.g. thai-forest, chan, japanese-zen, gelug, plum-village (see library_guide).' },
        type: { type: 'string', enum: TYPES, description: 'Only this kind of video.' },
        spoken: { type: 'string', description: 'Only talks spoken in this language: a code (en, zh, th, my, bo, ja, ko, vi, es …) or its name.' },
        channel: { type: 'string', description: 'Only this channel: @handle, channel id or name.' },
        beginner: { type: 'boolean', description: 'Only talks for beginners and the foundations (no advanced talks).' },
        since: { type: 'string', description: 'Published on or after: YYYY-MM-DD, or 7d, 4w, 6m, 1y.' },
        limit: limit(10, MAX_RESULTS),
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { title: 'Search talks', ...READ_ONLY },
  },
  {
    name: 'get_video',
    title: 'Get one talk',
    description:
      "One talk: its tradition, school, type, level, spoken language, the subtitle languages DharmaTube has for it, its teachers, texts, topics and practices, its series and part, a short summary, and related talks. Takes an 11-character video id or a YouTube or DharmaTube link.",
    inputSchema: {
      type: 'object',
      properties: { video: { type: 'string', description: 'Video id (11 characters) or a youtube.com / youtu.be / dharmatube.tv link.' } },
      required: ['video'],
      additionalProperties: false,
    },
    annotations: { title: 'Get one talk', ...READ_ONLY },
  },
  {
    name: 'get_name',
    title: 'Look up a teacher, text, topic or practice',
    description:
      'Everything the library knows about one name: a teacher (Ajahn Chah), a text (Heart Sutra), a topic (impermanence) or a practice (metta). Returns its type, its names in eight languages, how many talks in each tradition, a short definition when it is a term, and its best talks, plus other names the words could mean. When the words are not one name, found is false and other_matches lists the closest names.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100, description: 'The name as written in any language (Thich Nhat Hanh, 心经, metta) or a DharmaTube slug.' },
        type: { type: 'string', enum: NAME_TYPES, description: 'teacher, text, topic or practice, when the person asking said which.' },
        limit: limit(8, 12),
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { title: 'Look up a name', ...READ_ONLY },
  },
  {
    name: 'list_names',
    title: 'List teachers, texts, topics or practices',
    description: 'The teachers, texts, topics or practices with the most talks in the library: across all of it, within one tradition, or those whose name contains some words.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: NAME_TYPES, description: 'teacher, text, topic or practice.' },
        tradition: traditionProp,
        query: { type: 'string', maxLength: 60, description: 'Words in the name, in any language.' },
        limit: limit(12, MAX_RESULTS, 'names'),
      },
      required: ['type'],
      additionalProperties: false,
    },
    annotations: { title: 'List names', ...READ_ONLY },
  },
  {
    name: 'get_channel',
    title: 'Get a channel',
    description: "A channel in the library: its tradition, school, what it mostly posts, language, the library's note on why it is in (in Chinese), and its best talks.",
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', minLength: 1, maxLength: 120, description: '@handle, channel id (UC…), a YouTube or DharmaTube channel link, or the channel name.' },
        limit: limit(6, 12),
      },
      required: ['channel'],
      additionalProperties: false,
    },
    annotations: { title: 'Get a channel', ...READ_ONLY },
  },
  {
    name: 'get_series',
    title: 'Get a series',
    description: 'A lecture series or course of one channel, its parts in teaching order (part number, then date). Takes a series id or a DharmaTube series link; get_video gives the series of a talk.',
    inputSchema: {
      type: 'object',
      properties: {
        series: { type: 'string', minLength: 1, maxLength: 200, description: 'Series id or a dharmatube.tv/series/<id> link.' },
        limit: limit(MAX_RESULTS, MAX_RESULTS, 'parts'),
      },
      required: ['series'],
      additionalProperties: false,
    },
    annotations: { title: 'Get a series', ...READ_ONLY },
  },
  {
    name: 'define_term',
    title: 'Define a term',
    description:
      "A Buddhist term from the library's glossary (dukkha, bodhicitta, 空性, jhāna): its Sanskrit and Pali forms, its renderings in eight languages, the glossary's short definition, and talks on it. Says so when the glossary does not have the term; then do not define it from the library.",
    inputSchema: {
      type: 'object',
      properties: { term: { type: 'string', minLength: 1, maxLength: 80, description: 'The term as written, in any language or script.' } },
      required: ['term'],
      additionalProperties: false,
    },
    annotations: { title: 'Define a term', ...READ_ONLY },
  },
  {
    name: 'learning_path',
    title: 'Study plan',
    description:
      'An ordered study plan of library talks on a subject, a text or a teacher, beginner first: up to 20 steps, each with its stage (intro, core, deeper), often built on one lecture series. The same plan a person gets at dharmatube.tv/learn. Nothing restricted, nothing past the advanced level. Says so when the library is thin on the subject.',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', minLength: 1, maxLength: 160, description: 'What to study: "the Heart Sutra", "Thich Nhat Hanh on mindfulness", "metta for beginners".' } },
      required: ['topic'],
      additionalProperties: false,
    },
    annotations: { title: 'Study plan', ...READ_ONLY },
  },
  {
    name: 'library_guide',
    title: 'Library guide',
    description: 'How the library is organized: the traditions and schools (with channel and video counts), the video types, the levels, the spoken languages with the most talks, what is written by AI, link patterns and limits. Call it once to choose filters well.',
    inputSchema: { type: 'object', additionalProperties: false },
    annotations: { title: 'Library guide', ...READ_ONLY },
  },
]

export const TOOL_NAMES = TOOLS.map((t) => t.name)

// ---------------------------------------------------------------- argument checks

export type SearchArgs = {
  query: string
  tradition?: string
  school?: string
  type?: string
  spoken?: string
  channel?: string
  beginner: boolean
  since?: number
  limit: number
}
export type VideoArgs = { id: string }
export type NameArgs = { name: string; type?: string; limit: number }
export type ListNamesArgs = { type: string; tradition?: string; query?: string; limit: number }
export type ChannelArgs = { channel: string; limit: number }
export type SeriesArgs = { id: string; limit: number }
export type TermArgs = { term: string }
export type PathArgs = { topic: string }
export type Args = SearchArgs | VideoArgs | NameArgs | ListNamesArgs | ChannelArgs | SeriesArgs | TermArgs | PathArgs | Record<string, never>

export type Checked<T> = { ok: true; args: T } | { ok: false; message: string }
class Bad extends Error {}
const bad = (m: string): never => {
  throw new Bad(m)
}

type Raw = Record<string, unknown>
const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')

function text(raw: Raw, key: string, o: { max: number; required?: boolean }): string | undefined {
  const v = raw[key]
  if (!present(v)) return o.required ? bad(`"${key}" is required.`) : undefined
  if (typeof v !== 'string' && typeof v !== 'number') return bad(`"${key}" must be a string.`)
  const s = String(v).normalize('NFKC').replace(/\s+/g, ' ').trim()
  return s.length > o.max ? s.slice(0, o.max).trim() : s
}

/** An integer, clamped to [min, max]; "10" is read as 10. */
function int(raw: Raw, key: string, def: number, min: number, max: number): number {
  const v = raw[key]
  if (!present(v)) return def
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN
  if (!Number.isFinite(n)) return bad(`"${key}" must be a whole number from ${min} to ${max}.`)
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** true / false, also as "true", "1", "yes" (a query parameter). */
function flag(raw: Raw, key: string): boolean {
  const v = raw[key]
  if (!present(v)) return false
  if (typeof v === 'boolean') return v
  const s = String(v).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'off'].includes(s)) return false
  return bad(`"${key}" must be true or false.`)
}

/** One of `allowed`, read as a slug ("Guided Meditation" and guided_meditation -> guided-meditation). */
function oneOf(raw: Raw, key: string, allowed: readonly string[]): string | undefined {
  const v = raw[key]
  if (!present(v)) return undefined
  const s = String(v).trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/^q-?&?-?a$/, 'qa')
  return allowed.find((a) => a === s) ?? bad(`"${key}" must be one of: ${allowed.join(', ')}.`)
}

/** A tradition by its slug or a common name of it (Tibetan, 南传, Zen is not one: Zen is a school). */
function traditionArg(raw: Raw): string | undefined {
  const v = raw.tradition
  if (!present(v)) return undefined
  return traditionOf(v) || bad(`"tradition" must be one of: ${TRADITION_SLUGS.join(', ')}.`)
}

function schoolArg(raw: Raw): string | undefined {
  const v = raw.school
  if (!present(v)) return undefined
  const s = String(v).trim().toLowerCase().replace(/[\s_]+/g, '-')
  return isSchool(s) ? s : bad(`"school" must be a school slug: ${Object.keys(SCHOOLS).join(', ')} (see library_guide).`)
}

/** An 11-character video id from an id or a youtube.com / youtu.be / dharmatube.tv link, else null. */
export function videoIdOf(s: string): string | null {
  const t = s.trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t
  const m = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/|\/v\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(t)
  return m ? m[1] : null
}

/** A series id from an id or a /series/<id> link, else null. */
export function seriesIdOf(s: string): string | null {
  const t = s.trim()
  const m = /\/series\/([A-Za-z0-9_-]{4,64})(?![A-Za-z0-9_-])/.exec(t)
  if (m) return m[1]
  return /^[A-Za-z0-9_-]{4,64}$/.test(t) ? t : null
}

/** A date written YYYY-MM-DD is a day that exists (2024-13-45 and 2024-02-30 are refused, not read as some other day);
 *  anything else (the spans 7d, 4w …) is left to the parser. */
const realDay = (s: string) => {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s.trim())
  if (!m) return true
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** Check and normalize one tool's arguments. `now` for relative dates (tests pass a fixed clock). */
export function checkArgs(tool: string, raw: Raw, now = Date.now()): Checked<Args> {
  try {
    switch (tool) {
      case 'search_videos': {
        const query = text(raw, 'query', { max: 200, required: true })!
        const sinceRaw = text(raw, 'since', { max: 20 })
        const since = sinceRaw ? ((realDay(sinceRaw) ? sinceNum(sinceRaw, now) : null) ?? bad('"since" must be YYYY-MM-DD (a day that exists) or a span like 7d, 4w, 6m, 1y.')) : undefined
        const spokenRaw = text(raw, 'spoken', { max: 40 }) ?? text(raw, 'lang', { max: 40 })
        const spoken = spokenRaw ? spokenLangOf(spokenRaw, 'en') || bad('"spoken" must be a language code (en, zh, th, my, bo, ja …) or a language name.') : undefined
        const args: SearchArgs = {
          query,
          tradition: traditionArg(raw),
          school: schoolArg(raw),
          type: oneOf(raw, 'type', TYPES),
          spoken,
          channel: text(raw, 'channel', { max: 120 }),
          beginner: flag(raw, 'beginner'),
          since,
          limit: int(raw, 'limit', 10, 1, MAX_RESULTS),
        }
        return { ok: true, args }
      }
      case 'get_video': {
        const v = text(raw, 'video', { max: 300 }) ?? text(raw, 'id', { max: 300 }) ?? text(raw, 'url', { max: 300 }) ?? bad('"video" is required: an 11-character id or a YouTube link.')
        const id = videoIdOf(v) ?? bad('"video" must be an 11-character YouTube video id or a youtube.com / youtu.be / dharmatube.tv link.')
        return { ok: true, args: { id } }
      }
      case 'get_name':
        return { ok: true, args: { name: text(raw, 'name', { max: 100, required: true })!, type: oneOf(raw, 'type', NAME_TYPES), limit: int(raw, 'limit', 8, 1, 12) } }
      case 'list_names': {
        const type = oneOf(raw, 'type', NAME_TYPES) ?? bad(`"type" is required: one of ${NAME_TYPES.join(', ')}.`)
        return { ok: true, args: { type, tradition: traditionArg(raw), query: text(raw, 'query', { max: 60 }), limit: int(raw, 'limit', 12, 1, MAX_RESULTS) } }
      }
      case 'get_channel':
        return { ok: true, args: { channel: text(raw, 'channel', { max: 120 }) ?? text(raw, 'handle', { max: 120 }) ?? bad('"channel" is required: @handle, channel id, link or name.'), limit: int(raw, 'limit', 6, 1, 12) } }
      case 'get_series': {
        const v = text(raw, 'series', { max: 200 }) ?? text(raw, 'id', { max: 200 }) ?? bad('"series" is required: a series id or a dharmatube.tv/series/<id> link.')
        const id = seriesIdOf(v) ?? bad('"series" must be a series id or a dharmatube.tv/series/<id> link (get_video gives the series of a talk).')
        return { ok: true, args: { id, limit: int(raw, 'limit', MAX_RESULTS, 1, MAX_RESULTS) } }
      }
      case 'define_term':
        return { ok: true, args: { term: text(raw, 'term', { max: 80 }) ?? text(raw, 'query', { max: 80 }) ?? bad('"term" is required.') } }
      case 'learning_path':
        return { ok: true, args: { topic: text(raw, 'topic', { max: 160 }) ?? text(raw, 'query', { max: 160 }) ?? bad('"topic" is required.') } }
      case 'library_guide':
        return { ok: true, args: {} }
    }
    return { ok: false, message: `Unknown tool: ${tool}` }
  } catch (err) {
    if (err instanceof Bad) return { ok: false, message: err.message }
    throw err
  }
}
