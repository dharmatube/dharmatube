// Feedback pieces shared by the client modules (anatomy after coss ui's Toast and Skeleton; looks from app.css):
//   toast(message, {type, id, action, timeout})  a small note at the bottom edge after something a person did
//   skeletonLines(n) / skeletonCards(n)          placeholders shaped like the text or cards that are on their way
// Toasts: at most 3 on screen (the oldest goes), each leaves after ~4 s; the timers wait while the pointer or focus is on
// them or the tab is hidden; every one has a dismiss button. A stable `id` updates the toast in place instead of stacking
// another (watch later pressed three times is one toast). Screen readers hear the text through two live regions made at
// load (polite, and assertive for errors), so the first toast is announced too; the visible stack is a labelled region
// that keyboard users can reach. Text goes in via textContent.
import { t } from './i18n.js'

const MAX = 3
const TIMEOUT = 4000
const LEAVE_MS = 160

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

let stack = null
let polite = null
let assertive = null
let paused = false
const live = new Map() // id -> {node, timer, left, startedAt}
let seq = 0

function setup() {
  if (stack || typeof document === 'undefined' || !document.body) return
  stack = document.getElementById('toasts')
  polite = document.getElementById('toasts-polite')
  assertive = document.getElementById('toasts-alert')
  if (!stack) {
    stack = el('section', 'toasts')
    stack.id = 'toasts'
    stack.setAttribute('aria-label', t('ui.toast.region'))
    stack.append(el('ol', 'toasts__list'))
    polite = el('div', 'visually-hidden')
    polite.id = 'toasts-polite'
    polite.setAttribute('aria-live', 'polite')
    polite.setAttribute('role', 'status')
    assertive = el('div', 'visually-hidden')
    assertive.id = 'toasts-alert'
    assertive.setAttribute('aria-live', 'assertive')
    assertive.setAttribute('role', 'alert')
    document.body.append(stack, polite, assertive)
  }
  // Paused while a mouse is over the stack, while focus is in it, and while the tab is hidden. Touch is left out on
  // purpose: a finger's pointerenter has no matching leave in some browsers, and hover sticks after a tap.
  stack.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && ((hovering = true), sync()))
  stack.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && ((hovering = false), sync()))
  stack.addEventListener('focusin', () => ((focused = true), sync()))
  stack.addEventListener('focusout', (e) => !stack.contains(e.relatedTarget) && ((focused = false), sync()))
  document.addEventListener('visibilitychange', sync)
}
let hovering = false
let focused = false
function sync() {
  const on = hovering || focused || document.hidden
  if (paused === on) return
  paused = on
  for (const x of live.values()) on ? stop(x) : run(x)
}

function stop(x) {
  if (!x.timer) return
  clearTimeout(x.timer)
  x.timer = 0
  x.left -= performance.now() - x.startedAt
}
function run(x) {
  if (x.timer || paused) return
  x.startedAt = performance.now()
  x.timer = setTimeout(() => dismiss(x.id), Math.max(800, x.left))
}

export function dismiss(id) {
  const x = live.get(id)
  if (!x) return
  live.delete(id)
  clearTimeout(x.timer)
  x.node.classList.add('is-leaving')
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
  setTimeout(() => {
    x.node.remove()
    // a removed button takes the focus with it without a focusout in some browsers
    focused = !!stack && stack.contains(document.activeElement)
    if (!live.size) hovering = false
    sync()
  }, reduce ? 0 : LEAVE_MS)
}

function announce(text, urgent) {
  const region = urgent ? assertive : polite
  if (!region) return
  region.textContent = ''
  // a fresh text node in a later frame is announced even when it repeats the last one
  requestAnimationFrame(() => (region.textContent = text))
}

/** Show a toast. type: info | success | error. action: {label, href} (a link) or {label, onClick}. Returns its id. */
export function toast(message, o = {}) {
  setup()
  if (!stack) return null
  const id = o.id ?? `t${++seq}`
  let x = live.get(id)
  if (!x) {
    const node = el('li', 'toast')
    const text = el('p', 'toast__text')
    const close = el('button', 'toast__close')
    close.type = 'button'
    close.setAttribute('aria-label', t('ui.toast.dismiss'))
    close.title = t('ui.toast.dismiss')
    close.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>'
    close.addEventListener('click', () => dismiss(id))
    node.append(text, close)
    x = { id, node, timer: 0, left: 0, startedAt: 0 }
    live.set(id, x)
  } else {
    stop(x)
    x.node.classList.remove('is-leaving')
  }
  const { node } = x
  node.className = `toast toast--${o.type ?? 'info'}`
  node.querySelector('.toast__text').textContent = message
  node.querySelector('.toast__action')?.remove()
  if (o.action?.label) {
    const a = o.action.href ? el('a', 'toast__action', o.action.label) : el('button', 'toast__action', o.action.label)
    if (o.action.href) a.href = o.action.href
    else a.type = 'button'
    a.addEventListener('click', () => {
      o.action.onClick?.()
      dismiss(id)
    })
    node.querySelector('.toast__close').before(a)
  }
  const list = stack.querySelector('.toasts__list')
  list.append(node) // newest nearest the edge; an updated toast moves there too
  while (live.size > MAX) dismiss(live.keys().next().value)
  x.left = o.timeout ?? TIMEOUT
  run(x)
  announce(message, o.type === 'error')
  return id
}

// ---------------------------------------------------------------- skeletons (aria-hidden; the region that waits says aria-busy)

/** n grey lines shaped like a paragraph (the last one shorter). */
export function skeletonLines(n = 3, cls = '') {
  const box = el('div', `skeleton-lines ${cls}`.trim())
  box.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < n; i++) {
    const line = el('span', 'skeleton skeleton--line')
    line.style.width = i === n - 1 ? '58%' : i % 2 ? '92%' : '100%'
    box.append(line)
  }
  return box
}

/** n placeholders shaped like video cards (thumbnail, two title lines, a meta line), for a .video-grid. */
export function skeletonCards(n = 3) {
  const frag = document.createDocumentFragment()
  for (let i = 0; i < n; i++) {
    const card = el('div', 'skeleton-card')
    card.setAttribute('aria-hidden', 'true')
    card.append(el('span', 'skeleton skeleton-card__thumb'), el('span', 'skeleton skeleton--line'), el('span', 'skeleton skeleton--line skeleton--short'), el('span', 'skeleton skeleton--line skeleton--meta'))
    frag.append(card)
  }
  return frag
}

// the live regions exist before the first toast, so it is announced
if (typeof document !== 'undefined') {
  if (document.body) setup()
  else document.addEventListener('DOMContentLoaded', setup, { once: true })
}
