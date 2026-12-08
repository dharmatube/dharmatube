// Global client behaviour: watch-later buttons, keyboard shortcuts, list selection, language picker, help,
// and the v2 shell (rail toggle, sheets, horizontal scrollers, iOS large-title collapse, scroll-edge hairline).
import { state } from './state.js'
import { relTime, t, uiLang } from './i18n.js'
import { toast } from './feedback.js'

// ---------------------------------------------------------------- watch later buttons
function paintLater(root = document) {
  for (const btn of root.querySelectorAll('[data-later]')) {
    const on = state.isLater(btn.dataset.later)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    const label = on ? btn.dataset.labelRemove || t('video.later_remove') : btn.dataset.labelAdd || t('video.later_add')
    btn.title = label
    btn.setAttribute('aria-label', label)
    const text = btn.querySelector('.later-btn__text')
    if (text) text.textContent = label
  }
}
/** Say what the press did: the button changes in place, but a card off screen (the l key) or a small icon says little. */
function toggleLater(id) {
  state.toggleLater(id)
  const added = state.isLater(id)
  toast(t(added ? 'ui.toast.later_added' : 'ui.toast.later_removed'), {
    id: 'later', // pressed again: the same toast, updated
    type: added ? 'success' : 'info',
    action: added && location.pathname !== '/later' ? { label: t('ui.toast.view'), href: '/later' } : undefined,
  })
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-later]')
  if (!btn) return
  e.preventDefault()
  toggleLater(btn.dataset.later)
})
document.addEventListener('dt:state', () => paintLater())
document.addEventListener('dt:content', () => {
  paintLater()
  selected = -1
})
paintLater()

// ---------------------------------------------------------------- follow buttons (a teacher, a tradition, a series)
// The page is the same for everyone (edge-cached): the pressed state comes from this browser's list (state.js follows),
// which an account keeps on every device (sync.js). Pressed: "Following"; its label says what a press does.
function paintFollow(root = document) {
  if (typeof state.isFollowing !== 'function') return // a state.js from before follows, for up to 5 minutes after a deploy
  for (const btn of root.querySelectorAll('[data-follow]')) {
    const on = state.isFollowing(btn.dataset.follow)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    const text = btn.querySelector('.follow-btn__text')
    if (text) text.textContent = on ? t('follow.on') : btn.dataset.labelAdd || t('follow.add')
    btn.title = on ? btn.dataset.labelRemove || t('follow.remove') : btn.dataset.labelAdd || t('follow.add')
  }
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-follow]')
  if (!btn || typeof state.toggleFollow !== 'function') return
  e.preventDefault()
  const on = state.toggleFollow(btn.dataset.follow)
  toast(t(on ? 'follow.added' : 'follow.removed'), { id: 'follow', type: on ? 'success' : 'info', action: on && location.pathname !== '/foryou' ? { label: t('ui.toast.view'), href: '/foryou' } : undefined })
})
document.addEventListener('dt:state', () => paintFollow())
paintFollow()

// ---------------------------------------------------------------- upcoming streams: countdown in the viewer's own time zone
// The server renders a relative fallback (HTML is edge-cached for everyone); this rewrites it as
// "Starts in 3 hours · Wed, Nov 5, 1:00 PM" and keeps it current.
let whenFmt = null
function paintCountdowns() {
  const els = document.querySelectorAll('time[data-countdown]')
  if (!els.length) return false
  try {
    whenFmt ||= new Intl.DateTimeFormat(uiLang(), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  } catch {
    whenFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  }
  for (const el of els) {
    const at = Date.parse(el.getAttribute('datetime') || '')
    if (Number.isNaN(at)) continue
    const when = whenFmt.format(at)
    el.title = when
    el.textContent = at > Date.now() ? `${t('live.starts', { when: relTime(at) })} · ${when}` : t('live.starting')
  }
  return true
}
if (paintCountdowns()) setInterval(paintCountdowns, 30_000)
document.addEventListener('dt:content', () => paintCountdowns())

// ---------------------------------------------------------------- selection (j / k / Enter)
let selected = -1
const items = () => [...document.querySelectorAll('main [data-nav-item]')].filter((el) => el.offsetParent !== null)

function select(i) {
  const list = items()
  if (!list.length) return
  list.forEach((el) => el.classList.remove('is-selected'))
  selected = Math.max(0, Math.min(list.length - 1, i))
  const el = list[selected]
  el.classList.add('is-selected')
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' })
}
const current = () => (selected >= 0 ? items()[selected] : null)

// ---------------------------------------------------------------- channel avatars that fail to load -> letter avatar
document.addEventListener(
  'error',
  (e) => {
    const img = e.target
    if (!(img instanceof HTMLImageElement) || !img.matches('img.avatar')) return
    const span = document.createElement('span')
    span.className = 'avatar avatar--letter'
    span.setAttribute('style', img.getAttribute('style') || '')
    span.setAttribute('aria-hidden', 'true')
    const name = img.closest('.card')?.querySelector('.card__channel')?.textContent || img.closest('.channel-row, .channel-head, .channel-line')?.textContent || '?'
    span.textContent = name.trim().charAt(0).toUpperCase()
    img.replaceWith(span)
  },
  true,
)

// ---------------------------------------------------------------- dialogs: help + sheets
const help = document.getElementById('help-dialog')
const openHelp = () => help && !help.open && help.showModal()
document.querySelectorAll('[data-help-open]').forEach((b) => b.addEventListener('click', openHelp))
const anyDialogOpen = () => !!document.querySelector('dialog[open]')
for (const d of document.querySelectorAll('dialog')) {
  // tap on the scrim (the dialog box itself, outside its content) closes it
  d.addEventListener('click', (e) => {
    if (e.target !== d) return
    const r = d.getBoundingClientRect()
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    if (!inside) d.close()
  })
}
document.addEventListener('click', (e) => {
  const opener = e.target.closest?.('[data-sheet-open]')
  if (!opener) return
  const d = document.getElementById(opener.dataset.sheetOpen)
  if (d && !d.open) d.showModal()
})

// ---------------------------------------------------------------- rail: collapse (wide desktop) or drawer (tablet, watch)
const root = document.documentElement
const railToggle = document.querySelector('[data-rail-toggle]')
const railScrim = document.querySelector('[data-rail-scrim]')
const wide = matchMedia('(min-width: 1280px)')
/** Wide screens show the full rail beside the page (the button collapses it to the mini rail); elsewhere, and always on
 *  the watch page, the button opens the rail as a drawer. */
const railInline = () => wide.matches && document.body.dataset.page !== 'watch'
/** aria-expanded says whether the full rail is out now: beside the page and not collapsed, or the drawer open. */
const paintRailToggle = () =>
  railToggle?.setAttribute('aria-expanded', (railInline() ? !root.classList.contains('rail-collapsed') : root.classList.contains('rail-open')) ? 'true' : 'false')
const setDrawer = (open) => {
  root.classList.toggle('rail-open', open)
  if (railScrim) railScrim.hidden = !open
  paintRailToggle()
}
railToggle?.addEventListener('click', () => {
  if (railInline()) {
    const mini = root.classList.toggle('rail-collapsed')
    document.cookie = `rail=${mini ? 'mini' : 'full'}; path=/; max-age=31536000; SameSite=Lax`
    paintRailToggle()
  } else setDrawer(!root.classList.contains('rail-open'))
})
railScrim?.addEventListener('click', () => setDrawer(false))
wide.addEventListener('change', () => setDrawer(false))
paintRailToggle()

// ---------------------------------------------------------------- horizontal scrollers (chips row, shelf)
for (const box of document.querySelectorAll('[data-scroll]')) {
  const track = box.querySelector('[data-scroll-track]')
  if (!track) continue
  const rtl = getComputedStyle(track).direction === 'rtl'
  const update = () => {
    const x = Math.abs(track.scrollLeft)
    box.toggleAttribute('data-can-prev', x > 4)
    box.toggleAttribute('data-can-next', x < track.scrollWidth - track.clientWidth - 4)
  }
  box.querySelectorAll('[data-scroll-step]').forEach((b) =>
    b.addEventListener('click', () => {
      const dir = Number(b.dataset.scrollStep) * (rtl ? -1 : 1)
      track.scrollBy({ left: dir * track.clientWidth * 0.8, behavior: reduceMotion() ? 'auto' : 'smooth' })
    }),
  )
  // keep the active chip in view (instant, before the user looks)
  const on = track.querySelector('.is-active')
  if (on && on !== track.firstElementChild) track.scrollLeft = on.offsetLeft - (track.clientWidth - on.offsetWidth) / 2
  track.addEventListener('scroll', update, { passive: true })
  addEventListener('resize', update, { passive: true })
  update()
}

// ---------------------------------------------------------------- toggle groups (filter rows marked data-roving)
// Links work without this. With it the group is one tab stop (the selected item, else the first) and the arrow keys,
// Home and End move along it, as in a toggle group; Enter follows the focused link.
for (const track of document.querySelectorAll('[data-roving]')) {
  const links = [...track.querySelectorAll('a[href]')]
  if (links.length < 2) continue
  const rtl = getComputedStyle(track).direction === 'rtl'
  const start = links.find((a) => a.hasAttribute('aria-current')) ?? links[0]
  for (const a of links) a.tabIndex = a === start ? 0 : -1
  track.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const i = links.indexOf(document.activeElement)
    if (i < 0) return
    const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[e.key] // horizontal: up and down still scroll the page
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? links.length - 1 : step != null ? (i + step + links.length) % links.length : -1
    if (j < 0) return
    e.preventDefault()
    links[i].tabIndex = -1
    links[j].tabIndex = 0
    links[j].focus({ preventScroll: true })
    links[j].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' })
  })
}

// ---------------------------------------------------------------- app bar: scroll-edge hairline + iOS large-title collapse
const onScroll = () => root.classList.toggle('is-scrolled', scrollY > 2)
addEventListener('scroll', onScroll, { passive: true })
onScroll()
const largeTitle = document.querySelector('main .page-head__title, main .hero__name, main .ai-page__title, main .ai-chat__title')
const bar = document.getElementById('appbar')
if (largeTitle && bar && 'IntersectionObserver' in window) {
  // the bar's height changes with the layout (one or two rows; a folding phone opened or closed): observe again then
  let io = null
  let barH = -1
  const watchTitle = () => {
    const h = bar.offsetHeight
    if (h === barH) return
    barH = h
    io?.disconnect()
    io = new IntersectionObserver(([en]) => root.classList.toggle('title-collapsed', !en.isIntersecting && en.boundingClientRect.top < h), {
      rootMargin: `-${h}px 0px 0px 0px`,
    })
    io.observe(largeTitle)
  }
  watchTitle()
  addEventListener('resize', watchTitle, { passive: true })
}

// ---------------------------------------------------------------- keyboard
const isTyping = (el) => el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
function reduceMotion() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === 'Escape') {
    if (isTyping(e.target)) e.target.blur()
    if (root.classList.contains('rail-open')) setDrawer(false)
    return
  }
  if (isTyping(e.target) || anyDialogOpen()) return
  switch (e.key) {
    case 'j':
      select(selected + 1)
      break
    case 'k':
      select(selected < 0 ? 0 : selected - 1)
      break
    case 'Enter': {
      if (e.target.closest?.('a, button')) return // let the focused control act
      const link = current()?.querySelector('a[href]')
      if (!link) return
      link.click()
      break
    }
    case '/': {
      const input = document.getElementById('search-input')
      if (!input) return
      input.focus()
      input.select()
      break
    }
    case 'l': {
      const id = current()?.dataset.videoId || document.body.dataset.videoId
      if (!id) return
      toggleLater(id)
      break
    }
    case '?':
      openHelp()
      break
    default:
      return
  }
  e.preventDefault()
})

// ---------------------------------------------------------------- lazily translated titles (titles.js swaps the text)
// A card first shows the original when no translation is stored. Once titles.js puts in a translation, the title takes
// the page's language and the original moves to the small line underneath, the same as a stored translation.
function syncTitle(el) {
  const orig = el.closest('.card, .talk, .lead, .watch__info')?.querySelector('.card__orig')
  if (!orig) return
  const text = el.textContent.trim()
  // the original's own text (a card's line also holds the AI mark)
  const original = (orig.querySelector('.card__orig-text') ?? orig).textContent.trim()
  if (text && original && text !== original) {
    ;(orig.closest('.watch__orig') ?? orig).hidden = false
    el.lang = uiLang()
  }
}
if ('MutationObserver' in window) {
  const titles = new MutationObserver((records) => {
    const seen = new Set()
    for (const r of records) {
      const host = r.target.nodeType === 1 ? r.target : r.target.parentElement
      const el = host?.closest?.('[data-tr-title]')
      if (el && !seen.has(el)) {
        seen.add(el)
        syncTitle(el)
      }
    }
  })
  titles.observe(document.body, { subtree: true, childList: true, characterData: true })
}

// ---------------------------------------------------------------- language menu (header) and language links
// Every language choice is a plain ?lang= link (the server keeps the cookie); the choice also goes to local state.
// The header menu is a <details>: Escape and a click outside close it, ↑ ↓ Home End move between the languages,
// and opening it from the keyboard puts focus on the current language.
for (const a of document.querySelectorAll('a[data-lang]')) a.addEventListener('click', () => state.setLang(a.dataset.lang))
for (const menu of document.querySelectorAll('[data-lang-menu]')) {
  const btn = menu.querySelector('summary')
  const links = () => [...menu.querySelectorAll('a[data-lang]')]
  let viaKey = false
  const close = (refocus) => {
    if (!menu.open) return
    menu.open = false
    if (refocus) btn.focus()
  }
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') viaKey = true
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menu.open) {
      e.preventDefault()
      viaKey = true
      menu.open = true
    }
  })
  menu.addEventListener('toggle', () => {
    if (menu.open && viaKey) (menu.querySelector('a[aria-current]') || links()[0])?.focus()
    viaKey = false
  })
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.open) {
      e.preventDefault()
      e.stopPropagation()
      return close(true)
    }
    const list = links()
    const i = list.indexOf(document.activeElement)
    let j = null
    if (e.key === 'ArrowDown') j = i < 0 ? 0 : (i + 1) % list.length
    else if (e.key === 'ArrowUp') j = i < 0 ? list.length - 1 : (i - 1 + list.length) % list.length
    else if (e.key === 'Home' && i >= 0) j = 0
    else if (e.key === 'End' && i >= 0) j = list.length - 1
    if (j == null || !menu.open) return
    e.preventDefault()
    list[j].focus()
  })
  document.addEventListener('pointerdown', (e) => menu.open && !menu.contains(e.target) && close(false))
  menu.addEventListener('focusout', (e) => menu.open && e.relatedTarget && !menu.contains(e.relatedTarget) && close(false))
}

// ---------------------------------------------------------------- small menus (<details data-pop>, e.g. "Ask about …")
// Escape and a click outside close them; opening one closes the others.
const pops = [...document.querySelectorAll('details[data-pop]')]
if (pops.length) {
  document.addEventListener('pointerdown', (e) => {
    for (const d of pops) if (d.open && !d.contains(e.target)) d.open = false
  })
  for (const d of pops) {
    d.addEventListener('toggle', () => d.open && pops.forEach((o) => o !== d && (o.open = false)))
    d.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !d.open) return
      e.preventDefault()
      e.stopPropagation()
      d.open = false
      d.querySelector('summary')?.focus()
    })
  }
}

// ---------------------------------------------------------------- search or ask: typed example questions
// .ask-hint (header field, /ask composer) shows the placeholder, then example questions (nav.ask_ex_N) typed in,
// held about 2 s and erased, one after another. It runs while the field is empty (with or without focus), on screen
// and the page is visible; text in the field stops it, clearing the field starts it again. → (← in right-to-left) in
// the empty field takes the example shown, and nothing else does: Tab moves on as everywhere (finding F3), and Ask with
// an empty field opens /ask with no question instead of asking the example (F4: it used up a daily answer). The example
// is aria-hidden: screen readers get the real placeholder, and the field's description says what → does. Nothing of this under prefers-reduced-motion (the native placeholder shows, as without
// JavaScript). It rests after two examples or 30 s without the field being used (the placeholder comes back, and no
// timer runs); focus or typing in the field starts it again.
const EXAMPLES = []
for (let i = 1; i <= 12; i++) {
  const s = t(`nav.ask_ex_${i}`)
  if (s !== `nav.ask_ex_${i}`) EXAMPLES.push(s)
}
const TYPE_MS = 46
const ERASE_MS = 18
const HOLD_MS = 2100
const GAP_MS = 380
const FIRST_MS = 1300
const REST_AFTER = 2 // examples shown since the field was last used
const REST_MS = 30_000 // or this long since then

const hintShown = (f) => (f.isExample ? f.text : null)
// A crisis help message is on the page (ai.js sends dt:calm when it shows one): no cheerful examples typed under it,
// in the header field or the composer, for the rest of the page's life (walkthrough 11-28).
let calm = false
const hintRunning = (f) => !calm && !document.hidden && f.onScreen && !f.input.value && !f.resting
/** The field was used (focus, typing, cleared): the examples may run again. */
function hintWake(f) {
  f.resting = false
  f.shown = 0
  f.since = Date.now()
}
/** Back to the placeholder and no timer, until the field is used again. */
function hintRest(f) {
  hintStop(f)
  f.resting = true
  f.isExample = false
  f.text = null
  f.chars = Array.from(f.input.placeholder || '')
  f.n = f.chars.length
  f.phase = 'hold'
  f.form?.classList.remove('has-example')
  hintRender(f)
}
function hintRender(f) {
  f.hint.textContent = f.chars.slice(0, f.n).join('')
  f.hint.classList.toggle('is-typing', f.phase === 'type' || f.phase === 'erase')
}
function hintStop(f) {
  clearTimeout(f.timer)
  f.timer = null
}
function hintSchedule(f, ms) {
  clearTimeout(f.timer)
  f.timer = setTimeout(() => hintStep(f), ms)
}
function hintKick(f, ms) {
  if (hintRunning(f) && !f.timer) hintSchedule(f, ms)
}
/** The next example that fits the field uncut (a narrow phone field skips the longest ones). */
function hintPick(f) {
  let pick = EXAMPLES[(f.i + 1) % EXAMPLES.length]
  for (let k = 0; k < EXAMPLES.length; k++) {
    f.i = (f.i + 1) % EXAMPLES.length
    f.hint.textContent = EXAMPLES[f.i]
    if (f.hint.scrollWidth <= f.hint.clientWidth + 1) {
      pick = EXAMPLES[f.i]
      break
    }
  }
  f.hint.textContent = ''
  return pick
}
function hintStep(f) {
  f.timer = null
  if (!hintRunning(f)) return
  if (f.phase === 'type') {
    f.n++
    if (f.n >= f.chars.length) f.phase = 'hold'
    hintRender(f)
    hintSchedule(f, f.phase === 'hold' ? HOLD_MS : TYPE_MS + Math.random() * 40 - 12)
  } else if (f.phase === 'hold') {
    f.phase = 'erase'
    hintSchedule(f, ERASE_MS)
  } else if (f.phase === 'erase') {
    f.n--
    if (f.n <= 0) f.phase = 'gap'
    hintRender(f)
    hintSchedule(f, f.phase === 'gap' ? GAP_MS : ERASE_MS)
  } else {
    if (f.shown >= REST_AFTER || Date.now() - f.since > REST_MS) return hintRest(f)
    f.shown++
    f.text = hintPick(f)
    f.chars = Array.from(f.text)
    f.isExample = true
    f.n = 0
    f.phase = 'type'
    f.form?.classList.add('has-example')
    hintRender(f)
    hintSchedule(f, TYPE_MS)
  }
}
function useExample(f, ex) {
  hintStop(f)
  f.hadText = true
  f.input.value = ex
  f.input.dispatchEvent(new Event('input', { bubbles: true })) // the composer grows to fit; the hint hides
  try {
    f.input.setSelectionRange(ex.length, ex.length)
  } catch {
    /* not a text control */
  }
}

const hintFields = []
addEventListener('dt:calm', () => {
  calm = true
  for (const f of hintFields) hintRest(f)
})
if (EXAMPLES.length && !reduceMotion()) {
  for (const hint of document.querySelectorAll('.ask-hint')) {
    const wrap = hint.parentElement
    const input = wrap?.querySelector('input, textarea')
    if (!input) continue
    const chars = Array.from(input.placeholder || '')
    const f = { hint, wrap, input, form: input.form, i: Math.floor(Math.random() * EXAMPLES.length), chars, n: chars.length, phase: 'hold', text: null, isExample: false, timer: null, onScreen: true, hadText: !!input.value, resting: false, shown: 0, since: Date.now() }
    hintFields.push(f)
    wrap.classList.add('has-hint')
    hint.classList.add('is-live')
    hintRender(f)
    hint.hidden = !!input.value

    // text in the field stops the examples; clearing it starts a fresh one
    const sync = () =>
      setTimeout(() => {
        const empty = !input.value
        hint.hidden = !empty
        if (!empty) {
          f.hadText = true
          return hintStop(f)
        }
        if (f.hadText) {
          f.hadText = false
          hintWake(f)
          f.phase = 'gap'
          f.n = 0
          hintRender(f)
        }
        hintKick(f, f.phase === 'gap' ? 250 : 600)
      }, 0)
    for (const ev of ['input', 'blur']) input.addEventListener(ev, sync)
    input.form?.addEventListener('submit', sync)
    addEventListener('pageshow', sync) // a form restored from the back/forward cache keeps its text
    // focus while the placeholder still shows: go on to the first example now (also after the examples rested)
    input.addEventListener('focus', () => {
      hintWake(f)
      if (!f.isExample && f.phase === 'hold' && hintRunning(f)) hintSchedule(f, 350)
    })
    // → (or ← in right-to-left) in the empty field takes the example shown; Tab is never taken (it moves focus)
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || input.value) return
      const ex = hintShown(f)
      const endKey = getComputedStyle(input).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
      if (!ex || e.key !== endKey) return
      e.preventDefault()
      useExample(f, ex)
    })
    // what → does, for screen readers (the example itself is aria-hidden)
    const say = t('nav.ask_example_key')
    if (say !== 'nav.ask_example_key') {
      const desc = document.createElement('span')
      desc.id = `${input.id || 'ask'}-example-key`
      desc.className = 'visually-hidden'
      desc.textContent = say
      wrap.append(desc)
      input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), desc.id].filter(Boolean).join(' '))
    }
    hintKick(f, FIRST_MS)
  }
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const en of entries) {
      const f = hintFields.find((x) => x.wrap === en.target)
      if (!f) continue
      f.onScreen = en.isIntersecting
      if (f.onScreen) hintKick(f, 500)
      else hintStop(f)
    }
  }) : null
  for (const f of hintFields) io?.observe(f.wrap)
  document.addEventListener('visibilitychange', () => {
    for (const f of hintFields) document.hidden ? hintStop(f) : hintKick(f, 500)
  })
}

// ---------------------------------------------------------------- thumbnails YouTube does not have (finding F8)
// The sharp pictures (lib/format.ts thumbHi / thumbSet: YouTube's WebP hq720 and mqdefault) are not there for every
// video: such a picture goes back to hqdefault.jpg, which every video has, in a new element (an <img> with src and
// srcset keeps the density it chose for its next picture, also with the srcset removed, so hqdefault's placeholder would
// not read as 120 x 90 there; FashionTube 5c7064d). A removed video's hqdefault answers 404 (an error, or YouTube's
// 120 x 90 grey picture where a 480 x 360 one belongs): the picture is hidden and its box shows the calm fill with a
// faint mark instead (app.css .thumb-gone). Images that failed before this module ran are checked once; later ones
// (lazy, or added by local.js) as they load.
const YT_THUMB = /^https:\/\/i\.ytimg\.com\//
const SHARP = /^https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\/(?:hq720|mqdefault)\.(?:jpg|webp)(?:$|\?)/
/** YouTube's answer for a file it does not have: nothing, the 120 x 90 placeholder, or (through a srcset, which divides
 *  the size by the density it chose) the placeholder's 4:3 shape, which neither 16:9 file of the set has. */
const missingThumb = (img) =>
  img.complete && (img.naturalWidth === 0 || (img.naturalWidth === 120 && img.naturalHeight === 90) || (!!img.getAttribute('srcset') && img.naturalWidth < img.naturalHeight * 1.55))
function toPlain(img) {
  const m = SHARP.exec(img.currentSrc || img.src)
  if (!m) return false
  const src = `https://i.ytimg.com/vi/${m[1]}/hqdefault.jpg`
  if (!img.hasAttribute('srcset')) {
    img.src = src
    return true
  }
  const plain = document.createElement('img')
  for (const a of img.attributes) if (a.name !== 'srcset' && a.name !== 'sizes' && a.name !== 'src') plain.setAttribute(a.name, a.value)
  plain.src = src
  img.replaceWith(plain)
  return true
}
function thumbGone(img) {
  if (toPlain(img)) return
  if (img.classList.contains('thumb-missing') || img.classList.contains('player__poster')) return
  img.classList.add('thumb-missing')
  img.parentElement?.classList.add('thumb-gone')
}
function thumbCheck(img) {
  if (!YT_THUMB.test(img.currentSrc || img.src) || !img.complete) return
  if (missingThumb(img)) thumbGone(img)
}
document.addEventListener('error', (e) => e.target instanceof HTMLImageElement && YT_THUMB.test(e.target.currentSrc || e.target.src) && thumbGone(e.target), true)
document.addEventListener('load', (e) => e.target instanceof HTMLImageElement && thumbCheck(e.target), true)
for (const img of document.images) thumbCheck(img)

// ---------------------------------------------------------------- the Ask button and /ask links
// Ask with an empty header field opens /ask with no question (its own example chips are there), never /ask?q= with an
// example (finding F4). With a question, and on any /ask?q= link of this site, the question is left in session storage
// for a minute: /ask sends a ?q= question by itself only when it finds it there (ai.js; a link from another site only
// fills the composer, security audit P2-4).
const askGo = (q) => {
  try {
    sessionStorage.setItem('dt:ask-go', JSON.stringify({ q: q.trim().slice(0, 500), at: Date.now() }))
  } catch {
    /* storage blocked: /ask waits for a tap */
  }
}
for (const form of document.querySelectorAll('form.search-form')) {
  const input = form.querySelector('input[name="q"]')
  form.querySelector('.ask-btn')?.addEventListener('click', (e) => {
    if (input && !input.value.trim()) {
      e.preventDefault()
      location.href = '/ask'
    } else if (input) askGo(input.value)
  })
}
document.addEventListener(
  'click',
  (e) => {
    const a = e.target.closest?.('a[href^="/ask?"]')
    const q = a && new URL(a.href, location.href).searchParams.get('q')
    if (q) askGo(q)
  },
  true,
)

// ---------------------------------------------------------------- the Ask button once today's free answers are used
// ai-limit.js (loaded only when the browser remembers a limit, or ai.js just learned one) marks the header field
// (data-ai-limit) and gives the Ask button a title saying until when; the button still opens /ask, where the limit card
// shows at once. Repainted when the limit ends.
let askLimitTimer = null
function paintAskLimit(force) {
  let has = force
  try {
    has ||= !!localStorage.getItem('dt:ai-limit:v1')
  } catch {
    /* no storage: only what ai.js learns on this page */
  }
  if (!has) return
  import('./ai-limit.js')
    .then((m) => {
      clearTimeout(askLimitTimer)
      const lim = m.paintAskButtons(uiLang())
      if (lim) askLimitTimer = setTimeout(() => paintAskLimit(true), Math.min(lim.until - Date.now() + 500, 2 ** 31 - 1))
    })
    .catch(() => {})
}
paintAskLimit(false)
document.addEventListener('dt:ai-limit', () => paintAskLimit(true))
addEventListener('storage', (e) => e.key === 'dt:ai-limit:v1' && paintAskLimit(true))

// ---------------------------------------------------------------- the ask box's outline: two lights travelling along it
// app.css .ai-ring. The lights follow the box's own rounded edge at a steady speed, half a lap apart, one lap every
// --ai-lap, on the path `offset-path: inset(0 round var(--ai-r))` takes (from the end of the top-left corner,
// clockwise). Drawn as transform keyframes, which the compositor runs in every engine: Chromium runs an
// offset-distance animation on the main thread and repaints the header every frame, on every page. Rebuilt when the
// box changes size, keeping the lights where they are; stopped while the box is hidden or reduced motion is on (the
// still line shows, as it does without JavaScript): a running animation on a hidden light still costs Chromium a
// main-thread frame every frame.
function ringFrames(w, h, r, light) {
  const pts = [[r, 0]]
  // the four corners clockwise: centre and the angle each arc starts at (y grows downward); 8 steps per quarter
  for (const [cx, cy, a0] of [
    [w - r, r, -90],
    [w - r, h - r, 0],
    [r, h - r, 90],
    [r, r, 180],
  ]) {
    for (let i = 0; i <= 8; i++) {
      const a = ((a0 + i * 11.25) * Math.PI) / 180
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
  }
  const at = [0]
  for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
  const len = at[at.length - 1] || 1
  const half = light / 2
  return pts.map(([x, y], i) => ({ offset: at[i] / len, transform: `translate(${(x - half).toFixed(2)}px, ${(y - half).toFixed(2)}px)` }))
}
const ringFlows = new WeakMap()
function ringFlow(ring) {
  const old = ringFlows.get(ring)
  ringFlows.delete(ring)
  const start = old?.[0]?.startTime ?? null
  old?.forEach((a) => a.cancel())
  const w = ring.offsetWidth
  const h = ring.offsetHeight
  if (!w || !h || reduceMotion()) return
  try {
    ring.classList.add('is-flowing')
    const cs = getComputedStyle(ring)
    const lapVar = cs.getPropertyValue('--ai-lap').trim()
    const lap = parseFloat(lapVar) * (lapVar.endsWith('ms') ? 1 : 1000) || 7000
    const r = Math.min(parseFloat(cs.getPropertyValue('--ai-r')) || 999, w / 2, h / 2)
    const frames = ringFrames(w, h, r, parseFloat(getComputedStyle(ring, '::before').width) || 68)
    ringFlows.set(
      ring,
      ['::before', '::after'].map((pseudoElement, i) => {
        const a = ring.animate(frames, { pseudoElement, duration: lap, delay: (-i * lap) / 2, iterations: Infinity, easing: 'linear' })
        if (start != null) a.startTime = start
        return a
      }),
    )
  } catch {
    ring.classList.remove('is-flowing')
  }
}
if (typeof KeyframeEffect !== 'undefined' && 'pseudoElement' in KeyframeEffect.prototype) {
  const rings = document.querySelectorAll('.ai-ring')
  const sizes = new WeakMap()
  const flow = (ring) => {
    const size = `${ring.offsetWidth}x${ring.offsetHeight}`
    if (sizes.get(ring) === size) return
    sizes.set(ring, size)
    ringFlow(ring)
  }
  const ro = 'ResizeObserver' in window ? new ResizeObserver((entries) => entries.forEach((en) => flow(en.target))) : null
  for (const ring of rings) ro ? ro.observe(ring) : flow(ring)
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => rings.forEach(ringFlow))
}

// ---------------------------------------------------------------- cross-document view transitions (app.css @view-transition)
// A transition the browser skips (a quick second navigation, a page restored from the back/forward cache) rejects its
// promises; nothing here waits on them, so they are caught instead of reaching the console as uncaught errors.
const quietTransition = (e) => {
  const vt = e.viewTransition
  if (!vt) return
  for (const p of [vt.ready, vt.finished, vt.updateCallbackDone]) p?.catch?.(() => {})
}
addEventListener('pageswap', quietTransition)
addEventListener('pagereveal', quietTransition)

// ---------------------------------------------------------------- press feedback on touch (app.css .is-pressed)
// A card's picture, a chip, a tile, a tab or a button gives under a finger that rests on it. Not :active: once a
// touchstart listener exists, iOS Safari sets :active as soon as a finger lands, also when that finger goes on to
// scroll the page, so the picture under the finger shrank (and got a layer of its own) as the feed began to move.
// Here the press shows once the finger has rested PRESS_MS (on the tab bar, which never
// scrolls, at once; a quick tap shows it briefly when the finger lifts) and ends when the finger moves, lifts or
// anything scrolls.
const PRESS_SEL = '.card, .btn, .chip, .tile, .tabbar__item, .segmented__item, .later-btn--label, .ask-fab'
const PRESS_MS = 80
let press = null
function pressEnd() {
  if (!press) return
  clearTimeout(press.timer)
  press.el.classList.remove('is-pressed')
  press = null
}
document.addEventListener(
  'touchstart',
  (e) => {
    pressEnd()
    const el = e.touches.length === 1 && e.target.closest?.(PRESS_SEL)
    if (!el) return
    press = { el, x: e.touches[0].clientX, y: e.touches[0].clientY }
    press.timer = setTimeout(() => el.classList.add('is-pressed'), el.closest('.tabbar') ? 0 : PRESS_MS)
  },
  { passive: true },
)
document.addEventListener('touchmove', (e) => press && Math.hypot(e.touches[0].clientX - press.x, e.touches[0].clientY - press.y) > 8 && pressEnd(), { passive: true })
document.addEventListener(
  'touchend',
  () => {
    if (!press) return
    if (press.el.classList.contains('is-pressed')) return pressEnd()
    // a quick tap: the press had not shown yet
    clearTimeout(press.timer)
    press.el.classList.add('is-pressed')
    press.timer = setTimeout(pressEnd, 110)
  },
  { passive: true },
)
document.addEventListener('touchcancel', pressEnd, { passive: true })
document.addEventListener('scroll', pressEnd, { capture: true, passive: true })
addEventListener('pageshow', pressEnd)

// ---------------------------------------------------------------- the AI's entrances (src/ai/entry.ts; FashionTube 11-30)
// The switches AI_COMPANION and AI_FLOAT under "preview": the watch page's companion and the round Ask button show only
// in a browser that opened a page with ?ai_preview=1 (a cookie for 30 days, which the server never reads; ?ai_preview=0
// clears it). Pages are edge-cached and the same for everyone, so the switch is applied here: under "preview" the
// markup has the companion (hidden) and the old "Ask about this video" field, and ai.js keeps one of them.
// At the end of the module: it runs once everything above is defined.
const PREVIEW = 'ai_preview'
{
  const u = new URL(location.href)
  const v = u.searchParams.get(PREVIEW)
  if (v === '1' || v === '0') {
    const secure = location.protocol === 'https:' ? '; Secure' : ''
    document.cookie = v === '1' ? `${PREVIEW}=1; path=/; max-age=2592000; SameSite=Lax${secure}` : `${PREVIEW}=; path=/; max-age=0; SameSite=Lax${secure}`
    u.searchParams.delete(PREVIEW)
    history.replaceState(history.state, '', u.pathname + u.search + u.hash)
  }
}
// Passes (src/passes/gate.ts) under PASSES_OPEN "preview": ?pass_preview=1 keeps the cookie pass_preview for 30 days, which
// only replies that are never cached read (the pass routes, /api/me, the AI's limit replies); ?pass_preview=0 clears it.
{
  const u = new URL(location.href)
  const v = u.searchParams.get('pass_preview')
  if (v === '1' || v === '0') {
    const secure = location.protocol === 'https:' ? '; Secure' : ''
    document.cookie = v === '1' ? `pass_preview=1; path=/; max-age=2592000; SameSite=Lax${secure}` : `pass_preview=; path=/; max-age=0; SameSite=Lax${secure}`
    u.searchParams.delete('pass_preview')
    history.replaceState(history.state, '', u.pathname + u.search + u.hash)
  }
}
const previewOn = document.cookie.split(/;\s*/).includes(`${PREVIEW}=1`)
const gateOpen = (el) => el.dataset.aiGate === 'on' || (el.dataset.aiGate === 'preview' && previewOn)
for (const el of document.querySelectorAll('[data-companion][data-ai-gate="preview"]')) el.hidden = !previewOn

// The round Ask button (app.css .ask-fab; layout.tsx AskFloat). It steps aside while a text field has focus (the phone's
// keyboard is up, and the field is where the question goes), while the companion's answer is open and while its own
// sheet is open; on a watch page also while the player or the subtitle band is under it. The sheet's code
// (/ask-sheet.js, with /ai.js) loads on the first tap, or a moment before it when a pointer or a finger reaches it.
const fab = document.querySelector('[data-ask-fab]')
if (fab && gateOpen(fab)) {
  document.body.classList.add('has-fab')
  fab.hidden = false
  const away = new Set()
  const step = (why, on) => {
    if (on) away.add(why)
    else away.delete(why)
    const off = away.size > 0
    fab.classList.toggle('is-away', off)
    fab.inert = off
  }
  document.addEventListener('focusin', (e) => step('typing', !!isTyping(e.target)))
  document.addEventListener('focusout', () => setTimeout(() => step('typing', !!isTyping(document.activeElement)), 0))
  document.addEventListener('dt:companion', (e) => step('companion', !!e.detail?.open))
  // a sheet from the bottom covers the corner; the small panel of a pointer stands above the button, which stays its anchor
  document.addEventListener('dt:ask-sheet', (e) => step('sheet', !!e.detail?.open && matchMedia('(pointer: coarse)').matches))
  if (document.body.dataset.page === 'watch') {
    const parts = [...document.querySelectorAll('.player, .sub-strip')]
    let raf = 0
    const over = () => {
      raf = 0
      const f = fab.getBoundingClientRect()
      step('stage', parts.some((p) => {
        const r = p.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && r.bottom > f.top - 8 && r.top < f.bottom + 8 && r.right > f.left - 8 && r.left < f.right + 8
      }))
    }
    const queue = () => raf || (raf = requestAnimationFrame(over))
    addEventListener('scroll', queue, { passive: true })
    addEventListener('resize', queue, { passive: true })
    over()
  }
  let sheet = null
  const loadSheet = () => (sheet ||= import('./ask-sheet.js').catch((err) => ((sheet = null), Promise.reject(err))))
  for (const ev of ['pointerenter', 'touchstart', 'focus']) fab.addEventListener(ev, () => loadSheet().catch(() => {}), { once: true, passive: true })
  fab.addEventListener('click', async () => {
    let ctx = {}
    try {
      ctx = JSON.parse(document.getElementById('ask-ctx')?.textContent || '{}')
    } catch {
      /* the page's questions are missing: the sheet still has the field */
    }
    // counted: the button opened, per kind of page (anonymous daily totals, beacon.js; nothing where it is off)
    window.dtStats?.track({ t: 'a', k: `fo:${ctx.kind || 'page'}` })
    // a watch page with its companion on screen: the button calls the companion instead of a sheet
    if (ctx.kind === 'watch' && document.querySelector('[data-companion]:not([hidden])')) {
      document.dispatchEvent(new CustomEvent('dt:companion-call'))
      return
    }
    try {
      ;(await loadSheet()).openAsk(fab, ctx)
    } catch {
      location.href = '/ask' // the sheet could not load (offline, an old cached page): the Ask page does the same
    }
  })
}
