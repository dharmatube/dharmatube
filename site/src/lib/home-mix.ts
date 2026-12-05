// The home page's daily rotation and language mix. Pure functions (no D1, no clock unless passed): tested in
// home-mix.test.mjs, used by db.ts (homeDaily) and index.tsx (homeView).
//
// Daily rotation: many videos share the top score (29.7k at rank_score 465), and ordering those ties newest first
// made the essentials shelf a list of last week's stream archives. Ties are now ordered by a key that changes once per
// America/New_York day: the same for every visitor and every cached copy during that day. The key is a multiplicative
// hash of videos.fts_rowid (a uniform 63-bit hash of the video id) under day-dependent constants, computed in SQL:
// fts_rowid itself is beyond JS's safe integers, the key is not (it is below 2^31).
//
// Language mix: a shelf keeps at least half of its cards in the viewer's language (zh and zh-Hant read zh and yue)
// when the candidates allow, alternating own / other from the first card, so a phone's first four still hold two.

export const HOME_TZ = 'America/New_York'

/** The calendar day in New York at `now`, as YYYY-MM-DD. */
export function etDay(now: number = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: HOME_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** 32-bit FNV-1a with a murmur3 finish: a stable, well-spread hash of a short string. */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/** 2^31 - 1, a prime: x -> (x * a + b) mod P is a permutation of the residues for any a in 1..P-1. */
export const KEY_P = 2147483647
export type DayKey = { day: string; a: number; b: number }

/** The day's constants. `salt` gives a shelf its own order (the tradition shelves and the essentials would otherwise
 *  start from the same videos). */
export function dayKey(day: string, salt = ''): DayKey {
  const s = `${day}|${salt}`
  return { day, a: 1 + (hash32(`a:${s}`) % (KEY_P - 1)), b: hash32(`b:${s}`) % KEY_P }
}

/** SQL for the day's tie-break key of a row (ascending = the day's order). The constants are inlined, so they are
 *  checked here: integers in range, never anything else. Every intermediate stays below 2^62 (no overflow to REAL). */
export function tieKeySql(k: DayKey, col = 'fts_rowid'): string {
  if (!Number.isSafeInteger(k.a) || k.a < 1 || k.a >= KEY_P || !Number.isSafeInteger(k.b) || k.b < 0 || k.b >= KEY_P) throw new Error('bad day key')
  if (!/^[a-z_][a-z0-9_.]*$/i.test(col)) throw new Error('bad column')
  return `((abs(COALESCE(${col}, 0) % ${KEY_P}) * ${k.a} + ${k.b}) % ${KEY_P})`
}

/** The same key for something identified by a string (a series): computed here, no SQL needed. */
export const stringKey = (k: DayKey, id: string) => hash32(`${k.a}:${k.b}:${id}`)

// ------------------------------------------------------------------ languages

/** Spoken-language groups that a UI language counts as its own. A video in any other language is "other" for
 *  everyone; zh and zh-Hant share the zh group, which also takes Cantonese (yue). */
export const LANG_GROUPS = ['zh', 'en', 'ja', 'ko', 'vi', 'th', 'es'] as const
export type LangGroup = (typeof LANG_GROUPS)[number]
export const uiGroup = (ui: string): string => (ui === 'zh-Hant' ? 'zh' : ui)
export function spokenGroup(orig: string | null | undefined): string {
  if (!orig) return ''
  if (orig === 'zh' || orig === 'yue') return 'zh'
  return (LANG_GROUPS as readonly string[]).includes(orig) ? orig : ''
}
/** spokenGroup() in SQL, over a column holding orig_lang. */
export const spokenGroupSql = (col: string) =>
  `CASE WHEN ${col} IN ('zh','yue') THEN 'zh' WHEN ${col} IN (${LANG_GROUPS.filter((g) => g !== 'zh').map((g) => `'${g}'`).join(',')}) THEN ${col} ELSE '' END`

// ------------------------------------------------------------------ the mix

export type MixOpts<T> = {
  n: number
  /** spoken in the viewer's language */
  own: (x: T) => boolean
  /** what may appear once: a video id, or a normalised series title */
  id: (x: T) => string
  channel: (x: T) => string
}

/**
 * n picks from lists that are each in best-first order (one list per tradition; or one list for a shelf without
 * traditions). At most one per channel and per id. Each pick wants the viewer's language while the viewer's language
 * is at most half of the picks so far (so: own, other, own, other...), and falls back to the other kind when no list
 * has the wanted one. The list it comes from is the one least recently used that has the wanted kind: traditions are
 * taken in turn, and one with nothing in the viewer's language is passed over for an own-language pick instead of
 * costing the viewer that card.
 */
export function mixByTurn<T>(lists: T[][], o: MixOpts<T>): T[] {
  const queue = lists.map((_, i) => i)
  const ids = new Set<string>()
  const channels = new Set<string>()
  const out: T[] = []
  let own = 0
  const firstOf = (li: number, wantOwn: boolean) => lists[li].find((x) => o.own(x) === wantOwn && !ids.has(o.id(x)) && !channels.has(o.channel(x)))
  while (out.length < o.n) {
    const preferOwn = own * 2 <= out.length
    let got: { qi: number; x: T } | null = null
    for (const want of [preferOwn, !preferOwn]) {
      for (let qi = 0; qi < queue.length && !got; qi++) {
        const x = firstOf(queue[qi], want)
        if (x !== undefined) got = { qi, x }
      }
      if (got) break
    }
    if (!got) break
    queue.push(...queue.splice(got.qi, 1))
    ids.add(o.id(got.x))
    channels.add(o.channel(got.x))
    out.push(got.x)
    if (o.own(got.x)) own++
  }
  return out
}

/** Series titles that differ only in spacing, punctuation, width or case are the same series to a reader. */
export const normTitle = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
