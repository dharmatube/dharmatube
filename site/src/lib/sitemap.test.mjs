// The sitemap (lib/sitemap.ts, finding F19): built by the cron in bounded keyset steps into R2, published at once,
// at most once a New York day. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { sitemapStep, urlsetXml, indexXml, withOrigin, STEP_ROWS, TOP_VIDEOS, MAX_URLS, ORIGIN } = await import('./sitemap.ts')

/** A library big enough to need many steps: entities and series over several files, more videos than TOP_VIDEOS. */
function library() {
  const types = ['practice', 'teacher', 'text', 'topic']
  const entities = Array.from({ length: 12_345 }, (_, i) => ({ type: types[i % 4], slug: `e-${String(i).padStart(6, '0')}` }))
  entities.push({ type: 'teacher', slug: 'x'.repeat(81) }) // longer than a route accepts: not listed
  const channels = Array.from({ length: 60 }, (_, i) => ({ channel_id: `UC${String(i).padStart(22, '0')}`, handle: i % 3 ? `h${i}` : null, site_videos: i % 10 ? 5 : 0 }))
  const series = Array.from({ length: 7_000 }, (_, i) => ({ series_id: `s${String(i).padStart(5, '0')}`, n_videos: i % 4 ? 3 : 1 }))
  // many ties on rank_score and some on published_at, as in the real export
  const videos = Array.from({ length: 112_000 }, (_, i) => ({
    r: i + 1, video_id: `v${String(i).padStart(10, '0')}`, s: 300 + (i % 7) * 10, p: `2020-01-${String(1 + (i % 5)).padStart(2, '0')}`,
    restricted: i % 50 === 0 ? 1 : 0, live_status: i % 333 === 0 ? 'upcoming' : 'none',
  }))
  return { entities, channels, series, videos }
}

/** A D1 that answers the sitemap's statements from `lib`, and records each statement and its binds. */
function fakeD1(lib) {
  const log = []
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const answer = (sql, b) => {
    const limit = (n) => Math.min(...[...sql.matchAll(/LIMIT \?(\d)/g)].map((m) => b[Number(m[1]) - 1]))
    if (/FROM meta/.test(sql)) return [{ value: JSON.stringify({ en: {}, th: {}, my: {}, xx_bad: {} }) }]
    if (/FROM entities/.test(sql)) {
      const [t, s] = b
      return lib.entities.filter((e) => cmp(e.type, t) > 0 || (e.type === t && cmp(e.slug, s) > 0)).sort((x, y) => cmp(x.type, y.type) || cmp(x.slug, y.slug)).slice(0, limit())
    }
    if (/FROM channels/.test(sql)) return lib.channels.filter((x) => x.channel_id > b[0] && x.site_videos > 0).sort((x, y) => cmp(x.channel_id, y.channel_id)).slice(0, limit())
    if (/FROM series/.test(sql)) return lib.series.filter((x) => x.series_id > b[0] && x.n_videos > 1).sort((x, y) => cmp(x.series_id, y.series_id)).slice(0, limit())
    if (/FROM videos/.test(sql)) {
      const keyed = /\(rank_score, published_at\) <=/.test(sql)
      const [s, p, r] = b
      return lib.videos
        .filter((v) => v.restricted === 0 && v.live_status !== 'live' && v.live_status !== 'upcoming')
        .filter((v) => !keyed || ((v.s < s || (v.s === s && v.p <= p)) && !(v.s === s && v.p === p && v.r <= r)))
        .sort((x, y) => y.s - x.s || cmp(y.p, x.p) || x.r - y.r)
        .slice(0, limit())
    }
    throw new Error('unexpected statement: ' + sql)
  }
  const stmt = (sql, binds = []) => ({
    bind: (...b) => stmt(sql, b),
    all: async () => {
      log.push({ sql, binds })
      const results = answer(sql, binds)
      return { results, success: true, meta: { rows_read: results.length } }
    },
  })
  return { log, prepare: (sql) => stmt(sql) }
}

function fakeR2() {
  const m = new Map()
  return {
    m,
    async get(k) {
      return m.has(k) ? { text: async () => m.get(k) } : null
    },
    async put(k, v) {
      m.set(k, String(v))
    },
    async delete(keys) {
      for (const k of [keys].flat()) m.delete(k)
    },
    async list({ prefix = '', delimiter } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort()
      if (!delimiter) return { objects: keys.map((key) => ({ key })), truncated: false, delimitedPrefixes: [] }
      const pre = new Set()
      const objects = []
      for (const k of keys) {
        const i = k.indexOf(delimiter, prefix.length)
        if (i >= 0) pre.add(k.slice(0, i + 1))
        else objects.push({ key: k })
      }
      return { objects, truncated: false, delimitedPrefixes: [...pre] }
    },
  }
}

const DAY1 = Date.parse('2026-11-27T17:00:00Z')
async function buildAll(env, now) {
  const results = []
  for (let i = 0; i < 500; i++) {
    const r = await sitemapStep(env, now)
    results.push(r)
    if (r.state !== 'step') return results
  }
  throw new Error('the build did not finish')
}

test('a full build: one bounded keyset query per step, every page listed once, the best videos only, published at once', async () => {
  const lib = library()
  const DB = fakeD1(lib)
  const SUBS = fakeR2()
  const results = await buildAll({ DB, SUBS }, DAY1)
  assert.equal(results.at(-1).state, 'published')
  // one statement per step, each with a LIMIT of at most STEP_ROWS and no OFFSET
  assert.equal(DB.log.length, results.length - 1, 'the publishing step reads nothing')
  for (const { sql, binds } of DB.log) {
    assert.doesNotMatch(sql, /OFFSET/i)
    const m = sql.match(/LIMIT \?(\d)/)
    if (m) assert.ok(binds[Number(m[1]) - 1] <= STEP_ROWS, 'at most STEP_ROWS rows a step')
  }
  // during the build nothing was published; now current.json names every file
  const cur = JSON.parse(SUBS.m.get('sitemaps/current.json'))
  assert.equal(cur.build, '20261127')
  assert.equal(SUBS.m.has('sitemaps/work.json'), false)
  const all = []
  for (const f of cur.files) {
    const body = SUBS.m.get(`sitemaps/b/${cur.build}/${f.name}.xml`)
    const locs = [...body.matchAll(/<loc>\{O\}([^<]+)<\/loc>/g)].map((x) => x[1])
    assert.equal(locs.length, f.n)
    assert.ok(f.n <= STEP_ROWS && f.n <= MAX_URLS)
    all.push(...locs)
  }
  assert.equal(new Set(all).size, all.length, 'no address twice')
  assert.equal(cur.urls, all.length)
  const has = (p) => all.includes(p)
  assert.ok(has('/') && has('/tradition/pan') && has('/s/thai-forest') && has('/c/guided-meditation') && has('/language/th') && has('/language/my'))
  assert.ok(!all.some((p) => p.includes('xx_bad')), 'only spoken-language codes')
  assert.equal(all.filter((p) => /^\/(?:teacher|text|topic|practice)\//.test(p)).length, 12_345, 'every entity but the over-long slug')
  assert.equal(all.filter((p) => p.startsWith('/c/@') || /^\/c\/UC/.test(p)).length, lib.channels.filter((x) => x.site_videos > 0).length)
  assert.equal(all.filter((p) => p.startsWith('/series/')).length, lib.series.filter((x) => x.n_videos > 1).length)
  const vids = all.filter((p) => p.startsWith('/v/'))
  assert.equal(vids.length, TOP_VIDEOS)
  const best = lib.videos
    .filter((v) => !v.restricted && v.live_status === 'none')
    .sort((x, y) => y.s - x.s || (y.p < x.p ? -1 : y.p > x.p ? 1 : 0) || x.r - y.r)
    .slice(0, TOP_VIDEOS)
    .map((v) => `/v/${v.video_id}`)
  assert.deepEqual(vids, best, 'the best videos by rank, in rank order, none skipped at a step boundary')
  // the rows the build read are recorded with it (here: what the fake D1 reported for each statement)
  assert.equal(cur.rows, results.filter((r) => r.state === 'step').reduce((a, r) => a + r.rows, 0))
})

test('at most one build a New York day; the build before the current one is kept, older ones deleted', async () => {
  const lib = library()
  lib.videos.length = 6000
  lib.entities.length = 100
  lib.series.length = 100
  const SUBS = fakeR2()
  const DB = fakeD1(lib)
  await buildAll({ DB, SUBS }, DAY1)
  const queries = DB.log.length
  // later the same New York day (23:30 ET is 04:30 UTC the next day): nothing to do, no D1 read
  assert.deepEqual(await sitemapStep({ DB, SUBS }, Date.parse('2026-11-28T04:30:00Z')), { state: 'fresh' })
  assert.equal(DB.log.length, queries)
  // the next two days: a new build each; the first build's files go when the third is published
  await buildAll({ DB, SUBS }, Date.parse('2026-11-28T06:00:00Z'))
  assert.ok([...SUBS.m.keys()].some((k) => k.startsWith('sitemaps/b/20261127/')), 'the previous build is kept')
  await buildAll({ DB, SUBS }, Date.parse('2026-11-29T06:00:00Z'))
  assert.ok(![...SUBS.m.keys()].some((k) => k.startsWith('sitemaps/b/20261127/')), 'an older build is deleted')
  assert.ok([...SUBS.m.keys()].some((k) => k.startsWith('sitemaps/b/20261128/')))
  assert.equal(JSON.parse(SUBS.m.get('sitemaps/current.json')).build, '20261129')
})

test('files: escaped addresses after the origin placeholder; the index and the files get the request origin', () => {
  const x = urlsetXml(['/v/abc', '/search?q=a&b'])
  assert.match(x, /<loc>\{O\}\/search\?q=a&amp;b<\/loc>/)
  assert.equal(withOrigin(x, 'https://dharma.example').includes(ORIGIN), false)
  assert.match(withOrigin(x, 'https://dharma.example'), /<loc>https:\/\/dharma\.example\/v\/abc<\/loc>/)
  assert.throws(() => urlsetXml(Array(MAX_URLS + 1).fill('/')))
  const idx = indexXml('https://dharma.example', { build: '20261127', day: '2026-11-27', at: '2026-11-27T10:00:00.000Z', files: [{ name: 'videos-001', n: 5 }], rows: 5, urls: 5 })
  assert.match(idx, /<sitemap><loc>https:\/\/dharma\.example\/sitemaps\/20261127\/videos-001\.xml<\/loc><lastmod>2026-11-27T10:00:00\.000Z<\/lastmod><\/sitemap>/)
})
