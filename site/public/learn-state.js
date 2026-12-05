// /learn progress in the browser, and with the account when signed in. Loaded by /learn pages (learn.js), the home page,
// the account page and the watch page.
//   store    localStorage dt:learn:v1 = {v, courses: {id: {title, ids, at}}, steps: {id: {videoId: {s, t}}}, pushed}
//            s = 'done' | 'started', t = when it changed (ms). Only ids and the course's own title (our words, or the
//            series title the page showed) are kept, never anything else of YouTube's.
//   done     a step is done when its video was watched to 90 % (state.js history: pos / dur from the watch page's
//            resume plumbing, or seconds watched in all), or by hand ("Mark as done"); by hand it can be undone.
//   account  signed in (account.js's note dt:acct:v1), progress goes to learn_progress (POST /api/me/learn, only the
//            steps changed since the last send, 3 s after a change) and comes from it on load (GET /api/me/learn):
//            every step once, the newer change wins (mergeSteps, the same rule as src/learn/logic.ts; tested in
//            src/learn/learn.test.mjs). A course is "theirs" on every device by a row with item "_c".
//   watch    /v/<id>?c=<course>: a bar under the title (the course, "talk k of n", Mark as done, Next talk)
//   shelves  [data-learn-continue] (home, account): the courses in progress, each opening its next talk
// Pure helpers first (no DOM at import), so node can test them.

export const LEARN_KEY = 'dt:learn:v1'
const ACCT_KEY = 'dt:acct:v1'
const MAX_COURSES = 30
const PUSH_DELAY_MS = 3000
const ID_RE = /^c[0-9a-f]{15}$/
const VID_RE = /^[A-Za-z0-9_-]{11}$/

// ---------------------------------------------------------------- pure

/** Two progress maps as one: every step once, the newer change wins, equal times keep 'done' (src/learn/logic.ts). */
export function mergeSteps(a, b) {
  const out = {}
  for (const src of [a, b]) {
    for (const [course, steps] of Object.entries(src || {})) {
      if (!steps || typeof steps !== 'object') continue
      const into = (out[course] ||= {})
      for (const [id, st] of Object.entries(steps)) {
        if (!st || (st.s !== 'done' && st.s !== 'started')) continue
        const t = Number(st.t) || 0
        const cur = into[id]
        if (!cur || t > cur.t || (t === cur.t && st.s === 'done')) into[id] = { s: st.s, t }
      }
    }
  }
  return out
}

/** The account's rows -> a progress map (the "_c" rows say which courses are theirs, not a step). */
export function rowsToSteps(rows) {
  const out = {}
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r.path !== 'string' || typeof r.item !== 'string' || r.item === '_c') continue
    ;(out[r.path] ||= {})[r.item] = { s: r.state === 'done' ? 'done' : 'started', t: Number(r.at) || 0 }
  }
  return out
}

/** The steps changed after `since` (ms), as the account takes them. */
export function changedSince(steps, since) {
  const out = []
  for (const [path, list] of Object.entries(steps || {})) for (const [item, st] of Object.entries(list || {})) if ((Number(st?.t) || 0) > since) out.push({ path, item, state: st.s === 'done' ? 'done' : 'started', pos: 0 })
  return out
}

/** Watched far enough to count as done. */
export const watchedEnough = (h, ratio = 0.9) => !!h && h.dur > 0 && ((h.pos || 0) / h.dur >= ratio || (h.sec || 0) >= ratio * h.dur)

/** Done steps and the first not done (-1: all done). */
export function progressOf(ids, steps) {
  let done = 0
  let next = -1
  ids.forEach((id, i) => {
    if (steps?.[id]?.s === 'done') done++
    else if (next < 0) next = i
  })
  return { done, next }
}

// ---------------------------------------------------------------- the store

const empty = () => ({ v: 1, courses: {}, steps: {}, pushed: 0, joined: {} })
let cache = null
function read() {
  if (cache) return cache
  try {
    const s = JSON.parse(localStorage.getItem(LEARN_KEY) || 'null')
    cache = s && s.v === 1 ? { ...empty(), ...s } : empty()
  } catch {
    cache = empty()
  }
  return cache
}
function write() {
  const s = read()
  const ids = Object.keys(s.courses).sort((a, b) => (s.courses[b].at || 0) - (s.courses[a].at || 0))
  for (const id of ids.slice(MAX_COURSES)) delete s.courses[id]
  try {
    localStorage.setItem(LEARN_KEY, JSON.stringify(s))
  } catch {
    /* storage full or blocked: kept in memory */
  }
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('dt:learn'))
  schedulePush()
}
if (typeof addEventListener === 'function')
  addEventListener('storage', (e) => {
    if (e.key === LEARN_KEY) {
      cache = null
      document.dispatchEvent(new CustomEvent('dt:learn'))
    }
  })

export const learn = {
  courses() {
    const s = read()
    return Object.entries(s.courses)
      .map(([id, c]) => ({ id, ...c, ...progressOf(c.ids || [], s.steps[id]) }))
      .sort((a, b) => (b.at || 0) - (a.at || 0))
  },
  course: (id) => read().courses[id] || null,
  steps: (id) => read().steps[id] || {},
  /** The course is one of theirs (opened a talk, marked one, pressed Start). */
  join(id, title, ids) {
    if (!ID_RE.test(id)) return
    const s = read()
    const had = !!s.courses[id]
    s.courses[id] = { title: String(title || '').slice(0, 200), ids: (ids || []).filter((x) => VID_RE.test(x)).slice(0, 40), at: Date.now() }
    if (!had) s.joined[id] = Date.now()
    write()
  },
  touch(id) {
    const c = read().courses[id]
    if (!c) return
    c.at = Date.now()
    write()
  },
  leave(id) {
    const s = read()
    delete s.courses[id]
    write()
  },
  mark(id, vid, done) {
    if (!ID_RE.test(id) || !VID_RE.test(vid)) return
    const s = read()
    ;(s.steps[id] ||= {})[vid] = { s: done ? 'done' : 'started', t: Date.now() }
    if (s.courses[id]) s.courses[id].at = Date.now()
    write()
  },
  isDone: (id, vid) => read().steps[id]?.[vid]?.s === 'done',
}

/** Steps watched to 90 % since the last look become done (each step once: a step marked not done by hand stays so
 *  until it is watched again past that time). */
export function autoDone(history) {
  const s = read()
  const by = new Map((Array.isArray(history) ? history : []).map((h) => [h.id, h]))
  let changed = false
  for (const [id, c] of Object.entries(s.courses)) {
    for (const vid of c.ids || []) {
      const h = by.get(vid)
      const cur = s.steps[id]?.[vid]
      if (!h || cur?.s === 'done' || !watchedEnough(h)) continue
      if (cur && cur.t >= (h.t || 0)) continue // undone by hand after that watch
      ;(s.steps[id] ||= {})[vid] = { s: 'done', t: Date.now() }
      changed = true
    }
  }
  if (changed) write()
  return changed
}

// ---------------------------------------------------------------- the account

const signedIn = () => {
  try {
    const h = JSON.parse(localStorage.getItem(ACCT_KEY) || 'null')
    return h && typeof h.uid === 'string' ? h : null
  } catch {
    return null
  }
}
let pushTimer = null
function schedulePush() {
  if (typeof window === 'undefined' || !signedIn()) return
  clearTimeout(pushTimer)
  pushTimer = setTimeout(push, PUSH_DELAY_MS)
}
async function push() {
  const h = signedIn()
  if (!h) return
  const s = read()
  if (s.uid && s.uid !== h.uid) return // another account's progress: not mixed in
  const since = s.pushed || 0
  const now = Date.now()
  const steps = changedSince(s.steps, since)
  for (const [id, at] of Object.entries(s.joined || {})) if (at > since && s.courses[id]) steps.push({ path: id, item: '_c', state: 'started', pos: 0 })
  if (!steps.length) return
  for (let i = 0; i < steps.length; i += 60) {
    const r = await fetch('/api/me/learn', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ steps: steps.slice(i, i + 60) }) }).catch(() => null)
    if (!r?.ok) return // tried again after the next change, or on the next page
  }
  const s2 = read()
  s2.pushed = now
  s2.uid = h.uid
  try {
    localStorage.setItem(LEARN_KEY, JSON.stringify(s2))
  } catch {
    /* blocked */
  }
}
/** The account's progress into this browser (once per page), then what changed here goes up. */
export async function pull() {
  const h = signedIn()
  if (!h) return false
  const r = await fetch('/api/me/learn', { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' }).catch(() => null)
  if (!r?.ok) return false
  const d = await r.json().catch(() => null)
  if (!d) return false
  const s = read()
  if (s.uid && s.uid !== h.uid) {
    // another account signed in here: this browser's progress was theirs; start from this account's
    Object.assign(s, empty())
  }
  s.steps = mergeSteps(s.steps, rowsToSteps(d.rows))
  const theirs = new Map()
  for (const row of d.rows || []) if (row && typeof row.path === 'string') theirs.set(row.path, Math.max(theirs.get(row.path) || 0, Number(row.at) || 0))
  for (const [id, at] of theirs) {
    const c = d.courses?.[id]
    if (!c) continue
    const cur = s.courses[id]
    s.courses[id] = { title: c.title, ids: (c.ids || []).filter((x) => VID_RE.test(x)), at: Math.max(cur?.at || 0, at) }
  }
  s.uid = h.uid
  write()
  await push()
  return true
}

// ---------------------------------------------------------------- the page (browser only)

if (typeof document !== 'undefined') boot()

function boot() {
  const run = async () => {
    const { state } = await import('./state.js')
    autoDone(state.history())
    document.addEventListener('dt:state', () => autoDone(state.history()))
    watchBar()
    shelves()
    document.addEventListener('dt:learn', () => {
      shelves()
      watchBar()
    })
    pull()
  }
  run().catch(() => undefined)
}

async function strings() {
  const { t } = await import('./i18n.js')
  return t
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}

/** /v/<id>?c=<course>: the course's bar under the title. */
async function watchBar() {
  const m = /^\/v\/([A-Za-z0-9_-]{11})$/.exec(location.pathname)
  const cid = new URLSearchParams(location.search).get('c')
  if (!m || !cid || !ID_RE.test(cid)) return
  const vid = m[1]
  const c = learn.course(cid)
  if (!c) return
  const i = c.ids.indexOf(vid)
  if (i < 0) return
  const t = await strings()
  const info = document.querySelector('.watch__info')
  if (!info) return
  let bar = info.querySelector('[data-learn-bar]')
  if (!bar) {
    bar = el('nav', 'series-nav learn-bar')
    bar.dataset.learnBar = ''
    bar.setAttribute('aria-label', t('learn.continue'))
    const anchor = info.querySelector('.watch__orig') || info.querySelector('.watch__title')
    anchor ? anchor.after(bar) : info.prepend(bar)
    learn.touch(cid)
  }
  const head = el('p', 'series-nav__head')
  const name = el('a', 'series-nav__name', c.title)
  name.href = `/learn/c/${cid}`
  head.append(name, el('span', 'series-nav__pos', t('learn.bar_pos', { k: i + 1, n: c.ids.length })))
  const row = el('div', 'learn-bar__row')
  const done = learn.isDone(cid, vid)
  const btn = el('button', 'btn btn--small learn-done', done ? t('learn.marked') : t('learn.mark'))
  btn.type = 'button'
  btn.setAttribute('aria-pressed', String(done))
  btn.addEventListener('click', () => learn.mark(cid, vid, !learn.isDone(cid, vid)))
  row.append(btn)
  const nextId = c.ids[i + 1]
  if (nextId) {
    const a = el('a', 'btn btn--small btn--primary learn-bar__next', `${t('learn.next')} →`)
    a.href = `/v/${nextId}?c=${cid}`
    row.append(a)
  } else {
    const a = el('a', 'btn btn--small learn-bar__next', t('learn.back'))
    a.href = `/learn/c/${cid}`
    row.append(a)
  }
  bar.replaceChildren(head, row)
}

/** [data-learn-continue]: the courses in progress (not finished), newest first, each opening its next talk. */
async function shelves() {
  const roots = document.querySelectorAll('[data-learn-continue]')
  if (!roots.length) return
  const t = await strings()
  const list = learn.courses().filter((c) => c.ids?.length && c.next >= 0)
  for (const root of roots) {
    const ul = root.querySelector('[data-learn-continue-list]')
    if (!ul) continue
    ul.replaceChildren(
      ...list.slice(0, 6).map((c) => {
        const li = el('li', 'learn-cont')
        const next = c.ids[c.next]
        const a = el('a', 'learn-cont__thumb')
        a.href = `/v/${next}?c=${c.id}`
        a.tabIndex = -1
        a.setAttribute('aria-hidden', 'true')
        const img = el('img')
        Object.assign(img, { src: `https://i.ytimg.com/vi/${next}/mqdefault.jpg`, alt: '', loading: 'lazy', decoding: 'async', width: 160, height: 90 })
        a.append(img)
        const bar = el('span', 'card__progress')
        const fill = el('span')
        fill.style.inlineSize = `${Math.max(3, Math.round((c.done / c.ids.length) * 100))}%`
        bar.append(fill)
        a.append(bar)
        const text = el('div', 'learn-cont__text')
        const title = el('a', 'learn-cont__title', c.title)
        title.href = `/learn/c/${c.id}`
        title.dir = 'auto'
        const meta = el('p', 'learn-cont__meta', t('learn.progress', { done: c.done, n: c.ids.length }))
        const go = el('a', 'learn-cont__go', `${t('learn.resume', { n: c.next + 1 })} →`)
        go.href = `/v/${next}?c=${c.id}`
        text.append(title, meta, go)
        li.append(a, text)
        return li
      }),
    )
    root.hidden = !list.length
  }
}
