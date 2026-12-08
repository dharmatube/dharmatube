// The AI's entrances beyond the header's box (2026-12-04, ported from FashionTube's src/ai/entry.ts of 11-30: more
// visitors reach the AI when the question is written for them at the moment they have one, and one tap answers it
// without leaving the page).
//   the companion   the watch page's strip "Ask about this talk": up to 4 ready questions about THIS talk, answered in
//                   place (the talk keeps playing), and the field for a question of one's own (the old "Ask about this
//                   video" box, merged in)
//   the float       a round Ask button in the bottom-end corner of every page but /ask, opening a sheet (touch) or a
//                   small panel (pointer) with three questions about where the visitor is
// Both are built here from what the page already has (the talk's teachers, texts and subjects, the page's subject): no
// model call, no new D1 read on page load. The strings are i18n keys (cq.* for the talk, fq.* and the search chips'
// ask.* for the pages) in the 8 interface languages; names come in the reader's language (views/components nameOf).
// Routing: a question about what is said in the talk (route "video") goes to POST /api/ask-video, which reads the
// transcript and answers with timestamps that seek the player; it is offered only when the talk has a transcript. A
// question about the talk's subject (route "expert") goes to the agent (POST /api/agent: the library, the web for facts),
// and names its subject so the agent needs no page context.
// Safety: both endpoints answer a crisis first, before the cache, the quota and the model (router.ts classifyMessage);
// the agent's exclusions and outside-source gate apply to every question as before. A ready question changes none of it.
// Caching (a cached answer is free: no daily count, no Turnstile, no model call): a ready video question is kept in KV per
// video, language and question (askVideoKey) for 30 days once the server has checked that it is one of that talk's own
// questions (a forged or out-of-date question is answered as one's own and not kept); an agent question that has the
// form of a ready question (fixedForm) is kept 24 hours instead of the 3 hours of any single question (router.ts).
// Switches: AI_COMPANION and AI_FLOAT (wrangler.jsonc): "1" on, "preview" = only in a browser that opened a page with
// ?ai_preview=1 (public/app.js sets the cookie ai_preview; ?ai_preview=0 clears it), "0" off.
import type { T } from '../i18n'
import { dictFor } from '../i18n'
import { askKind, ASK_KEYS } from '../search/logic'

// ---------------------------------------------------------------- switches

export type Gate = 'on' | 'preview' | 'off'
/** A switch's value: "preview" = the preview cookie only, "0" (also "off", "false", unset) = off, anything else = on.
 *  Unset is off here (FashionTube's default is on): an entrance appears only when wrangler.jsonc says so. */
export function gate(v: string | undefined | null): Gate {
  const s = String(v ?? '').trim().toLowerCase()
  if (s === 'preview') return 'preview'
  return s === '' || s === '0' || s === 'off' || s === 'false' ? 'off' : 'on'
}
type SwitchEnv = { AI_COMPANION?: string; AI_FLOAT?: string }
export const companionGate = (env: SwitchEnv) => gate(env.AI_COMPANION)
export const floatGate = (env: SwitchEnv) => gate(env.AI_FLOAT)
/** The edge cache's key part for the switches (lib/params edgeKey): '' while both are off (the keys as before these
 *  entrances existed); else one letter each (o / p / x), so a copy made under one setting is never served under another. */
export function gateTag(env: SwitchEnv): string {
  const c = companionGate(env)
  const f = floatGate(env)
  if (c === 'off' && f === 'off') return ''
  const l = (g: Gate) => (g === 'on' ? 'o' : g === 'preview' ? 'p' : 'x')
  return `${l(c)}${l(f)}`
}
/** The cookie the preview sets (public/app.js). The server never reads it: pages are the same for everyone. */
export const PREVIEW_COOKIE = 'ai_preview'

// ---------------------------------------------------------------- the talk's questions (companion)

export type Route = 'video' | 'expert'
export type Ready = { id: string; q: string; route: Route }
/** What the watch page already has about the talk (db.VideoFull + db.videoEntities, names in the reader's language). */
export type VideoFacts = {
  video_id: string
  content_type: string | null
  /** a transcript can be read (lib/reader-first hasTranscript: subtitle tracks or one the site made) */
  transcript: boolean
  entities: { type: string; name: string }[]
}

/** Questions shown at most (the strip is one row on phones). */
export const MAX_READY = 4
/** The first questions of the priority order always stay; the rest is chosen among the others per talk. */
const KEEP_FIRST = 2

/** What kind of video a format is (ct.* in i18n). */
export type Family = 'talk' | 'qa' | 'meditation' | 'chant' | 'story' | 'other'
const FAMILY: Partial<Record<string, Family>> = {
  teaching: 'talk', commentary: 'talk', lecture: 'talk', retreat: 'talk', interview: 'talk', documentary: 'talk', news: 'talk',
  qa: 'qa',
  'guided-meditation': 'meditation',
  chanting: 'chant', ritual: 'chant',
  story: 'story',
}
export const familyOf = (fmt: string | null | undefined): Family => FAMILY[fmt ?? ''] ?? 'other'

/** One ready question: its id (stable: the answer's cache key and the tests do not depend on the wording), the i18n key,
 *  the route, and the name it needs. */
type Tpl = { id: string; key: string; route: Route; slot?: 'text' | 'teacher' | 'topic' | 'practice' }

const T_ = {
  v_points: { id: 'v_points', key: 'cq.v_points', route: 'video' },
  v_practice: { id: 'v_practice', key: 'cq.v_practice', route: 'video' },
  v_questions: { id: 'v_questions', key: 'cq.v_questions', route: 'video' },
  v_guide: { id: 'v_guide', key: 'cq.v_guide', route: 'video' },
  v_chant: { id: 'v_chant', key: 'cq.v_chant', route: 'video' },
  v_story: { id: 'v_story', key: 'cq.v_story', route: 'video' },
  v_text: { id: 'v_text', key: 'cq.v_text', route: 'video', slot: 'text' },
  text_about: { id: 'text_about', key: 'ask.text_about', route: 'expert', slot: 'text' },
  text_traditions: { id: 'text_traditions', key: 'ask.text_traditions', route: 'expert', slot: 'text' },
  teacher_known: { id: 'teacher_known', key: 'ask.teacher_known', route: 'expert', slot: 'teacher' },
  teacher_start: { id: 'teacher_start', key: 'ask.teacher_start', route: 'expert', slot: 'teacher' },
  topic_what: { id: 'topic_what', key: 'ask.what', route: 'expert', slot: 'topic' },
  topic_traditions: { id: 'topic_traditions', key: 'ask.traditions', route: 'expert', slot: 'topic' },
  practice_how: { id: 'practice_how', key: 'ask.term_practice', route: 'expert', slot: 'practice' },
} satisfies Record<string, Tpl>

/** The order each kind of talk offers its questions in (a question whose name the talk lacks is skipped). */
const ORDER: Record<Family, Tpl[]> = {
  talk: [T_.v_points, T_.v_text, T_.v_practice, T_.text_about, T_.text_traditions, T_.teacher_known, T_.topic_what, T_.topic_traditions, T_.practice_how],
  qa: [T_.v_questions, T_.v_points, T_.v_practice, T_.teacher_known, T_.topic_what, T_.text_about],
  meditation: [T_.v_guide, T_.v_practice, T_.practice_how, T_.topic_what, T_.teacher_known],
  chant: [T_.v_chant, T_.text_about, T_.text_traditions, T_.practice_how, T_.topic_what],
  story: [T_.v_story, T_.v_points, T_.text_about, T_.teacher_known, T_.topic_what],
  other: [T_.v_points, T_.text_about, T_.teacher_known, T_.topic_what, T_.topic_traditions, T_.practice_how],
}

/** A stable small number from a video id (the choice among the questions after the first ones). */
function idHash(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}

/** The names a talk's questions can use: its first text, teacher, subject and practice (db.videoEntities' order). */
export function videoNames(entities: VideoFacts['entities']) {
  const first = (type: string) => entities.find((e) => e.type === type && e.name)?.name ?? null
  return { text: first('text'), teacher: first('teacher'), topic: first('topic'), practice: first('practice') }
}

/**
 * The ready questions of one talk in the reader's language, deterministic per talk: the first KEEP_FIRST of its kind's
 * order that it can serve, then the rest of those it can serve rotated by its id, up to MAX_READY. A "video" question
 * needs the transcript; an "expert" question its name. Nothing usable: none (the strip shows the field only).
 */
export function videoQuestions(v: VideoFacts, t: T): Ready[] {
  const n = videoNames(v.entities ?? [])
  const out: Ready[] = []
  for (const tpl of ORDER[familyOf(v.content_type)] as Tpl[]) {
    if (tpl.route === 'video' && !v.transcript) continue
    const name = tpl.slot ? n[tpl.slot] : undefined
    if (tpl.slot && !name) continue
    const q = t(tpl.key, name ? { name } : undefined).trim()
    if (!q || q === tpl.key || q.includes('{') || out.some((x) => x.q === q)) continue
    out.push({ id: tpl.id, q, route: tpl.route })
  }
  if (out.length <= MAX_READY) return out
  const head = out.slice(0, KEEP_FIRST)
  const rest = out.slice(KEEP_FIRST)
  const start = idHash(v.video_id) % rest.length
  const rot = [...rest.slice(start), ...rest.slice(0, start)].slice(0, MAX_READY - KEEP_FIRST)
  // the chosen ones keep the kind's order (the strongest first)
  return [...head, ...rest.filter((x) => rot.includes(x))]
}

// ---------------------------------------------------------------- the page's questions (float)

export type PageKind = 'home' | 'entity' | 'channel' | 'tradition' | 'search' | 'watch' | 'page'
export type PageAsk = { id: string; q: string }
/** What the sheet gets (a data block in the page, views/layout.tsx): the kind, the subject (its heading) and the
 *  questions. */
export type FloatCtx = { kind: PageKind; subject?: string; qs: PageAsk[] }

const keyId = (k: string) => k.replace(/^[a-z]+\./, '')
const fill = (t: T, keys: string[], vars: Record<string, string>): PageAsk[] => {
  const out: PageAsk[] = []
  for (const k of keys) {
    const q = t(k, vars).trim()
    if (q && q !== k && !q.includes('{') && !out.some((x) => x.q === q)) out.push({ id: keyId(k), q })
  }
  return out
}

/** A teacher's, text's, subject's or practice's page (and the search page when its query names one): the search
 *  page's own Ask chips by kind (search/logic ASK_KEYS), and one more where the kind has two. */
const NAME_EXTRA: Record<string, string[]> = { teacher: ['fq.teacher_who'], term: ['ask.traditions'], text: [], other: [] }
export const nameAsks = (t: T, name: string, type: string | null | undefined): PageAsk[] => {
  const kind = askKind(type)
  return fill(t, [...ASK_KEYS[kind], ...NAME_EXTRA[kind]], { name }).slice(0, 3)
}
/** A channel page (/c/…). */
export const channelAsks = (t: T, name: string): PageAsk[] => fill(t, ['fq.ch_about', 'ask.start'], { name })
/** A tradition page (/tradition/…): `name` = the tradition's name in the reader's language. */
export const traditionAsks = (t: T, name: string): PageAsk[] => fill(t, ['fq.trad_about', 'fq.trad_texts', 'ask.start'], { name })

const dayIndex = (now: Date) => Math.floor((now.getTime() - 5 * 3_600_000) / 86_400_000)
/** Pages without a subject of their own: where a beginner starts, how to start meditating, the Four Noble Truths. */
export const pageAsks = (t: T): PageAsk[] => fill(t, ['fq.begin', 'fq.meditate', 'fq.four_truths'], {})
/** The home page: where to start, meditation, and what one of the texts the home page shows is about (a different one
 *  each ET day, among the first eight). */
export function homeAsks(t: T, texts: string[], now = new Date()): PageAsk[] {
  const pool = texts.filter(Boolean).slice(0, 8)
  const text = pool.length ? pool[dayIndex(now) % pool.length] : null
  return [...fill(t, ['fq.begin', 'fq.meditate'], {}), ...(text ? fill(t, ['ask.text_about'], { name: text }) : fill(t, ['fq.four_truths'], {}))]
}

// ---------------------------------------------------------------- counters (lib/behavior.ts)

/** The anonymous daily totals per entrance (bh_click_day, src "ai", k = one of these; target ''). The companion: shown
 *  (cs: the strip came into view once a page view), a ready question tapped (cq), a question of one's own sent (co). The
 *  round Ask button, per kind of page: opened (fo), a ready question tapped (fq), a question of one's own sent (ft). The
 *  search page's Ask chips: shown (ps: the row came into view once a page view), one tapped (pq). */
export const ENTRY_KEYS: readonly string[] = [
  'cs', 'cq', 'co',
  ...(['home', 'entity', 'channel', 'tradition', 'search', 'watch', 'page'] as const satisfies readonly PageKind[]).flatMap((k) => [`fo:${k}`, `fq:${k}`, `ft:${k}`]),
  'ps:search', 'pq:search',
]

// ---------------------------------------------------------------- cache keys and the ready forms

/** A ready video question's answer in KV: per video, language and question (the question's own text, checked against the
 *  talk's questions before anything is stored). 30 days: an answer about a talk does not age. */
export const ASK_VIDEO_TTL = 30 * 86_400
export async function askVideoKey(videoId: string, lang: string, question: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normForm(question)))
  const hex = [...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
  return `av:v1:${videoId}:${lang}:${hex}`
}
/** An agent answer to a question of a ready form: 24 hours (any other single question: 3 hours, router.ts). */
export const FIXED_AGENT_TTL = 24 * 3600

const normForm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim()
/** The i18n keys of every ready question an agent answers (the page questions and the talk's expert questions). */
const FIXED_KEYS = [
  ...new Set([
    ...Object.values(ASK_KEYS).flat(),
    ...Object.values(NAME_EXTRA).flat(),
    'fq.ch_about', 'fq.trad_about', 'fq.trad_texts', 'fq.begin', 'fq.meditate', 'fq.four_truths',
    ...Object.values(T_).filter((x: Tpl) => x.route === 'expert').map((x) => x.key),
  ]),
]
const formCache = new Map<string, RegExp[]>()
/** The templates of one language as patterns ({name} = 1-80 characters), made once per isolate (plain values). */
function forms(lang: string): RegExp[] {
  let list = formCache.get(lang)
  if (list) return list
  const d = dictFor(lang as never)
  list = FIXED_KEYS.map((k) => d[k])
    .filter((s): s is string => typeof s === 'string' && s.includes('{'))
    .map((s) => new RegExp(`^${normForm(s).split(/\{[a-z]+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.{1,80})')}$`, 'u'))
  formCache.set(lang, list)
  return list
}
/** Has this question the form of one of the ready questions of the language? (A question typed by hand that happens to
 *  read the same is the same question.) Fixed-text questions count too. */
export function fixedForm(question: string, lang: string): boolean {
  const q = normForm(question)
  if (!q || q.length > 200) return false
  const d = dictFor(lang as never)
  if (FIXED_KEYS.some((k) => d[k] && !d[k].includes('{') && normForm(d[k]) === q)) return true
  return forms(lang).some((re) => re.test(q))
}
