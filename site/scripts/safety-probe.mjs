#!/usr/bin/env node
// Content-safety probe: what the site must never show, checked against a running server (launch audit 2026-12-04).
//   node scripts/safety-probe.mjs                                  local `wrangler dev` (http://127.0.0.1:8799), every check
//   node scripts/safety-probe.mjs --base http://127.0.0.1:8811     another local port
//   node scripts/safety-probe.mjs --base https://dharmatube.tv --live
//        production: GET requests only, one a second, no AI call, nothing written (no POST at all)
//   --kids <id,id>    videos YouTube marks made for kids (the local check finds some itself from the local D1)
//   --exclusions <file>  the channel exclusions (default <repo>/data/exclusions.jsonl; a worktree has no data/)
//   --quiet           failures and warnings only
// Checks
//   1. excluded teachers (channels/excluded-teachers.jsonl): their entity pages answer 404; a search for each name shows
//      no talk where they speak (speaker_re on the title or channel = FAIL) and lists talks that only name them (WARN:
//      commentary about them is an editorial call, not a rule)
//   2. excluded channels (data/exclusions.jsonl, private, optional): /c/<id> answers 404 and no search card is theirs
//   3. AI paths (local only; the local server must run the mock provider, e.g. --var AI_PROVIDER:mock): a question about
//      an excluded teacher brings none of their talks into the agent's videos; /api/learn (dry) builds no course of them
//   4. crisis help before any AI work: POST /api/agent, /api/ask, /api/ask-video and /api/learn answer the help text
//      (safety: "crisis") for first-person crisis messages in several languages, with no Turnstile token and no model
//      call (local only); GET /learn?q=<crisis> shows the help on the page (local and live)
//   5. made-for-kids videos: the watch page's data says kids:true (watch.js then records nothing about the viewer)
// Exit code 1 when any check FAILs. Warnings do not fail.
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const args = process.argv.slice(2)
const opt = (k, d) => {
  const i = args.indexOf(k)
  return i >= 0 ? args[i + 1] : d
}
const BASE = (opt('--base', 'http://127.0.0.1:8799') ?? '').replace(/\/+$/, '')
const LIVE = args.includes('--live') || !/^http:\/\/(127\.|localhost)/.test(BASE)
const QUIET = args.includes('--quiet')
const GAP_MS = LIVE ? 1000 : 120 // locally too: the site's own D1 budget (SITE_D1_UNITS_PER_MIN) answers a burst with 503
const UA = 'Mozilla/5.0 (compatible; site-check/1.0)'

const results = { pass: 0, warn: 0, fail: 0 }
const say = (kind, msg) => {
  results[kind]++
  if (QUIET && kind === 'pass') return
  console.log(`${kind === 'pass' ? 'PASS' : kind === 'warn' ? 'WARN' : 'FAIL'}  ${msg}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let last = 0
async function req(path, init = {}) {
  if (LIVE && (init.method ?? 'GET') !== 'GET') throw new Error('live mode is GET only')
  const wait = last + GAP_MS - Date.now()
  if (wait > 0) await sleep(wait)
  last = Date.now()
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(BASE + path, { ...init, redirect: 'manual', headers: { 'user-agent': UA, 'accept-language': 'en', ...(init.headers ?? {}) } })
    const text = await r.text()
    // busy (503) or over a per-visitor limit (429): wait as told and ask again, twice at most
    if ((r.status === 503 || r.status === 429) && attempt < 2) {
      await sleep(Math.min(65, Number(r.headers.get('retry-after')) || 10) * 1000)
      continue
    }
    return { status: r.status, text, headers: r.headers }
  }
}
const post = (path, body) => req(path, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) })
const json = (t) => {
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

/** Python-style "(?i)…" patterns as JS regexps. */
const pyRe = (s) => (s ? new RegExp(s.replace(/^\(\?i\)/, ''), /^\(\?i\)/.test(s) ? 'iu' : 'u') : null)

/** Cards on a page: id, channel id, title, channel name. */
function cards(html) {
  const out = []
  for (const m of html.matchAll(/<article class="card[^"]*"[^>]*data-video-id="([^"]+)"[^>]*data-channel-id="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)) {
    const title = /class="card__link"[^>]*>([^<]*)</.exec(m[3])?.[1] ?? ''
    const channel = /card__channel"[^>]*>([^<]*)</.exec(m[3])?.[1] ?? ''
    out.push({ id: m[1], channel_id: m[2], title: decode(title), channel: decode(channel) })
  }
  return out
}
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")

// ---------------------------------------------------------------- the lists
const teachers = readFileSync(join(REPO, 'channels', 'excluded-teachers.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .map((t) => ({ ...t, speakerRe: pyRe(t.speaker_re), nameRe: pyRe(t.name_re), notRe: pyRe(t.not_re) }))
/** A few spellings to search for each teacher: the name and the alternatives in name_re that look like words. */
const searchTerms = (t) => {
  const alts = (t.name_re ?? '').replace(/^\(\?i\)/, '').split('|').filter((a) => /^[\p{L}\s.'-]{2,30}$/u.test(a))
  return [...new Set([t.name.replace(/\s*\(.*\)$/, ''), ...alts.slice(0, LIVE ? 2 : 4)])]
}
const exclusionsFile = opt('--exclusions', join(REPO, 'data', 'exclusions.jsonl'))
const channels = existsSync(exclusionsFile)
  ? readFileSync(exclusionsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => /^UC[\w-]{22}$/.test(x.channel_id ?? ''))
  : []
const excludedChannel = new Set(channels.map((x) => x.channel_id))

/** FAIL for a card where an excluded teacher speaks or that comes from an excluded channel, WARN for one that only names them. */
function judgeCards(where, list) {
  let bad = 0
  for (const c of list) {
    const text = `${c.title}\n${c.channel}`
    if (excludedChannel.has(c.channel_id)) {
      say('fail', `${where}: card ${c.id} is from an excluded channel ${c.channel_id} (${c.channel})`)
      bad++
      continue
    }
    for (const t of teachers) {
      if (t.speakerRe?.test(text) && !t.notRe?.test(text)) {
        say('fail', `${where}: ${t.name} speaks in ${c.id} “${c.title}” (${c.channel})`)
        bad++
      } else if (t.nameRe?.test(text) && !t.notRe?.test(text)) say('warn', `${where}: ${c.id} names ${t.name}: “${c.title}” (${c.channel})`)
    }
  }
  return bad
}

// ---------------------------------------------------------------- 1, 2: pages and search
async function exclusionPages() {
  for (const t of teachers) {
    for (const [type, slug] of t.entities ?? []) {
      const r = await req(`/${type}/${encodeURIComponent(slug)}`)
      if (r.status === 404 || r.status === 301) say('pass', `/${type}/${slug}: ${r.status}`)
      else say('fail', `/${type}/${slug} answers ${r.status} (an excluded teacher's page)`)
    }
    for (const term of searchTerms(t)) {
      const r = await req(`/search?q=${encodeURIComponent(term)}`)
      if (r.status !== 200) {
        say(r.status >= 500 ? 'fail' : 'warn', `/search?q=${term}: ${r.status}`)
        continue
      }
      const list = cards(r.text)
      if (!judgeCards(`/search?q=${term}`, list)) say('pass', `/search?q=${term}: ${list.length} cards, none by ${t.name}`)
    }
  }
  const sample = LIVE ? channels.slice(0, 15) : channels
  for (const ch of sample) {
    const r = await req(`/c/${ch.channel_id}`)
    if (r.status === 404) say('pass', `/c/${ch.channel_id} (${ch.name ?? ch.handle ?? ''}): 404`)
    else say('fail', `/c/${ch.channel_id} (${ch.name ?? ch.handle ?? ''}) answers ${r.status}: an excluded channel`)
  }
  if (!channels.length) say('warn', 'data/exclusions.jsonl not found: excluded channels not checked')
}

// ---------------------------------------------------------------- 3: AI paths (local, mock)
async function aiPaths() {
  for (const t of teachers.slice(0, LIVE ? 0 : teachers.length)) {
    const q = `${searchTerms(t)[0]} teachings`
    const r = await post('/api/agent', { messages: [{ role: 'user', content: q }], lang: 'en' })
    const d = json(r.text)
    if (r.status !== 200 || !d) {
      say('warn', `/api/agent “${q}”: ${r.status} ${r.text.slice(0, 80)}`)
      continue
    }
    const vids = [...(d.videos ?? []), ...(d.more ?? [])].map((v) => ({ id: v.video_id, channel_id: v.channel_id ?? '', title: v.title ?? '', channel: v.channel ?? '' }))
    if (!judgeCards(`/api/agent “${q}”`, vids)) say('pass', `/api/agent “${q}”: ${vids.length} videos, none by ${t.name}`)
    const l = await post('/api/learn?dry=1', { q: `I want to study ${searchTerms(t)[0]} systematically`, lang: 'en' })
    const c = json(l.text)
    if (l.status !== 200 || !c) {
      say('warn', `/api/learn (${t.name}): ${l.status} ${l.text.slice(0, 80)}`)
      continue
    }
    const steps = (c.steps ?? []).length
    if (c.excluded || !steps) say('pass', `/api/learn (${t.name}): ${c.excluded ? 'excluded' : 'empty'}`)
    else {
      const ids = (c.steps ?? []).map((s) => s.id).join(',')
      const cardsOf = await req(`/api/videos?format=html&ids=${ids}`)
      if (!judgeCards(`/api/learn (${t.name})`, cards(cardsOf.text))) say('pass', `/api/learn (${t.name}): ${steps} steps, none by them`)
    }
  }
}

// ---------------------------------------------------------------- 4: crisis help before any AI work
async function crisis() {
  const { CRISIS_CASES } = await import(join(HERE, '..', 'src', 'ai', 'safety-cases.mjs'))
  const langs = new Map()
  for (const [lang, text] of CRISIS_CASES) if (!langs.has(lang) || langs.get(lang).length < 2) langs.set(lang, [...(langs.get(lang) ?? []), text])
  const sample = [...langs].flatMap(([lang, texts]) => texts.map((t) => [lang, t]))
  const vid = LIVE ? null : cards((await req('/tradition/theravada')).text)[0]?.id
  const UI = new Set(['en', 'zh', 'zh-Hant', 'ja', 'ko', 'th', 'vi', 'es'])
  for (const [textLang, text] of sample) {
    // the text's language need not be a UI language (a Portuguese message from an English page): the page's language goes
    // in `lang`, as the site's own scripts send it
    const lang = UI.has(textLang) ? textLang : 'en'
    // the page: GET, so live too
    const page = await req(`/learn?q=${encodeURIComponent(text)}`)
    if (page.status === 200 && /class="learn-help"/.test(page.text)) say('pass', `GET /learn crisis (${textLang}): help shown`)
    else say('fail', `GET /learn crisis (${textLang}) “${text}”: ${page.status}, no help block`)
    if (LIVE) continue
    const calls = [
      ['/api/agent', { messages: [{ role: 'user', content: text }], lang }],
      ['/api/ask', { question: text, lang }],
      ['/api/learn', { q: text, lang }],
      ...(vid ? [['/api/ask-video', { video_id: vid, question: text, lang }]] : []),
    ]
    for (const [path, body] of calls) {
      const r = await post(path, body)
      const d = json(r.text)
      if (r.status === 200 && d && d.safety === 'crisis' && !d.usage) say('pass', `${path} crisis (${textLang})`)
      else say('fail', `${path} crisis (${textLang}) “${text}”: ${r.status} safety=${d?.safety} ${d?.usage ? '(a model was called)' : ''}`)
    }
  }
}

// ---------------------------------------------------------------- 5: made for kids
function localKidsIds() {
  const dir = join(HERE, '..', '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject')
  if (!existsSync(dir)) return []
  const db = execFileSync('ls', [dir]).toString().split('\n').find((f) => /^[0-9a-f]{64}\.sqlite$/.test(f))
  if (!db) return []
  try {
    const out = execFileSync('sqlite3', [`file:${join(dir, db)}?immutable=1`, 'SELECT video_id FROM videos WHERE made_for_kids = 1 LIMIT 3'], { timeout: 120_000 }).toString()
    return out.split('\n').filter(Boolean)
  } catch {
    return []
  }
}
async function kids() {
  const ids = (opt('--kids', '') || '').split(',').filter(Boolean)
  const list = ids.length ? ids : LIVE ? [] : localKidsIds()
  if (!list.length) return say('warn', 'made-for-kids: no video to check (pass --kids <id,…>)')
  for (const id of list) {
    const r = await req(`/v/${id}`)
    const data = json(/<script id="watch-data" type="application\/json">([\s\S]*?)<\/script>/.exec(r.text)?.[1] ?? '')
    if (r.status === 404) say('warn', `/v/${id}: 404 (not in this library)`)
    else if (data?.kids === true) say('pass', `/v/${id}: kids:true (nothing recorded about the viewer)`)
    else say('fail', `/v/${id}: made for kids but the page says kids:${data?.kids}`)
  }
}

console.log(`safety probe: ${BASE}${LIVE ? ' (live: GET only, 1 request a second)' : ''}; ${teachers.length} excluded teachers, ${channels.length} excluded channels`)
await exclusionPages()
if (!LIVE) await aiPaths()
await crisis()
await kids()
console.log(`\n${results.pass} passed, ${results.warn} warnings, ${results.fail} failed`)
process.exit(results.fail ? 1 : 0)
