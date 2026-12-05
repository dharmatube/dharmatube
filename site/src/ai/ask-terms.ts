// What a question is about, for the curator's searches (audit 2026-11-29, data/audit-1129-ask.md). Pure: the glossary
// and the keyword heuristics only, no D1.
//   questionTerms   the glossary's teachers, texts and topics named in the question (any language), the generic ones
//                   (dharma, meditation, a dharma talk, sutra) apart: they say nothing about the subject
//   searchAllQuery  the compact search for "see all N in the library" (/search?q=): the subject in the asker's language
//                   (a teacher as named), else the question itself
import { entryBySlug, findTerms, fold, renderingOf, spellingsOf, type TermHit } from './glossary'
import { extractKeywords } from './text'

/** Glossary entries too general to be a subject: every talk is about the Dharma, most are meditation. */
export const GENERIC_SLUGS = new Set(['dharma', 'dharma-talk', 'meditation', 'buddha', 'sutra'])

export type QuestionTerms = { teachers: TermHit[]; topics: TermHit[]; generic: TermHit[] }

/** The glossary terms named in a question, surest first (no weak matches): teachers, topics (texts and terms), generic. */
export function questionTerms(question: string): QuestionTerms {
  const hits = findTerms([String(question ?? '').normalize('NFKC').slice(0, 500)], 'en', 8, { anyLang: true }).filter((h) => !h.weak)
  const uniq = hits.filter((h, i) => hits.findIndex((x) => x.slug === h.slug) === i)
  return {
    teachers: uniq.filter((h) => h.kind === 'teacher'),
    topics: uniq.filter((h) => h.kind !== 'teacher' && !GENERIC_SLUGS.has(h.slug)),
    generic: uniq.filter((h) => h.kind !== 'teacher' && GENERIC_SLUGS.has(h.slug)),
  }
}

/** A term as the asker would search it: its rendering in their language, else the spelling they typed. */
export function termIn(h: TermHit, lang: string): string {
  if (h.kind === 'teacher') return h.matched
  const e = entryBySlug(h.slug)
  return (e && renderingOf(e, lang)) || h.matched
}

/** The search behind "see all N": the teacher and the first topic as the asker writes them (a teacher alone: all their
 *  talks; the question's other words are too loose to count by, "Pema Chodron fall" found 14); with neither, the question. */
export function searchAllQuery(question: string, lang: string): { q: string; compact: boolean } {
  const t = questionTerms(question)
  const parts = [...t.teachers.slice(0, 1), ...t.topics.slice(0, 1)].map((h) => termIn(h, lang))
  if (parts.length) return { q: [...new Set(parts)].join(' ').slice(0, 100), compact: true }
  return { q: String(question ?? '').replace(/\s+/g, ' ').trim().slice(0, 100), compact: false }
}

// ---------------------------------------------------------------- keywords (audit 11-29 fix 4)

/** Words in a question that say nothing about its subject: question words, "talk", "explained", "beginner" (the route
 *  reads those), and the Chinese and Japanese filler a word segmenter leaves. Lower case; checked whole. */
export const GENERIC_WORDS = new Set(
  (
    'buddhism buddhist buddha dharma dhamma talk talks teaching teachings teach explained explain explanation practice practices practise ' +
    'beginner beginners begin start guide introduction intro lecture lectures line way ways dealing deal help ' +
    'phật pháp giảng bài cho người mới bắt đầu hướng dẫn ' +
    'para la el los las de del con ' +
    '讲解 講解 讲座 講座 解说 解說 解説 讲记 講記 开示 開示 法师 法師 大师 大師 入门 入門 初学 初學 新手 方法 怎么办 怎麼辦 时候 時候 最近 下来 下來 ' +
    '晚上 总是 總是 系统 系統 顺序 順序 应该 應該 一下 一点 有点 能不能 什么 什麼 怎么 怎麼 如何 可以 佛法 佛教 学佛 學佛 ' +
    '강의 법문 설법 입문 초보 방법 영상 ' +
    // Thai as extractKeywords leaves it (NFKC splits sara am, so สำหรับ comes out in pieces)
    'การ สำหรับ มือใหม่ เบื้องต้น เบื้อง ต้น วิธี ทำ สําห รับมือ ใหม่'
  )
    .split(/\s+/)
    .flatMap((w) => [w, w.normalize('NFKC')]),
)

const HAN_KANA = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/
const ONLY_KANA = /^[぀-ゟー]+$/u
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Words of a Chinese or Japanese run (Intl.Segmenter): two characters or more, not hiragana alone, not filler. */
export function cjkWords(run: string): string[] {
  if (typeof Intl === 'undefined' || typeof (Intl as { Segmenter?: unknown }).Segmenter !== 'function') return [run]
  const locale = /[぀-ヿ]/.test(run) ? 'ja' : 'zh'
  const words = [...new Intl.Segmenter(locale, { granularity: 'word' }).segment(run)].filter((s) => s.isWordLike).map((s) => s.segment)
  return [...new Set(words.filter((w) => [...w].length >= 2 && !ONLY_KANA.test(w) && !GENERIC_WORDS.has(w)))]
}

/** The spellings a term is searched by: as typed, and as the asker's language, Chinese (both scripts) and English write
 *  it, with its Pali or Sanskrit form in Latin letters. The other languages' spellings stay out (fix 4: "心经" OR'd with
 *  eight languages let short Spanish, Portuguese and Vietnamese titles crowd out the Chinese ones); the second search in
 *  the asker's language and the meaning search find the rest. Generic terms: as typed only. */
export function termSpellings(h: TermHit, lang: string): string[] {
  const e = entryBySlug(h.slug)
  if (!e || GENERIC_SLUGS.has(h.slug)) return [h.matched]
  const cols = [...new Set([lang, 'zh', 'zh-Hant', 'en'])]
  const latin = [e.pali, e.skt].filter((x) => x && x.length >= 4 && !/[^\p{Script=Latin}\s'-]/u.test(x))
  return [...new Set([h.matched, ...cols.map((l) => renderingOf(e, l)), ...latin].filter((x) => x && [...x].length >= 2))]
}

/** What is left of the question once its glossary terms are out: up to `max` keywords, long Chinese and Japanese
 *  runs cut into words (fix 4: "修习慈心禅", "时候腿", "佛法里有" were searched as phrases no title holds). */
export function residualWords(question: string, terms: TermHit[], max = 4): string[] {
  let rest = String(question ?? '').normalize('NFKC').slice(0, 500)
  for (const h of [...terms].sort((a, b) => b.matched.length - a.matched.length)) rest = rest.replace(new RegExp(esc(h.matched), 'giu'), ' ')
  const out: string[] = []
  for (const k of extractKeywords(rest, 8)) {
    // a run of four characters or more is cut into words; a shorter one (睡不着) stays as it is
    const words = HAN_KANA.test(k) && [...k].length >= 4 ? cjkWords(k) : [k]
    for (const w of words) if (!GENERIC_WORDS.has(w.toLowerCase()) && !out.includes(w)) out.push(w)
  }
  return out.slice(0, max)
}

/** The keyword search for a question as the agent asks it (retrieve.ts ftsSearch with AskOpts.lang): each glossary
 *  term in the few spellings above, then the rest of the question as words. */
export function askKeywords(question: string, lang: string): string[] {
  const t = questionTerms(question)
  const all = [...t.teachers, ...t.topics, ...t.generic]
  const spell = [...t.teachers, ...t.topics].flatMap((h) => termSpellings(h, lang))
  // a generic term counts only when nothing else is asked ("meditación para la ansiedad" keeps ansiedad)
  const words = residualWords(question, all)
  const generic = spell.length || words.length ? [] : t.generic.map((h) => h.matched)
  return [...new Set([...spell, ...words, ...generic])].slice(0, 16)
}

// ---------------------------------------------------------------- subjects (fix 4, after FashionTube ai/subjects.ts)

export const MAX_SUBJECTS = 4
/** Videos per subject's search: the seed's 14 for one, fewer each for several (about 14–16 in all). */
export const subjectK = (n: number, one = 14) => (n <= 1 ? one : n === 2 ? 7 : n === 3 ? 5 : 4)

export type Subject = { query: string; slug: string | null }

/**
 * The searches for one question: one per topic it names when it names two or more (texts and terms from the glossary,
 * not the generic ones), at most MAX_SUBJECTS, each with the question's teacher and generic words ("Zen meditation",
 * "Theravada meditation"), so one subject never crowds another out of a shared list. Otherwise one search with the
 * question's own words (the meaning search reads the whole question).
 */
export function planSubjects(question: string): { subjects: Subject[]; split: boolean } {
  const q = String(question ?? '').replace(/\s+/g, ' ').trim()
  const t = questionTerms(q)
  if (t.topics.length < 2) return { subjects: q ? [{ query: q.slice(0, 200), slug: t.topics[0]?.slug ?? null }] : [], split: false }
  const lead = t.teachers[0]?.matched ?? ''
  const tail = t.generic.map((h) => h.matched).join(' ')
  const subjects = t.topics.slice(0, MAX_SUBJECTS).map((h) => ({ query: [lead, h.matched, tail].filter(Boolean).join(' '), slug: h.slug }))
  return { subjects, split: true }
}

// ---------------------------------------------------------------- relevance (fix 5, after FashionTube answer.ts)

/** What a video must name to be on a question: the spellings of its topics (any language: a Spanish talk on the Heart
 *  Sutra is on it), else its own words; and the teachers it names. All empty: nothing to check (filters only). */
export type Anchors = { phrases: string[]; words: string[]; teachers?: string[] }

const spellOf = (h: TermHit) => {
  const e = entryBySlug(h.slug)
  return e ? spellingsOf(e) : [h.matched]
}

export function anchorsOf(query: string): Anchors {
  const t = questionTerms(query)
  const teachers = [...new Set(t.teachers.flatMap(spellOf))]
  const phrases = [...new Set([...t.topics.flatMap(spellOf), ...t.topics.map((h) => h.matched)])]
  const words = phrases.length ? [] : residualWords(query, [...t.teachers, ...t.generic])
  return { phrases, words, teachers }
}

/** Case, accents and spacing folded, so "Thiền hành" finds "thien hanh" and 心經 stays 心經. */
const foldText = (s: string) => fold(s).replace(/\s+/g, ' ')
/** `needle` in `hay` (both folded): Latin from a word start ("sutra" in "sutras", not in "kamasutra"), others anywhere. */
function holds(hay: string, needle: string): boolean {
  const n = foldText(needle).trim()
  if (!n) return false
  if (!/^[\p{Script=Latin}\p{N}\s'-]+$/u.test(n)) return hay.includes(n)
  let at = hay.indexOf(n)
  while (at >= 0) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(hay[at - 1])) return true
    at = hay.indexOf(n, at + 1)
  }
  return false
}

export type GateRow = { title: string | null; title_zh?: string | null; title_en?: string | null; summary_en?: string | null; summary_zh?: string | null; description?: string | null; channel_name?: string | null }

/**
 * Is this video on the question? Its meaning score clears the floor (exact cosine, embed-model.ts), or it names the
 * subject: a topic's spelling in its titles, summaries or channel name (a teacher's or a community's own channel), or
 * twice in its description; without a topic, one of the question's words in a title, or two of them anywhere in its text.
 * A talk by or about the teacher the question names counts too, on whatever it is (印光大师 念佛: his collected
 * writings; "Pema Chodron when things fall apart": her talks): the ranking puts the ones on the subject first.
 */
export function isRelevant(r: GateRow, a: Anchors, score?: number, floor?: number): boolean {
  if (score != null && floor != null && score >= floor) return true
  const teachers = a.teachers ?? []
  if (!a.phrases.length && !a.words.length && !teachers.length) return true
  const titles = foldText([r.title, r.title_zh, r.title_en].filter(Boolean).join(' \n '))
  const about = foldText([r.summary_en, r.summary_zh, r.channel_name].filter(Boolean).join(' \n '))
  const desc = foldText(r.description ?? '')
  const all = `${titles} ${about} ${desc}`
  // a talk by or about the teacher asked for (their name in its title, summary or channel)
  const theirs = teachers.some((p) => holds(titles, p) || holds(about, p))
  if (a.phrases.length) {
    if (a.phrases.some((p) => holds(titles, p) || holds(about, p) || desc.split(foldText(p)).length > 2)) return true
    return theirs
  }
  if (theirs) return true
  if (a.words.some((w) => holds(titles, w))) return true
  return a.words.length > 0 && a.words.filter((w) => holds(all, w)).length >= Math.min(2, a.words.length)
}

/** Fewer videos than this on the question, and the model is told the library is thin on it (FashionTube WEAK_LIBRARY). */
export const THIN_LIBRARY = 3
