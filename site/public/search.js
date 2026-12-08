// /search client (src/views/search.tsx renders the page).
//   answer   #search-answer[data-mode]: "auto" (the query reads as a question) mounts the AI answer once the results are
//            painted; "chips" and "thin" (fewer than 3 videos: the first chip is drawn as the main offer) wait for a
//            tap on an "Ask" chip, so a keyword search never spends one of the visitor's free answers by itself. On a
//            failed browser check the answer says so with a "Try again" button (state "check"). The answer's stylesheet is loaded when it is needed (a pointer or focus on a chip starts it early); the
//            panel shows the waiting lines until the answer can paint styled. The answer is window.DTAnswer from /ai.js
//            (loaded before this module):
//            DTAnswer.mount(container, {question, lang, compact: true, onState}) -> {abort()}, onState 'start' | 'text' |
//            'done' | 'limit' | 'error'. On 'error' the panel folds to one line with a link to /ask (on 'limit' it keeps
//            the limit card DTAnswer put there: when more answers come, your own AI); without
//            DTAnswer the chips stay plain links to /ask?q= and a question gets that link. Every answer counts against
//            the viewer's daily AI limit (unless cached), so nothing is mounted for keywords without a tap.
//   late     #search-late (the page's vector search timed out): GET /api/search/semantic?q=&… (the page's filters) waits for
//            the query vector and returns the cards the page does not show yet; they appear as "More matches".
import { t, uiLang } from './i18n.js'

const box = document.getElementById('search-answer')
let current = null // the mounted answer: {abort()}

/** After the results are painted (two frames), when the browser is idle. */
const afterPaint = (f) =>
  requestAnimationFrame(() => requestAnimationFrame(() => (window.requestIdleCallback ? requestIdleCallback(f, { timeout: 1200 }) : setTimeout(f, 120))))

/** window.DTAnswer, once every module script has run (ai.js normally defines it before this file runs). */
function answerApi() {
  if (window.DTAnswer?.mount) return Promise.resolve(window.DTAnswer)
  return new Promise((resolve) => {
    const done = () => resolve(window.DTAnswer?.mount ? window.DTAnswer : null)
    if (document.readyState === 'complete') done()
    else addEventListener('load', done, { once: true })
  })
}

/** On phones the panel is cut at a fixed height (app.css, finding F10: the first talk stays on the first screen);
 *  when its content is taller, it fades out and "Read the whole answer" opens it. Watched as the answer streams in. */
let watchCut = null
let cutCheck = null // the current panel's check, run again when the answer's state changes
function cutPanel(panel) {
  let more = box.querySelector('.sr-answer__more')
  if (!more) {
    more = document.createElement('button')
    more.type = 'button'
    more.className = 'btn btn--small sr-answer__more'
    more.textContent = t('search.answer_more')
    more.hidden = true
    more.addEventListener('click', () => {
      panel.classList.add('is-open')
      panel.classList.remove('is-cut')
      more.hidden = true
    })
    panel.after(more)
  }
  panel.classList.remove('is-open', 'is-cut')
  more.hidden = true
  let queued = false
  const check = () => {
    queued = false
    // only once the answer itself is on the panel: the waiting lines are cut quietly, with no button under them
    const painted = ['text', 'done', 'limit'].includes(box.dataset.state)
    const cut = painted && !panel.hidden && !panel.classList.contains('is-open') && panel.scrollHeight > panel.clientHeight + 2
    panel.classList.toggle('is-cut', cut)
    more.hidden = !cut
  }
  watchCut?.disconnect()
  watchCut = new MutationObserver(() => {
    if (queued) return
    queued = true
    requestAnimationFrame(check)
  })
  watchCut.observe(panel, { childList: true, subtree: true, characterData: true })
  cutCheck = () => requestAnimationFrame(check)
  check()
}
/** Fold the answer to one line: a short note (limit / error) and the link to /ask with this question. */
function foldToLine(question, why) {
  const panel = box.querySelector('[data-answer-panel]')
  const line = box.querySelector('[data-answer-line]')
  watchCut?.disconnect()
  const more = box.querySelector('.sr-answer__more')
  if (more) more.hidden = true
  if (panel) {
    panel.hidden = true
    panel.classList.remove('is-cut', 'is-open')
    panel.replaceChildren()
  }
  if (!line) return
  const msg = line.querySelector('[data-answer-msg]')
  if (msg) msg.hidden = !why
  const a = line.querySelector('a')
  if (a) a.href = `/ask?q=${encodeURIComponent(question)}`
  line.hidden = false
  box.dataset.state = why || 'link'
}

/** The panel's waiting lines (src/views/search.tsx Answer renders the same for a question). */
function waitLines() {
  const w = document.createElement('div')
  w.className = 'answer-wait'
  w.setAttribute('aria-hidden', 'true')
  const k = document.createElement('span')
  k.className = 'answer-wait__kicker'
  k.textContent = box.getAttribute('aria-label') || ''
  w.append(k, document.createElement('i'), document.createElement('i'), document.createElement('i'))
  return w
}

async function open(question, chip) {
  if (!box || !question) return
  current?.abort?.()
  current = null
  for (const c of box.querySelectorAll('.ask-chip')) {
    const on = c === chip
    c.classList.toggle('is-active', on)
    if (c.dataset.ask) c.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
  const api = await answerApi()
  if (!api) return foldToLine(question, null)
  const panel = box.querySelector('[data-answer-panel]')
  const line = box.querySelector('[data-answer-line]')
  if (!panel) return
  if (line) line.hidden = true
  // the waiting lines (app.css .answer-wait, the same as a question's) until the answer paints in its place
  if (!panel.querySelector('.answer-wait')) panel.replaceChildren(waitLines())
  panel.hidden = false
  cutPanel(panel)
  box.dataset.state = 'start'
  let mine = null
  try {
    mine = api.mount(panel, {
      question,
      lang: uiLang(),
      compact: true,
      onState: (s) => {
        if (current !== mine && mine) return // a newer question took over
        box.dataset.state = s
        cutCheck?.()
        if (s === 'error') {
          mine?.abort?.()
          foldToLine(question, s)
        }
      },
    })
    current = mine
  } catch {
    foldToLine(question, 'error')
  }
}

if (box) {
  const mode = box.dataset.mode
  const q = box.dataset.q || ''
  for (const c of box.querySelectorAll('.ask-chip[data-ask]')) c.setAttribute('aria-pressed', 'false')
  // a chip opens the answer in place (a plain link to /ask without the panel, or with a modifier key)
  box.addEventListener('click', (e) => {
    const chip = e.target.closest?.('.ask-chip[data-ask]')
    if (!chip || e.button) return
    // counted (anonymous daily totals, beacon.js): a question asked, in place or on /ask in a new tab
    window.dtStats?.track({ t: 'a', k: 'pq:search' })
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    if (!window.DTAnswer?.mount) return
    e.preventDefault()
    open(chip.dataset.ask, chip)
  })
  // a pointer over, a finger on or focus in a chip: start loading the answer's styles, so a tap paints sooner
  const early = () => window.DTAnswer?.css?.()
  for (const ev of ['pointerover', 'touchstart', 'focusin']) box.addEventListener(ev, early, { once: true, passive: true })
  // a question reads as a request for an answer; keywords (also a thin page: its first chip is drawn as the main offer,
  // app.css) wait for a tap: an answer is never spent without one
  if (mode === 'auto') afterPaint(() => open(q, null))
  // the Ask chips shown: once a page view, when most of their row first comes into view (not for a question, which is
  // answered at once)
  const row = box.querySelector('.ask-row')
  if (row && mode !== 'auto' && window.dtStats?.enabled && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((en) => en.isIntersecting)) return
        io.disconnect()
        window.dtStats.track({ t: 'a', k: 'ps:search' })
      },
      { threshold: 0.6 },
    )
    io.observe(row)
  }
}

// ---------------------------------------------------------------- late semantic results ("More matches")
const late = document.getElementById('search-late')
if (late) {
  const p = new URLSearchParams({ q: late.dataset.q || '' })
  for (const [k, name] of [['tradition', 'tradition'], ['school', 'school'], ['spoken', 'spoken'], ['handle', 'channel'], ['type', 'type']]) if (late.dataset[k]) p.set(name, late.dataset[k])
  fetch(`/api/search/semantic?${p}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d || typeof d.html !== 'string' || !d.html) return
      const shown = new Set([...document.querySelectorAll('main [data-video-id]')].map((n) => n.dataset.videoId))
      const grid = document.createElement('div')
      grid.className = 'video-grid video-grid--list'
      grid.dataset.navList = ''
      grid.innerHTML = d.html // server-rendered card markup (the same component as the rest of the page)
      for (const card of [...grid.children]) if (shown.has(card.dataset.videoId)) card.remove()
      if (!grid.children.length) return
      late.querySelector('[data-late-list]')?.replaceChildren(grid)
      late.hidden = false
      document.dispatchEvent(new CustomEvent('dt:content'))
    })
    .catch(() => {})
}
