// /learn pages (src/learn/router.tsx): the box on /learn, making a course (POST /api/learn, with the browser check when
// the server asks for one), the visitor's courses, and on /learn/c/<id> the progress of each talk (learn-state.js).
import { learn, progressOf } from './learn-state.js'
import { t, uiLang } from './i18n.js'
import { toast } from './feedback.js'

const el = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}

// ---------------------------------------------------------------- the box

const form = document.getElementById('learn-form')
const input = document.getElementById('learn-input')
if (form && input) {
  const grow = () => {
    input.style.height = 'auto'
    input.style.height = `${Math.min(160, input.scrollHeight)}px`
  }
  input.addEventListener('input', grow)
  grow()
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (input.value.trim()) form.requestSubmit()
    }
  })
}

// ---------------------------------------------------------------- the browser check (only when the server asks)

let tsLoad = null
function loadTurnstile() {
  tsLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    const timer = setTimeout(() => reject(new Error('turnstile_load')), 10000)
    s.onload = () => (clearTimeout(timer), window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile_load')))
    s.onerror = () => (clearTimeout(timer), (tsLoad = null), reject(new Error('turnstile_load')))
    document.head.append(s)
  })
  return tsLoad
}
async function turnstileToken(siteKey, host) {
  const ts = await loadTurnstile()
  return new Promise((resolve, reject) => {
    const box = el('div', 'ai-turnstile ai-turnstile--visible')
    host.append(box)
    const timer = setTimeout(() => reject(new Error('turnstile_timeout')), 120000)
    const lang = uiLang()
    ts.render(box, {
      sitekey: siteKey,
      action: 'learn',
      appearance: 'interaction-only',
      language: lang === 'zh-Hant' ? 'zh-tw' : lang === 'zh' ? 'zh-cn' : lang,
      callback: (tok) => (clearTimeout(timer), resolve(tok)),
      'error-callback': () => (clearTimeout(timer), reject(new Error('turnstile_error')), true),
    })
  })
}

// ---------------------------------------------------------------- making a course

const home = document.querySelector('[data-learn-home]')
const status = document.querySelector('[data-learn-status]')
async function build() {
  let job = null
  try {
    job = JSON.parse(home?.dataset.learnBuild || 'null')
  } catch {
    job = null
  }
  if (!job) return
  const say = (text, kind = 'note') => {
    if (!status) return
    status.className = `learn-status learn-status--${kind}`
    status.replaceChildren(text)
  }
  const send = (turnstile) =>
    fetch('/api/learn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q: job.q, ...(job.from ? { from: job.from } : {}), lang: uiLang(), ...(turnstile ? { turnstile } : {}) }),
    }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }))
  let res = await send().catch(() => null)
  if (res?.status === 403 && /^turnstile_/.test(res.data?.error || '') && (res.data.site_key || home.dataset.siteKey)) {
    const tok = await turnstileToken(res.data.site_key || home.dataset.siteKey, status?.parentElement || home).catch(() => '')
    res = tok ? await send(tok).catch(() => null) : res
  }
  const d = res?.data || {}
  if (d.safety === 'crisis' && d.text) {
    const box = el('div', 'learn-help')
    box.setAttribute('role', 'alert')
    for (const line of String(d.text).split(/\n+/)) box.append(el('p', '', line))
    status?.replaceWith(box)
    return
  }
  if (res?.status === 200 && d.id) {
    location.replace(`/learn/c/${d.id}${job.m ? `?m=${job.m}` : ''}`)
    return
  }
  if (d.excluded) return say(t('learn.excluded'))
  if (res?.status === 429) return say(t('learn.limit'))
  say(t('learn.failed'), 'error')
}
build()

// ---------------------------------------------------------------- the visitor's courses (/learn)

const mine = document.querySelector('[data-learn-mine]')
function paintMine() {
  if (!mine) return
  const ul = mine.querySelector('[data-learn-list]')
  const list = learn.courses().filter((c) => c.ids?.length)
  ul.replaceChildren(
    ...list.map((c) => {
      const li = el('li', 'learn-course')
      const a = el('a', 'learn-course__title', c.title)
      a.href = `/learn/c/${c.id}`
      a.dir = 'auto'
      const meta = el('span', 'learn-course__meta', c.next < 0 ? t('learn.done_all') : t('learn.progress', { done: c.done, n: c.ids.length }))
      const bar = el('span', 'learn-course__bar')
      const fill = el('span')
      fill.style.inlineSize = `${Math.round((c.done / c.ids.length) * 100)}%`
      bar.append(fill)
      li.append(a, meta, bar)
      if (c.next >= 0) {
        const go = el('a', 'learn-course__go', `${t(c.done ? 'learn.resume' : 'learn.start', { n: c.next + 1 })} →`)
        go.href = `/v/${c.ids[c.next]}?c=${c.id}`
        li.append(go)
      }
      const rm = el('button', 'learn-course__rm', '×')
      rm.type = 'button'
      rm.title = t('learn.remove')
      rm.setAttribute('aria-label', `${t('learn.remove')}: ${c.title}`)
      rm.addEventListener('click', () => learn.leave(c.id))
      li.append(rm)
      return li
    }),
  )
  mine.hidden = !list.length
}
paintMine()
document.addEventListener('dt:learn', paintMine)

// ---------------------------------------------------------------- one course (/learn/c/<id>)

const root = document.querySelector('[data-learn-course]')
let course = null
try {
  course = JSON.parse(root?.dataset.learnCourse || 'null')
} catch {
  course = null
}
function paintCourse() {
  if (!root || !course) return
  const steps = learn.steps(course.id)
  for (const btn of root.querySelectorAll('[data-learn-done]')) {
    const on = steps[btn.dataset.learnDone]?.s === 'done'
    btn.setAttribute('aria-pressed', String(on))
    btn.closest('.learn-step')?.classList.toggle('is-done', on)
    const label = on ? btn.dataset.labelRemove : btn.dataset.labelAdd
    btn.querySelector('.learn-done__text').textContent = label
    btn.title = label
  }
  const p = progressOf(course.ids, steps)
  const prog = root.querySelector('[data-learn-progress]')
  if (prog) {
    prog.textContent = t('learn.progress', { done: p.done, n: course.ids.length })
    prog.hidden = !p.done
  }
  const go = root.querySelector('[data-learn-go]')
  if (go) {
    go.hidden = p.next < 0
    if (p.next >= 0) {
      go.href = `/v/${course.ids[p.next]}?c=${course.id}`
      go.textContent = p.done ? t('learn.resume', { n: p.next + 1 }) : go.dataset.labelStart
    }
  }
  const fin = root.querySelector('[data-learn-finished]')
  if (fin) fin.hidden = !(course.ids.length && p.next < 0)
}
if (root && course) {
  paintCourse()
  document.addEventListener('dt:learn', paintCourse)
  root.addEventListener('click', (e) => {
    const done = e.target.closest?.('[data-learn-done]')
    if (done) {
      learn.join(course.id, course.title, course.ids)
      const vid = done.dataset.learnDone
      learn.mark(course.id, vid, !learn.isDone(course.id, vid))
      return
    }
    // opening a talk of the course makes it one of theirs (the watch page then shows the course's bar)
    const a = e.target.closest?.('a[href^="/v/"]')
    if (a) learn.join(course.id, course.title, course.ids)
    const share = e.target.closest?.('[data-learn-share]')
    if (share) {
      const url = new URL(share.dataset.learnShare, location.origin).href
      if (navigator.share) navigator.share({ title: document.title, url }).catch(() => undefined)
      else navigator.clipboard?.writeText(url).then(() => toast(share.dataset.copied, { type: 'success' })).catch(() => undefined)
    }
  })
}
