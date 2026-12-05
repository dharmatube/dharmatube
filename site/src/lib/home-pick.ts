// The home page per reader language. The shelves are computed once for every language (index.tsx loadHome, KV `home`)
// with more candidates than a shelf shows; each reader's cards are chosen from them here, at render, without D1. The
// rule lives in this file only, so it is easy to change. (The essentials shelf has its own per-language-group pick,
// home-mix.ts, from the daily rotation.)
//
//   readable = the talk is spoken in the reader's interface language, or in English; a talk whose spoken language is
//              missing or unknown counts as readable. Titles and summaries are translated for everyone, but a talk in a
//              language the reader follows leads.
//   a shelf  = its readable candidates in their order; the others, in their order, only fill a shelf that would
//              otherwise be short, and never the Live shelf

/** Spoken languages every reader gets, whatever the interface language. */
export const ALWAYS_READABLE = ['en']

/** Other names of a base language that a spoken-language code might hold (Cantonese and Mandarin read as zh).
 *  Regional variants (zh-TW, pt-BR, en_GB) need no entry: the part before the first - or _ is the base. */
const ALIASES: Record<string, string> = { yue: 'zh', cmn: 'zh' }

/** Values that say nothing about the language: counted as missing. */
const UNKNOWN = new Set(['', 'und', 'unknown', 'zxx', 'none', 'null', 'mul', 'multi'])

/** The base language of a spoken language or an interface language: 'zh-Hant' -> 'zh', 'yue' -> 'zh', 'EN' -> 'en';
 *  '' when missing or unknown. */
export function baseLang(tag: string | null | undefined): string {
  const base = String(tag ?? '').trim().toLowerCase().split(/[-_]/)[0]
  if (UNKNOWN.has(base) || !/^[a-z]{2,8}$/.test(base)) return ''
  return ALIASES[base] ?? base
}

/** Can a reader of this interface language follow a talk spoken in that language? */
export function readable(spoken: string | null | undefined, readerLang: string): boolean {
  const s = baseLang(spoken)
  return !s || ALWAYS_READABLE.includes(s) || s === baseLang(readerLang)
}

/**
 * Up to `n` cards of one shelf for one reader: the readable candidates in their order, then (when `fill`) the others
 * in their order, only as many as the shelf still needs. `fill` false (the Live shelf) = readable ones only, so the
 * result is empty when nothing is readable.
 */
export function pickForReader<T extends { orig_lang?: string | null }>(cands: T[], readerLang: string, n: number, fill: boolean): T[] {
  const out: T[] = []
  const rest: T[] = []
  for (const x of cands) {
    if (out.length >= n) break
    if (readable(x.orig_lang, readerLang)) out.push(x)
    else if (fill) rest.push(x)
  }
  for (const x of rest) {
    if (out.length >= n) break
    out.push(x)
  }
  return out
}
