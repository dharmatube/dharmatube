// Reader first: the order of one ranked list for one reader. What a talk teaches matters more than the language it is
// spoken in (subtitles bridge the language), so lists rank by relevance; but the first things a reader sees must be
// talks they can follow. Used by the /search page (index.tsx: page 1 and the late "More matches"), every list the
// curator shows the model (ai/tools.ts) and related videos on the watch page (lib/db.ts related()).
// Pure, no imports, only erasable TypeScript: node runs reader-first.test.mjs on it directly.
//
//   understands   the reader (interface language `ui`) can follow the talk:
//                   spoken     videos.orig_lang is the reader's language. Spoken Chinese has no script, so zh and zh-Hant
//                              readers both follow zh, and Cantonese counts as Chinese (yue, cmn), as on the home page.
//                   subtitles  videos.sub_langs holds a track in the reader's language (the tracks in R2 subs/ that the
//                              watch page shows without a model call), or videos.ai_langs (migration 0011) holds a
//                              transcript or a finished translation the site stored in it ("subs:<lang>", "tr:<lang>").
//                              Same identity as public/watch.js sameLang: a Simplified track serves zh readers, a
//                              Traditional one (zh-Hant, zh-TW, zh-HK, zh-MO) zh-Hant readers, otherwise the primary
//                              subtag decides.
//                 English counts for English readers only (strict: an English talk is not "understood" by a Thai reader;
//                 the home page's softer rule, lib/home-pick.ts, is its own). Not counted: translated titles and summaries
//                 (video_i18n), YouTube's own captions (has_caption, no language). When a track is added (pipeline export
//                 -> sub_langs; POST /admin/subs/register or a finished translation -> ai_langs), the talk moves up by itself.
//   hasTranscript weaker, for every reader: the talk has a stored transcript in some language (a sub_langs track or a
//                 "subs:" entry), so the watch page makes the reader's translation when they open it (/api/translate,
//                 under a daily cap). readerFirst's `translatable`: lists lead with talks the reader follows, then these.
//   readerFirst   one ranked list (best first) -> the same items in a new order, nothing dropped:
//                   head  the best `top` (3) understood items among the first `reach` (12), in rank order, at most
//                         `perKey` (2) of one channel (`key`) and, with `apart`, none back to back, while others are
//                         there: the list's own channel rules (diversify, composeHead) then keep them in front. `lift` narrows which understood items may
//                         lead (the search page: no very short clips). A list the reader can follow all of keeps its
//                         order when `perKey` is the list's own channel cap. Places the understood items leave are
//                         filled the same way from the `translatable` ones, which stand after them.
//                   rest  everything else in rank order, except that an understood item passes the foreign one directly
//                         ahead of it: language is worth `tie` (1) place, enough to win a tie and no more. A translatable
//                         item passes nothing: on an equal place it goes after an understood one, before a foreign one.
//                 With no understood or translatable item within reach the head is empty and the order is the rank
//                 order, ties aside.

/** Values that say nothing about a language. */
const UNKNOWN = new Set(['', 'und', 'unknown', 'zxx', 'none', 'null', 'mul', 'multi'])
/** Spoken languages heard as another: Cantonese and Mandarin as Chinese. */
const SPOKEN_ALIAS: Record<string, string> = { yue: 'zh', cmn: 'zh' }

/** The language a reader hears, from a spoken-language code or an interface language: 'zh-Hant' -> 'zh', 'yue' -> 'zh',
 *  'EN-us' -> 'en'; '' when missing or unknown. */
export function spokenKey(tag: string | null | undefined): string {
  const base = String(tag ?? '').trim().toLowerCase().split(/[-_]/)[0]
  if (UNKNOWN.has(base) || !/^[a-z]{2,8}$/.test(base)) return ''
  return SPOKEN_ALIAS[base] ?? base
}

/** The language a subtitle track (or an interface language) is read in, as public/watch.js langKey: Traditional Chinese
 *  apart from Simplified, otherwise the primary subtag. */
export function trackKey(tag: string | null | undefined): string {
  const t = String(tag ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (t === 'zh' || t.startsWith('zh-')) return /(^|-)(hant|tw|hk|mo)($|-)/.test(t) ? 'zh-hant' : 'zh'
  const base = t.split('-')[0]
  return UNKNOWN.has(base) ? '' : base
}

export type Followable = { orig_lang?: string | null; sub_langs?: string | null; ai_langs?: string | null }

export type AiLangs = { subs: string[]; tr: string[] }
/** videos.ai_langs ("subs:th,tr:zh,tr:en") -> the transcripts and the translations the site stored, each in stored
 *  order, once. Anything else in the list is skipped. */
export function aiLangs(raw: string | null | undefined): AiLangs {
  const out: AiLangs = { subs: [], tr: [] }
  for (const part of String(raw ?? '').split(',')) {
    const m = /^(subs|tr):([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})?)$/.exec(part.trim())
    if (!m) continue
    const list = m[1] === 'subs' ? out.subs : out.tr
    if (!list.includes(m[2])) list.push(m[2])
  }
  return out
}

/** How the reader follows the talk: 'spoken' in their language, 'subtitles' in it, or null (they cannot yet). */
export function howUnderstood(v: Followable, ui: string): 'spoken' | 'subtitles' | null {
  const spoken = spokenKey(ui)
  if (spoken && spokenKey(v.orig_lang) === spoken) return 'spoken'
  const want = trackKey(ui)
  if (!want) return null
  if (v.sub_langs && v.sub_langs.split(',').some((l) => trackKey(l) === want)) return 'subtitles'
  if (v.ai_langs) {
    const ai = aiLangs(v.ai_langs)
    if (ai.subs.some((l) => trackKey(l) === want) || ai.tr.some((l) => trackKey(l) === want)) return 'subtitles'
  }
  return null
}

/** Can a reader of interface language `ui` follow this talk? */
export const understands = (v: Followable, ui: string) => howUnderstood(v, ui) != null

/** Where the talk's transcripts are, best first: the R2 subs/<id>/<lang>.json languages of the site's own (ai_langs
 *  "subs:", made from the audio for talks without a track), then the export's tracks (sub_langs, original first). Which
 *  language the talk is in is the doc's own `lang` (ai/subs.ts loadTranscript); this is only where to look. */
export const transcriptKeys = (v: Followable): string[] => [
  ...new Set([...aiLangs(v.ai_langs).subs, ...(v.sub_langs ?? '').split(',').map((l) => l.trim()).filter((l) => trackKey(l) !== '')]),
]

/** The talk has a stored transcript in some language (a sub_langs track, or a "subs:" entry in ai_langs): any reader's
 *  translation is made when they open it. The weaker signal, the same for every reader (readerFirst's `translatable`). */
export const hasTranscript = (v: Followable): boolean => transcriptKeys(v).length > 0

export type ReaderFirstOpts<T> = {
  /** the reader can follow it (usually: (x) => understands(x, lang)) */
  understood: (x: T) => boolean
  /** the weaker signal (usually hasTranscript): the reader's translation is made on open; they lead after the understood */
  translatable?: (x: T) => boolean
  /** which understood (and translatable) items may lead (default: all) */
  lift?: (x: T) => boolean
  /** items guaranteed to lead when the list has them (default 3; 0 = ties only) */
  top?: number
  /** how far down the ranked list an item may come from to lead (default 12: content first, so a talk far down the relevance order never leads) */
  reach?: number
  /** the channel: the head takes at most `perKey` of one while other channels have candidates */
  key?: (x: T) => string
  /** default 2; give the list's own per-channel cap (diversify's), so the head survives it */
  perKey?: number
  /** never two of one channel back to back in the head (the search page's composeHead rule), while others are there */
  apart?: boolean
  /** places an understood item may pass in the rest (default 1) */
  tie?: number
}

/** One ranked list (best first) in the reader's order: see the top of this file. Deterministic, nothing dropped. */
export function readerFirst<T>(list: T[], o: ReaderFirstOpts<T>): T[] {
  const top = Math.max(0, o.top ?? 3)
  const reach = Math.min(list.length, Math.max(0, o.reach ?? 12))
  const tie = o.tie ?? 1
  const u = list.map((x) => o.understood(x))
  // 2 understood, 1 translatable on open, 0 neither
  const level = list.map((x, i) => (u[i] ? 2 : o.translatable?.(x) ? 1 : 0))
  const lifts = list.map((x) => o.lift?.(x) ?? true)
  const perKey = Math.max(1, o.perKey ?? 2)
  const keyOf = (i: number) => o.key?.(list[i])
  const head: number[] = []
  const n = new Map<string, number>()
  // place by place, the best understood within reach that keeps the channel rules; when none does, the best left;
  // then the same with the translatable ones for the places left
  const fits = (i: number) => {
    const k = keyOf(i)
    if (k == null) return true
    if ((n.get(k) ?? 0) >= perKey) return false
    return !(o.apart && head.length && keyOf(head[head.length - 1]) === k)
  }
  for (const want of [2, 1]) {
    const can = (i: number) => level[i] === want && lifts[i] && !head.includes(i)
    while (head.length < top) {
      let pick = -1
      for (let i = 0; i < reach && pick < 0; i++) if (can(i) && fits(i)) pick = i
      for (let i = 0; i < reach && pick < 0; i++) if (can(i)) pick = i
      if (pick < 0) break
      head.push(pick)
      const k = keyOf(pick)
      if (k != null) n.set(k, (n.get(k) ?? 0) + 1)
    }
  }
  // the understood in rank order, then the translatable in rank order, unless that would put two of one channel back
  // to back (`apart`: the order they were picked in)
  if (!o.apart) head.sort((a, b) => level[b] - level[a] || a - b)
  const led = new Set(head)
  const place = (i: number) => i - (u[i] ? tie : 0)
  const rest = list
    .map((_, i) => i)
    .filter((i) => !led.has(i))
    .sort((a, b) => place(a) - place(b) || level[b] - level[a] || a - b)
  return [...head, ...rest].map((i) => list[i])
}
