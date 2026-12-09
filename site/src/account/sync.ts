// The synced lists (user_state): what the browser keeps in localStorage (public/state.js dt:v1), one row per kind. The
// server stores what the browser sends after checking its shape and caps (the same caps as the browser), last write wins
// per kind; the browser does the merging (public/sync.js). Ported from FashionTube (src/account/sync.ts there) with
// DharmaTube's kinds:
//   later     [{id, t}]                       Watch later, newest first, 500
//   history   [{id, t, sec, pos, dur}]        watched videos: when, seconds watched, where playback stopped (resume) and
//                                             the video's length, 500
//   signals   {channels, entities}            the For You profile: {key: {n, last}}, 300 per map
//   follows   [{k, t}]                        followed teachers, traditions and series ("teacher:<slug>",
//                                             "tradition:<slug>", "series:<id>"), 200
//   lang      "<ui language>" | null
//   prefs     {rail?: "mini" | "full"}         interface choices
// Only ids and keys are stored, never YouTube's titles, descriptions or thumbnails (YouTube API Services policies: an
// account holds the person's own data; the library's data stays in the content database and is refreshed there).
import { TRADITIONS } from '../lib/taxonomy'

export const KINDS = ['later', 'history', 'signals', 'follows', 'lang', 'prefs'] as const
export type Kind = (typeof KINDS)[number]
export const isKind = (k: unknown): k is Kind => typeof k === 'string' && (KINDS as readonly string[]).includes(k)

export const CAPS = { later: 500, history: 500, signals: 300, follows: 200 }
/** One kind's JSON, at most (history at 500 entries is about 35 KB). */
export const MAX_KIND_BYTES = 64 * 1024

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
const LANG = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/
/** What can be followed: a teacher (its entity slug, which may be in any script), a tradition or a series (its id). No
 *  commas: /api/follows takes a comma list of keys. */
export const FOLLOW_KEY = new RegExp(`^(?:teacher:[^\\s/?#&,:%<>"'\\\\]{1,120}|tradition:(?:${TRADITIONS.join('|')})|series:[A-Za-z0-9_-]{6,64})$`, 'u')
const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
/** Seconds to a tenth; a position or a length past 24 hours is not a video's. */
const secs = (v: unknown) => Math.min(86_400, Math.round(num(v) * 10) / 10)

type Later = { id: string; t: number }[]
type History = { id: string; t: number; sec: number; pos: number; dur: number }[]
type Sig = Record<string, { n: number; last: number }>
type Signals = { channels: Sig; entities: Sig }
type Follows = { k: string; t: number }[]
type Prefs = { rail?: 'mini' | 'full' }

function list<T extends { id: string; t: number }>(v: unknown, map: (o: Record<string, unknown>) => T, cap: number): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const x of arr(v)) {
    const o = obj(x)
    if (typeof o.id !== 'string' || !VIDEO_ID.test(o.id) || seen.has(o.id)) continue
    seen.add(o.id)
    out.push(map(o))
  }
  return out.sort((a, b) => b.t - a.t).slice(0, cap)
}

function sig(v: unknown, ok: (k: string) => boolean): Sig {
  const entries = Object.entries(obj(v))
    .filter(([k, x]) => ok(k) && x && typeof x === 'object')
    .map(([k, x]) => [k, { n: num(obj(x).n), last: num(obj(x).last) }] as const)
    .sort((a, b) => b[1].last - a[1].last)
    .slice(0, CAPS.signals)
  return Object.fromEntries(entries)
}

function follows(v: unknown): Follows {
  const seen = new Set<string>()
  const out: Follows = []
  for (const x of arr(v)) {
    const o = obj(x)
    if (typeof o.k !== 'string' || !FOLLOW_KEY.test(o.k) || seen.has(o.k)) continue
    seen.add(o.k)
    out.push({ k: o.k, t: num(o.t) })
  }
  return out.sort((a, b) => b.t - a.t).slice(0, CAPS.follows)
}

/** One kind as the browser sent it -> the same kind checked and capped, or null when it is not that kind at all (lang:
 *  null is a value, "no choice"). */
export function normalizeKind(kind: Kind, v: unknown): unknown {
  switch (kind) {
    case 'later':
      return Array.isArray(v) ? (list(v, (o) => ({ id: o.id as string, t: num(o.t) }), CAPS.later) satisfies Later) : null
    case 'history':
      return Array.isArray(v) ? (list(v, (o) => ({ id: o.id as string, t: num(o.t), sec: secs(o.sec), pos: secs(o.pos), dur: secs(o.dur) }), CAPS.history) satisfies History) : null
    case 'signals': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null
      const o = obj(v)
      return { channels: sig(o.channels, (k) => CHANNEL_ID.test(k)), entities: sig(o.entities, (k) => k.length > 0 && k.length <= 120) } satisfies Signals
    }
    case 'follows':
      return Array.isArray(v) ? follows(v) : null
    case 'lang':
      return v === null || (typeof v === 'string' && LANG.test(v)) ? v : null
    case 'prefs': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null
      const o = obj(v)
      const out: Prefs = {}
      if (o.rail === 'mini' || o.rail === 'full') out.rail = o.rail
      return out
    }
  }
}

/** A course's step as /learn sends it (POST /api/me/learn), checked (src/account/db.ts putProgress), or null. path = the
 *  course id (learn/router.tsx courseId), item = a video id, or "_c" (the course is one of theirs). */
export function normalizeProgress(v: unknown): { path: string; item: string; state: 'started' | 'done'; pos: number } | null {
  const o = obj(v)
  if (typeof o.path !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(o.path)) return null
  if (typeof o.item !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(o.item)) return null
  return { path: o.path, item: o.item, state: o.state === 'done' ? 'done' : 'started', pos: secs(o.pos) }
}
