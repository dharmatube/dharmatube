// Home: "Continue watching", from this browser's own history (state.js: where playback stopped, the video's length).
// The home page is the same for everyone (edge-cached), so the shelf is filled in here and stays hidden when nothing is
// half-watched. Signed in, the history is the account's (sync.js), so the shelf is the same on every device; it is drawn
// again when the history changes (a sync that arrives after load). Cards come from /api/videos (ids only, cached).
import { state } from './state.js'
import { t } from './i18n.js'

const root = document.querySelector('[data-continue]')
const list = root?.querySelector('[data-continue-list]')
const MAX = 6

const clock = (s) => {
  s = Math.max(0, Math.round(s))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`
}

/** The half-watched videos, last watched first: [{id, pos, dur}]. */
export function pickContinue(history, resumeOf, max = MAX) {
  const out = []
  for (const h of history) {
    const r = resumeOf(h.id)
    if (r) out.push({ id: h.id, ...r })
    if (out.length >= max) break
  }
  return out
}

let shown = ''
async function render() {
  if (!root || typeof state.resumeOf !== 'function') return
  const items = pickContinue(state.history(), (id) => state.resumeOf(id))
  const key = items.map((x) => `${x.id}:${x.pos}`).join(',')
  if (key === shown) return
  shown = key
  if (!items.length) {
    root.hidden = true
    list.replaceChildren()
    return
  }
  const r = await fetch(`/api/videos?format=html&ids=${items.map((x) => x.id).join(',')}`, { headers: { Accept: 'text/html' } }).catch(() => null)
  const html = r?.ok ? await r.text() : ''
  if (key !== shown) return // a newer render took over
  list.innerHTML = html
  const by = new Map(items.map((x) => [x.id, x]))
  for (const card of list.querySelectorAll('[data-video-id]')) {
    const it = by.get(card.dataset.videoId)
    if (!it) continue
    // the thumbnail's link opens the video where it stopped (watch.js also resumes without it)
    for (const a of card.querySelectorAll('a[href^="/v/"]')) a.href = `/v/${it.id}`
    const bar = document.createElement('span')
    bar.className = 'card__progress'
    bar.setAttribute('aria-hidden', 'true')
    const fill = document.createElement('span')
    fill.style.inlineSize = `${Math.min(100, Math.max(2, (it.pos / it.dur) * 100)).toFixed(1)}%`
    bar.append(fill)
    card.querySelector('.card__thumb')?.append(bar)
    const note = document.createElement('p')
    note.className = 'card__note'
    note.textContent = t('continue.left', { time: clock(it.dur - it.pos) })
    card.querySelector('.card__meta')?.append(note)
  }
  root.hidden = !list.children.length
  document.dispatchEvent(new CustomEvent('dt:content'))
}

let timer = null
document.addEventListener('dt:state', () => {
  clearTimeout(timer)
  timer = setTimeout(render, 300)
})
render()
