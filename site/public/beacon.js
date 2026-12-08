// Anonymous usage statistics (the privacy page's "Statistics"; server: src/lib/behavior.ts, src/lib/stats-routes.ts).
// The page loads this only while BEHAVIOR_LOG is on (views/layout.tsx), before app.js; the other modules reach it as
// window.dtStats = {enabled, track(ev), onFlush(fn), flush()} and do nothing when it is missing or not enabled.
// No id, no cookie. Local storage keeps two dates (New York days): the day this browser was last counted as a visitor
// (dt:bh:day) and the day it was first counted (dt:bh:first), so a page view can say "first today" or "first ever"; and,
// for at most two minutes, the clicks that opened a video (dt:bh:go), until that video's page has loaded.
// Events wait in memory and leave in small batches with navigator.sendBeacon (POST /api/b, text/plain = no preflight):
// a page view at once, the rest when the page is hidden or left, or right after a click on a name of a watch page.
// Nothing is sent when the browser sends Global Privacy Control or Do Not Track, and nothing at all from the page of a
// video marked made for kids (the watch page's data, track; YouTube API Services III.E.4).
//   page view  the kind of page (body[data-bh]), first today / first ever, the window's width, the other site the visitor
//              came from (its host name only) and a ?utm_source= / ?ref= tag
//   clicks     search result (words + place), a name's / channel's / series' page -> video, a watch page's related talks
//              -> video (counted on the opened video's page), a name on a watch page -> its page
//   watch      watch.js registers a collector (seconds, plays, ends, 30-second segments) with onFlush()
//   the AI     app.js, ask-sheet.js, ai.js and search.js count their entrances with track({t: 'a', k})
import { uiLang } from './i18n.js'

const ENDPOINT = '/api/b'
// the server reads at most 20 events a body (src/lib/behavior.ts MAX_EVENTS)
const MAX_BATCH = 20
const DAY_KEY = 'dt:bh:day'
const FIRST_KEY = 'dt:bh:first'
const GO_KEY = 'dt:bh:go'
const GO_MS = 120_000

const kind = document.body.dataset.bh || ''
/** The watch page's data (views/pages.tsx WatchPage): its video, and whether it is known not to be made for kids. */
const watch = (() => {
  if (document.body.dataset.page !== 'watch') return null
  try {
    return JSON.parse(document.getElementById('watch-data')?.textContent || '{}')
  } catch {
    return {}
  }
})()

const enabled = (() => {
  try {
    if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1') return false
    if (watch && watch.track !== true) return false // made for kids: this page sends nothing
    return !!kind
  } catch {
    return false
  }
})()

const queue = []
const collectors = []

/** Queue one event ({t: 'p' | 'c' | 'w' | 'a', …}). */
function track(ev) {
  if (!enabled || !ev) return
  queue.push(ev)
  if (queue.length >= MAX_BATCH) flush()
}

/** fn() returns events (or []) to add right before a batch is sent: watch.js hands over its pending deltas. */
function onFlush(fn) {
  if (enabled) collectors.push(fn)
}

function flush() {
  if (!enabled) return
  for (const fn of collectors) {
    try {
      for (const ev of fn() || []) queue.push(ev)
    } catch {
      /* a collector must never break the page */
    }
  }
  while (queue.length) {
    const body = JSON.stringify({ e: queue.splice(0, MAX_BATCH), l: uiLang() })
    let sent = false
    try {
      sent = navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: 'text/plain;charset=UTF-8' })) ?? false
    } catch {
      sent = false
    }
    if (!sent) fetch(ENDPOINT, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }).catch(() => {})
  }
}

window.dtStats = { enabled, track, onFlush, flush }

// ---------------------------------------------------------------- local storage (never sent as it is)
const get = (k) => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const set = (k, v) => {
  try {
    localStorage.setItem(k, v)
    return true
  } catch {
    return false
  }
}
const del = (k) => {
  try {
    localStorage.removeItem(k)
  } catch {
    /* nothing kept */
  }
}
/** A day in New York (the server's days), YYYY-MM-DD: today, or the day of a time (ms). */
const etDay = (ms = Date.now()) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
  } catch {
    return ''
  }
}
/** The oldest time (ms) in the site's own lists (state.js dt:v1: history, watch later, follows, signals), or 0. A browser
 *  whose lists start before today was here before it was first counted (before the counting began, or on pages that
 *  count nothing): it is no new visitor. */
function knownSince() {
  try {
    const s = JSON.parse(get('dt:v1') || 'null')
    if (!s || typeof s !== 'object') return 0
    const times = [...(s.history || []), ...(s.later || []), ...(s.follows || [])].map((x) => Number(x?.t))
    for (const m of [s.signals?.channels, s.signals?.entities]) if (m && typeof m === 'object') for (const v of Object.values(m)) times.push(Number(v?.last))
    const ok = times.filter((t) => Number.isFinite(t) && t > 0)
    return ok.length ? Math.min(...ok) : 0
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------- the page view
/** The other site this page was opened from: its host name only, '' for none or this site. */
function fromHost() {
  try {
    if (!document.referrer) return ''
    const u = new URL(document.referrer)
    return u.host === location.host ? '' : u.hostname
  } catch {
    return ''
  }
}
/** First page view today (1) or ever (2), else 0. Without working local storage: 0 (never counted twice a day). */
function firstOf() {
  const today = etDay()
  if (!today || get(DAY_KEY) === today) return 0
  if (!set(DAY_KEY, today)) return 0
  if (get(FIRST_KEY)) return 1
  const since = knownSince()
  const before = since > 0 && etDay(since) < today
  set(FIRST_KEY, before ? 'before' : today)
  return before ? 1 : 2
}
/** The clicks that opened this video (kept by the page they were made on), taken out of storage; the rest stay until
 *  they expire. */
function arrivedClicks() {
  if (!watch?.id) return []
  const now = Date.now()
  let list = []
  try {
    list = JSON.parse(get(GO_KEY) || '[]')
  } catch {
    list = []
  }
  if (!Array.isArray(list)) list = []
  const live = list.filter((x) => x && typeof x.at === 'number' && now - x.at >= 0 && now - x.at < GO_MS)
  const mine = live.filter((x) => x.target === watch.id)
  const rest = live.filter((x) => x.target !== watch.id)
  if (mine.length || rest.length !== list.length) {
    if (rest.length) set(GO_KEY, JSON.stringify(rest))
    else del(GO_KEY)
  }
  return mine.slice(-4).map((x) => ({ t: 'c', src: x.src, k: x.k, target: x.target, pos: x.pos || 0 }))
}
function pageView(restored) {
  if (!enabled) return
  for (const ev of restored ? [] : arrivedClicks()) track(ev)
  const sp = new URLSearchParams(location.search)
  track({
    t: 'p',
    k: kind,
    n: firstOf(),
    w: Math.round(window.innerWidth || 0),
    // a page brought back from the browser's back/forward cache: no new arrival
    r: restored ? '' : fromHost(),
    u: restored ? '' : sp.get('utm_source') || sp.get('ref') || '',
  })
  flush()
}

if (enabled) {
  addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
  // a page prerendered by the browser counts when it is shown, not before
  if (document.prerendering) document.addEventListener('prerenderingchange', () => pageView(false), { once: true })
  else pageView(false)
  addEventListener('pageshow', (e) => e.persisted && pageView(true))
}

// ---------------------------------------------------------------- clicks
// Markup (server-rendered): a container [data-bh-src=search|entity][data-bh-key][data-bh-offset] around result cards, a
// watch page's related talks [data-bh-src=related] (the key is the page's video), the names under a talk
// [data-bh-src=chip]. Cards open /v/<id>; names /teacher|text|topic|practice/<slug>.
const VIDEO_HREF = /^\/v\/([A-Za-z0-9_-]{11})(?:$|[?#])/
const NAME_HREF = /^\/(teacher|text|topic|practice)\/([^/?#]+)/

function onClick(e) {
  if (!enabled || (e.type === 'auxclick' && e.button !== 1)) return
  const a = e.target.closest?.('a[href]')
  if (!a) return
  const box = a.closest('[data-bh-src]')
  if (!box) return
  const src = box.dataset.bhSrc
  const href = a.getAttribute('href') || ''
  if (src === 'chip') {
    const m = NAME_HREF.exec(href)
    if (!m || !watch?.id) return
    let slug = ''
    try {
      slug = decodeURIComponent(m[2]).normalize('NFC')
    } catch {
      return
    }
    track({ t: 'c', src, k: `${m[1]}:${slug}`, target: watch.id, pos: 0 })
    flush() // the page is about to go away (or a new tab opens): send now
    return
  }
  if (src !== 'search' && src !== 'entity' && src !== 'related') return
  const m = VIDEO_HREF.exec(href)
  if (!m) return
  const k = src === 'related' ? watch?.id : box.dataset.bhKey
  if (!k || (src === 'related' && k === m[1])) return
  const cards = [...box.querySelectorAll('[data-video-id]')]
  const card = a.closest('[data-video-id]')
  const pos = (Number(box.dataset.bhOffset) || 0) + (card ? cards.indexOf(card) + 1 : 0)
  // counted by the opened video's own page, once it says the video is not made for kids (arrivedClicks)
  const now = Date.now()
  let list = []
  try {
    list = JSON.parse(get(GO_KEY) || '[]')
  } catch {
    list = []
  }
  if (!Array.isArray(list)) list = []
  list = list.filter((x) => x && typeof x.at === 'number' && now - x.at < GO_MS).slice(-4)
  list.push({ src, k: String(k).slice(0, 200), target: m[1], pos, at: now })
  set(GO_KEY, JSON.stringify(list))
}
if (enabled) {
  document.addEventListener('click', onClick, true)
  document.addEventListener('auxclick', onClick, true)
}
