// When the free AI answers run out: a tier, not a wall. Shared by ai.js (/ask, the search page's answer, "Ask about
// this video") and app.js (the header's Ask button). No side effects on import.
//   memory   localStorage dt:ai-limit:v1 = {<bucket>: {scope: "ip"|"site", limit, resets_at, until}}: a 429 {error:
//            "limit"} from the server, or an answer whose usage says 0 left, is kept until it no longer holds, so the next
//            question shows the card at once instead of asking the server again. Buckets are the server's endpoints
//            (ai/guard.ts): "agent" (/api/agent), "ask_video", "translate", "summary"; "site" = the day's token budget for
//            everyone, which stops every bucket. Per person ("ip") for IP_RECHECK_MS at a time, site-wide for
//            SITE_RECHECK_MS at a time, never past resets_at (midnight ET): a limit may be raised during the day. A tab
//            without storage keeps it in memory.
//   card     limitCard(): one line (used up, more at {time} ({rel}) in the viewer's own time zone), then the closest
//            videos in the library for the refused question (value first) with "See all results" (/search, no limit).
//   counts   Nothing here prints a number of answers: the notice near the end of the day is "almost used up", not "N
//            left".
//   videos   searchVideos(q): the first cards of GET /search?q= (the page "See all results" opens: edge-cached HTML,
//            its data in KV for 10 minutes; no model call, nothing new for D1 to run).
//   strings  LIMIT_S, the 8 UI languages (English is the source). All text goes in via textContent.

export const LIMIT_KEY = 'dt:ai-limit:v1'
export const SITE_RECHECK_MS = 15 * 60 * 1000
/** A per-person limit is remembered this long at a time, then the server is asked again: the limit may have been raised,
 *  the visitor may be on another network, and an answer someone already got is free. */
export const IP_RECHECK_MS = 30 * 60 * 1000
export const LIMIT_EVENT = 'dt:ai-limit'
const BUCKETS = new Set(['agent', 'ask_video', 'translate', 'summary', 'site'])

export const LIMIT_S = {
  en: {
    used_ip: 'You have used today’s free answers. More at {time} ({rel}).',
    used_site: 'Today’s AI answers are used up for everyone. More at {time} ({rel}).',
    lib: 'From the library',
    see_all: 'See all results',
    state_ip: 'You have used today’s free answers. More at {time}. Search still works.',
    state_site: 'Today’s AI answers are used up for everyone. More at {time}. Search still works.',
    ph_ip: 'More free answers at {time}',
    ph_site: 'More AI answers at {time}',
    last: 'That was your last AI answer today. More at {time}.',
    nearly: 'Today’s AI answers are almost used up · more at {time}',
  },
  zh: {
    used_ip: '今天的免费回答已用完，{time}（{rel}）恢复。',
    used_site: '今天全站的 AI 回答已用完，{time}（{rel}）恢复。',
    lib: '库里的视频',
    see_all: '查看全部结果',
    state_ip: '今天的免费回答已用完，{time} 恢复。搜索照常可用。',
    state_site: '今天全站的 AI 回答已用完，{time} 恢复。搜索照常可用。',
    ph_ip: '{time} 恢复免费回答',
    ph_site: '{time} 恢复 AI 回答',
    last: '这是你今天最后一次 AI 回答，{time} 恢复。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢复',
  },
  'zh-Hant': {
    used_ip: '今天的免費回答已用完，{time}（{rel}）恢復。',
    used_site: '今天全站的 AI 回答已用完，{time}（{rel}）恢復。',
    lib: '庫裡的影片',
    see_all: '查看全部結果',
    state_ip: '今天的免費回答已用完，{time} 恢復。搜尋照常可用。',
    state_site: '今天全站的 AI 回答已用完，{time} 恢復。搜尋照常可用。',
    ph_ip: '{time} 恢復免費回答',
    ph_site: '{time} 恢復 AI 回答',
    last: '這是你今天最後一次 AI 回答，{time} 恢復。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢復',
  },
  ja: {
    used_ip: '本日の無料の回答を使い切りました。{time}（{rel}）に戻ります。',
    used_site: '本日の AI 回答は全体で上限に達しました。{time}（{rel}）に戻ります。',
    lib: 'ライブラリから',
    see_all: 'すべての結果を見る',
    state_ip: '本日の無料の回答を使い切りました。{time} に戻ります。検索はそのまま使えます。',
    state_site: '本日の AI 回答は全体で上限に達しました。{time} に戻ります。検索はそのまま使えます。',
    ph_ip: '{time} に無料の回答が戻ります',
    ph_site: '{time} に AI 回答が戻ります',
    last: '本日最後の AI 回答でした。{time} に戻ります。',
    nearly: '本日の AI 回答はもうすぐ上限です · {time} に戻ります',
  },
  ko: {
    used_ip: '오늘 무료 답변을 모두 사용했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    used_site: '오늘 AI 답변이 전체 한도에 도달했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    lib: '라이브러리에서',
    see_all: '전체 결과 보기',
    state_ip: '오늘 무료 답변을 모두 사용했습니다. {time}에 다시 쓸 수 있습니다. 검색은 계속 됩니다.',
    state_site: '오늘 AI 답변이 전체 한도에 도달했습니다. {time}에 다시 쓸 수 있습니다. 검색은 계속 됩니다.',
    ph_ip: '{time}에 무료 답변이 다시 열립니다',
    ph_site: '{time}에 AI 답변이 다시 열립니다',
    last: '오늘의 마지막 AI 답변이었습니다. {time}에 다시 쓸 수 있습니다.',
    nearly: '오늘 AI 답변이 거의 다 찼습니다 · {time}에 다시 열립니다',
  },
  vi: {
    used_ip: 'Bạn đã dùng hết lượt trả lời miễn phí hôm nay. Có lại lúc {time} ({rel}).',
    used_site: 'Lượt trả lời AI hôm nay đã hết cho mọi người. Có lại lúc {time} ({rel}).',
    lib: 'Trong thư viện',
    see_all: 'Xem tất cả kết quả',
    state_ip: 'Bạn đã dùng hết lượt trả lời miễn phí hôm nay. Có lại lúc {time}. Tìm kiếm vẫn dùng được.',
    state_site: 'Lượt trả lời AI hôm nay đã hết cho mọi người. Có lại lúc {time}. Tìm kiếm vẫn dùng được.',
    ph_ip: 'Có lại lượt miễn phí lúc {time}',
    ph_site: 'Có lại lượt AI lúc {time}',
    last: 'Đó là câu trả lời AI cuối cùng của bạn hôm nay. Có lại lúc {time}.',
    nearly: 'Lượt trả lời AI hôm nay sắp hết · có lại lúc {time}',
  },
  th: {
    used_ip: 'คุณใช้คำตอบฟรีของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} ({rel})',
    used_site: 'คำตอบ AI ของวันนี้หมดแล้วสำหรับทุกคน ใช้ได้อีกครั้งเวลา {time} ({rel})',
    lib: 'จากคลังวิดีโอ',
    see_all: 'ดูผลทั้งหมด',
    state_ip: 'คุณใช้คำตอบฟรีของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} การค้นหายังใช้ได้ตามปกติ',
    state_site: 'คำตอบ AI ของวันนี้หมดแล้วสำหรับทุกคน ใช้ได้อีกครั้งเวลา {time} การค้นหายังใช้ได้ตามปกติ',
    ph_ip: 'คำตอบฟรีกลับมาเวลา {time}',
    ph_site: 'คำตอบ AI กลับมาเวลา {time}',
    last: 'นี่คือคำตอบ AI ครั้งสุดท้ายของคุณวันนี้ ใช้ได้อีกครั้งเวลา {time}',
    nearly: 'คำตอบ AI ของวันนี้ใกล้หมดแล้ว · กลับมาเวลา {time}',
  },
  es: {
    used_ip: 'Has usado las respuestas gratuitas de hoy. Más a las {time} ({rel}).',
    used_site: 'Las respuestas de IA de hoy se han agotado para todos. Más a las {time} ({rel}).',
    lib: 'De la biblioteca',
    see_all: 'Ver todos los resultados',
    state_ip: 'Has usado las respuestas gratuitas de hoy. Más a las {time}. La búsqueda sigue funcionando.',
    state_site: 'Las respuestas de IA de hoy se han agotado para todos. Más a las {time}. La búsqueda sigue funcionando.',
    ph_ip: 'Más respuestas gratuitas a las {time}',
    ph_site: 'Más respuestas de IA a las {time}',
    last: 'Esa fue tu última respuesta de IA de hoy. Más a las {time}.',
    nearly: 'Las respuestas de IA de hoy casi se han agotado · más a las {time}',
  },
}

/** Keys from before 2026-11-20 that a script loaded earlier may still ask for. */
const OLD_KEYS = { one_left: 'nearly' }

/** A string of the table in the page's language (English when a key or language is missing). */
export function lt(lang, k, vars) {
  if (Object.hasOwn(OLD_KEYS, k)) k = OLD_KEYS[k]
  let s = (LIMIT_S[lang] || LIMIT_S.en)[k] ?? LIMIT_S.en[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}

/** The key of one of a limit's texts: which = "used" (the card's line), "state" (the header's Ask button) or "ph" (the
 *  ask box's placeholder); for everyone's limit or the person's own. */
export function limitKey(lim, which) {
  return !lim || lim.scope !== 'ip' ? `${which}_site` : `${which}_ip`
}

/** {time, rel, date} for a reset instant in the viewer's own time zone ("12:00 AM", "in 9 hours", "December 1"). */
export function resetWords(iso, lang, now = Date.now()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return { time: '', rel: '', date: '' }
  let time = ''
  try {
    time = at.toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
  } catch {
    time = at.toLocaleTimeString()
  }
  let date = ''
  try {
    date = at.toLocaleDateString(lang, { month: 'long', day: 'numeric' })
  } catch {
    date = at.toDateString()
  }
  const mins = Math.max(1, Math.round((at.getTime() - now) / 60000))
  let rel = ''
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
  } catch {
    rel = `${Math.round(mins / 60)} h`
  }
  return { time, rel, date }
}


// ---------------------------------------------------------------- memory

/**
 * What a reply says about the limit, as {key, entry} to remember, or null.
 *   429 {error: "limit", scope: "ip"|"global"|"budget", limit, resets_at} -> per person ("ip") for IP_RECHECK_MS at most;
 *   "global" (this endpoint, everyone) and "budget" (every endpoint, everyone, key "site") for SITE_RECHECK_MS at most.
 *   200 with usage {limit, remaining: 0, resets_at} -> that was the last one today: per person, as above.
 */
export function limitFromReply(status, data, bucket, now = Date.now()) {
  if (!BUCKETS.has(bucket) || !data || typeof data !== 'object') return null
  if (status === 429 && data.error === 'limit') {
    const resets = Date.parse(data.resets_at)
    const at = Number.isFinite(resets) && resets > now ? resets : now + SITE_RECHECK_MS
    const limit = typeof data.limit === 'number' ? data.limit : null
    const resets_at = new Date(at).toISOString()
    if (data.scope === 'ip') {
      const entry = { scope: 'ip', limit, resets_at, until: Math.min(at, now + IP_RECHECK_MS) }
      return { key: bucket, entry }
    }
    const entry = { scope: 'site', limit: null, resets_at, until: Math.min(at, now + SITE_RECHECK_MS) }
    return { key: data.scope === 'budget' ? 'site' : bucket, entry }
  }
  const u = data.usage
  if (status >= 200 && status < 300 && u && u.remaining === 0 && typeof u.limit === 'number' && u.limit > 0) {
    const at = Date.parse(u.resets_at)
    if (Number.isFinite(at) && at > now) {
      const entry = { scope: 'ip', limit: u.limit, resets_at: new Date(at).toISOString(), until: Math.min(at, now + IP_RECHECK_MS) }
      return { key: bucket, entry }
    }
  }
  return null
}

/** The limit that holds for this bucket now (its own, else the site-wide one), or null. */
export function activeLimit(store, bucket, now = Date.now()) {
  if (!store || typeof store !== 'object') return null
  for (const k of [bucket, 'site']) {
    const e = store[k]
    if (e && typeof e === 'object' && typeof e.until === 'number' && e.until > now && (e.scope === 'ip' || e.scope === 'site')) return e
  }
  return null
}

/** The store without entries that ended (and without anything malformed). */
export function pruneStore(store, now = Date.now()) {
  const out = {}
  if (!store || typeof store !== 'object') return out
  for (const [k, e] of Object.entries(store)) if (BUCKETS.has(k) && activeLimit({ [k]: e }, k, now)) out[k] = e
  return out
}

let memory = {} // a tab without localStorage (private mode, blocked): the same rules for this page view
const readStore = () => {
  try {
    const raw = localStorage.getItem(LIMIT_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return memory
  }
}
const writeStore = (store) => {
  memory = store
  try {
    if (Object.keys(store).length) localStorage.setItem(LIMIT_KEY, JSON.stringify(store))
    else localStorage.removeItem(LIMIT_KEY)
  } catch {
    /* storage blocked: memory only */
  }
}
const announce = () => {
  try {
    document.dispatchEvent(new CustomEvent(LIMIT_EVENT))
  } catch {
    /* no document (tests) */
  }
}

/** The limit that holds for this bucket now, or null. */
export function knownLimit(bucket) {
  return activeLimit(readStore(), bucket)
}

/**
 * Note what a reply says: a limit (429, or 0 left) is remembered; an answer that went through with some left clears
 * this bucket's entry (a limit that no longer holds: midnight passed, another network). Returns the entry kept, or null.
 */
export function noteReply(status, data, bucket) {
  const store = pruneStore(readStore())
  const hit = limitFromReply(status, data, bucket)
  if (hit) {
    store[hit.key] = hit.entry
    writeStore(store)
    announce()
    return hit.entry
  }
  const u = data && data.usage
  if (status >= 200 && status < 300 && u && typeof u.remaining === 'number' && u.remaining > 0 && (store[bucket] || store.site)) {
    delete store[bucket]
    delete store.site // an answer went through: the day's budget is not used up
    writeStore(store)
    announce()
  }
  return null
}

/** "left" (≤ 20% of the day's allowance left, at least the last one: the answer surfaces say "almost used up", key
 *  `nearly`, never how many) or "last" (0 left: "that was the last"). */
export function usageKind(usage) {
  if (!usage || typeof usage.remaining !== 'number' || typeof usage.limit !== 'number' || usage.limit <= 0) return ''
  if (usage.remaining <= 0) return 'last'
  return usage.remaining <= Math.max(1, Math.floor(usage.limit * 0.2)) ? 'left' : ''
}

// ---------------------------------------------------------------- the library's closest videos (GET /search)

/** The first long-video cards of a parsed /search page: [{video_id, title, channel, dur}]. */
export function searchPageCards(doc, n = 4) {
  const out = []
  for (const card of doc.querySelectorAll('.sr-videos article.card[data-video-id]')) {
    const id = card.getAttribute('data-video-id') || ''
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || out.some((v) => v.video_id === id)) continue
    out.push({
      video_id: id,
      title: (card.querySelector('.card__link')?.textContent || '').trim(),
      channel: (card.querySelector('.card__channel')?.textContent || '').trim(),
      dur: (card.querySelector('.card__dur')?.textContent || '').trim(),
    })
    if (out.length >= n) break
  }
  return out
}

/** The library's closest videos for a question: the top of the search page "See all results" opens. [] on failure. */
export async function searchVideos(q, n = 4, timeoutMs = 8000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(searchHref(q), { signal: ctrl.signal, headers: { accept: 'text/html' } })
    if (!r.ok) return []
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html')
    return searchPageCards(doc, n)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
export const searchHref = (q) => `/search?q=${encodeURIComponent(String(q || '').trim().slice(0, 200))}`

// ---------------------------------------------------------------- the card

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(paths, cls) {
  const s = document.createElementNS(SVG_NS, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('width', '20')
  s.setAttribute('height', '20')
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', '1.8')
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', cls)
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    s.append(p)
  }
  return s
}
const clockIcon = () => icon(['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z', 'M12 7.5V12l3 2'], 'ai-limit__icon')
const pauseIcon = () => icon(['M9.5 7v10', 'M14.5 7v10'], 'ai-limit__icon')
const searchIcon = () => icon(['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'm15.3 15.3 4.7 4.7'], 'ai-limit__go-i')
const chevIcon = () => icon(['m9.5 6 6 6-6 6'], 'ai-limit__chev')

function videoCard(v) {
  const li = el('li', 'ai-vcard')
  const a = el('a', 'ai-vcard__link')
  a.href = `/v/${v.video_id}`
  const media = el('span', 'ai-vcard__media')
  const img = el('img', 'ai-vcard__thumb')
  // the sharp WebP files in a srcset (lib/format.ts thumbSet; app.js swaps a missing one back to hqdefault.jpg)
  const sharp = (name) => `https://i.ytimg.com/vi_webp/${encodeURIComponent(v.video_id)}/${name}.webp`
  Object.assign(img, { src: sharp('hq720'), srcset: `${sharp('mqdefault')} 320w, ${sharp('hq720')} 1280w`, sizes: '(max-width: 767.98px) 70vw, 300px', alt: '', loading: 'lazy', decoding: 'async', width: 320, height: 180 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  if (v.dur) media.append(el('span', 'ai-vcard__dur', v.dur))
  const text = el('span', 'ai-vcard__text')
  const title = el('span', 'ai-vcard__title', v.title || v.video_id)
  title.dir = 'auto'
  const meta = el('span', 'ai-vcard__meta', v.channel || '')
  meta.dir = 'auto'
  text.append(title, meta)
  a.append(media, text)
  li.append(a)
  return li
}
function skelCard() {
  const li = el('li', 'ai-vcard ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return li
}


/**
 * The card for a refused question. o = {lang, scope: "ip"|"site", resets_at, q, search: show "See all results" and the
 * closest videos (false on the search page itself, where both are already there), extra: one more line (the watch page's
 * transcript note), videos: [{video_id, title, channel, dur}] already known (skips the fetch)}. A remembered limit
 * (limitFromReply's entry) can be spread into o.
 *
 * Value first: (1) when answers come back (a closed ring: today's are used); (2) the library's closest videos for the
 * question, with "See all results" beside them. Everyone's limit (the day's budget) has a grey ring with a pause sign:
 * it is not the person's own limit.
 */
export function limitCard(o) {
  const lang = o.lang || 'en'
  const site = o.scope !== 'ip'
  const q = String(o.q || '').trim()
  const card = el('section', 'ai-limit')
  card.dataset.scope = site ? 'site' : 'ip'
  const head = el('div', 'ai-limit__head')
  const badge = el('span', 'ai-limit__badge')
  badge.append(site ? pauseIcon() : clockIcon())
  head.append(badge, el('p', 'ai-limit__text', lt(lang, limitKey(o, 'used'), resetWords(o.resets_at, lang))))
  card.append(head)
  if (o.extra) card.append(el('p', 'ai-limit__extra', o.extra))
  if (o.search && q) {
    const lib = el('div', 'ai-limit__lib')
    const top = el('div', 'ai-limit__lib-head')
    const all = el('a', 'ai-limit__all')
    all.href = searchHref(q)
    all.append(searchIcon(), el('span', '', lt(lang, 'see_all')), chevIcon())
    top.append(el('h3', 'ai-limit__kicker', lt(lang, 'lib')), all)
    const rail = el('ol', 'ai-limit__rail')
    lib.append(top, rail)
    card.append(lib)
    const fill = (list) => {
      // nothing close in the library: "See all results" stays, on its own
      if (!list.length) return void (rail.remove(), top.firstChild?.remove(), lib.classList.add('is-empty'))
      rail.replaceChildren(...list.map(videoCard))
    }
    if (Array.isArray(o.videos)) fill(o.videos)
    else {
      for (let i = 0; i < 3; i++) rail.append(skelCard())
      lib.setAttribute('aria-busy', 'true')
      searchVideos(q).then((list) => {
        lib.removeAttribute('aria-busy')
        fill(list)
      })
    }
  }
  return card
}

/** The notice once 80% of today's answers are used ("almost used up · more at …") or after the last one ("That was
 *  your last AI answer today"), as a small line with a nearly closed ring; text = the line (ai.js usageText). */
export function nearlyNote(text, cls = '') {
  const p = el('p', `ai-note ai-nearly${cls ? ` ${cls}` : ''}`)
  const ring = el('span', 'ai-nearly__ring')
  ring.setAttribute('aria-hidden', 'true')
  p.append(ring, el('span', 'ai-nearly__text', text))
  return p
}


// ---------------------------------------------------------------- the header's Ask button (every page, from app.js)

/** Marks the header's search-or-ask field while the free answers are used up: a quieter Ask button that says why (it
 *  still opens /ask, where the card shows at once). Clears the mark once the limit ends. */
export function paintAskButtons(lang) {
  const lim = knownLimit('agent')
  for (const form of document.querySelectorAll('.search-form')) {
    const btn = form.querySelector('.search-form__ask')
    if (!btn) continue
    let desc = btn.querySelector('[data-ai-limit-desc]')
    if (!lim) {
      delete form.dataset.aiLimit
      desc?.remove()
      if (btn.dataset.titleWas != null) {
        btn.title = btn.dataset.titleWas
        delete btn.dataset.titleWas
      }
      continue
    }
    const text = lt(lang, limitKey(lim, 'state'), resetWords(lim.resets_at, lang))
    form.dataset.aiLimit = lim.scope
    if (btn.dataset.titleWas == null) btn.dataset.titleWas = btn.title || ''
    btn.title = text
    if (!desc) {
      desc = el('span', 'visually-hidden')
      desc.dataset.aiLimitDesc = ''
      btn.append(desc)
    }
    desc.textContent = ` ${text}`
  }
  return lim
}
