// Sync of the browser's lists with the account (src/account/router.tsx /api/me/state; user_state on the server). Loaded
// only once someone is signed in (account.js). Signed out, nothing here runs and everything works as before.
// Ported from FashionTube's public/sync.js (11-29) with DharmaTube's kinds:
//   kinds    later, history (with pos / dur: where playback stopped), signals (For You), follows, lang: public/state.js
//            (dt:v1); prefs: the interface choices kept in cookies (rail)
//   first    the first time an account is used in this browser, the browser's lists and the account's are merged:
//            union by id (follows by key), the newest entry wins, the browser's caps kept (500 / 500 / 300 per map /
//            200). Both sides end equal.
//   after    each kind is sent when it changed here (3 s after a change, then at most every 30 s, and when the page is
//            hidden), and taken from the server when it changed elsewhere (/api/me says when each kind last changed);
//            last write wins per kind. If both changed since the last sync, the two are merged instead.
//   memory   localStorage dt:sync:v1 = {uid, kinds: {<kind>: {at: the server's time of the last sync, h: hash of what
//            this browser had then}}, hold?}. A kind is "changed here" when its hash differs from h.
//   hold     signed in here with a mail's link that another browser asked for (account-page.js): nothing moves in either
//            direction, so a link someone else sent cannot take this browser's lists into their account. The account page
//            offers "Add this browser's lists to this account" (release: the first merge then runs) and "Not now".
//   sign-out the lists the account holds leave this browser (clearLocal); they are in the account. The language and the
//            interface choices stay.
// The merge functions are pure and tested (src/account/account.test.mjs).

export const SYNC_KEY = 'dt:sync:v1'
export const KINDS = ['later', 'history', 'signals', 'follows', 'lang', 'prefs']
export const CAPS = { later: 500, history: 500, signals: 300, follows: 200 }
export const SYNC_EVENT = 'dt:sync'
const FIRST_DELAY_MS = 3000
const MIN_GAP_MS = 30000

// ---------------------------------------------------------------- merging (pure)

const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0)
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)

/** Two lists of {id, t[, sec]}: every id once, the newer entry's time, the longer watch time; newest first, capped. */
export function mergeList(a, b, cap) {
  const m = new Map()
  for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!x || typeof x.id !== 'string') continue
    const cur = m.get(x.id)
    if (!cur) {
      m.set(x.id, { ...x, t: num(x.t) })
      continue
    }
    const newer = num(x.t) > cur.t ? { ...x, t: num(x.t) } : cur
    if ('sec' in cur || 'sec' in x) newer.sec = Math.max(num(cur.sec), num(x.sec))
    m.set(x.id, newer)
  }
  return [...m.values()].sort((p, q) => q.t - p.t).slice(0, cap)
}

/** Two maps of {key: {n, last}}: every key once, the entry seen last wins (equal: the larger count); the cap keeps the
 *  most recent. Counts are not added: merging the same lists twice changes nothing. */
export function mergeSignalMap(a, b, cap) {
  const out = {}
  for (const src of [a, b]) {
    if (!isObj(src)) continue
    for (const [k, v] of Object.entries(src)) {
      if (!isObj(v)) continue
      const x = { n: num(v.n), last: num(v.last) }
      const cur = out[k]
      if (!cur || x.last > cur.last || (x.last === cur.last && x.n > cur.n)) out[k] = x
    }
  }
  const keys = Object.keys(out)
  if (keys.length > cap) keys.sort((p, q) => out[q].last - out[p].last).slice(cap).forEach((k) => delete out[k])
  return out
}

export const mergeSignals = (a, b, cap = CAPS.signals) => ({ channels: mergeSignalMap(a?.channels, b?.channels, cap), entities: mergeSignalMap(a?.entities, b?.entities, cap) })

/** Two lists of follows {k, t}: every key once, the newer time; newest first, capped. */
export function mergeFollows(a, b, cap = CAPS.follows) {
  const m = new Map()
  for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!x || typeof x.k !== 'string') continue
    const cur = m.get(x.k)
    if (!cur || num(x.t) > cur.t) m.set(x.k, { k: x.k, t: num(x.t) })
  }
  return [...m.values()].sort((p, q) => q.t - p.t).slice(0, cap)
}

/** One kind: this browser's value merged with the account's. Language and interface choices: the browser's, else the
 *  account's. */
export function mergeKind(kind, local, server) {
  if (server === undefined || server === null) return local
  if (local === undefined || local === null) return server
  switch (kind) {
    case 'later':
      return mergeList(local, server, CAPS.later)
    case 'history':
      return mergeList(local, server, CAPS.history)
    case 'signals':
      return mergeSignals(local, server)
    case 'follows':
      return mergeFollows(local, server)
    case 'lang':
      return local || server
    case 'prefs':
      return { ...(isObj(server) ? server : {}), ...(isObj(local) ? local : {}) }
  }
  return local
}

/** A short hash of a value's JSON (FNV-1a, 32 bits): enough to tell "changed since the last sync". */
export function hashOf(v) {
  const s = JSON.stringify(v ?? null)
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/**
 * What a sync does, given what this browser remembers (meta), when each kind last changed on the server (stamps, from
 * /api/me) and what the browser holds now (local): {first: merge everything} or {pull: kinds changed elsewhere,
 * push: kinds changed here}. A kind changed on both sides is pulled and merged, then pushed.
 */
export function planSync(meta, uid, stamps, local) {
  if (!meta || meta.uid !== uid) return { first: true, pull: [...KINDS], push: [] }
  if (meta.hold) return { first: false, held: true, pull: [], push: [] }
  const pull = []
  const push = []
  for (const k of KINDS) {
    const known = meta.kinds?.[k]
    if (num(stamps?.[k]) > num(known?.at)) pull.push(k)
    else if (hashOf(local[k]) !== known?.h) push.push(k)
  }
  return { first: false, pull, push }
}

// ---------------------------------------------------------------- the browser's side (not used by the tests)

let uid = null
let busy = false
let timer = null
let lastPush = 0
let installed = false
let stateMod = null

function loadJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null')
    return v ?? fallback
  } catch {
    return fallback
  }
}
function saveJson(key, v) {
  try {
    localStorage.setItem(key, JSON.stringify(v))
    return true
  } catch {
    return false
  }
}
export const loadMeta = () => loadJson(SYNC_KEY, null)
const saveMeta = (m) => saveJson(SYNC_KEY, m)
export const forgetSync = () => {
  try {
    localStorage.removeItem(SYNC_KEY)
  } catch {
    /* blocked storage */
  }
}

/** Can this browser keep anything? (private modes and blocked storage: no sync at all, the page says so) */
export function storageWorks() {
  try {
    localStorage.setItem('dt:probe', '1')
    localStorage.removeItem('dt:probe')
    return true
  } catch {
    return false
  }
}

async function state() {
  stateMod ||= (await import('./state.js')).state
  return stateMod
}
const cookieOf = (name) => (document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`)) || [])[1] || null
/** The interface choices this browser keeps in cookies (app.js writes rail when the side menu is collapsed). */
function readPrefs() {
  const rail = cookieOf('rail')
  return rail === 'mini' || rail === 'full' ? { rail } : {}
}
async function localKinds() {
  const s = (await state()).snapshot()
  return { later: s.later, history: s.history, signals: s.signals, follows: s.follows, lang: s.lang, prefs: readPrefs() }
}
async function writeLocal(parts) {
  const { prefs, ...rest } = parts
  if (Object.keys(rest).length) (await state()).replace(rest)
  // the account's side-menu choice for a browser that made none: the next page opens with it (the server reads it)
  if (prefs && (prefs.rail === 'mini' || prefs.rail === 'full') && !cookieOf('rail')) document.cookie = `rail=${prefs.rail}; path=/; max-age=31536000; samesite=lax`
  // the account's language for a browser that never chose one: the next page opens in it (the server reads this cookie)
  if (rest.lang && !cookieOf('lang')) document.cookie = `lang=${encodeURIComponent(rest.lang)}; path=/; max-age=31536000; samesite=lax`
}

function announce(detail) {
  try {
    document.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail }))
  } catch {
    /* no document */
  }
}

async function call(method, url, body, keepalive = false) {
  const r = await fetch(url, {
    method,
    credentials: 'same-origin',
    keepalive,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await r.json().catch(() => ({}))
  return { status: r.status, ok: r.ok, data }
}

/** The account answered "signed out" (a session ended elsewhere): stop, and let the header know. */
function lost() {
  uid = null
  announce({ state: 'signed_out' })
}

/** Sends every kind that changed here since the last sync. -> "done" | "nothing" (in step already) | "held" | "off" |
 *  "error" | "signed_out". */
export async function flush(keepalive = false) {
  if (!uid) return 'off'
  // a send already on its way (a sign-out right after a change): wait for it, up to 3 s, then look again
  for (let i = 0; busy && i < 30; i++) await new Promise((r) => setTimeout(r, 100))
  if (busy) return 'error'
  const meta = loadMeta()
  if (!meta || meta.uid !== uid) return 'off'
  if (meta.hold) return 'held'
  const local = await localKinds()
  const push = {}
  for (const k of KINDS) if (hashOf(local[k]) !== meta.kinds?.[k]?.h) push[k] = local[k]
  if (!Object.keys(push).length) return 'nothing'
  busy = true
  announce({ state: 'busy' })
  try {
    const r = await call('POST', '/api/me/state', { kinds: push }, keepalive)
    if (r.status === 401) {
      lost()
      return 'signed_out'
    }
    if (!r.ok) {
      announce({ state: 'error' })
      return 'error'
    }
    meta.kinds ||= {}
    for (const [k, at] of Object.entries(r.data.stamps || {})) meta.kinds[k] = { at, h: hashOf(push[k]) }
    meta.last = Date.now()
    saveMeta(meta)
    lastPush = Date.now()
    announce({ state: 'done', at: meta.last })
    return 'done'
  } catch {
    announce({ state: 'error' })
    return 'error'
  } finally {
    busy = false
  }
}

function schedule() {
  if (!uid || timer || loadMeta()?.hold) return
  const wait = Math.max(FIRST_DELAY_MS, MIN_GAP_MS - (Date.now() - lastPush))
  timer = setTimeout(() => {
    timer = null
    flush()
  }, wait)
}

function install() {
  if (installed) return
  installed = true
  document.addEventListener('dt:state', schedule)
  addEventListener('pagehide', () => flush(true))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true)
  })
}

/**
 * Sync with the account described by /api/me (signed in): the first merge in this browser, or what changed on either
 * side since the last sync. Then keeps sending changes. Returns {state: "done"|"error"|"off"|"signed_out"}.
 */
export async function start(me) {
  if (!me?.signed_in || !me.id) return { state: 'off' }
  if (!storageWorks()) {
    announce({ state: 'off' })
    return { state: 'off' }
  }
  uid = me.id
  install()
  if (planSync(loadMeta(), me.id, me.sync || {}, {}).held) {
    announce({ state: 'held' })
    return { state: 'held' }
  }
  announce({ state: 'busy' })
  try {
    const meta = loadMeta()
    const local = await localKinds()
    const plan = planSync(meta, me.id, me.sync || {}, local)
    if (plan.first) {
      const r = await call('GET', '/api/me/state')
      if (r.status === 401) {
        lost()
        return { state: 'signed_out' }
      }
      if (!r.ok) throw new Error('state')
      const server = r.data.kinds || {}
      const merged = {}
      for (const k of KINDS) merged[k] = mergeKind(k, local[k], server[k]?.data)
      await writeLocal(Object.fromEntries(KINDS.filter((k) => hashOf(merged[k]) !== hashOf(local[k])).map((k) => [k, merged[k]])))
      const after = await localKinds()
      // what both sides hold now; kinds the account lacks or holds differently are sent by flush()
      const kinds = {}
      for (const k of KINDS) if (server[k] && hashOf(server[k].data) === hashOf(after[k])) kinds[k] = { at: server[k].at, h: hashOf(after[k]) }
      saveMeta({ uid: me.id, kinds, last: Date.now() })
    } else if (plan.pull.length) {
      const r = await call('GET', `/api/me/state?kinds=${plan.pull.join(',')}`)
      if (r.status === 401) {
        lost()
        return { state: 'signed_out' }
      }
      if (!r.ok) throw new Error('state')
      const server = r.data.kinds || {}
      meta.kinds ||= {}
      const parts = {}
      for (const k of plan.pull) {
        const s = server[k]
        if (!s) continue
        const changedHere = hashOf(local[k]) !== meta.kinds?.[k]?.h
        parts[k] = changedHere ? mergeKind(k, local[k], s.data) : s.data
      }
      await writeLocal(parts)
      const after = await localKinds()
      for (const k of Object.keys(parts)) {
        const s = server[k]
        const changedHere = hashOf(local[k]) !== meta.kinds?.[k]?.h
        // pulled as it was: in step with the server; merged: still to be sent (flush below)
        meta.kinds[k] = changedHere ? { at: s.at, h: '' } : { at: s.at, h: hashOf(after[k]) }
      }
      meta.last = Date.now()
      saveMeta(meta)
    }
    await flush()
    const m = loadMeta()
    if (m && !busy) announce({ state: 'done', at: m.last })
    return { state: 'done' }
  } catch {
    announce({ state: 'error' })
    return { state: 'error' }
  }
}

/** Signed out here: nothing more is sent. */
export function stop() {
  uid = null
  if (timer) clearTimeout(timer)
  timer = null
}

/** Is this browser held apart from this account (signed in with a link another browser asked for)? */
export const isHeld = (id) => {
  const m = loadMeta()
  return !!(m && m.uid === id && m.hold)
}
/** Holds this browser apart from the account that just signed in: its lists are neither sent nor replaced. */
export function hold(id) {
  saveMeta({ uid: id, hold: true, kinds: {} })
}
/** "Add this browser's lists to this account": the hold ends and the first merge runs (both sides end equal). */
export async function release(me) {
  forgetSync()
  return start(me)
}

/** Sign-out: the lists the account holds leave this browser (Watch later, History, For You signals, follows); the
 *  language and the interface choices stay. They are in the account. */
export async function clearLocal() {
  ;(await state()).replace({ later: [], history: [], signals: { channels: {}, entities: {} }, follows: [] })
}

/** The session ended elsewhere ("Sign out everywhere" on another device, or it ran out): this browser learns it from
 *  /api/me or a 401. If it had synced that account and is not held, the account's lists leave it, as at a sign-out here
 *  (they are in the account). A kind changed here since the last sync can no longer be sent: then nothing is removed,
 *  as a sign-out here keeps the lists when its last changes could not be saved. Either way the browser forgets the sync,
 *  so the next sign-in merges again. -> "removed" | "kept" | "none" (nothing of that account here, or held). */
export async function sessionGone(id) {
  stop()
  const meta = loadMeta()
  if (!storageWorks() || goneAction(meta, id, null) === 'none') return 'none'
  const what = goneAction(meta, id, await localKinds())
  forgetSync()
  if (what === 'removed') await clearLocal()
  return what
}
/** What sessionGone does (pure): "none" (no sync of that account in this browser, or it is held), "kept" (a list
 *  changed here since the last sync: it could not be sent, so nothing is removed) or "removed". local = this browser's
 *  kinds (null: only whether there is anything to do). The language and the interface choices are never removed, so they
 *  do not count. */
export function goneAction(meta, id, local) {
  if (!id || !meta || meta.uid !== id || meta.hold) return 'none'
  if (!local) return 'removed'
  return KINDS.some((k) => k !== 'lang' && k !== 'prefs' && hashOf(local[k]) !== meta.kinds?.[k]?.h) ? 'kept' : 'removed'
}

/** Signed in (the browser's note says so) but /api/me not asked this time: just keep sending changes. */
export function watch(id) {
  const meta = loadMeta()
  if (!id || !meta || meta.uid !== id || meta.hold || !storageWorks()) return
  uid = id
  install()
  flush()
}
