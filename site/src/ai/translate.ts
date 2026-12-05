// Subtitle translation: ~40 numbered lines per call so alignment survives, a few calls in parallel, each chunk with the glossary
// terms found in its own lines. No length cap: a long transcript goes a page (PAGE_LINES) at a time, and the caller stores each
// page as it is done, so a 2-hour talk works and a request that stops part-way leaves its pages for the next one to continue. A chunk that comes back as its own source text is asked once more, then marked failed; lines
// missing from a reply are asked once more (renumbered). What never came back stays empty (t: ""), never the source text: the
// page shows the original line above anyway, and a stored translation must not be the teacher's words passed off as one.
// Lazy titles (/api/i18n/titles) share the glossary and the numbered format.
import { findTerms, type TermHit } from './glossary'
import { LANG_NAME, TITLE_SEP, titlesPrompt, translatePrompt } from './prompts'
import type { CompleteReq, Provider } from './provider'
import { canonLang, parseNumbered, type Line } from './text'

export const CHUNK_LINES = 40
/** 10 calls a page. About 55 minutes of English was 1,600 lines on the first real run, the old cap; 2 hours is about 9 pages. */
export const PAGE_LINES = 400
export const CONCURRENCY = 4
export const MAX_TERMS_PER_CHUNK = 24
export const MAX_TERMS_PER_TITLES = 40

async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/** Letters, marks and digits only, lower case: "Ajahn Chah," and "ajahn chah" compare equal. */
const echoKey = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '')
const ECHO_MIN = 4 // a line shorter than this (a name, "OK", a number) may stay as it is in a good translation
export const ECHO_SHARE = 0.5

/**
 * The model returned the chunk untranslated: more than half of its lines that have something to translate (ECHO_MIN letters)
 * came back as the source line itself. One 40-line Tibetan block came back verbatim on the first real run (2026-11-15) and
 * was stored as its translation. Names, mantras and a stray line in the target language stay below the share. Chinese
 * into Chinese is exempt: Simplified and Traditional share many lines character for character.
 */
export function untranslated(src: string[], got: (string | null)[], from?: string | null, lang?: string | null): boolean {
  const zh = (l?: string | null) => ['zh', 'zh-Hant'].includes(canonLang(l))
  if (zh(from) && zh(lang)) return false
  let n = 0
  let same = 0
  src.forEach((t, i) => {
    const k = echoKey(t)
    if (k.length < ECHO_MIN) return
    n++
    if (got[i] != null && echoKey(got[i]!) === k) same++
  })
  return n > 0 && same / n > ECHO_SHARE
}

/** The retry of an untranslated chunk says what went wrong (same request otherwise). */
function insist(req: CompleteReq, lang: string): CompleteReq {
  const note = `\n\nThe previous reply copied these lines without translating them. Write every line in ${LANG_NAME[lang] ?? lang}.`
  return { ...req, messages: req.messages.map((m, i) => (i === req.messages.length - 1 ? { ...m, content: m.content + note } : m)) }
}

export type TranslateResult = {
  lines: Line[]
  /** lines [done, lines.length) are not translated yet (t: "") */
  partial: boolean
  done: number
  inTokens: number
  outTokens: number
  /** lines that never came back from the model (left empty) */
  fallbacks: number
  terms: number
  /** [from, to) line ranges of chunks the model returned untranslated twice (left empty) */
  failed: [number, number][]
}

export type TranslateInput = {
  lines: Line[]
  lang: string
  title: string
  channel: string
  /** the source track's language; gates language-specific glossary keys */
  from?: string | null
  tradition?: string | null
  teachers?: string[]
  /** false: no glossary (the eval harness compares both ways) */
  glossary?: boolean
  /** continue a stored partial translation of these same lines: lines [0, done) are kept as they are */
  resume?: { lines: Line[]; done: number; failed?: [number, number][] } | null
  /** called after each page with everything so far (partial until the last page): store it */
  onPage?: (r: TranslateResult) => Promise<void>
}

/**
 * Translate page by page from where `resume` stopped (else from the start), calling onPage after each page. Throws if a call
 * fails after the provider's retry, if more than 20% of a page's lines could not be aligned, or if every chunk so far came back
 * untranslated (nothing worth storing; the next request tries again). Pages done before the throw were already passed to onPage.
 */
export async function translateLines(provider: Provider, o: TranslateInput, tally: { inTokens: number; outTokens: number }): Promise<TranslateResult> {
  const n = o.lines.length
  const start = Math.max(0, Math.min(o.resume?.done ?? 0, n))
  const out = o.lines.map((_, i) => (i < start ? (o.resume?.lines[i]?.t ?? '') : ''))
  const failed: [number, number][] = [...(o.resume?.failed ?? [])]
  let done = start
  let fallbacks = 0
  let termCount = 0
  // a stored doc always has something translated (an all-failed one is never stored), so a resumed one counts
  let translatedAny = start > 0
  const termsFor = (texts: string[]): TermHit[] => (o.glossary === false ? [] : findTerms(texts, o.lang, MAX_TERMS_PER_CHUNK, { sourceLang: o.from }))
  const call = async (texts: string[], from: number, prev: string[], again = false) => {
    const terms = termsFor(texts)
    termCount += terms.length
    const req = translatePrompt({ lang: o.lang, title: o.title, channel: o.channel, tradition: o.tradition, from: o.from, teachers: o.teachers, terms, texts, prev, from_line: from, total: n })
    const r = await provider.complete(again ? insist(req, o.lang) : req)
    tally.inTokens += r.inTokens
    tally.outTokens += r.outTokens
    return parseNumbered(r.text, texts.length)
  }
  /** One chunk: its translated lines (missing ones ""), or null when it came back untranslated twice. */
  const translateChunk = async ([from, to]: [number, number]): Promise<{ lines: string[] | null; missing: number }> => {
    const prev = o.lines.slice(Math.max(0, from - 2), from).map((l) => l.t)
    const texts = o.lines.slice(from, to).map((l) => l.t)
    let got = await call(texts, from, prev)
    if (untranslated(texts, got, o.from, o.lang)) {
      got = await call(texts, from, prev, true)
      if (untranslated(texts, got, o.from, o.lang)) return { lines: null, missing: 0 }
    }
    // an empty translation of a line that said something is a missing line
    const isMissing = (g: string | null, i: number) => g == null || (g === '' && texts[i].trim() !== '')
    const missing = got.map((g, i) => (isMissing(g, i) ? i : -1)).filter((i) => i >= 0)
    if (missing.length) {
      const again = await call(missing.map((i) => texts[i]), from + missing[0], prev)
      missing.forEach((i, k) => (got[i] = again[k]))
    }
    const left = got.filter((g, i) => isMissing(g, i)).length
    return { lines: got.map((g, i) => (isMissing(g, i) ? '' : (g as string))), missing: left }
  }
  const result = (): TranslateResult => ({
    lines: o.lines.map((l, i) => ({ s: l.s, ...(l.d != null ? { d: l.d } : {}), t: out[i] })),
    partial: done < n,
    done,
    inTokens: tally.inTokens,
    outTokens: tally.outTokens,
    fallbacks,
    terms: termCount,
    failed: [...failed].sort((a, b) => a[0] - b[0]),
  })
  for (let page = start; page < n; page += PAGE_LINES) {
    const end = Math.min(n, page + PAGE_LINES)
    const spans: [number, number][] = []
    for (let i = page; i < end; i += CHUNK_LINES) spans.push([i, Math.min(end, i + CHUNK_LINES)])
    const got = await pool(spans, CONCURRENCY, translateChunk)
    const missing = got.reduce((k, g) => k + g.missing, 0)
    if (missing > (end - page) * 0.2) throw new Error(`translation misaligned: ${missing}/${end - page} lines missing (lines ${page + 1}–${end})`)
    got.forEach((g, k) => {
      const [from] = spans[k]
      if (!g.lines) return void failed.push(spans[k])
      g.lines.forEach((t, j) => (out[from + j] = t))
      translatedAny = true
    })
    fallbacks += missing
    done = end
    if (translatedAny) await o.onPage?.(result()) // pages that all failed wait for the first that did not
  }
  if (n && !translatedAny) throw new Error('untranslated: every chunk came back as the source text')
  return result()
}

// ---------------------------------------------------------------- titles

export const MAX_TITLE_CHARS = 300
export const MAX_SUMMARY_CHARS = 800

export type TitleItem = { title: string; summary?: string | null }
export type TitleOut = { title: string | null; summary: string | null }

/**
 * Translate a batch in one call. A line that comes back unusable is null for that item (the caller leaves the original in place
 * and tries again on a later page view); a summary only counts when one was asked for.
 */
export async function translateTitles(provider: Provider, items: TitleItem[], lang: string): Promise<{ out: TitleOut[]; inTokens: number; outTokens: number }> {
  if (!items.length) return { out: [], inTokens: 0, outTokens: 0 }
  // per title, not as one block: titles in one batch come in different languages
  const merged = new Map<string, TermHit>()
  for (const it of items) {
    for (const h of findTerms([it.title, it.summary ?? ''], lang, 8)) if (!merged.has(h.slug)) merged.set(h.slug, h)
  }
  const terms = [...merged.values()].sort((a, b) => Number(a.weak) - Number(b.weak)).slice(0, MAX_TERMS_PER_TITLES)
  const r = await provider.complete(titlesPrompt({ lang, items, terms }))
  const parsed = parseNumbered(r.text, items.length)
  const out = parsed.map((line, i): TitleOut => {
    if (!line) return { title: null, summary: null }
    const cut = line.indexOf(TITLE_SEP)
    const title = (cut >= 0 ? line.slice(0, cut) : line).trim().slice(0, MAX_TITLE_CHARS)
    const summary = cut >= 0 && items[i].summary ? line.slice(cut + TITLE_SEP.length).trim().slice(0, MAX_SUMMARY_CHARS) : ''
    return { title: title || null, summary: summary || null }
  })
  return { out, inTokens: r.inTokens, outTokens: r.outTokens }
}
