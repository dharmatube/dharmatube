// Load test: how many truly uncached page views a second the site answers before D1 refuses work.
//
//   node scripts/load-test.mjs --lists <dir> --make-lists [--db <local D1 .sqlite>]       # write the lists once
//   node scripts/load-test.mjs --lists <dir> --base https://dharmatube.tv [--start 0.5] [--step 0.5] [--max 8] [--hold 20]
//   node scripts/load-test.mjs --lists <dir> --base … --kinds watch,search_new --start 1 --max 4   # some page types only
//
// Uncached by construction (finding B9, 11-26: the old throwaway ?_lt= parameter was dropped by the edge-cache key, so
// every list, entity, channel and search request it sent was an edge HIT and its numbers overstated capacity). Every
// URL here is canonical (only parameters the page reads, lib/params.ts) and asked once per run: a random video of 1.6M,
// an entity, list, channel or language page at a random page number and content type, a search nobody asked before
// (two or three library words). The edge cannot hold them; KV page data can only for lists another visitor opened
// (X-Cache is counted: anything but MISS is reported, and a run with many is not a capacity number).
//
// Ramp: an open loop (requests start at the offered rate whatever the answers take, as visitors arrive), from --start
// requests a second up by --step every --hold seconds to --max. Stop rule: in the trailing 20 seconds, more than 2% of
// answers (at least 10) are 5xx or failed (D1 overloaded, or the site guard, lib/guard.ts, answering busy) -> stop at
// once; 429 above 2% also stops (the per-visitor limit, RATE_PAGES_PER_MIN, caps one address at 3 a second: raise it for
// the test or the run measures that limit, not D1). The last step that finished clean is the capacity for this mix.
// Run it against the live site at a quiet hour, from one machine; never with AI endpoints (none are asked).
//
// <lists> holds, one value per line, taken from a local copy of the site's database (--make-lists):
//   videos.txt (~3,000 random ids, not live/upcoming) · ent_big.txt (entities with > 1,000 videos) · ent_small.txt
//   (2 to 100) · channels.txt (handles of channels with > 200 videos) · langs.txt (spoken languages with > 5,000 videos)
//   · words.txt (words from the most common entity names, for never-asked searches)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`)
  return i > 0 ? process.argv[i + 1] : d
}
const has = (k) => process.argv.includes(`--${k}`)
const DIR = arg('lists', arg('dir', '.'))

if (has('make-lists')) {
  const { DatabaseSync } = await import('node:sqlite')
  const { readdirSync } = await import('node:fs')
  const d1 = resolve('.wrangler/state/v3/d1/miniflare-D1DatabaseObject')
  const file = arg('db', '') || join(d1, readdirSync(d1).find((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite'))
  const db = new DatabaseSync(`file:${file}?immutable=1`, { readOnly: true })
  const col = (sql) => db.prepare(sql).all().map((r) => Object.values(r)[0])
  const max = Number(col('SELECT MAX(rowid) FROM videos')[0])
  // random rowids instead of ORDER BY random(): no sort of the whole table
  const ids = Array.from({ length: 6000 }, () => 1 + Math.floor(Math.random() * max))
  const lists = {
    'videos.txt': col(`SELECT video_id FROM videos WHERE rowid IN (${ids.join(',')}) AND live_status NOT IN ('live','upcoming') LIMIT 3000`),
    'ent_big.txt': col(`SELECT type || '/' || slug FROM entities WHERE count > 1000 ORDER BY random() LIMIT 300`),
    'ent_small.txt': col(`SELECT type || '/' || slug FROM entities WHERE count BETWEEN 2 AND 100 ORDER BY random() LIMIT 600`),
    'channels.txt': col(`SELECT handle FROM channels WHERE handle IS NOT NULL AND site_videos > 200 ORDER BY random() LIMIT 400`),
    'langs.txt': col(`SELECT orig_lang FROM videos INDEXED BY idx_videos_lang_rank GROUP BY orig_lang HAVING COUNT(*) > 5000`),
    'words.txt': [...new Set(col(`SELECT name FROM entities ORDER BY count DESC LIMIT 600`).flatMap((n) => String(n).split(/\s+/)).filter((w) => w.length >= 3))],
  }
  mkdirSync(DIR, { recursive: true })
  for (const [f, rows] of Object.entries(lists)) {
    writeFileSync(join(DIR, f), rows.join('\n') + '\n')
    console.log(`${f.padEnd(14)} ${rows.length}`)
  }
  process.exit(0)
}

const BASE = arg('base', 'http://127.0.0.1:8797')
const START = Number(arg('start', '0.5'))
const STEP = Number(arg('step', '0.5'))
const MAX = Number(arg('max', '8'))
const HOLD_S = Number(arg('hold', '20'))
const OUT = arg('out', join(DIR, 'result.json'))
const lines = (f) => readFileSync(join(DIR, f), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
const videos = lines('videos.txt')
const entBig = lines('ent_big.txt')
const entSmall = lines('ent_small.txt')
const channels = lines('channels.txt')
const spoken = lines('langs.txt')
const words = lines('words.txt')
const TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan']
const SCHOOLS = ['thai-forest', 'thai-lao', 'myanmar', 'sri-lanka', 'cambodia', 'insight', 'chan', 'pure-land', 'chinese-doctrinal', 'humanistic', 'japanese-zen', 'korean', 'plum-village', 'vietnamese', 'nyingma', 'kagyu', 'gelug', 'secular']
// lib/ctype VIDEO_TYPES, guided-meditation included (the edge key reads it since B1)
const TYPES = ['teaching', 'commentary', 'qa', 'guided-meditation', 'retreat', 'chanting', 'ritual', 'lecture', 'interview', 'story', 'documentary', 'news', 'other']
const UI = ['en', 'en', 'zh', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']
const pick = (a) => a[Math.floor(Math.random() * a.length)]
const pg = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1))
const q = (o) => {
  const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '' && v !== 1)).toString()
  return s ? `?${s}` : ''
}

// kind -> a canonical URL (parameters in the order lib/params writes them, page 1 and defaults left out)
const KINDS = {
  watch: () => `/v/${pick(videos)}`,
  entity_small: () => `/${pick(entSmall)}`,
  entity_big: () => {
    const tradition = Math.random() < 0.5 ? pick(TRADITIONS) : null
    return `/${pick(entBig)}${q({ tradition, page: tradition && Math.random() < 0.5 ? pg(2, 20) : 1 })}`
  },
  entity_type: () => `/${pick(entBig)}${q({ type: pick(TYPES) })}`,
  list_deep: () =>
    pick([
      () => `/tradition/${pick(TRADITIONS)}${q({ page: pg(2, 50) })}`,
      () => `/s/${pick(SCHOOLS)}${q({ page: pg(2, 50) })}`,
      () => `/c/${pick(TYPES)}${q({ page: pg(2, 50) })}`,
      () => `/language/${pick(spoken)}${q({ page: pg(2, 50) })}`,
    ])(),
  list_type: () =>
    pick([
      () => `/tradition/${pick(TRADITIONS)}${q({ type: pick(TYPES), page: Math.random() < 0.5 ? pg(2, 30) : 1 })}`,
      () => `/s/${pick(SCHOOLS)}${q({ type: pick(TYPES) })}`,
      () => `/language/${pick(spoken)}${q({ type: pick(TYPES) })}`,
    ])(),
  channel: () => `/c/${encodeURIComponent(pick(channels))}${q({ page: Math.random() < 0.5 ? pg(2, 40) : 1 })}`,
  search_new: () => `/search${q({ q: [pick(words), pick(words), ...(Math.random() < 0.3 ? [pick(words)] : [])].join(' ') })}`,
  search_type: () => `/search${q({ q: pick(words), type: pick(TYPES) })}`,
}
// a visitor wave, by the audit's mix (11-26): watch pages most, then lists and entities, a few searches
const MIX0 = [['watch', 30], ['entity_small', 10], ['entity_big', 8], ['entity_type', 8], ['list_deep', 12], ['list_type', 12], ['channel', 8], ['search_new', 8], ['search_type', 4]]
const ONLY = arg('kinds', '').split(',').filter(Boolean)
const MIX = MIX0.filter(([k]) => !ONLY.length || ONLY.includes(k))
if (!MIX.length) throw new Error(`--kinds: none of ${Object.keys(KINDS).join(', ')}`)
const W = MIX.reduce((s, [, w]) => s + w, 0)
const mixPick = () => {
  let r = Math.random() * W
  for (const [k, w] of MIX) if ((r -= w) < 0) return k
  return MIX[0][0]
}
// never the same canonical URL twice in a run: a second ask could be an edge or KV hit
const used = new Set()
function next() {
  for (let i = 0; i < 100; i++) {
    const k = mixPick()
    const path = KINDS[k]()
    if (!used.has(path)) {
      used.add(path)
      return [k, path]
    }
  }
  throw new Error('the lists are too short for this run: make longer ones (--make-lists)')
}

async function one(kind, path, rate) {
  const t0 = performance.now()
  try {
    const res = await fetch(BASE + path, { headers: { 'accept-language': pick(UI), 'user-agent': 'dharmatube-loadtest/2 (owner)' }, signal: AbortSignal.timeout(60000) })
    const ttfb = performance.now() - t0
    const body = await res.text()
    return { kind, path, rate, status: res.status, cache: res.headers.get('x-cache') ?? '-', ttfb, at: Date.now(), busy: /busy right now/.test(body.slice(0, 600)) }
  } catch (err) {
    return { kind, path, rate, status: 0, cache: '-', ttfb: performance.now() - t0, at: Date.now(), err: String(err).slice(0, 120) }
  }
}

const all = []
let stop = null
function checkStop() {
  const now = Date.now()
  const win = all.filter((r) => now - r.at <= 20000)
  if (win.length < 10) return
  const bad = win.filter((r) => r.status >= 500 || r.status === 0).length
  const limited = win.filter((r) => r.status === 429).length
  if (bad / win.length > 0.02) stop = `5xx or failed: ${bad} of ${win.length} in the last 20 s`
  else if (limited / win.length > 0.02) stop = `429 (per-visitor limit, not D1): ${limited} of ${win.length} in the last 20 s; raise RATE_PAGES_PER_MIN for the test`
}

const pct = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0)
function table(title, rows) {
  const by = {}
  for (const r of rows) (by[r.kind] ??= []).push(r)
  console.log(`\n## ${title}`)
  console.log('kind            n   p50   p95   max   200  429  5xx busy  MISS other-cache')
  for (const [k, rs] of [...Object.entries(by), ['ALL', rows]]) {
    const ok = rs.filter((r) => r.status === 200).map((r) => r.ttfb)
    const c = (f) => rs.filter(f).length
    console.log(
      `${k.padEnd(13)}${String(rs.length).padStart(4)} ${String(Math.round(pct(ok, 50))).padStart(5)} ${String(Math.round(pct(ok, 95))).padStart(5)} ${String(Math.round(Math.max(0, ...ok))).padStart(5)}  ${String(c((r) => r.status === 200)).padStart(4)} ${String(c((r) => r.status === 429)).padStart(4)} ${String(c((r) => r.status >= 500 || r.status === 0)).padStart(4)} ${String(c((r) => r.busy)).padStart(4)}  ${String(c((r) => r.cache === 'MISS')).padStart(4)} ${String(c((r) => r.cache !== 'MISS' && r.cache !== '-')).padStart(5)}`,
    )
  }
}

// --dry N: print N URLs of the mix and stop (no request is sent)
if (has('dry')) {
  for (let i = 0; i < Number(arg('dry', '20')); i++) console.log(next().join('\t'))
  process.exit(0)
}

// the open-loop ramp
const steps = []
let clean = null
for (let rate = START; rate <= MAX + 1e-9 && !stop; rate = Math.round((rate + STEP) * 100) / 100) {
  const before = all.length
  const pending = []
  const t0 = Date.now()
  const n = Math.max(1, Math.round(rate * HOLD_S))
  for (let i = 0; i < n && !stop; i++) {
    const due = t0 + (i * 1000) / rate
    const wait = due - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    const [kind, path] = next()
    pending.push(one(kind, path, rate).then((r) => (all.push(r), checkStop(), r)))
  }
  const rows = await Promise.all(pending)
  const wall = (Date.now() - t0) / 1000
  table(`offered ${rate}/s for ${HOLD_S} s: ${rows.length} requests in ${wall.toFixed(1)} s`, rows)
  const s5 = rows.filter((r) => r.status >= 500 || r.status === 0).length
  const notMiss = rows.filter((r) => r.cache !== 'MISS' && r.cache !== '-').length
  steps.push({ rate, n: rows.length, wall, s5xx: s5, s429: rows.filter((r) => r.status === 429).length, notMiss, p50: Math.round(pct(rows.map((r) => r.ttfb), 50)), p95: Math.round(pct(rows.map((r) => r.ttfb), 95)) })
  if (notMiss > rows.length * 0.1) console.log(`  note: ${notMiss} answers were not edge misses (KV or edge copies): this step overstates capacity`)
  if (!stop) clean = rate
  else break
  all.splice(0, before) // the stop rule looks at the current step only (plus its trailing window)
}
console.log(stop ? `\nSTOPPED at ${steps.at(-1)?.rate}/s: ${stop}` : `\nreached --max ${MAX}/s without tripping the stop rule`)
console.log(`last clean step: ${clean ?? 'none'}/s uncached page views (this mix)`)
writeFileSync(OUT, JSON.stringify({ base: BASE, at: new Date().toISOString(), mix: MIX, stop, clean, steps }, null, 1))
console.log(`saved ${OUT}`)
