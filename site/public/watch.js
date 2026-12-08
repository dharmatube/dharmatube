// Watch page: YouTube IFrame Player API + subtitle band (fused to the player's bottom edge, never over it: YouTube's
// Required Minimum Functionality forbids anything in front of an embedded player) + cinema mode + transcript.
import { state } from './state.js'
import { t } from './i18n.js'
import { isAiTranscript, isAiTranslation, trackSource } from './sub-source.js'
import { toast } from './feedback.js'

const data = JSON.parse(document.getElementById('watch-data')?.textContent || '{}')
const $ = (id) => document.getElementById(id)
const strip = $('sub-strip')
const origEl = $('sub-orig')
const trEl = $('sub-tr')
const list = $('transcript-list')
const follow = $('follow-toggle')

document.body.dataset.videoId = data.id
// Made for kids (YouTube API Services policies III.E.4.j): record nothing about the viewer on this page.
// No history entry, no For You signal, no watch time. Later stays: only an explicit tap saves it.
const collect = !data.kids
// History: at once, unless the stream has not started (nothing to watch yet): then when it first plays
const recordView = () => collect && state.recordView(data.id, { channel: data.channel_id, entities: data.entities })
let viewRecorded = !data.upcoming
if (viewRecorded) recordView()

let player = null
let ready = false
let timer = null
let lines = [] // [{s, d, t}] original
let trLines = null // translation lines (timed), or null
// a translation made from these very lines (tr/, or /api/translate's own) has one line per line, at the same start: it is
// read by start time, so a line it does not have yet (a transcript that grew) shows nothing instead of the line before it.
// A track of its own (subs/ in the viewer's language) has its own times: read by time.
let trByStart = null
let trMode = 'pending' // 'orig' (UI language = subtitle language) | 'tr' | 'off' (original only) | 'pending'
let trLang = data.lang
let trSource = 'ai'
let trFromEvent = false // ai.js sent a translation: it wins over the one loadSubs() found
let current = -1
let lastTick = 0
let pendingSec = 0

// ---------------------------------------------------------------- subtitles
/** Language identity for "is this the viewer's language?". Simplified and Traditional Chinese are different readers,
 *  so zh-Hant, zh-TW, zh-HK and zh-MO are one language and every other zh tag is another. Elsewhere the primary subtag decides. */
const langKey = (l) => {
  const t = (l || '').toLowerCase()
  if (t === 'zh' || t.startsWith('zh-')) return /(^|-)(hant|tw|hk|mo)($|-)/.test(t) ? 'zh-hant' : 'zh'
  return t.split('-')[0]
}
const sameLang = (a, b) => langKey(a) === langKey(b)
// The AI labels: sub-source.js says who wrote a file (the original transcript, a translation).
const hint = $('cap-hint')
const aiTag = $('sub-tr-tag')
const aiNote = $('transcript-ai-note')
const asrTag = $('sub-orig-tag')
const asrNote = $('transcript-asr-note')
function setOrigSource(doc) {
  const ai = isAiTranscript(doc)
  if (asrTag) asrTag.hidden = !ai
  if (asrNote) asrNote.hidden = !ai
}
function setTrSource(source) {
  const ai = trMode === 'tr' && isAiTranslation(source)
  if (aiTag) aiTag.hidden = !ai
  if (aiNote) aiNote.hidden = !ai
  syncRows()
}

// ---------------------------------------------------------------- the band: rows, "translation only", fitting
const textBox = strip.querySelector('.sub-strip__text')
const onlyBtn = $('cap-only')
const ONLY_KEY = 'dt.capOnly'
let only = false
try {
  only = localStorage.getItem(ONLY_KEY) === '1'
} catch {
  /* private mode: the choice lasts this page */
}
/** Two rows (a translation under way or shown) or one (the talk is in the reader's language, or "original only"):
 *  "translation only" is offered only when there is a translation row to keep. */
function syncRows() {
  const two = trMode === 'tr' || trMode === 'pending'
  strip.dataset.rows = two ? 'two' : 'one'
  strip.dataset.only = only ? '1' : '0'
  if (onlyBtn) {
    onlyBtn.hidden = trMode !== 'tr'
    onlyBtn.setAttribute('aria-pressed', String(only))
  }
  fit()
}
onlyBtn?.addEventListener('click', () => {
  only = !only
  try {
    localStorage.setItem(ONLY_KEY, only ? '1' : '0')
  } catch {
    /* not kept */
  }
  syncRows()
})

/** The band has a fixed height (a line change never moves the page). A long line first gets somewhat smaller type; if it
 *  still does not fit, the spoken line under a translation gives up its second line ("tight" 1), then the type goes down
 *  to 70 %, and last the large row's line clamp cuts it ("tight" 2). The transcript beside or below has every word. */
function fit() {
  if (!textBox) return
  strip.style.setProperty('--cap-scale', '1')
  delete strip.dataset.tight
  if (strip.dataset.state !== 'live') return
  const main = textBox.querySelector(strip.dataset.rows === 'one' ? '.sub-strip__orig-row' : '.sub-strip__tr-row')
  const over = () => textBox.scrollHeight > textBox.clientHeight + 1 || (main && main.offsetParent !== null && main.scrollHeight > main.clientHeight + 1)
  for (const [tight, min] of [[0, 0.82], [1, 0.7], [2, 0.7]]) {
    if (tight) strip.dataset.tight = String(tight)
    let k = 1
    strip.style.setProperty('--cap-scale', '1')
    while (k > min && over()) {
      k = Math.round((k - 0.06) * 100) / 100
      strip.style.setProperty('--cap-scale', String(k))
    }
    if (!over()) return
  }
}
if (textBox && 'ResizeObserver' in window) {
  let w = 0
  new ResizeObserver((es) => {
    const nw = Math.round(es[0].contentRect.width)
    if (nw !== w) {
      w = nw
      fit()
    }
  }).observe(textBox)
}
function noTranscript() {
  strip.dataset.state = 'none'
  if (hint) hint.hidden = true
  $('transcript').hidden = true
  $('watch-root')?.setAttribute('data-transcript', 'no')
}
/** A transcript the page did not know of when it was rendered (it is edge-cached for hours): show its parts. */
function hasTranscriptNow() {
  strip.dataset.state = 'idle'
  if (hint) hint.hidden = false
  $('transcript').hidden = false
  $('watch-root')?.setAttribute('data-transcript', 'yes')
  origEl.lang = data.orig
}

async function getJSON(url) {
  const r = await fetch(url)
  if (!r.ok || r.status === 204) return null
  return r.json()
}

/** Second-row lines: `aligned` = made from these lines (one per line, same start), else a track with its own times. */
function setTrLines(arr, aligned) {
  trLines = arr.filter((l) => l && typeof l.s === 'number').sort((a, b) => a.s - b.s)
  trByStart = aligned ? new Map(trLines.map((l) => [l.s, l.t])) : null
}

async function loadSubs() {
  if (!data.orig) {
    // the page may be older than its transcript: one small call (KV, no database) says whether one was registered since
    const st = await getJSON(`/api/sub-state/${data.id}`).catch(() => null)
    if (!st?.orig) return noTranscript()
    data.orig = st.orig
    data.sub_langs = Array.isArray(st.sub_langs) ? st.sub_langs : []
    hasTranscriptNow()
  }
  const doc = await getJSON(`/api/subs/${data.id}/${encodeURIComponent(data.orig)}`).catch(() => null)
  lines = Array.isArray(doc?.lines) ? doc.lines.filter((l) => l && typeof l.s === 'number') : []
  if (!lines.length) return noTranscript()
  setOrigSource(doc)
  // ai.js offers the translation of this transcript (and knows how far a stored one reaches)
  const info = { video_id: data.id, orig: data.orig, sub_langs: data.sub_langs || [], n: lines.length, last_s: lines[lines.length - 1].s }
  window.dtSubs = info
  document.dispatchEvent(new CustomEvent('dt:subs', { detail: info }))
  if (trFromEvent) {
    // keep what ai.js chose
  } else if (sameLang(data.lang, data.orig)) {
    trMode = 'orig'
  } else {
    // A track of the viewer's own language on the video comes first: it is human or official, not ours.
    const same = (data.sub_langs || []).find((l) => sameLang(l, data.lang))
    let tr = same ? await getJSON(`/api/subs/${data.id}/${encodeURIComponent(same)}`).catch(() => null) : null
    let source = tr ? trackSource(tr) : 'ai'
    const aligned = !tr
    if (!tr) {
      tr = await getJSON(`/api/tr/${data.id}/${encodeURIComponent(data.lang)}`).catch(() => null)
      source = tr?.source === 'fixture' ? 'fixture' : 'ai' // the same rule as the server: everything in tr/ was written by a model
    }
    if (!trFromEvent && Array.isArray(tr?.lines) && tr.lines.length) {
      setTrLines(tr.lines, aligned)
      trMode = 'tr'
      trSource = source
    }
  }
  strip.dataset.state = 'ready'
  setTrSource(trSource)
  renderTranscript()
  captionsOff() // our band has lines now: YouTube's own captions go off if they were on
}

/** Index of the last line that started at or before ms (-1 before the first line). */
function findIdx(arr, ms) {
  let lo = 0
  let hi = arr.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid].s <= ms) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

const trFor = (line) => {
  if (trMode === 'orig' || trMode === 'off') return '' // original only: no second row
  if (trMode === 'tr') {
    if (trByStart) return trByStart.get(line.s) ?? ''
    const j = findIdx(trLines, line.s + 1)
    return j >= 0 ? trLines[j].t : ''
  }
  return null
}

const fmt = (ms) => {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(s % 60).padStart(2, '0')}`
}

function renderTranscript() {
  const frag = document.createDocumentFragment()
  lines.forEach((line, i) => {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'transcript__line'
    btn.dataset.i = String(i)
    const ts = document.createElement('span')
    ts.className = 'transcript__time'
    ts.textContent = fmt(line.s)
    const text = document.createElement('span')
    text.className = 'transcript__text'
    const o = document.createElement('span')
    o.className = 'transcript__orig'
    o.lang = data.orig
    o.textContent = line.t
    text.append(o)
    const tr = trMode === 'tr' ? trFor(line) : null
    if (tr) {
      const s = document.createElement('span')
      s.className = 'transcript__tr'
      s.lang = trLang
      s.textContent = tr
      text.append(s)
    }
    btn.append(ts, text)
    li.append(btn)
    frag.append(li)
  })
  list.replaceChildren(frag) // the skeleton rows the page came with go
  list.removeAttribute('aria-busy')
}

function setCurrent(i) {
  if (i === current) return
  const prev = list.querySelector('.is-current')
  prev?.classList.remove('is-current')
  current = i
  if (i < 0) return
  const line = lines[i]
  strip.dataset.state = 'live'
  origEl.textContent = line.t
  const tr = trFor(line)
  trEl.lang = trLang
  trEl.textContent = tr ?? t('video.tr_pending')
  trEl.classList.toggle('is-placeholder', tr == null)
  fit()
  // the new line eases in (none under reduced motion: app.css)
  textBox?.classList.remove('cap-in')
  void textBox?.offsetWidth
  textBox?.classList.add('cap-in')
  const btn = list.querySelector(`[data-i="${i}"]`)
  if (!btn) return
  btn.classList.add('is-current')
  if (follow?.checked) {
    const top = btn.offsetTop - list.offsetTop - list.clientHeight / 3
    list.scrollTo({ top, behavior: 'smooth' })
  }
}

// ai.js: a translation arrived (or the viewer picked "original only"): swap the second row everywhere.
// detail = {video_id, lang, lines: [{s, d, t}] | null, source, partial}
document.addEventListener('dt:translation', (e) => {
  const d = e.detail || {}
  if (d.video_id && d.video_id !== data.id) return
  trFromEvent = true
  if (d.source === 'original') {
    // the chosen language is the one being spoken: one row, no label
    trLines = null
    trMode = 'orig'
  } else if (Array.isArray(d.lines) && d.lines.length) {
    // "subtitles": a track of that language with its own times; anything else came from tr/ or the model, line for line
    setTrLines(d.lines, d.source !== 'subtitles')
    trMode = 'tr'
    trLang = d.lang || data.lang
    trSource = d.source
  } else {
    trLines = null
    trMode = 'off'
  }
  setTrSource(trSource)
  if (!lines.length) return // subtitles not loaded yet: loadSubs() renders with this mode
  renderTranscript()
  const i = current
  current = -2
  if (i >= 0) setCurrent(i)
  else if (!(trMode === 'tr')) trEl.textContent = ''
})

list?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-i]')
  if (!btn) return
  const i = Number(btn.dataset.i)
  setCurrent(i)
  if (ready) {
    player.seekTo(lines[i].s / 1000, true)
    player.playVideo()
  }
})
// manual scrolling of the transcript turns "follow" off; ticking it again jumps back
for (const ev of ['wheel', 'touchmove']) list?.addEventListener(ev, () => follow && (follow.checked = false), { passive: true })
follow?.addEventListener('change', () => {
  if (follow.checked && current >= 0) {
    const i = current
    current = -2
    setCurrent(i)
  }
})

// ---------------------------------------------------------------- anonymous usage statistics (beacon.js)
// Only when the page says YouTube marks this video "not made for kids" (data.track; Developer Policies III.E.4), the
// statistics are on (window.dtStats: BEHAVIOR_LOG, and the browser sends neither GPC nor Do Not Track) and it is not a
// live stream. Measured by this page: seconds while the player reports PLAYING (our clock), whether it reported ENDED,
// and 30-second segments of playback position that were played, played again after a backward seek, or jumped over by a
// forward seek. Each segment counts once per page view. Nothing here names the viewer.
const stats = window.dtStats
const SEG = 30
const bh = {
  on: !!stats?.enabled && data.track === true && !data.live,
  sec: 0, // seconds not sent yet
  played: false,
  sentPlay: false,
  ended: false,
  sentEnd: false,
  watched: new Set(),
  rewatched: new Set(),
  skipped: new Set(),
  out: { w: new Set(), r: new Set(), s: new Set() }, // not sent yet
  pos: null, // last position (s)
  at: 0, // performance.now() of that position
  cur: -1, // segment of the last sample
}
function bhSample(now) {
  if (!bh.on || !ready) return
  const pos = player.getCurrentTime()
  if (typeof pos !== 'number' || !Number.isFinite(pos)) return
  let back = false
  if (bh.pos != null) {
    const rate = Number(player.getPlaybackRate?.()) || 1
    const expected = ((now - bh.at) / 1000) * rate
    const delta = pos - bh.pos
    if (delta > expected + 2) {
      // forward seek: whole segments between the old and the new position were skipped
      for (let i = Math.floor(bh.pos / SEG) + 1; i < Math.floor(pos / SEG); i++) {
        if (!bh.watched.has(i) && !bh.skipped.has(i)) {
          bh.skipped.add(i)
          bh.out.s.add(i)
        }
      }
    } else if (delta < -1.5) back = true
  }
  // Entering a segment (or jumping back inside one): new -> watched; seen before -> rewatched.
  // Plain playback only ever enters new segments, so "seen before" means the viewer went back to it.
  const b = Math.floor(pos / SEG)
  if (b !== bh.cur || back) {
    if (!bh.watched.has(b)) {
      bh.watched.add(b)
      bh.out.w.add(b)
    } else if (!bh.rewatched.has(b)) {
      bh.rewatched.add(b)
      bh.out.r.add(b)
    }
  }
  bh.cur = b
  bh.pos = pos
  bh.at = now
}
if (bh.on) {
  stats.onFlush(() => {
    const s = Math.floor(bh.sec)
    const ev = {
      t: 'w',
      v: data.id,
      play: bh.played && !bh.sentPlay ? 1 : 0,
      s,
      end: bh.ended && !bh.sentEnd ? 1 : 0,
      sw: [...bh.out.w],
      sr: [...bh.out.r],
      ss: [...bh.out.s],
    }
    if (!ev.play && !ev.s && !ev.end && !ev.sw.length && !ev.sr.length && !ev.ss.length) return []
    bh.sec -= s
    bh.sentPlay ||= !!ev.play
    bh.sentEnd ||= !!ev.end
    bh.out = { w: new Set(), r: new Set(), s: new Set() }
    return [ev]
  })
}

// ---------------------------------------------------------------- player
// Where playback is goes into the history with the seconds watched (state.js addWatchTime: pos, dur), for "Continue
// watching" on the home page and for picking up here next time. Not on a video made for kids (collect).
const posNow = () => {
  try {
    return { pos: player.getCurrentTime(), dur: player.getDuration() }
  } catch {
    return { pos: NaN, dur: NaN }
  }
}
function flushWatch() {
  if (!collect) return
  const { pos, dur } = ready ? posNow() : { pos: NaN, dur: NaN }
  if (collect && (pendingSec >= 1 || (ready && pos > 0))) state.addWatchTime(data.id, pendingSec >= 1 ? pendingSec : 0, pos, dur)
  pendingSec = 0
}
// Picking up where this video stopped last time (state.js resumeOf: past the first 30 s, not near the end), once, when it
// first plays from the start; a toast says so and offers to start over. A link to a moment (#t= or ?t=) wins.
const resume = collect && typeof state.resumeOf === 'function' && !/[?&#]t=/.test(location.search + location.hash) ? state.resumeOf(data.id) : null
let resumed = false
function maybeResume() {
  if (resumed || !resume) return
  resumed = true
  if (posNow().pos > 5) return
  player.seekTo(resume.pos, true)
  const clock = (sec) => {
    const s = Math.round(sec)
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    return `${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(s % 60).padStart(2, '0')}`
  }
  toast(t('continue.resumed', { time: clock(resume.pos) }), { id: 'resume', type: 'info', action: { label: t('continue.restart'), onClick: () => player.seekTo(0, true) } })
}
function tick() {
  if (!ready) return
  const now = performance.now()
  const dt = (now - lastTick) / 1000
  pendingSec += dt
  lastTick = now
  if (bh.on) {
    bh.sec += dt
    if (bh.sec >= 1) bh.played = true
    bhSample(now)
  }
  if (pendingSec >= 10) flushWatch()
  if (lines.length) setCurrent(findIdx(lines, player.getCurrentTime() * 1000))
}
function start() {
  if (timer) return
  lastTick = performance.now()
  bh.at = lastTick // a seek while paused still shows up as a jump on the first tick
  timer = setInterval(tick, 250)
}
function stop() {
  clearInterval(timer)
  timer = null
  flushWatch()
}
addEventListener('pagehide', flushWatch)

// YouTube's own captions draw over the video. This page never turns them on (no cc_load_policy, no track chosen): they
// show only when the viewer asks for them in the player, and YouTube then prefers the viewer's language (cc_lang_pref).
// While our band shows lines below the player they are off, whenever they come on: two sets of subtitles at once is what
// the band is there to avoid (below the player, never over it). Checked when the band fills, when the player's caption
// module loads (onApiChange) and on play.
const bandShows = () => lines.length > 0 && strip.dataset.state !== 'none'
function captionsOff() {
  if (!ready || !bandShows()) return
  try {
    if (player.getOptions?.().includes('captions')) player.unloadModule('captions')
  } catch {
    /* a player without the module API: nothing to turn off */
  }
}

function initPlayer() {
  player = new YT.Player('yt-player', {
    events: {
      onReady: () => {
        ready = true
        captionsOff()
      },
      onApiChange: captionsOff,
      onStateChange: (e) => {
        if (e.data === YT.PlayerState.PLAYING && !viewRecorded) {
          viewRecorded = true
          recordView()
        }
        if (e.data === YT.PlayerState.PLAYING) {
          captionsOff()
          maybeResume()
          start()
        } else stop()
        if (e.data === YT.PlayerState.ENDED) bh.ended = true
        // watched to the end: nothing to go back to (pos = the length)
        if (e.data === YT.PlayerState.ENDED && collect) {
          const { dur } = posNow()
          if (collect && dur > 0) state.addWatchTime(data.id, 0, dur, dur)
        }
      },
    },
  })
}
/** For ai.js citations: jump to a moment and play. */
window.ftSeek = (ms) => {
  if (ready) {
    player.seekTo(ms / 1000, true)
    player.playVideo()
  }
}

if (window.YT?.Player) initPlayer()
else {
  const prev = window.onYouTubeIframeAPIReady
  window.onYouTubeIframeAPIReady = () => {
    prev?.()
    initPlayer()
  }
  const s = document.createElement('script')
  s.src = 'https://www.youtube.com/iframe_api'
  s.async = true
  document.head.append(s)
}

// ---------------------------------------------------------------- cinema mode
// Our own full screen: the stage (player + band) goes full screen together, so the subtitles stay under the picture.
// Where an element cannot go full screen (the iPhone), the same layout is fixed over the whole viewport. YouTube's own
// full-screen button still works; its full screen shows only the player, so after it the viewer is told once about ours.
const stage = $('watch-stage')
const cineBtn = $('cinema-btn')
const frame = $('yt-player')
const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || null
const fsOk = () => !!(stage && (document.fullscreenEnabled || document.webkitFullscreenEnabled) && (stage.requestFullscreen || stage.webkitRequestFullscreen))
let cinema = false
let cinemaFs = false // cinema mode is in the browser's full screen (not the fixed layout)
let ytFs = false
function setCinema(on) {
  if (on === cinema || !stage) return
  cinema = on
  stage.classList.toggle('is-cinema', on)
  document.documentElement.classList.toggle('cinema-open', on)
  if (cineBtn) {
    const label = on ? cineBtn.dataset.labelOn : cineBtn.dataset.labelOff
    cineBtn.setAttribute('aria-pressed', String(on))
    cineBtn.title = label
    const l = cineBtn.querySelector('.cap-btn__label')
    if (l) l.textContent = label
  }
  fit()
}
async function enterCinema() {
  setCinema(true)
  if (fsOk()) {
    try {
      await (stage.requestFullscreen ? stage.requestFullscreen({ navigationUI: 'hide' }) : stage.webkitRequestFullscreen())
      cinemaFs = true
      // a phone in full screen: sideways suits a 16:9 picture with its band (Android; refused elsewhere, that is fine)
      screen.orientation?.lock?.('landscape').catch(() => {})
    } catch {
      /* refused: the fixed layout stays */
    }
  }
  cineBtn?.focus({ preventScroll: true })
}
function exitCinema() {
  if (cinemaFs && fsEl() === stage) {
    cinemaFs = false
    try {
      screen.orientation?.unlock?.()
    } catch {
      /* nothing locked */
    }
    ;(document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen?.())?.catch?.(() => {})
  }
  setCinema(false)
}
cineBtn?.addEventListener('click', () => (cinema ? exitCinema() : enterCinema()))
function onFsChange() {
  const el = fsEl()
  if (el === stage) return
  if (cinemaFs && !el) {
    // the browser left full screen (Esc, the system's gesture): cinema mode ends with it
    cinemaFs = false
    setCinema(false)
  }
  if (frame && el === frame) ytFs = true
  else if (ytFs && !el) {
    ytFs = false
    if (bandShows() && !sessionStorage.getItem('dt.cinemaHint')) {
      sessionStorage.setItem('dt.cinemaHint', '1')
      toast(t('video.cinema_hint'), { id: 'cinema-hint', type: 'info', timeout: 8000, action: { label: t('video.cinema'), onClick: enterCinema } })
    }
  }
}
document.addEventListener('fullscreenchange', onFsChange)
document.addEventListener('webkitfullscreenchange', onFsChange)
// Esc leaves the fixed layout (in the browser's full screen, the browser takes Esc itself: onFsChange)
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && cinema && !fsEl()) {
    e.preventDefault()
    exitCinema()
  }
})

// Space = play / pause (unless a control or text field has focus)
document.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.target.closest?.('input, textarea, select, button, a, [contenteditable]')) return
  if (!ready) return
  e.preventDefault()
  if (player.getPlayerState() === YT.PlayerState.PLAYING) player.pauseVideo()
  else player.playVideo()
})

loadSubs()
