// The glossary at run time: which Buddhist terms, texts and teachers appear in these lines, and how the target language
// writes them. Generated data: glossary-data.ts (pipeline/build_glossary_ts.py). The index is built on first use, not at
// module load, so a request that never touches the glossary does not pay for it.
//
// A match is a hint for the translator, never a replacement, and these rules exist because a wrong hint repeats in every line:
//   Latin          word boundaries, case-insensitive, diacritic-insensitive (Prajna finds prajñā); a trailing plural s is fine.
//                  "comma" is karma only because the glossary lists it, and it comes back flagged as a variant.
//   Vietnamese     compared with its marks (phật is not phát), and only in Vietnamese lines. Single syllables are dropped apart
//                  from a few (kinh is also in kinh tế, tâm in trung tâm), the same reason single Han characters are dropped.
//   Spanish        only in Spanish lines when the word differs from English ("fe", "ira").
//   Han, kana      no word boundaries, longest first (般若波羅蜜多 beats 般若). Single characters never match: 空 and 法 are
//                  everywhere. Han-only Japanese spellings need a Japanese line. Katakana needs katakana boundaries (グル in グループ).
//   Hangul         particles attach directly (반야를). One syllable never matches; two need a word start and a known particle
//                  after them (보시를 yes, 보시면 no).
//   Thai           no spaces between words. Short keys must be whole words for Intl.Segmenter (กรรม not in กิจกรรม, กรรมการ).
//   Burmese        the match must end on a syllable boundary.
//   Tibetan        whole syllables only, and at least two: ལས is karma and also the word for "from".
import { GLOSSARY_ROWS, GLOSSARY_VERSION, WEAK_KEYS } from './glossary-data'
import { canonLang } from './text'

export { GLOSSARY_VERSION }

/** Column order in glossary-data.ts. Each UI language has its own column: zh-Hant never falls back to zh. */
const COLUMNS = ['zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'es'] as const
const COL: Record<string, number> = Object.fromEntries(COLUMNS.map((l, i) => [l, i]))
const VI_COL = COL.vi
const ES_COL = COL.es
const JA_COL = COL.ja
const EN_COL = COL.en

export type TermKind = 'term' | 'text' | 'teacher'
const KINDS: Record<string, TermKind> = { t: 'term', x: 'text', p: 'teacher' }

export type GlossaryEntry = {
  slug: string
  kind: TermKind
  /** its note says the word has an ordinary sense or depends on context */
  context: boolean
  renderings: string[] // COLUMNS order
  skt: string
  pali: string
  extra: string[]
  gloss_en: string
  gloss_zh: string
}

export type TermHit = {
  slug: string
  kind: TermKind
  /** the glossary spelling found in the lines */
  matched: string
  /** Sanskrit or Pali form when the glossary has one */
  term: string
  rendering: string
  count: number
  /** matched through an alias: another spelling, or a likely speech-recognition error like "comma" */
  variant: boolean
  /** the key is an ordinary word, so it ranks last */
  weak: boolean
  /** the prompt should say "only if it fits" */
  caution: boolean
}

type Gate = '' | 'vi' | 'ja' | 'es'
type Script = 'han' | 'katakana' | 'hangul' | 'thai' | 'burmese' | 'tibetan' | 'other'
type Key = {
  entry: number
  display: string
  gate: Gate
  variant: boolean
  weak: boolean
  /** Latin keys: tokens, folded unless strict */
  toks?: string[]
  strict?: boolean
  /** script keys */
  text?: string
  script?: Script
}

// ---------------------------------------------------------------- normalization

const LATIN_TOKEN = /[\p{Script=Latin}\p{N}\p{Mn}]+/gu
const NON_LATIN_LETTER = /(?![\p{Script=Latin}])\p{L}/u
const HAN_ONLY = /^\p{Script=Han}+$/u
const KATAKANA_ONLY = /^[\p{Script=Katakana}ー・]+$/u
const HIRAGANA_ONLY = /^[\p{Script=Hiragana}ー]+$/u
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const VI_MARKS = /[ảãạăằắẳẵặâầấẩẫậẻẽẹêềếểễệỉĩịỏõọôồốổỗộơờớởỡợủũụưừứửữựỳỷỹỵđ]/iu
const ES_HINT = /[¿¡ñ]|\b(?:el|los|las|una|que|del|por|para|como|pero|esto|esta)\b/iu
const SKIP = /[\s\p{P}\p{S}\p{N}]/u

/** Lowercase, no diacritics: prajñā -> prajna, Thích -> thich. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/ı/g, 'i').replace(/ß/g, 'ss')
}
const lower = (s: string) => s.normalize('NFC').toLowerCase()
const latinTokens = (s: string, strict: boolean) => (s.match(LATIN_TOKEN) ?? []).map((t) => (strict ? lower(t) : fold(t))).filter(Boolean)

function scriptOf(s: string): Script {
  if (/\p{Script=Han}/u.test(s) || HIRAGANA_ONLY.test(s)) return 'han'
  if (KATAKANA_ONLY.test(s)) return 'katakana'
  if (KANA.test(s)) return 'han'
  if (/\p{Script=Hangul}/u.test(s)) return 'hangul'
  if (/\p{Script=Thai}/u.test(s)) return 'thai'
  if (/\p{Script=Myanmar}/u.test(s)) return 'burmese'
  if (/\p{Script=Tibetan}/u.test(s)) return 'tibetan'
  return 'other'
}

/** The language of one line, from its letters, when the caller does not know. Enough to apply the gates. */
export function guessLang(line: string): string {
  if (KANA.test(line)) return 'ja'
  if (/\p{Script=Hangul}/u.test(line)) return 'ko'
  if (/\p{Script=Thai}/u.test(line)) return 'th'
  if (/\p{Script=Myanmar}/u.test(line)) return 'my'
  if (/\p{Script=Tibetan}/u.test(line)) return 'bo'
  if (/\p{Script=Han}/u.test(line)) return 'zh'
  if (VI_MARKS.test(line.normalize('NFC'))) return 'vi'
  if (ES_HINT.test(line)) return 'es'
  return 'en'
}

// Vietnamese single syllables worth keeping: not parts of everyday compounds.
const VI_SINGLE_OK = new Set(['phật', 'thiền', 'thầy', 'nghiệp', 'bụt', 'chùa'])
// Three letters is usually an accident ("ani", "eno", "wat" in a misheard line); these are not.
const SHORT_LATIN_OK = new Set(['zen', 'bon'])

// ---------------------------------------------------------------- boundaries

const THAI_LEADING = /[เแโใไ]/
const THAI_FOLLOWING = /[\p{Mn}ะาำๅ]/u
const THAI_SHORT = 6 // UTF-16 units: กรรม, ธรรมะ, สติ, ปัญญา are all at risk inside longer words
const KO_TAIL = /^(?:은|는|이|가|을|를|의|에|로|와|과|도|만|란|으로|에서|에게|께|라고|이라|이란|입니다|이다|라는|이라는|하고|하는|한|하여|해서|이고|이며)?(?!\p{Script=Hangul})/u
const TIBETAN_SEP = /[\s་༌།༎]/
const isKatakana = (c: string | undefined) => !!c && /[\p{Script=Katakana}ー]/u.test(c)

function thaiBoundaries(s: string): Set<number> | null {
  if (typeof Intl.Segmenter !== 'function') return null
  const out = new Set<number>([s.length])
  for (const seg of new Intl.Segmenter('th', { granularity: 'word' }).segment(s)) out.add(seg.index)
  return out
}

function boundaryOk(k: Key, s: string, at: number, seg: { get(): Set<number> | null }): boolean {
  const end = at + k.text!.length
  const prev = s[at - 1]
  const next = s[end]
  switch (k.script) {
    case 'katakana':
      return !isKatakana(prev) && !isKatakana(next)
    case 'hangul':
      if (k.text!.length >= 3) return true
      return !(prev && /\p{Script=Hangul}/u.test(prev)) && KO_TAIL.test(s.slice(end, end + 4))
    case 'thai': {
      if (next && THAI_FOLLOWING.test(next)) return false
      if (prev && THAI_LEADING.test(prev)) return false
      if (k.text!.length > THAI_SHORT) return true
      const b = seg.get()
      return !b || (b.has(at) && b.has(end))
    }
    case 'burmese':
      if (next && /\p{M}/u.test(next)) return false
      // the next consonant closes this syllable when an asat or a stacking sign follows it
      return !/[္်]/.test(s[end + 1] ?? '')
    case 'tibetan':
      return (!prev || TIBETAN_SEP.test(prev)) && (!next || TIBETAN_SEP.test(next))
    case 'other':
      return !(next && /\p{M}/u.test(next))
    default:
      return true
  }
}

// ---------------------------------------------------------------- the matcher

function parseRow(row: string): GlossaryEntry | null {
  const f = row.split('\t')
  if (f.length < 7 || !f[0]) return null
  const renderings = (f[2] ?? '').split('|')
  while (renderings.length < COLUMNS.length) renderings.push('')
  return {
    slug: f[0],
    kind: KINDS[f[1]?.[0]] ?? 'term',
    context: (f[1] ?? '').includes('?'),
    renderings,
    skt: f[3] ?? '',
    pali: f[4] ?? '',
    extra: (f[6] ?? '').split('|').filter(Boolean),
    gloss_en: f[7] ?? '',
    gloss_zh: f[8] ?? '',
  }
}

export type FindOpts = {
  /** The language of the lines (a subtitle track's). Otherwise each line's language is guessed from its letters. */
  sourceLang?: string | null
  /** Ignore the language gates: for looking up what someone typed. */
  anyLang?: boolean
}

export type Matcher = {
  /** The terms present in these lines with their rendering in the target language. Terms with no rendering there are left out. */
  find(lines: string[], targetLang: string, max?: number, opts?: FindOpts): TermHit[]
  /** One entry from free text: slug, exact spelling in any language, or the best term inside the text. */
  lookup(text: string): GlossaryEntry | null
  bySlug(slug: string): GlossaryEntry | null
}

/** A matcher over any rows in the glossary-data.ts format (the tests pass their own). */
export function createMatcher(rows: string[], weakKeys = ''): Matcher {
  const entries: GlossaryEntry[] = []
  const slugs = new Map<string, number>()
  const latin = new Map<string, Key[]>()
  const script = new Map<string, Key[]>()
  const exact = new Map<string, number>()
  const weak = new Set(weakKeys.split(/\s+/).filter(Boolean).map((w) => fold(w)))
  const seen = new Map<string, Key>()

  const addKey = (entry: number, display: string, gate: Gate, variant: boolean, strict: boolean, column = -1) => {
    const raw = display.normalize('NFKC').trim()
    if (!raw) return
    const isLatin = !NON_LATIN_LETTER.test(raw)
    const form = isLatin ? latinTokens(raw, false).join(' ') : lower(raw)
    if (form && !exact.has(form)) exact.set(form, entry)
    const strictForm = isLatin && strict ? latinTokens(raw, true).join(' ') : form
    if (strictForm && !exact.has(strictForm)) exact.set(strictForm, entry)

    if (isLatin) {
      const toks = latinTokens(raw, strict)
      if (!toks.length) return
      const only = toks.length === 1 ? toks[0] : ''
      if (only) {
        if (strict && !VI_SINGLE_OK.has(only)) return
        if (!strict && !gate && only.length <= 3 && !SHORT_LATIN_OK.has(only)) return
        if (!strict && gate && only.length < 2) return
      }
      const id = `${strict ? 's' : 'f'}:${toks.join(' ')}`
      const prior = seen.get(id)
      if (prior) {
        if (prior.entry === entry) {
          prior.variant &&= variant
          if (!gate) prior.gate = ''
        }
        return
      }
      const k: Key = { entry, display: raw, gate, variant, strict, toks, weak: toks.length === 1 && weak.has(fold(toks[0])) }
      seen.set(id, k)
      const first = strict ? fold(toks[0]) : toks[0]
      const list = latin.get(first)
      if (list) list.push(k)
      else latin.set(first, [k])
      return
    }

    // non-Latin
    const scr = scriptOf(raw)
    const units = [...raw].length
    if (scr === 'han' && units < 2) return
    if (HIRAGANA_ONLY.test(raw) && units < 3) return
    if (scr === 'katakana' && units < 2) return
    if (scr === 'hangul' && units < 2) return
    if (scr === 'thai' && units < 2) return
    if (scr === 'burmese' && units < 2) return
    if (scr === 'tibetan' && !/[་༌]/.test(raw)) return
    if (scr === 'other' && units < 3) return
    let g = gate
    if (column === JA_COL && HAN_ONLY.test(raw)) g = 'ja'
    const id = `n:${form}`
    const prior = seen.get(id)
    if (prior) {
      if (prior.entry === entry) {
        prior.variant &&= variant
        if (!g) prior.gate = ''
      }
      return
    }
    const k: Key = { entry, display: raw, gate: g, variant, weak: weak.has(raw), text: lower(raw), script: scr }
    seen.set(id, k)
    const first = k.text![0]
    const list = script.get(first)
    if (list) list.push(k)
    else script.set(first, [k])
  }

  for (const row of rows) {
    const e = parseRow(row)
    if (!e) continue
    const i = entries.length
    entries.push(e)
    slugs.set(e.slug, i)
    const nomatch = new Set(row.split('\t')[5]?.split('|').filter(Boolean) ?? [])
    if (e.skt) addKey(i, e.skt, '', false, false)
    if (e.pali) addKey(i, e.pali, '', false, false)
    e.renderings.forEach((r, col) => {
      if (!r || nomatch.has(r)) return
      if (col === VI_COL) return addKey(i, r, 'vi', false, true, col)
      // an English or Sanskrit word used in Spanish too needs no gate; addKey clears a gate when the same key comes ungated
      if (col === ES_COL) return addKey(i, r, 'es', false, false, col)
      return addKey(i, r, '', false, false, col)
    })
    for (const x of e.extra) {
      const m = /^(vi|ja|es):(.+)$/.exec(x)
      if (m) addKey(i, m[2], m[1] as Gate, true, m[1] === 'vi')
      else addKey(i, x, '', true, false)
    }
  }
  // longest first, so a longer term always gets the first try
  for (const list of latin.values()) list.sort((a, b) => b.toks!.length - a.toks!.length)
  for (const list of script.values()) list.sort((a, b) => b.text!.length - a.text!.length)

  type Tally = { key: Key; count: number; order: number; variant: boolean; weak: boolean }

  const scan = (lines: string[], anyLang: boolean, sourceLang: string): Map<number, Tally> => {
    const tallies = new Map<number, Tally>()
    let order = 0
    const record = (k: Key) => {
      const t = tallies.get(k.entry)
      if (!t) {
        tallies.set(k.entry, { key: k, count: 1, order: order++, variant: k.variant, weak: k.weak })
        return
      }
      t.count++
      // the plainest way it was found is the one to report
      if ((t.weak && !k.weak) || (t.variant && !k.variant)) {
        t.key = k
        t.weak = k.weak
        t.variant = k.variant
      }
    }
    for (const rawLine of lines) {
      const s = String(rawLine ?? '').normalize('NFKC')
      if (!s) continue
      let guess = ''
      const lang = () => sourceLang || (guess ||= guessLang(s))
      const open = (g: Gate) => {
        if (!g || anyLang) return true
        if (g === 'ja') return lang() === 'ja' || KANA.test(s)
        return lang() === g
      }

      // Latin tokens
      const raws = s.match(LATIN_TOKEN) ?? []
      if (raws.length) {
        const folded = raws.map(fold)
        const strict = raws.map(lower)
        for (let i = 0; i < raws.length; ) {
          if (!folded[i]) {
            i++
            continue
          }
          const direct = latin.get(folded[i]) ?? []
          // bodhisattvas -> bodhisattva: a plural only ever ends a key
          const plural = folded[i].length >= 5 && folded[i].endsWith('s') ? (latin.get(folded[i].slice(0, -1)) ?? []).filter((k) => k.toks!.length === 1 && !k.strict) : []
          let hit: Key | null = null
          for (const k of direct.length && plural.length ? [...direct, ...plural] : direct.length ? direct : plural) {
            if (!open(k.gate)) continue
            const toks = k.toks!
            if (i + toks.length > raws.length) continue
            const words = k.strict ? strict : folded
            let ok = true
            for (let j = 0; j < toks.length && ok; j++) {
              const w = words[i + j]
              ok = w === toks[j] || (!k.strict && j === toks.length - 1 && toks[j].length >= 4 && w === `${toks[j]}s`)
            }
            if (ok) {
              hit = k
              break
            }
          }
          if (hit) {
            record(hit)
            i += hit.toks!.length
          } else i++
        }
      }

      // everything else
      let bounds: { done: boolean; v: Set<number> | null } = { done: false, v: null }
      const seg = {
        get() {
          if (!bounds.done) bounds = { done: true, v: thaiBoundaries(s) }
          return bounds.v
        },
      }
      const hay = s.toLowerCase().length === s.length ? s.toLowerCase() : s
      for (let i = 0; i < hay.length; ) {
        const cands = hay.charCodeAt(i) < 0x250 ? undefined : script.get(hay[i])
        if (!cands) {
          i++
          continue
        }
        let hit: Key | null = null
        for (const k of cands) {
          if (!open(k.gate) || !hay.startsWith(k.text!, i) || !boundaryOk(k, hay, i, seg)) continue
          hit = k
          break
        }
        if (hit) {
          record(hit)
          i += hit.text!.length
        } else i++
      }
    }
    return tallies
  }

  const renderingAt = (e: GlossaryEntry, col: number) => {
    const r = e.renderings[col]
    if (r) return r
    // a teacher missing from a language keeps a name; a term missing from one gets no hint rather than a guess
    return e.kind === 'teacher' ? e.renderings[EN_COL] : ''
  }

  return {
    find(lines, targetLang, max = 24, opts = {}) {
      const col = COL[targetLang]
      if (col == null || !lines.length) return []
      const tallies = scan(lines, !!opts.anyLang, canonLang(opts.sourceLang))
      const out: (TermHit & { order: number; len: number })[] = []
      for (const [i, t] of tallies) {
        const e = entries[i]
        const rendering = renderingAt(e, col)
        if (!rendering) continue
        out.push({
          slug: e.slug,
          kind: e.kind,
          matched: t.key.display,
          term: e.skt || e.pali,
          rendering,
          count: t.count,
          variant: t.variant,
          weak: t.weak,
          caution: t.weak || t.variant || e.context,
          order: t.order,
          len: [...t.key.display].length,
        })
      }
      out.sort((a, b) => Number(a.weak) - Number(b.weak) || b.len - a.len || b.count - a.count)
      return out
        .slice(0, Math.max(0, max))
        .sort((a, b) => a.order - b.order)
        .map(({ order: _o, len: _l, ...hit }) => hit)
    },
    lookup(text) {
      const t = String(text ?? '').normalize('NFKC').trim()
      if (!t) return null
      const slug = slugs.get(t) ?? slugs.get(t.toLowerCase().replace(/\s+/g, '-'))
      if (slug != null) return entries[slug]
      const isLatin = !NON_LATIN_LETTER.test(t)
      const form = isLatin ? latinTokens(t, false).join(' ') : lower(t)
      const hit = exact.get(form) ?? (isLatin ? exact.get(latinTokens(t, true).join(' ')) : undefined)
      if (hit != null) return entries[hit]
      let best: { i: number; t: Tally } | null = null
      for (const [i, tally] of scan([t], true, '')) {
        if (!best || score(tally) > score(best.t)) best = { i, t: tally }
      }
      return best ? entries[best.i] : null
    },
    bySlug(slug) {
      const i = slugs.get(slug)
      return i == null ? null : entries[i]
    },
  }
}

const score = (t: { key: Key; weak: boolean }) => [...t.key.display].length - (t.weak ? 100 : 0)

// ---------------------------------------------------------------- the site's glossary

let shared: Matcher | null = null
const glossary = () => (shared ??= createMatcher(GLOSSARY_ROWS, WEAK_KEYS))

/** The terms present in a chunk with their rendering in the target language (exact UI code: zh and zh-Hant differ). */
export const findTerms = (lines: string[], targetLang: string, max = 24, opts?: FindOpts): TermHit[] => glossary().find(lines, targetLang, max, opts)

export const lookupEntry = (text: string) => glossary().lookup(text)
export const entryBySlug = (slug: string) => glossary().bySlug(slug)

/** An entry's rendering in exactly this language. Teachers fall back to their English name; terms return ''. */
export function renderingOf(e: GlossaryEntry, lang: string): string {
  const col = COL[lang]
  if (col == null) return ''
  return e.renderings[col] || (e.kind === 'teacher' ? e.renderings[EN_COL] : '')
}

/** Every spelling of an entry that is safe to search for: at least two characters, or a word of three letters. */
export function spellingsOf(e: GlossaryEntry): string[] {
  const all = [e.skt, e.pali, ...e.renderings, ...e.extra.map((x) => x.replace(/^(vi|ja|es):/, ''))].filter(Boolean)
  return [...new Set(all)].filter((s) => (NON_LATIN_LETTER.test(s) ? [...s].length >= 2 : s.length >= 4))
}

/** Same term in other languages, so "ปัญญา" also finds a talk titled "wisdom" or 般若. Up to `max` extra search words. */
export function queryVariants(query: string, max = 10): string[] {
  const out = new Set<string>()
  for (const hit of glossary().find([query], 'en', 3, { anyLang: true }).filter((h) => !h.weak)) {
    const e = entryBySlug(hit.slug)
    if (!e) continue
    for (const r of e.renderings) if (r && !SKIP.test(r[0]) && [...r].length >= 2) out.add(r)
    if (e.skt) out.add(e.skt)
    if (e.pali) out.add(e.pali)
  }
  return [...out].slice(0, max)
}

// ---------------------------------------------------------------- Vietnamese typed without its accents
// Most phones type Vietnamese without tone marks ("thien hanh cho nguoi moi" for "thiền hành cho người mới"). The
// keyword index ignores tone marks already (remove_diacritics; đ is matched by lib/db ftsQuery), but the meaning search
// embeds the letters as typed and lands on another word: "thien" is thiện (wholesome) as much as thiền (meditation).
// Finding F9 (ai audit): when a run of words in such a query is, folded, the spelling of a glossary term of two
// syllables or more (a single syllable is too ambiguous), that run gets the term's accents back.

/** Folded Vietnamese glossary spellings (two syllables or more) -> the spelling with its accents; null where two terms
 *  fold the same way. Built on first use (a finished value, per isolate). */
let viByFolded: Map<string, string | null> | null = null
const VI_MAX_WORDS = 6
function viSpellings(): Map<string, string | null> {
  if (viByFolded) return viByFolded
  const m = new Map<string, string | null>()
  for (const row of GLOSSARY_ROWS) {
    const cols = row.split('\t')
    const vi = (cols[2] ?? '').split('|')[VI_COL] ?? ''
    const extra = (cols[6] ?? '').split('|').filter((x) => x.startsWith('vi:') || VI_MARKS.test(x)).map((x) => x.replace(/^vi:/, ''))
    for (const spelling of [vi, ...extra]) {
      const accented = spelling.normalize('NFC').toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim()
      const words = accented.split(' ')
      const key = fold(accented)
      if (words.length < 2 || words.length > VI_MAX_WORDS || key === accented || !/^[a-z ]+$/.test(key)) continue
      const prior = m.get(key)
      m.set(key, prior === undefined || prior === accented ? accented : null)
    }
  }
  return (viByFolded = m)
}

/** The query with its accents put back where a run of its words is a glossary term (longest run first), or null when
 *  the query has any non-ASCII letter (it was typed with accents, or is not Vietnamese) or nothing matched. */
export function restoreVietnamese(query: string): string | null {
  const q = query.normalize('NFC').trim()
  if (!q || /[^\x00-\x7f]/.test(q)) return null
  const words = q.toLowerCase().split(/\s+/)
  const map = viSpellings()
  const out: string[] = []
  let changed = false
  for (let i = 0; i < words.length; ) {
    let hit: string | null = null
    let len = 0
    for (let n = Math.min(VI_MAX_WORDS, words.length - i); n >= 2; n--) {
      const v = map.get(words.slice(i, i + n).join(' '))
      if (v) {
        hit = v
        len = n
        break
      }
    }
    if (hit) {
      out.push(hit)
      i += len
      changed = true
    } else out.push(words[i++])
  }
  return changed ? out.join(' ') : null
}

/** Glossary lines for a prompt. Empty string when there is nothing to say. */
export function glossaryBlock(hits: TermHit[], langName: string): string {
  if (!hits.length) return ''
  const rows = hits.map((h) => {
    const src = h.term && fold(h.term) !== fold(h.matched) ? `${h.matched} (${h.term})` : h.matched
    const flag = h.variant ? ' [another spelling, or a mishearing: only if the context makes that certain]' : h.caution ? ' [only if it fits here]' : ''
    return `- ${src} → ${h.rendering}${flag}`
  })
  return `GLOSSARY (as said in these lines → in ${langName}):\n${rows.join('\n')}`
}
