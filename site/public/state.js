// Local state: watch later, history (with where playback stopped), ForYou signals, follows, language. localStorage only
// (small). Signed out, nothing leaves the browser unless the user exports it. Signed in, public/sync.js also keeps each
// part with the account (snapshot() / replace() below; every write still announces itself with 'dt:state').
//   history  [{id, t, sec, pos, dur}]  t = last watched, sec = seconds watched in all, pos = where playback stopped,
//                                      dur = the video's length (both seconds; pos and dur feed "Continue watching")
//   follows  [{k, t}]                  "teacher:<slug>" | "tradition:<slug>" | "series:<id>", newest first
const KEY = 'dt:v1'
const MAX_LATER = 500
const MAX_HISTORY = 500
const MAX_SIGNALS = 300
const MAX_FOLLOWS = 200
const FOLLOW_RE = /^(?:teacher:[^\s/?#&,:%<>"'\\]{1,120}|tradition:(?:theravada|mahayana|vajrayana|secular|pan)|series:[A-Za-z0-9_-]{6,64})$/u
const HALF_LIFE_DAYS = 14

const empty = () => ({ v: 1, later: [], history: [], signals: { channels: {}, entities: {} }, follows: [], lang: null })
const isId = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{11}$/.test(x)

function normalize(s) {
  const e = empty()
  if (!s || typeof s !== 'object') return e
  const list = (arr) => (Array.isArray(arr) ? arr.filter((x) => x && isId(x.id)).map((x) => ({ id: x.id, t: Number(x.t) || 0, sec: Number(x.sec) || 0, pos: Number(x.pos) || 0, dur: Number(x.dur) || 0 })) : [])
  const sig = (o) => {
    const out = {}
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') out[k] = { n: Number(v.n) || 0, last: Number(v.last) || 0 }
    return out
  }
  return {
    v: 1,
    later: list(s.later).map(({ id, t }) => ({ id, t })),
    history: list(s.history),
    signals: { channels: sig(s.signals?.channels), entities: sig(s.signals?.entities) },
    follows: Array.isArray(s.follows) ? s.follows.filter((x) => x && typeof x.k === 'string' && FOLLOW_RE.test(x.k)).map((x) => ({ k: x.k, t: Number(x.t) || 0 })) : [],
    lang: typeof s.lang === 'string' ? s.lang : null,
  }
}

let cache = null
function read() {
  if (cache) return cache
  try {
    const raw = localStorage.getItem(KEY)
    cache = raw ? normalize(JSON.parse(raw)) : empty()
  } catch {
    cache = empty()
  }
  return cache
}

function trimSignals(map) {
  const keys = Object.keys(map)
  if (keys.length <= MAX_SIGNALS) return
  keys.sort((a, b) => map[a].last - map[b].last).slice(0, keys.length - MAX_SIGNALS).forEach((k) => delete map[k])
}

function write() {
  const s = read()
  s.later = s.later.slice(0, MAX_LATER)
  s.history = s.history.slice(0, MAX_HISTORY)
  s.follows = s.follows.slice(0, MAX_FOLLOWS)
  trimSignals(s.signals.channels)
  trimSignals(s.signals.entities)
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    /* storage full or blocked: keep in memory */
  }
  document.dispatchEvent(new CustomEvent('dt:state'))
}

// other tabs
addEventListener('storage', (e) => {
  if (e.key === KEY) {
    cache = null
    document.dispatchEvent(new CustomEvent('dt:state'))
  }
})

const weight = (sig, now) => sig.n * Math.pow(0.5, Math.max(0, now - sig.last) / 86_400_000 / HALF_LIFE_DAYS)

export const state = {
  later: () => read().later.slice(),
  isLater: (id) => read().later.some((x) => x.id === id),
  toggleLater(id) {
    if (!isId(id)) return false
    const s = read()
    const i = s.later.findIndex((x) => x.id === id)
    if (i >= 0) s.later.splice(i, 1)
    else s.later.unshift({ id, t: Date.now() })
    write()
    return i < 0
  },

  history: () => read().history.slice(),
  watchedIds: () => new Set(read().history.map((x) => x.id)),
  /** Called once per watch-page view: history entry + ForYou signals for channel/entities. */
  recordView(id, { channel, entities = [] } = {}) {
    if (!isId(id)) return
    const s = read()
    const now = Date.now()
    const prev = s.history.find((x) => x.id === id)
    s.history = [{ id, t: now, sec: prev?.sec || 0, pos: prev?.pos || 0, dur: prev?.dur || 0 }, ...s.history.filter((x) => x.id !== id)]
    const bump = (map, k) => {
      if (!k) return
      const cur = map[k] || { n: 0, last: 0 }
      map[k] = { n: cur.n + 1, last: now }
    }
    bump(s.signals.channels, channel)
    for (const e of entities.slice(0, 12)) bump(s.signals.entities, e)
    write()
  },
  /** Seconds watched since the last call, and where playback is now (pos) in a video this long (dur). */
  addWatchTime(id, sec, pos, dur) {
    const s = read()
    const h = s.history.find((x) => x.id === id)
    if (!h || !(sec > 0 || pos >= 0)) return
    if (sec > 0) h.sec = Math.round((h.sec + sec) * 10) / 10
    if (Number.isFinite(pos) && pos >= 0) h.pos = Math.round(pos)
    if (Number.isFinite(dur) && dur > 0) h.dur = Math.round(dur)
    h.t = Date.now()
    write()
  },
  /** Where playback stopped last time, when it is worth going back to (past the first 30 s, more than 30 s before the end
   *  and under 95 %): {pos, dur} or null. */
  resumeOf(id) {
    const h = read().history.find((x) => x.id === id)
    if (!h || !(h.pos >= 30) || !(h.dur > 0) || h.pos > h.dur - 30 || h.pos / h.dur > 0.95) return null
    return { pos: h.pos, dur: h.dur }
  },

  follows: () => read().follows.slice(),
  isFollowing: (k) => read().follows.some((x) => x.k === k),
  /** Follows or stops following; returns true when it now follows. */
  toggleFollow(k) {
    if (typeof k !== 'string' || !FOLLOW_RE.test(k)) return false
    const s = read()
    const i = s.follows.findIndex((x) => x.k === k)
    if (i >= 0) s.follows.splice(i, 1)
    else s.follows.unshift({ k, t: Date.now() })
    write()
    return i < 0
  },
  /** Top-n [key, weight] by recency-weighted count. kind: 'channels' | 'entities'. */
  topSignals(kind, n = 8) {
    const now = Date.now()
    return Object.entries(read().signals[kind] || {})
      .map(([k, v]) => [k, weight(v, now)])
      .filter(([, w]) => w > 0.01)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
  },
  clear(kind) {
    const s = read()
    if (kind === 'later') s.later = []
    if (kind === 'history') {
      s.history = []
      s.signals = { channels: {}, entities: {} }
    }
    write()
  },

  /** A copy of the parts sync.js keeps with an account: {later, history, signals, follows, lang}. */
  snapshot() {
    const s = read()
    return JSON.parse(JSON.stringify({ later: s.later, history: s.history, signals: s.signals, follows: s.follows, lang: s.lang }))
  },
  /** Puts parts that came from the account in place (only the parts given), checked like anything read from storage. */
  replace(parts) {
    const s = read()
    const n = normalize({ ...s, ...parts })
    for (const k of ['later', 'history', 'signals', 'follows', 'lang']) if (k in parts) s[k] = n[k]
    write()
  },

  getLang: () => read().lang,
  setLang(lang) {
    read().lang = lang
    write()
  },

  exportJSON: () => JSON.stringify({ app: 'dharmatube', exported_at: new Date().toISOString(), ...read() }, null, 2),
  /** Merge an export into the current state (union by id; newest timestamps win; signal counts add up). */
  importJSON(text) {
    const inc = normalize(JSON.parse(text))
    const s = read()
    const merge = (a, b) => {
      const m = new Map()
      for (const x of [...a, ...b]) {
        const cur = m.get(x.id)
        m.set(x.id, cur ? { ...cur, t: Math.max(cur.t, x.t), ...(x.sec != null ? { sec: Math.max(cur.sec || 0, x.sec || 0) } : {}), ...(x.t > cur.t && x.pos != null ? { pos: x.pos, dur: x.dur } : {}) } : x)
      }
      return [...m.values()].sort((p, q) => q.t - p.t)
    }
    s.later = merge(s.later, inc.later)
    s.history = merge(s.history, inc.history)
    for (const kind of ['channels', 'entities']) {
      for (const [k, v] of Object.entries(inc.signals[kind])) {
        const cur = s.signals[kind][k] || { n: 0, last: 0 }
        s.signals[kind][k] = { n: cur.n + v.n, last: Math.max(cur.last, v.last) }
      }
    }
    for (const f of inc.follows) if (!s.follows.some((x) => x.k === f.k)) s.follows.push(f)
    s.follows.sort((p, q) => q.t - p.t)
    if (!s.lang && inc.lang) s.lang = inc.lang
    write()
  },
}
