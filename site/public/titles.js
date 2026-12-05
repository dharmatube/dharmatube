// Fills in translated titles and summaries for elements marked data-tr-title="<video_id>" and data-tr-summary="<video_id>".
// Visible elements only, batched, at most 30 ids per request (POST /api/i18n/titles). Fails silently: the original stays in place,
// which is a fine page to read. A translation sets lang on the element and data-tr-ai="1"; the original goes in the tooltip.
// Safe to load twice and on any page. All text goes in via textContent.

const LANG = document.documentElement.lang || ''
const LANGS = new Set(['zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'es'])
const AI_LABEL = {
  zh: 'AI 译',
  'zh-Hant': 'AI 譯',
  en: 'AI translation',
  ja: 'AI 訳',
  ko: 'AI 번역',
  vi: 'AI dịch',
  th: 'AI แปล',
  es: 'Traducción de IA',
}
const ORIG_LABEL = { zh: '原文', 'zh-Hant': '原文', en: 'Original', ja: '原文', ko: '원문', vi: 'Bản gốc', th: 'ต้นฉบับ', es: 'Original' }

const MAX_IDS = 30
const MAX_PARALLEL = 2
const WAIT_MS = 120
const MARK = '[data-tr-title],[data-tr-summary]'
const CACHE_PREFIX = `dt:i18n:${LANG}:`

function boot() {
  const known = new Map() // id -> {title, summary, source} | null (asked, nothing usable)
  const wanted = new Set() // ids waiting for a batch
  const asked = new Set() // ids sent or settled
  const waiting = new Map() // id -> elements seen before the answer
  let timer = 0
  let running = 0

  const fromCache = (id) => {
    try {
      const raw = sessionStorage.getItem(CACHE_PREFIX + id)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }
  const toCache = (id, item) => {
    try {
      sessionStorage.setItem(CACHE_PREFIX + id, JSON.stringify(item))
    } catch {
      /* storage blocked or full: the next page asks again */
    }
  }

  function apply(el, item) {
    if (el.dataset.trDone) return
    const isTitle = el.hasAttribute('data-tr-title')
    const text = isTitle ? (item.title_ai ? item.title : null) : item.summary
    if (!text) return
    el.dataset.trDone = '1'
    const label = AI_LABEL[LANG] ?? AI_LABEL.en
    const shown = el.textContent.trim()
    // the server may have shown the English label in the original's place (data-tr-orig holds the original then)
    const original = el.getAttribute('data-tr-orig') || shown
    el.lang = LANG
    el.dataset.trAi = '1'
    if (shown === text.trim()) {
      el.title = label // the server already rendered this translation: only the label was missing
    } else {
      el.textContent = text
      if (original) el.title = `${label} · ${ORIG_LABEL[LANG] ?? ORIG_LABEL.en}: ${original}`
    }
    // the watch page's title: its "AI translation · Original title" line, hidden while the original was shown
    if (isTitle && el.classList.contains('watch__title')) {
      const line = el.parentElement?.querySelector('.watch__orig')
      if (line) line.hidden = false
    }
    // a summary is long enough to deserve its label on the page; a card title carries it in the tooltip
    if (!isTitle && !el.parentElement?.querySelector('[data-tr-badge]')) {
      const badge = document.createElement('span')
      badge.className = 'ai-badge'
      badge.dataset.trBadge = '1'
      badge.textContent = label
      el.after(badge)
    }
  }

  function settle(id, item) {
    known.set(id, item)
    const els = waiting.get(id)
    waiting.delete(id)
    if (item && els) for (const el of els) apply(el, item)
  }

  async function send(ids) {
    running++
    try {
      const r = await fetch('/api/i18n/titles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang: LANG, ids }) })
      if (!r.ok) throw new Error(String(r.status))
      const data = await r.json()
      const items = new Map((Array.isArray(data.items) ? data.items : []).map((x) => [x.id, x]))
      for (const id of ids) {
        const item = items.get(id) ?? null
        settle(id, item)
        // only finished answers go in the cache: a video skipped because of a limit should be asked about again next page
        if (item && item.source === 'ai') toCache(id, item)
      }
    } catch {
      for (const id of ids) settle(id, null)
    } finally {
      running--
      pump()
    }
  }

  function pump() {
    while (wanted.size && running < MAX_PARALLEL) {
      const ids = [...wanted].slice(0, MAX_IDS)
      for (const id of ids) wanted.delete(id)
      send(ids)
    }
  }

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(pump, WAIT_MS)
  }

  function need(el) {
    if (el.dataset.trDone) return
    const id = el.getAttribute('data-tr-title') || el.getAttribute('data-tr-summary')
    if (!id) return
    const have = known.has(id) ? known.get(id) : fromCache(id)
    if (have) {
      known.set(id, have)
      apply(el, have)
      return
    }
    if (known.has(id)) return // asked already, nothing usable
    let els = waiting.get(id)
    if (!els) waiting.set(id, (els = new Set()))
    els.add(el)
    if (asked.has(id)) return
    asked.add(id)
    wanted.add(id)
    schedule()
  }

  const io =
    'IntersectionObserver' in window
      ? new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting) continue
              io.unobserve(e.target)
              need(e.target)
            }
          },
          { rootMargin: '400px 0px' },
        )
      : null

  const watch = (el) => (io ? io.observe(el) : need(el))
  const scan = (root) => {
    if (root.matches?.(MARK)) watch(root)
    for (const el of root.querySelectorAll?.(MARK) ?? []) watch(el)
  }

  scan(document)
  // cards added later: infinite scroll, the chat, the related list
  new MutationObserver((records) => {
    for (const rec of records) for (const n of rec.addedNodes) if (n.nodeType === 1) scan(n)
  }).observe(document.body, { childList: true, subtree: true })
}

if (LANGS.has(LANG) && !window.__dtTitles) {
  window.__dtTitles = true
  if (document.body) boot()
  else addEventListener('DOMContentLoaded', boot, { once: true })
}
