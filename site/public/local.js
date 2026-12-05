// /foryou, /later, /history: render from local state; the server only hydrates cards by id. For You also shows what
// this browser follows (state.js follows, names from /api/follows) and counts followed teachers as strong signals.
import { state } from './state.js'
import { t, relTime } from './i18n.js'
import { skeletonCards, toast } from './feedback.js'

const root = document.querySelector('[data-local]')
const kind = root?.dataset.local
const list = document.getElementById('local-list')
const empty = document.getElementById('local-empty')

async function cardsHTML(url) {
  const r = await fetch(url, { headers: { Accept: 'text/html' } })
  return r.ok ? r.text() : ''
}

async function cardsByIds(ids) {
  const chunks = []
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50))
  const parts = await Promise.all(chunks.map((c) => cardsHTML(`/api/videos?format=html&ids=${c.join(',')}`)))
  return parts.join('')
}

// nothing to act on: Clear (this list) and Export (everything this browser keeps) wait until there is something
const exportBtn = document.querySelector('[data-export]')
const clearBtn = document.querySelector('[data-clear]')
function tools(listEmpty) {
  if (clearBtn) clearBtn.disabled = listEmpty
  if (exportBtn) exportBtn.disabled = !state.later().length && !state.history().length
}

function done(hasItems) {
  empty.hidden = hasItems
  tools(!hasItems)
  list.removeAttribute('aria-busy')
  document.dispatchEvent(new CustomEvent('dt:content'))
}

/** Card-shaped placeholders while the cards are fetched (none when there is nothing to fetch: the empty block shows at once). */
function placeholders(n) {
  empty.hidden = true
  list.replaceChildren(skeletonCards(Math.min(n, 6)))
}

async function render() {
  list.setAttribute('aria-busy', 'true')
  if (kind === 'later') {
    const ids = state.later().map((x) => x.id)
    if (ids.length) placeholders(ids.length)
    list.innerHTML = ids.length ? await cardsByIds(ids) : ''
    return done(list.children.length > 0)
  }
  if (kind === 'history') {
    const hist = state.history().slice(0, 200)
    if (hist.length) placeholders(hist.length)
    list.innerHTML = hist.length ? await cardsByIds(hist.map((x) => x.id)) : ''
    const when = new Map(hist.map((x) => [x.id, x.t]))
    for (const card of list.querySelectorAll('[data-video-id]')) {
      const note = document.createElement('p')
      note.className = 'card__note'
      note.textContent = t('local.watched', { when: relTime(when.get(card.dataset.videoId)) })
      card.querySelector('.card__meta')?.append(note)
    }
    return done(list.children.length > 0)
  }
  // foryou
  const enc = (pairs) => pairs.map(([k, w]) => `${encodeURIComponent(k)}:${w.toFixed(2)}`).join(',')
  const ch = state.topSignals('channels', 8)
  // followed teachers weigh like a teacher watched often (3), ahead of what was only watched once or twice
  const followed = (state.follows?.() ?? []).filter((f) => f.k.startsWith('teacher:')).map((f) => f.k.slice(8))
  const en = [...followed.slice(0, 8).map((slug) => [slug, 3]), ...state.topSignals('entities', 8).filter(([k]) => !followed.includes(k))].slice(0, 12)
  renderFollowing()
  const personal = ch.length + en.length > 0
  placeholders(6)
  const html = await cardsHTML(`/api/foryou?format=html&channels=${enc(ch)}&entities=${enc(en)}`)
  list.innerHTML = html
  const watched = state.watchedIds()
  let kept = 0
  for (const card of [...list.querySelectorAll('[data-video-id]')]) {
    if ((personal && watched.has(card.dataset.videoId)) || kept >= 24) card.remove()
    else kept++
  }
  empty.hidden = personal
  tools(true)
  list.removeAttribute('aria-busy')
  document.dispatchEvent(new CustomEvent('dt:content'))
}

// ---------------------------------------------------------------- what this browser follows (For You)
const following = document.querySelector('[data-following]')
async function renderFollowing() {
  const box = following?.querySelector('[data-following-list]')
  const keys = (state.follows?.() ?? []).map((f) => f.k).slice(0, 60)
  if (!following || !box) return
  if (!keys.length) {
    following.hidden = true
    return
  }
  const r = await fetch(`/api/follows?keys=${keys.map(encodeURIComponent).join(',')}`).catch(() => null)
  const d = r?.ok ? await r.json().catch(() => null) : null
  const items = Array.isArray(d?.follows) ? d.follows : []
  box.replaceChildren(
    ...items.map((f) => {
      const a = document.createElement('a')
      a.className = 'chip'
      a.href = f.href
      if (f.lang) a.lang = f.lang
      a.textContent = f.name
      return a
    }),
  )
  following.hidden = !items.length
}

// ---------------------------------------------------------------- export / import / clear (each says what it did in a toast)
document.querySelector('[data-export]')?.addEventListener('click', () => {
  const blob = new Blob([state.exportJSON()], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `dharmatube-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  toast(t('ui.toast.exported', { file: a.download }), { type: 'success' })
})
document.querySelector('[data-import]')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0]
  if (!file) return
  try {
    state.importJSON(await file.text())
    toast(t('local.imported'), { type: 'success' })
    render()
  } catch {
    toast(t('local.import_failed'), { type: 'error' })
  }
  e.target.value = ''
})
clearBtn?.addEventListener('click', (e) => {
  if (!confirm(t('local.confirm_clear'))) return
  state.clear(e.currentTarget.dataset.clear)
  toast(t('ui.toast.cleared'), { type: 'info' })
  render()
})

render()
// the lists changed under this page (signed in: a sync from another device arrived; another tab): draw them again
let again = null
document.addEventListener('dt:state', () => {
  clearTimeout(again)
  again = setTimeout(render, 400)
})
