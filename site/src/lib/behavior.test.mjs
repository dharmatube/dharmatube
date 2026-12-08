// Anonymous usage statistics (lib/behavior.ts, lib/stats-routes.ts, public/beacon.js; ported from FashionTube's tests of
// its viewing statistics, with the visit counters added): what a beacon may carry and what it writes (one batch, at most
// MAX_ROWS_PER_BEACON rows, all in the USERS database, never the library's DB), the page view counters (visitors, new
// visitors, countries, referring sites, devices, tags), the prune, the operator's read-out POST /admin/stats and the plan
// of every read, the route (switch, bots, cross-site posts, the per-visitor class, the language), the page's beacon and
// the edge-cache key, and the browser side run against a small fake of the page (first today / first ever, Do Not Track,
// the Made For Kids rule, clicks counted on the opened video's page).
// D1 is faked with node:sqlite (migrations-users/ applied to an in-memory database: account/test-world.mjs). The Worker
// code is bundled with esbuild first. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { fakeD1, fakeKv } from '../account/test-world.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const OPTS = { bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', logLevel: 'silent', loader: { '.json': 'json' } }
const out = await build({
  ...OPTS,
  stdin: {
    contents: [
      "export * as B from './behavior.ts'",
      "export { etDay } from './format.ts'",
      "export { edgeKey } from './params.ts'",
      "export { rateClasses, DEFAULT_RATES, RATE_UNITS } from './rate.ts'",
      "export { ENTRY_KEYS } from '../ai/entry.ts'",
      "export { ASSET_VERSION } from '../views/layout.tsx'",
      "export { default as worker } from '../ai/worker.ts'",
    ].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
const { B, etDay } = M

const DAY = '2026-12-08'
const V1 = 'videoAAAAAA'
const V2 = 'videoBBBBBB'
const V3 = 'videoCCCCCC'
const CH = `UC${'a'.repeat(22)}`
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

const play = (v, extra = {}) => ({ t: 'w', v, play: 1, s: 30, end: 0, sw: [0], sr: [], ss: [], ...extra })
const view = (extra = {}) => ({ t: 'p', k: 'home', n: 0, dev: 'desktop', ref: '', utm: null, ...extra })
function world() {
  const { d1, db } = fakeD1()
  const q = (sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }))
  return { DB: d1, sq: db, q }
}
const visits = (q, dim) => q(`SELECT val, views, visitors, new_visitors FROM bh_visit_day WHERE dim = ? ORDER BY val`, dim)

// ---------------------------------------------------------------- what a beacon may carry

test('readBeacon: page views, watch events, clicks and entrances, each checked and capped; the language only when it is one of the 8', () => {
  const body = (e, l) => JSON.stringify({ e, ...(l === undefined ? {} : { l }) })
  const r = B.readBeacon(body([{ t: 'p', k: 'watch', n: 2, w: 390, r: 'www.Google.com', u: 'Newsletter' }, { t: 'p', k: 'home', n: 1 }], 'ja'))
  assert.equal(r.lang, 'ja')
  assert.deepEqual(r.events, [{ t: 'p', k: 'watch', n: 2, dev: 'mobile', ref: 'www.Google.com', utm: 'newsletter' }], 'one page view a beacon')
  for (const l of ['xx', 'JA', 'zh-TW', '', null, 7]) assert.equal(B.readBeacon(body([], l)).lang, null, String(l))
  // a kind of page that does not exist, odd flags, a tag that is not a slug
  assert.deepEqual(B.parseBeacon(body([{ t: 'p', k: 'admin' }])), [])
  assert.deepEqual(B.parseBeacon(body([{ t: 'p', k: 'list', n: 5, w: 'wide', u: 'a b@c' }])), [{ t: 'p', k: 'list', n: 0, dev: 'unknown', ref: '', utm: null }])
  // one video a beacon (a watch page plays its own), an hour at most, buckets folded into 4 hours
  const w = B.parseBeacon(body([play(V1, { s: 99999, sw: [0, 1, 9999, -1, 'x'] }), play(V2)]))
  assert.deepEqual(w, [{ t: 'w', v: V1, play: 1, s: 3600, end: 0, sw: [0, 1, B.SEG_MAX - 1], sr: [], ss: [] }])
  assert.deepEqual(B.parseBeacon(body([play('short')])), [], 'not a video id')
  // clicks: search words normalized and personal-looking ones dropped; entity, chip and related keys by their shape
  const c = (src, k, target = V1, pos = 2) => ({ t: 'c', src, k, target, pos })
  const got = B.parseBeacon(
    body([
      c('search', '  Heart   SUTRA '),
      c('search', 'me@example.com'),
      c('entity', 'teacher:thich-nhat-hanh'),
      c('entity', 'channel:' + CH),
      c('entity', 'teacher:bad slug'),
      c('chip', 'text:心经'),
    ]),
  )
  assert.deepEqual(got.map((e) => `${e.src}|${e.k}`), ['search|heart sutra', 'entity|teacher:thich-nhat-hanh', 'entity|channel:' + CH, 'chip|text:心经'])
  assert.deepEqual(B.parseBeacon(body([c('entity', 'series:3f9a0c11d2e4'), c('chip', 'channel:' + CH), c('related', V1, V1), c('related', V2, V1), c('shorts', 'home')])).map((e) => e.src), ['entity', 'related'])
  assert.equal(B.parseBeacon(body(Array.from({ length: 9 }, (_, i) => c('search', `q${i}`)))).length, B.MAX_CLICKS)
  // entrances: known keys only, 5 uses of one key, 4 keys a beacon
  const a = (k) => ({ t: 'a', k })
  const ent = B.parseBeacon(body([a('cs'), a('nope'), a('fo:elsewhere'), ...Array(7).fill(a('cq')), a('fo:home'), a('fq:entity'), a('pq:search')]))
  assert.deepEqual(ent.map((e) => e.k), ['cs', 'cq', 'cq', 'cq', 'cq', 'cq', 'fo:home', 'fq:entity'])
  // garbage
  for (const bad of ['', 'not json', '{"e": 3}', '[]', 'x'.repeat(B.MAX_BODY + 1)]) assert.deepEqual(B.readBeacon(bad), { events: [], lang: null })
})

test('kinds of page, devices, countries, referring hosts and tags', () => {
  const k = (page, path = '/') => B.pageKindOf(page, path)
  assert.deepEqual(
    [k('home'), k('watch'), k('entity', '/teacher/x'), k('entity', '/text/x'), k('entity', '/topic/x'), k('entity', '/practice/x'), k('entity', '/e/x'), k('channel'), k('series'), k('search'), k('ask'), k('learn'), k('learn-course')],
    ['home', 'watch', 'teacher', 'text', 'topic', 'practice', 'other', 'channel', 'series', 'search', 'ask', 'learn', 'learn'],
  )
  for (const p of ['browse', 'school', 'content', 'tradition', 'language', 'languages', 'texts', 'teachers', 'topics', 'live']) assert.equal(k(p), 'list', p)
  for (const p of ['about', 'privacy', 'terms', 'agents']) assert.equal(k(p), 'about', p)
  for (const p of ['later', 'history', 'foryou', 'account', 'pass', 'notfound', 'limit', '']) assert.equal(k(p), 'other', p)
  assert.deepEqual([0, 119, 375, 767, 768, 1279, 1280, 2560, 30000, 'x', null].map(B.deviceOf), ['unknown', 'unknown', 'mobile', 'mobile', 'tablet', 'tablet', 'desktop', 'desktop', 'unknown', 'unknown', 'unknown'])
  assert.deepEqual([{ country: 'JP' }, { country: 'T1' }, { country: 'jp' }, { country: 'XYZ' }, {}, null, undefined].map(B.countryOf), ['JP', 'T1', 'XX', 'XX', 'XX', 'XX', 'XX'])
  const own = ['dharmatube.tv', 'dharmatube.example.workers.dev']
  assert.deepEqual(
    ['www.google.com', 'Google.com.', 't.co:443', 'dharmatube.tv', 'www.dharmatube.tv', 'dharmatube.example.workers.dev', '', '192.168.1.20', 'localhost', 'a b', 'com.google.android.gm', 42].map((h) => B.refHost(h, own)),
    ['google.com', 'google.com', 't.co', '', '', '', '', 'other', 'other', 'other', 'com.google.android.gm', ''],
  )
  assert.deepEqual(['Reddit', 'mail.list-1', ' x ', 'a'.repeat(41), 'me@example.com', '', null].map(B.utmTag), ['reddit', 'mail.list-1', 'x', null, null, null, null])
})

// ---------------------------------------------------------------- what a beacon writes

test('a page view: kind and language, country and device, one row each; visitors and new visitors from the browser\'s flag', async () => {
  const { DB, q } = world()
  const o = { lang: 'ja', country: 'JP', own: ['dharmatube.tv'] }
  assert.equal(await B.writeBeacon(DB, [view({ k: 'watch', n: 2, dev: 'mobile' })], o, DAY), 3, 'page, where, and the arrival (direct)')
  await B.writeBeacon(DB, [view({ k: 'teacher', n: 0, dev: 'mobile' })], o, DAY) // the same visitor's next page
  await B.writeBeacon(DB, [view({ k: 'watch', n: 1, dev: 'desktop' })], { lang: 'en', country: 'US' }, DAY) // a returning visitor
  await B.writeBeacon(DB, [view({ k: 'home', n: 0, dev: 'desktop' })], { lang: 'xx', country: 'nope' }, DAY)
  assert.deepEqual(visits(q, 'page'), [
    { val: 'home|other', views: 1, visitors: 0, new_visitors: 0 },
    { val: 'teacher|ja', views: 1, visitors: 0, new_visitors: 0 },
    { val: 'watch|en', views: 1, visitors: 1, new_visitors: 0 },
    { val: 'watch|ja', views: 1, visitors: 1, new_visitors: 1 },
  ])
  assert.deepEqual(visits(q, 'where'), [
    { val: 'JP|mobile', views: 2, visitors: 1, new_visitors: 1 },
    { val: 'US|desktop', views: 1, visitors: 1, new_visitors: 0 },
    { val: 'XX|desktop', views: 1, visitors: 0, new_visitors: 0 },
  ])
  // the day's totals are the sum over one dimension
  assert.deepEqual(q(`SELECT SUM(views) AS v, SUM(visitors) AS u, SUM(new_visitors) AS n FROM bh_visit_day WHERE dim = 'where'`), [{ v: 4, u: 2, n: 1 }])
  assert.deepEqual(visits(q, 'ref'), [{ val: 'direct', views: 2, visitors: 2, new_visitors: 1 }], 'only the first page views of the day arrive "direct"')
})

test('arrivals: another site counts on every page view it sends, this site and no referrer only as "direct" on the first of the day; tags', async () => {
  const { DB, q } = world()
  const o = { lang: 'en', country: 'DE', own: ['dharmatube.tv'] }
  await B.writeBeacon(DB, [view({ n: 2, ref: 'www.reddit.com', utm: 'reddit' })], o, DAY)
  await B.writeBeacon(DB, [view({ n: 0, ref: 'reddit.com' })], o, DAY) // back on the site later from the same thread
  await B.writeBeacon(DB, [view({ n: 0, ref: 'dharmatube.tv' })], o, DAY) // an inner page: no arrival
  await B.writeBeacon(DB, [view({ n: 1, ref: 'www.dharmatube.tv' })], o, DAY) // this site's own host: direct
  await B.writeBeacon(DB, [view({ n: 1, ref: '10.0.0.1' })], o, DAY)
  assert.deepEqual(visits(q, 'ref'), [
    { val: 'direct', views: 1, visitors: 1, new_visitors: 0 },
    { val: 'other', views: 1, visitors: 1, new_visitors: 0 },
    { val: 'reddit.com', views: 2, visitors: 1, new_visitors: 1 },
  ])
  assert.deepEqual(visits(q, 'utm'), [{ val: 'reddit', views: 1, visitors: 1, new_visitors: 1 }])
  // nothing but counts: no address, path or query of the other site is kept anywhere
  assert.ok(!JSON.stringify(q(`SELECT * FROM bh_visit_day`)).includes('/'))
})

test('playback: one row per video and day, segments added element-wise, the language split; seconds capped per beacon', async () => {
  const { DB, q } = world()
  assert.equal(await B.writeBeacon(DB, [play(V1, { sw: [0, 2] })], { lang: 'vi' }, DAY), 2, 'the video, and the video + language')
  await B.writeBeacon(DB, [play(V1, { play: 0, s: 40, sw: [1, 2], sr: [0], end: 1 })], { lang: 'vi' }, DAY) // a later flush
  await B.writeBeacon(DB, [play(V1, { s: 3600 }), play(V1, { play: 0, s: 3600 })], { lang: 'th' }, DAY) // one beacon, one hour
  assert.deepEqual(q(`SELECT video_id, plays, watch_s, ends, seg_watch, seg_rewatch, seg_skip FROM bh_video_day`), [
    { video_id: V1, plays: 2, watch_s: 30 + 40 + 3600, ends: 1, seg_watch: '[2,1,2]', seg_rewatch: '[1]', seg_skip: '[]' },
  ])
  assert.deepEqual(q(`SELECT lang, plays FROM bh_video_lang_day ORDER BY lang`), [{ lang: 'th', plays: 1 }, { lang: 'vi', plays: 1 }])
  // a language outside the 8: the play still counts, without a language row
  const w2 = world()
  assert.equal(await B.writeBeacon(w2.DB, [play(V2)], { lang: 'de' }, DAY), 1)
  assert.deepEqual(w2.q(`SELECT COUNT(*) AS n FROM bh_video_lang_day`), [{ n: 0 }])
  // more videos handed straight to writeBeacon than a beacon may carry: one written
  const w3 = world()
  await B.writeBeacon(w3.DB, [play(V1), play(V2), play(V3)], { lang: 'en' }, DAY)
  assert.equal(w3.q(`SELECT COUNT(*) AS n FROM bh_video_day`)[0].n, B.MAX_WATCH_VIDEOS)
})

test('clicks merge per key (3 at most from one page view) with their places; the AI entrances are daily totals with no target', async () => {
  const { DB, q } = world()
  const c = (src, k, target, pos) => ({ t: 'c', src, k, target, pos })
  await B.writeBeacon(DB, [c('search', 'heart sutra', V1, 1), c('search', 'heart sutra', V1, 3), c('entity', 'teacher:ajahn-chah', V2, 5), c('related', V1, V3, 2)], {}, DAY)
  await B.writeBeacon(DB, [...Array(5).fill(c('search', 'heart sutra', V1, 1))], {}, DAY)
  await B.writeBeacon(DB, [c('chip', 'text:heart-sutra', V1, 0), { t: 'a', k: 'cq' }, { t: 'a', k: 'cq' }, { t: 'a', k: 'fo:watch' }], {}, DAY)
  assert.deepEqual(q(`SELECT src, k, target, n, pos_sum FROM bh_click_day ORDER BY src, k`), [
    { src: 'ai', k: 'cq', target: '', n: 2, pos_sum: 0 },
    { src: 'ai', k: 'fo:watch', target: '', n: 1, pos_sum: 0 },
    { src: 'chip', k: 'text:heart-sutra', target: V1, n: 1, pos_sum: 0 },
    { src: 'entity', k: 'teacher:ajahn-chah', target: V2, n: 1, pos_sum: 5 },
    { src: 'related', k: V1, target: V3, n: 1, pos_sum: 2 },
    { src: 'search', k: 'heart sutra', target: V1, n: 5, pos_sum: 7 },
  ])
})

test('the worst beacon writes MAX_ROWS_PER_BEACON rows, in one batch, all in USERS', async () => {
  const { DB, q } = world()
  let batches = 0
  const counted = { ...DB, batch: async (list) => (batches++, DB.batch(list)) }
  const e = [
    { t: 'p', k: 'search', n: 2, w: 1440, r: 'news.ycombinator.com', u: 'hn' },
    play(V1),
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((x, i) => ({ t: 'c', src: 'search', k: x, target: V2, pos: i })),
    ...['cs', 'cq', 'co', 'fo:watch', 'fq:watch', 'ft:watch'].map((k) => ({ t: 'a', k })),
  ]
  const events = B.parseBeacon(JSON.stringify({ e }))
  assert.equal(B.MAX_ROWS_PER_BEACON, 14)
  assert.equal(await B.writeBeacon(counted, events, { lang: 'en', country: 'US' }, DAY), B.MAX_ROWS_PER_BEACON)
  assert.equal(batches, 1)
  const rows = ['bh_visit_day', 'bh_video_day', 'bh_video_lang_day', 'bh_click_day'].map((t) => q(`SELECT COUNT(*) AS n FROM ${t}`)[0].n)
  assert.deepEqual(rows, [4, 1, 1, 8])
  assert.equal(await B.writeBeacon(counted, [], {}, DAY), 0)
  assert.equal(batches, 1, 'nothing to write: no batch')
})

test('prune: everything older than 13 months goes from all four tables, once a day at 04:00 New York time', async () => {
  const { DB, q } = world()
  const now = new Date('2026-12-08T17:00:00Z')
  const old = etDay(new Date(now.getTime() - (B.BH_RETENTION_DAYS + 1) * 86_400_000))
  const kept = etDay(new Date(now.getTime() - (B.BH_RETENTION_DAYS - 1) * 86_400_000))
  for (const day of [old, kept, DAY]) await B.writeBeacon(DB, [view({ n: 1 }), play(V1), { t: 'c', src: 'search', k: 'x', target: V1, pos: 1 }], { lang: 'ko' }, day)
  await B.pruneBehavior(DB, now)
  for (const t of ['bh_visit_day', 'bh_video_day', 'bh_video_lang_day', 'bh_click_day']) assert.deepEqual([...new Set(q(`SELECT day FROM ${t} ORDER BY day`).map((r) => r.day))], [kept, DAY], t)
  assert.equal(B.pruneDue(Date.parse('2026-12-08T09:00:00Z')), true, '04:00 EST')
  assert.equal(B.pruneDue(Date.parse('2026-07-08T08:03:00Z')), true, '04:03 EDT')
  assert.equal(B.pruneDue(Date.parse('2026-12-08T09:05:00Z')), false)
  assert.equal(B.pruneDue(Date.parse('2026-12-08T10:00:00Z')), false)
})

test('every read of the operator, the prune and the translation hook goes by the primary key\'s day range, never a scan', () => {
  const { sq } = world()
  const plans = { ...B.READ, hot: B.HOT_LANGS.replace('?2', '10'), ...Object.fromEntries(['bh_visit_day', 'bh_video_day', 'bh_video_lang_day', 'bh_click_day'].map((t) => [`prune ${t}`, `DELETE FROM ${t} WHERE day < ?1`])) }
  for (const [name, sql] of Object.entries(plans)) {
    const plan = sq.prepare(`EXPLAIN QUERY PLAN ${sql.replace('?1', `'2026-12-01'`)}`).all().map((r) => r.detail)
    assert.ok(plan.some((d) => /^SEARCH bh_\w+ USING PRIMARY KEY \(day[<>]\?\)$/.test(d)), `${name}: ${plan.join(' | ')}`)
    assert.ok(!plan.some((d) => /SCAN bh_/.test(d)), `${name}: ${plan.join(' | ')}`)
  }
})

test('statsReport: per day, totals, kinds, languages, countries, devices, referrers, tags, top videos with completion, click pairs, entrances', async () => {
  const { DB } = world()
  const now = new Date('2026-12-08T17:00:00Z')
  const o = (country, lang = 'en') => ({ lang, country, own: ['dharmatube.tv'] })
  await B.writeBeacon(DB, [view({ k: 'home', n: 2, dev: 'mobile', ref: 'google.com' })], o('US'), '2026-12-07')
  await B.writeBeacon(DB, [view({ k: 'watch', n: 0, dev: 'mobile' }), play(V1, { end: 1 })], o('US'), '2026-12-07')
  await B.writeBeacon(DB, [view({ k: 'search', n: 1, dev: 'desktop', utm: 'newsletter' }), { t: 'c', src: 'search', k: 'heart sutra', target: V2, pos: 3 }], o('TW', 'zh-Hant'), DAY)
  await B.writeBeacon(DB, [view({ k: 'watch', n: 0, dev: 'desktop' }), play(V2), { t: 'c', src: 'entity', k: 'teacher:x', target: V2, pos: 1 }, { t: 'a', k: 'fo:watch' }], o('TW', 'zh-Hant'), DAY)
  await B.writeBeacon(DB, [view({ k: 'home', n: 1, dev: 'tablet' })], o('US'), '2026-11-20') // outside 7 days
  const r = await B.statsReport(DB, 7, now)
  assert.equal(r.days, 7)
  assert.equal(r.since, '2026-12-02')
  assert.equal(r.until, DAY)
  assert.deepEqual(r.per_day, [
    { day: '2026-12-07', views: 2, visitors: 1, new_visitors: 1 },
    { day: DAY, views: 2, visitors: 1, new_visitors: 0 },
  ])
  assert.deepEqual(r.totals, { views: 4, visitors: 2, new_visitors: 1, plays: 2, watch_s: 60, ends: 1, videos: 2 })
  assert.deepEqual(r.page.map((x) => [x.kind, x.views]), [['watch', 2], ['home', 1], ['search', 1]])
  assert.deepEqual(r.lang.map((x) => [x.lang, x.views]).sort(), [['en', 2], ['zh-Hant', 2]])
  assert.deepEqual(r.country.map((x) => x.country).sort(), ['TW', 'US'])
  assert.deepEqual(r.device.map((x) => [x.device, x.views]).sort(), [['desktop', 2], ['mobile', 2]])
  assert.deepEqual(r.ref.map((x) => [x.host, x.arrivals, x.visitors]).sort(), [['direct', 1, 1], ['google.com', 1, 1]])
  assert.deepEqual(r.utm, [{ tag: 'newsletter', arrivals: 1, visitors: 1 }])
  assert.deepEqual(r.videos, [
    { video_id: V1, plays: 1, watch_s: 30, ends: 1, completion: 1 },
    { video_id: V2, plays: 1, watch_s: 30, ends: 0, completion: 0 },
  ])
  assert.deepEqual(r.search, [{ words: 'heart sutra', video_id: V2, n: 1, avg_pos: 3 }])
  assert.deepEqual(r.entity, [{ page: 'teacher:x', video_id: V2, n: 1, avg_pos: 1 }])
  assert.deepEqual(r.clicks.map((x) => x.src).sort(), ['entity', 'search'])
  assert.deepEqual(r.ai, [{ entrance: 'fo:watch', n: 1 }])
  assert.equal((await B.statsReport(DB, 90, now)).per_day.length, 3)
  assert.deepEqual([undefined, '', '0', '-3', '7', '30', '91', '1000', 'x'].map(B.statsDays), [7, 7, 7, 1, 7, 30, 90, 90, 7])
})

// ---------------------------------------------------------------- the routes, the page, the rate class

/** A library database that must never be touched by the statistics. */
const untouchable = () => {
  const log = []
  const no = (sql) => {
    log.push(sql)
    throw new Error('the statistics must not read the library DB')
  }
  return { log, prepare: no, batch: async () => no('batch'), exec: no }
}
function routeWorld(vars = {}) {
  const w = world()
  const main = untouchable()
  const env = { DB: main, USERS: w.DB, RL: fakeKv(), ASSETS: { fetch: async () => new Response('', { status: 404 }) }, ADMIN_TOKEN: 'tok', SITE_ORIGIN: 'https://dharmatube.tv', AI_PROVIDER: 'mock', AI_VECTOR: 'off', ...vars }
  const call = async (path, init = {}, cf) => {
    const pending = []
    const req = new Request(`https://dharmatube.tv${path}`, init)
    if (cf) Object.defineProperty(req, 'cf', { value: cf })
    const res = await M.worker.fetch(req, env, { waitUntil: (p) => void pending.push(p), passThroughOnException() {} })
    await Promise.all(pending)
    return res
  }
  const beacon = (body, headers = {}, cf = { country: 'JP' }) =>
    call('/api/b', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': UA, 'sec-fetch-site': 'same-origin', origin: 'https://dharmatube.tv', 'cf-connecting-ip': '198.51.100.20', ...headers } }, cf)
  return { ...w, env, main, call, beacon }
}

test('POST /api/b: 204 always, no cookie; counts real browsers into USERS with Cloudflare\'s country; never touches the library DB', async () => {
  const w = routeWorld()
  const res = await w.beacon({ e: [{ t: 'p', k: 'watch', n: 2, w: 400, r: 'www.facebook.com', u: '' }, play(V1)], l: 'es' })
  assert.equal(res.status, 204)
  assert.equal(res.headers.get('set-cookie'), null, 'the beacon sets no cookie')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(visits(w.q, 'page'), [{ val: 'watch|es', views: 1, visitors: 1, new_visitors: 1 }])
  assert.deepEqual(visits(w.q, 'where'), [{ val: 'JP|mobile', views: 1, visitors: 1, new_visitors: 1 }])
  assert.deepEqual(visits(w.q, 'ref'), [{ val: 'facebook.com', views: 1, visitors: 1, new_visitors: 1 }])
  assert.deepEqual(w.q(`SELECT day, lang, plays FROM bh_video_lang_day`), [{ day: etDay(), lang: 'es', plays: 1 }])
  // without "l", the language the request resolves to (cookie, then Accept-Language)
  await w.beacon({ e: [{ t: 'p', k: 'home', n: 0, w: 1400 }] }, { 'accept-language': 'ko-KR,ko;q=0.9' })
  await w.beacon({ e: [{ t: 'p', k: 'home', n: 0, w: 1400 }] }, { cookie: 'lang=zh-TW' }, null)
  assert.deepEqual(visits(w.q, 'page').map((r) => r.val), ['home|ko', 'home|zh-Hant', 'watch|es'])
  assert.ok(visits(w.q, 'where').some((r) => r.val === 'XX|desktop'), 'no country: XX')
  // not counted: a bot, a post from another site, a body over 16 KB, junk
  const before = w.q(`SELECT SUM(views) AS n FROM bh_visit_day WHERE dim = 'where'`)[0].n
  const pv = { e: [{ t: 'p', k: 'home', n: 1, w: 1400 }] }
  for (const [body, headers] of [
    [pv, { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }],
    [pv, { 'user-agent': 'curl/8.4.0' }],
    [pv, { 'sec-fetch-site': 'cross-site' }],
    [pv, { origin: 'https://elsewhere.example' }],
    [JSON.stringify({ e: [pv.e[0]], pad: 'x'.repeat(17_000) }), {}],
    ['not json', {}],
  ]) assert.equal((await w.beacon(body, headers)).status, 204)
  assert.equal(w.q(`SELECT SUM(views) AS n FROM bh_visit_day WHERE dim = 'where'`)[0].n, before)
  assert.deepEqual(w.main.log, [], 'the library DB was never asked')
})

test('POST /api/b with BEHAVIOR_LOG "off": accepted and dropped; without USERS: dropped', async () => {
  const off = routeWorld({ BEHAVIOR_LOG: 'off' })
  assert.equal((await off.beacon({ e: [{ t: 'p', k: 'home', n: 1, w: 500 }] })).status, 204)
  assert.equal(off.q(`SELECT COUNT(*) AS n FROM bh_visit_day`)[0].n, 0)
  const none = routeWorld({ USERS: undefined })
  assert.equal((await none.beacon({ e: [{ t: 'p', k: 'home', n: 1, w: 500 }] })).status, 204)
})

test('the beacon counts in its own rate class (RATE_BEACON_PER_MIN, key beacon:<visitor>), not in any page class', async () => {
  const counts = new Map()
  const RATE = {
    async limit({ key, delta = 1 }) {
      const n = (counts.get(key) ?? 0) + delta
      if (n > M.RATE_UNITS) return { success: false }
      counts.set(key, n)
      return { success: true }
    },
  }
  const w = routeWorld({ RATE, RATE_BEACON_PER_MIN: '5' })
  for (let i = 0; i < 8; i++) assert.equal((await w.beacon({ e: [{ t: 'p', k: 'home', n: 0, w: 500 }] }, { 'cf-connecting-ip': '203.0.113.50' })).status, 204)
  assert.equal(w.q(`SELECT SUM(views) AS n FROM bh_visit_day WHERE dim = 'where'`)[0].n, 5, 'the 6th to 8th were dropped')
  assert.deepEqual([...counts.keys()], ['beacon:203.0.113.50'])
  assert.equal(counts.get('beacon:203.0.113.50'), 5 * (M.RATE_UNITS / 5))
  await w.beacon({ e: [{ t: 'p', k: 'home', n: 0, w: 500 }] }, { 'cf-connecting-ip': '198.51.100.51' })
  assert.equal(w.q(`SELECT SUM(views) AS n FROM bh_visit_day WHERE dim = 'where'`)[0].n, 6, 'another visitor is not affected')
  assert.deepEqual(M.rateClasses('POST', '/api/b', new URLSearchParams()), [])
  assert.deepEqual(M.rateClasses('POST', '/api/bb', new URLSearchParams()), ['pages'])
  assert.equal(M.DEFAULT_RATES.beacon, 30)
})

test('POST /admin/stats: the bearer token, the read-out as JSON, days clamped; USERS only', async () => {
  const w = routeWorld()
  await w.beacon({ e: [{ t: 'p', k: 'search', n: 2, w: 1300, u: 'newsletter' }, { t: 'a', k: 'pq:search' }], l: 'en' })
  assert.equal((await w.call('/admin/stats', { method: 'POST' })).status, 401)
  assert.equal((await w.call('/admin/stats', { method: 'POST', headers: { authorization: 'Bearer nope' } })).status, 401)
  const res = await w.call('/admin/stats?days=500', { method: 'POST', headers: { authorization: 'Bearer tok' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const r = await res.json()
  assert.equal(r.on, true)
  assert.equal(r.days, 90)
  assert.deepEqual(r.per_day, [{ day: etDay(), views: 1, visitors: 1, new_visitors: 1 }])
  assert.deepEqual(r.country, [{ country: 'JP', views: 1, visitors: 1 }])
  assert.deepEqual(r.utm, [{ tag: 'newsletter', arrivals: 1, visitors: 1 }])
  assert.deepEqual(r.ai, [{ entrance: 'pq:search', n: 1 }])
  for (const k of ['totals', 'page', 'lang', 'device', 'ref', 'videos', 'clicks', 'search', 'entity']) assert.ok(k in r, k)
  assert.deepEqual(w.main.log, [])
  // without the secret the route does not exist; without USERS it says so
  assert.equal((await routeWorld({ ADMIN_TOKEN: undefined }).call('/admin/stats', { method: 'POST', headers: { authorization: 'Bearer tok' } })).status, 404)
  assert.equal((await routeWorld({ USERS: undefined }).call('/admin/stats', { method: 'POST', headers: { authorization: 'Bearer tok' } })).status, 503)
})

test('pages carry the beacon and their kind while BEHAVIOR_LOG is on, nothing of it when off; the edge key carries the switch', async () => {
  const on = await (await routeWorld().call('/privacy', { headers: { 'accept-language': 'en' } })).text()
  assert.match(on, /<body data-page="privacy" data-bh="about">/)
  assert.match(on, new RegExp(`<script type="module" src="/beacon\\.js\\?v=${M.ASSET_VERSION}"></script><script type="module" src="/app\\.js`), 'before app.js')
  const off = await (await routeWorld({ BEHAVIOR_LOG: 'off' }).call('/later', { headers: { 'accept-language': 'en' } })).text()
  assert.match(off, /<body data-page="later">/)
  assert.doesNotMatch(off, /beacon\.js|data-bh=/)
  const u = new URL('https://dharmatube.tv/teacher/x?utm_source=a')
  const key = (stats) => M.edgeKey(u, { lang: 'en', rail: 'full', v: '28', stats }).search
  assert.equal(key(undefined), key(true), 'on: the keys as before')
  assert.match(key(false), /__bh=0/)
})

test('the privacy page says what is counted, in all 8 languages, while the statistics are on; without them it reads as before', async () => {
  const strip = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '')
  const dicts = Object.fromEntries(['zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'es'].map((l) => [l, JSON.parse(readFileSync(join(here, '..', 'i18n', `${l}.json`), 'utf8'))]))
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  for (const [lang, d] of Object.entries(dicts)) {
    const keys = ['privacy.stats.h', 'privacy.stats.p1', 'privacy.stats.p2', 'privacy.stats.p3', 'privacy.stats.p4', 'privacy.none.p_stats']
    for (const k of keys) assert.ok(d[k] && d[k].length > (k.endsWith('.h') ? 1 : 40), `${lang} ${k}`)
    // the numbers and names that must be the same in every language
    assert.match(d['privacy.stats.p2'], /30/, `${lang} 30 seconds`)
    assert.match(d['privacy.stats.p3'], /13/, `${lang} 13 months`)
    assert.match(d['privacy.stats.p1'], /utm_source/, lang)
    assert.match(d['privacy.stats.p4'], /Do Not Track/, lang)
    const on = strip(await (await routeWorld().call(`/privacy?lang=${lang}`)).text())
    assert.ok(on.includes(`<h2>${esc(d['privacy.stats.h'])}</h2>`), `${lang}: the section`)
    for (const k of ['privacy.stats.p1', 'privacy.stats.p2', 'privacy.stats.p3', 'privacy.stats.p4', 'privacy.none.p_stats']) assert.ok(on.includes(esc(d[k])), `${lang} ${k}`)
    assert.ok(!on.includes(esc(d['privacy.none.p'])), `${lang}: the old "no analytics" sentence is gone`)
    assert.ok(on.includes('2026-12-08'), `${lang}: the date`)
    const off = strip(await (await routeWorld({ BEHAVIOR_LOG: 'off' }).call(`/privacy?lang=${lang}`)).text())
    assert.ok(!off.includes(`<h2>${esc(d['privacy.stats.h'])}</h2>`) && !off.includes(esc(d['privacy.stats.p3'])), `${lang}: no section when off`)
    assert.ok(off.includes(esc(d['privacy.none.p'])), `${lang}: the old sentence when off`)
  }
  assert.match(dicts.en['privacy.stats.p4'], /made for kids/)
  assert.match(dicts.en['privacy.stats.p1'], /two dates in local storage/)
  assert.doesNotMatch(dicts.en['privacy.none.p_stats'], /no analytics or tracking scripts,/)
})

test('the watch page tells the beacon whether its video is marked made for kids; the markup carries the click sources', () => {
  const pages = readFileSync(join(here, '..', 'views', 'pages.tsx'), 'utf8')
  const search = readFileSync(join(here, '..', 'views', 'search.tsx'), 'utf8')
  assert.match(pages, /track: v\.made_for_kids !== 1/)
  for (const m of [/data-bh-key=\{`channel:\$\{ch\.channel_id\}`\}/, /data-bh-key=\{`\$\{e\.type\}:\$\{e\.slug\}`\}/, /data-bh-key=\{`series:\$\{s\.series_id\}`\}/, /class="watch__entities"[^>]*data-bh-src="chip"/, /class="watch__side" data-bh-src="related"/])
    assert.match(pages, m)
  assert.equal((search.match(/data-bh-src="search" data-bh-key=\{q\}/g) ?? []).length, 3)
})

test('the client counts only entrances the server knows', () => {
  const pub = (f) => readFileSync(join(here, '..', '..', 'public', f), 'utf8')
  const used = new Set()
  for (const f of ['app.js', 'ask-sheet.js', 'ai.js', 'search.js']) {
    for (const m of pub(f).matchAll(/track\(\{ t: 'a', k: (?:'([^']+)'|`([^`]+)`)/g)) used.add(m[1] ?? m[2])
    for (const m of pub(f).matchAll(/count\('(\w+)'\)/g)) used.add(m[1])
  }
  // a key as the client writes it: a template's ${...} is any text, and a bare prefix (count('fq') in the sheet) takes ":kind"
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const known = (k) => {
    const re = new RegExp(`^${k.split(/\$\{[^}]+\}/).map(esc).join('.+')}(?::.+)?$`)
    return M.ENTRY_KEYS.some((x) => re.test(x))
  }
  for (const k of used) assert.ok(known(k), k)
  for (const k of ['cs', 'cq', 'co', 'fq', 'ft', 'pq:search', 'ps:search']) assert.ok(used.has(k), k)
  assert.ok([...used].some((k) => k.startsWith('fo:')), 'fo')
})

// ---------------------------------------------------------------- the browser side (public/beacon.js on a fake page)

const beaconCode = (await build({ ...OPTS, entryPoints: [join(here, '..', '..', 'public', 'beacon.js')] })).outputFiles[0].text
let run = 0
const g = globalThis
const real = { document: g.document, window: g.window, localStorage: g.localStorage, location: g.location, addEventListener: g.addEventListener, navigator: Object.getOwnPropertyDescriptor(g, 'navigator') }
after(() => {
  for (const k of ['document', 'window', 'localStorage', 'location', 'addEventListener']) g[k] = real[k]
  if (real.navigator) Object.defineProperty(g, 'navigator', real.navigator)
})
/** Load public/beacon.js on a fake page (the fakes stay installed until the next page, so its listeners can be called).
 *  Returns what it sent, the page's storage and its listeners. */
async function page(o = {}) {
  const store = o.store ?? new Map()
  const sent = []
  const on = (map) => (type, fn) => void (map[type] ||= []).push(fn)
  const doc = { body: { dataset: { page: o.page ?? 'home', ...(o.kind === null ? {} : { bh: o.kind ?? 'home' }) } }, referrer: o.referrer ?? '', visibilityState: 'visible', prerendering: false, docListeners: {} }
  doc.addEventListener = on(doc.docListeners)
  doc.getElementById = (id) =>
    id === 'watch-data' && o.watch ? { textContent: JSON.stringify(o.watch) } : id === 'i18n-data' ? { textContent: JSON.stringify({ lang: o.lang ?? 'en', dict: {} }) } : null
  const nav = { doNotTrack: o.dnt ? '1' : null, globalPrivacyControl: !!o.gpc, sendBeacon: (url, blob) => (sent.push(blob.text().then((t) => ({ url, ...JSON.parse(t) }))), true) }
  const listeners = {}
  Object.defineProperty(g, 'navigator', { value: nav, configurable: true, writable: true })
  g.document = doc
  g.window = { innerWidth: o.width ?? 1440 }
  g.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) }
  g.location = { host: 'dharmatube.tv', search: o.search ?? '' }
  g.addEventListener = on(listeners)
  await import(`data:text/javascript;base64,${Buffer.from(`${beaconCode}\n// ${++run}`).toString('base64')}`)
  return { store, sent: () => Promise.all(sent), doc, listeners, stats: g.window.dtStats }
}

test('beacon.js: a page view at once with its kind, width, other site and tag; "first ever", then "first today", then nothing', async () => {
  const store = new Map()
  const a = await page({ store, kind: 'watch', page: 'watch', watch: { id: V1, track: true }, width: 390, referrer: 'https://www.google.com/search?q=heart+sutra', search: '?utm_source=Newsletter&x=1', lang: 'ja' })
  const [first] = await a.sent()
  assert.equal(first.url, '/api/b')
  assert.equal(first.l, 'ja')
  assert.deepEqual(first.e, [{ t: 'p', k: 'watch', n: 2, w: 390, r: 'www.google.com', u: 'Newsletter' }], 'the host only: no path, no query')
  const today = store.get('dt:bh:day')
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(store.get('dt:bh:first'), today)
  const b = await page({ store, kind: 'teacher', page: 'entity', referrer: 'https://dharmatube.tv/v/videoAAAAAA' })
  assert.deepEqual((await b.sent())[0].e, [{ t: 'p', k: 'teacher', n: 0, w: 1440, r: '', u: '' }], 'this site is no other site')
  store.set('dt:bh:day', '2026-01-01') // another day
  const c = await page({ store })
  assert.equal((await c.sent())[0].e[0].n, 1, 'first today, not new')
  // a browser whose lists start on an earlier day was here before it was first counted: returning, not new
  const lists = (t) => JSON.stringify({ v: 1, history: [{ id: V1, t }], later: [], follows: [], signals: { channels: {}, entities: {} } })
  const d = await page({ store: new Map([['dt:v1', lists(Date.now() - 3 * 86_400_000)]]) })
  assert.equal((await d.sent())[0].e[0].n, 1)
  assert.equal(d.store.get('dt:bh:first'), 'before')
  // lists made today (a first page that counted nothing, a video not known to be not made for kids): still new
  const e = await page({ store: new Map([['dt:v1', lists(Date.now())]]) })
  assert.equal((await e.sent())[0].e[0].n, 2)
  const f = await page({ store: new Map([['dt:v1', '{"lang":"ja"}']]) })
  assert.equal((await f.sent())[0].e[0].n, 2)
})

test('beacon.js sends nothing with Do Not Track or GPC, without a kind (statistics off), or on a video not known to be not made for kids', async () => {
  for (const o of [{ dnt: true }, { gpc: true }, { kind: null }, { page: 'watch', kind: 'watch', watch: { id: V1, kids: true, track: false } }, { page: 'watch', kind: 'watch', watch: { id: V1, kids: false, track: false } }]) {
    const p = await page(o)
    assert.deepEqual(await p.sent(), [], JSON.stringify(o))
    assert.equal(p.store.size, 0, 'nothing kept in storage either')
    assert.equal(p.doc.docListeners.click, undefined, 'no click listener')
  }
})

test('beacon.js: a search click is kept until the opened video\'s page says it is not made for kids, then sent with that page view', async () => {
  const store = new Map()
  const s = await page({ store, kind: 'search', page: 'search' })
  await s.sent()
  // a click on the second result of page 2 (offset 24)
  const box = { dataset: { bhSrc: 'search', bhKey: 'heart sutra', bhOffset: '24' } }
  const cards = [{}, {}, {}]
  box.querySelectorAll = () => cards
  const link = { getAttribute: () => `/v/${V2}`, closest: (sel) => (sel === '[data-bh-src]' ? box : sel === '[data-video-id]' ? cards[1] : null) }
  s.doc.docListeners.click[0]({ type: 'click', target: { closest: () => link } })
  const kept = JSON.parse(store.get('dt:bh:go'))
  assert.deepEqual(kept.map(({ at, ...x }) => x), [{ src: 'search', k: 'heart sutra', target: V2, pos: 26 }])
  // the video turns out to be made for kids: its page sends nothing, and the click stays until it expires
  const kids = await page({ store, kind: 'watch', page: 'watch', watch: { id: V2, track: false } })
  assert.deepEqual(await kids.sent(), [])
  // its page loads and may count: the click goes with the page view, and leaves storage
  const v = await page({ store, kind: 'watch', page: 'watch', watch: { id: V2, track: true } })
  assert.deepEqual((await v.sent())[0].e.slice(0, 1), [{ t: 'c', src: 'search', k: 'heart sutra', target: V2, pos: 26 }])
  assert.equal(store.has('dt:bh:go'), false)
  // an old click is not counted
  store.set('dt:bh:go', JSON.stringify([{ src: 'search', k: 'x', target: V3, pos: 1, at: Date.now() - 10 * 60_000 }]))
  const late = await page({ store, kind: 'watch', page: 'watch', watch: { id: V3, track: true } })
  assert.deepEqual((await late.sent())[0].e.map((e) => e.t), ['p'])
})

test('beacon.js: a name under a talk is counted at once, from a page that may count', async () => {
  const p = await page({ kind: 'watch', page: 'watch', watch: { id: V1, track: true } })
  await p.sent()
  const box = { dataset: { bhSrc: 'chip' } }
  const link = { getAttribute: () => '/text/%E5%BF%83%E7%BB%8F', closest: (sel) => (sel === '[data-bh-src]' ? box : null) }
  p.doc.docListeners.click[0]({ type: 'click', target: { closest: () => link } })
  const all = await p.sent()
  assert.deepEqual(all.at(-1).e, [{ t: 'c', src: 'chip', k: 'text:心经', target: V1, pos: 0 }])
})
