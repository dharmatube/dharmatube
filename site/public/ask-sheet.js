// The Ask sheet (src/ai/entry.ts; styles in ai.css .ask-sheet), loaded by app.js on the first tap of the round Ask
// button (after FashionTube's public/ask-sheet.js of 11-30). It knows where the visitor is: the page's ready questions
// (views/layout.tsx, the data block #ask-ctx: a teacher, text or subject, a channel, a tradition, a search, the home page,
// any other page), one tap answered inside it (window.DTAnswer.mount from /ai.js: streamed, the cited talks as small
// cards that open them), a field for one's own question (a follow-up carries the conversation, as on /ask), and "Open
// the full conversation" (/ask, carrying it). A crisis is answered first by the server, as on every path.
// Touch screens get a sheet from the bottom (drag the head down, or tap outside, to close it; phones and the folding
// phones' layouts), a pointer a small panel above the button (click outside or Esc). Nothing traps the page: the
// sheet's own content scrolls, and on closing the page is as it was. Reduced motion: no slide, no fade.
// A ready question's answer is usually kept (free, router.ts), so it is asked even while the browser knows today's free
// answers are used up; a question of one's own then shows the limit card at once, as everywhere.

const touch = () => matchMedia('(pointer: coarse)').matches
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches
// Focus goes back to the button on closing only when a key was the last thing used: a finger or a pointer leaves none
// (FashionTube 12-01: in WebKit the button's focus after a tap outside the sheet showed a focus ring on the button).
let byKeys = false
addEventListener('keydown', (e) => (byKeys = !e.metaKey && !e.ctrlKey), { capture: true, passive: true })
addEventListener('pointerdown', () => (byKeys = false), { capture: true, passive: true })
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const SVG = 'http://www.w3.org/2000/svg'
function closeIcon() {
  const s = document.createElementNS(SVG, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('width', '20')
  s.setAttribute('height', '20')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', 'icon')
  const p = document.createElementNS(SVG, 'path')
  p.setAttribute('d', 'M6 6l12 12M18 6L6 18')
  p.setAttribute('fill', 'none')
  p.setAttribute('stroke', 'currentColor')
  p.setAttribute('stroke-width', '2')
  p.setAttribute('stroke-linecap', 'round')
  s.append(p)
  return s
}

/** /ai.js as the page has it (the watch and search pages load it with ?v=): one instance only, so its boot code never
 *  runs twice; other pages load it here. */
async function answerKit() {
  if (window.DTAnswer) return window.DTAnswer
  const src = document.querySelector('script[type="module"][src^="/ai.js"]')?.getAttribute('src')
  await import(src || '/ai.js')
  return window.DTAnswer
}

let sheet = null

function build(fab, ctx, kit) {
  const s = ctx.s || {}
  // counted (anonymous daily totals per kind of page, beacon.js): a ready question tapped (fq), one's own sent (ft)
  const count = (k) => window.dtStats?.track({ t: 'a', k: `${k}:${ctx.kind || 'page'}` })
  const d = el('dialog', 'sheet ask-sheet glass glass--sheet')
  d.setAttribute('aria-labelledby', 'ask-sheet-title')
  d.tabIndex = -1
  const head = el('div', 'sheet__head ask-sheet__head')
  const grab = el('span', 'sheet__grabber')
  grab.setAttribute('aria-hidden', 'true')
  const title = el('h2', 'sheet__title', s.title || 'Ask')
  title.id = 'ask-sheet-title'
  const x = el('button', 'icon-btn sheet__close')
  x.type = 'button'
  x.setAttribute('aria-label', s.close || 'Close')
  x.append(closeIcon())
  head.append(grab, title, x)

  const body = el('div', 'ask-sheet__body')
  const intro = el('div', 'ask-sheet__intro')
  if (s.about) {
    const about = el('p', 'ask-sheet__about', s.about)
    about.dir = 'auto'
    intro.append(about)
  }
  const qs = (Array.isArray(ctx.qs) ? ctx.qs : []).filter((q) => q && typeof q.q === 'string' && q.q).slice(0, 3)
  if (qs.length) {
    intro.append(el('p', 'ask-sheet__kicker', s.kicker || ''))
    const list = el('ul', 'ask-sheet__qs')
    for (const q of qs) {
      const li = el('li')
      const b = el('button', 'ask-chip ask-sheet__q', q.q)
      b.type = 'button'
      b.dir = 'auto'
      b.addEventListener('click', () => {
        if (!busy) count('fq')
        ask(q.q, true)
      })
      li.append(b)
      list.append(li)
    }
    intro.append(list)
  }
  const log = el('div', 'ask-sheet__log')
  log.setAttribute('aria-live', 'polite')
  body.append(intro, log)

  const form = el('form', 'ask-sheet__ask')
  const input = el('input', 'ask-sheet__input')
  Object.assign(input, { type: 'text', maxLength: 500, placeholder: s.ph || '', autocomplete: 'off', enterKeyHint: 'send', required: true })
  input.setAttribute('aria-label', s.ph || s.title || '')
  const send = el('button', 'ask-sheet__send ask-btn', s.send || 'Ask')
  send.type = 'submit'
  const sheen = el('span', 'ask-btn__sheen')
  sheen.setAttribute('aria-hidden', 'true')
  send.prepend(sheen)
  form.append(input, send)
  const full = el('a', 'ask-sheet__full', s.full || '')
  full.href = '/ask'
  full.hidden = true
  d.append(head, body, form, full)
  document.body.append(d)

  // the conversation: what "Open the full conversation" carries to /ask (the chat's own message format)
  const convo = []
  let busy = false
  function ask(question, ready) {
    const q = String(question || '').trim().slice(0, 500)
    if (!q || busy) return
    busy = true
    send.disabled = true
    intro.hidden = true
    const you = el('p', 'ai-msg__bubble ask-sheet__you', q)
    you.dir = 'auto'
    const box = el('div', 'ask-sheet__answer')
    log.append(you, box)
    you.scrollIntoView({ block: 'start', behavior: still() ? 'auto' : 'smooth' })
    const history = convo.filter((m) => m.role === 'user' || m.role === 'assistant')
    kit.mount(box, {
      question: q,
      compact: true,
      history,
      tryCached: !!ready && !history.length,
      onAsk: (next) => ask(next, false),
      onDone: (msg) => {
        convo.push({ role: 'user', content: q }, msg)
        full.hidden = false
      },
      onState: (st) => {
        if (st === 'done' || st === 'limit' || st === 'error' || st === 'check') {
          busy = false
          send.disabled = false
        }
      },
    })
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const q = input.value.trim()
    if (!q || busy) return
    count('ft')
    input.value = ''
    ask(q, false)
  })
  full.addEventListener('click', (e) => {
    e.preventDefault()
    kit.toChat(convo)
  })

  const tell = (open) => document.dispatchEvent(new CustomEvent('dt:ask-sheet', { detail: { open } }))
  const close = () => {
    if (d.open) d.close()
  }
  d.addEventListener('close', () => {
    for (const a of d.getAnimations()) a.cancel() // the drag's slide out (kept at its end until the sheet is closed)
    d.style.transform = ''
    tell(false)
    if (byKeys) fab.focus({ preventScroll: true })
  })
  x.addEventListener('click', close)
  // a tap or a click outside the sheet (on its backdrop) closes it
  d.addEventListener('click', (e) => {
    if (e.target !== d) return
    const r = d.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
  })
  // drag the head down to close (touch): the sheet follows the finger; far or fast enough, it goes, else it settles back
  let drag = null
  head.addEventListener('pointerdown', (e) => {
    if (!touch() || e.target.closest('button')) return
    drag = { y: e.clientY, t: performance.now(), dy: 0, id: e.pointerId }
    head.setPointerCapture(e.pointerId)
    d.classList.add('is-dragging')
  })
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    drag.dy = Math.max(0, e.clientY - drag.y)
    d.style.transform = `translateY(${drag.dy}px)`
  })
  const release = (e) => {
    if (!drag || e.pointerId !== drag.id) return
    const { dy, t } = drag
    drag = null
    d.classList.remove('is-dragging')
    const fast = dy / Math.max(1, performance.now() - t) > 0.6
    if (dy > 90 || (fast && dy > 24)) {
      if (still()) return close()
      const a = d.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(105%)' }], { duration: 200, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'forwards' })
      a.onfinish = close
      a.oncancel = close
    } else d.style.transform = ''
  }
  head.addEventListener('pointerup', release)
  head.addEventListener('pointercancel', release)

  return {
    open() {
      d.showModal()
      tell(true)
      // focus starts in the sheet: on its first question with a keyboard or a pointer, on the sheet itself on a touch
      // screen (no focus ring on a question, no keyboard popping up)
      const first = d.querySelector('.ask-sheet__q')
      if (touch() || !first || first.closest('[hidden]')) d.focus({ preventScroll: true })
      else first.focus({ preventScroll: true })
    },
  }
}

/** The button was tapped: the sheet (built once per page; it keeps its conversation while the page is open). */
export async function openAsk(fab, ctx = {}) {
  const kit = await answerKit()
  await kit.css() // the answer's styles (and the sheet's): on the page before the sheet opens
  sheet ||= build(fab, ctx, kit)
  sheet.open()
}
