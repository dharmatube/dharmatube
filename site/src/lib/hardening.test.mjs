// Launch hardening: canonical addresses and structured data (seo.ts), one address per page (paths.ts), https only
// (https.ts), per-visitor limits (rate.ts), the IPv6 bucket (ai/guard.ts ipBucket). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'
import { SITE_NAME } from './brand.ts'

const { Hono } = await import('hono')
const { canonicalUrl, channelLd, channelShareImage, entityLd, homeLd, isoDuration, jsonLdText, videoLd, videoShareImage } = await import('./seo.ts')
const { trailingSlash } = await import('./paths.ts')
const { httpsOnly } = await import('./https.ts')
const { botOf, botOver, deltaFor, overRate, RATE_UNITS, rateClasses, rateLimitOf } = await import('./rate.ts')
const { ipBucket } = await import('../ai/guard.ts')

const O = 'https://dharmatube.example'

test('canonical address: only the parameters a page reads, defaults and tracking dropped, in a fixed order', () => {
  assert.equal(canonicalUrl(O, '/?utm_source=x&lang=zh'), `${O}/`)
  assert.equal(canonicalUrl(O, '/search?page=1&q=%20metta%20&fbclid=1&lang=th'), `${O}/search?q=metta`)
  assert.equal(canonicalUrl(O, '/search?sort=new&q=metta&date=week&len=x&tradition=theravada&type=qa&page=3'), `${O}/search?q=metta&tradition=theravada&type=qa&sort=new&date=week&page=3`)
  assert.equal(canonicalUrl(O, '/text/heart-sutra?ref=x&spoken=th&tradition=mahayana&page=2'), `${O}/text/heart-sutra?spoken=th&tradition=mahayana&page=2`)
  assert.equal(canonicalUrl(O, '/teacher/ajahn-chah?spoken=thai-long'), `${O}/teacher/ajahn-chah`)
  assert.equal(canonicalUrl(O, '/v/abcdefghijk?t=30'), `${O}/v/abcdefghijk`)
  assert.equal(canonicalUrl(O, '/series/s1?page=2'), `${O}/series/s1?page=2`)
})

test('structured data: VideoObject with an ISO duration, the home graph, every "<" escaped', () => {
  assert.equal(isoDuration(3725), 'PT1H2M5S')
  assert.equal(isoDuration(45), 'PT45S')
  assert.equal(isoDuration(null), undefined)
  const v = videoLd({ url: `${O}/v/abcdefghijk`, id: 'abcdefghijk', title: 'Heart Sutra </script>', published: '2026-01-01T00:00:00Z', durationSec: 600, thumbnails: ['x', 'x'], channel: { name: 'Example Monastery', url: `${O}/c/@x` } })
  assert.equal(v['@type'], 'VideoObject')
  assert.deepEqual(v.thumbnailUrl, ['x'])
  const text = jsonLdText([v, ...homeLd(O, 'Buddhist teachings')])
  assert.ok(!text.includes('<'), 'no "<" survives')
  assert.ok(text.includes(`"name":${JSON.stringify(SITE_NAME)}`))
  assert.equal(videoShareImage('abcdefghijk', null).width, 480)
  assert.equal(videoShareImage('abcdefghijk', 'https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg').width, 1280)
})

test('structured data of channel and entity pages: a CollectionPage with breadcrumbs; the channel picture as a square preview', () => {
  const pic = 'https://yt3.ggpht.com/QIZD6Q49yqqufO8Zw=s88-c-k-c0x00ffffff-no-rj'
  assert.deepEqual(channelShareImage(pic, 'A Monastery'), { url: 'https://yt3.ggpht.com/QIZD6Q49yqqufO8Zw=s800-c-k-c0x00ffffff-no-rj', width: 800, height: 800, alt: 'A Monastery' })
  assert.equal(channelShareImage('https://example.com/x.png'), undefined)
  assert.equal(channelShareImage(null), undefined)
  const [page, crumbs] = channelLd(O, `${O}/c/@a`, { name: 'A Monastery', description: '12 talks', image: 'https://yt3.ggpht.com/x=s800', youtube: 'https://www.youtube.com/@a' })
  assert.equal(page['@type'], 'CollectionPage')
  assert.equal(page.isPartOf['@id'], `${O}/#website`)
  assert.equal(page.relatedLink, 'https://www.youtube.com/@a')
  assert.deepEqual(crumbs.itemListElement.map((x) => x.name), [SITE_NAME, 'A Monastery'])
  const [t, tc] = entityLd(O, `${O}/teacher/ajahn-chah`, { name: 'Ajahn Chah', type: 'teacher', alternateName: 'หลวงพ่อชา', index: 'Teachers' })
  assert.deepEqual(t.about, { '@type': 'Person', name: 'Ajahn Chah', alternateName: 'หลวงพ่อชา' })
  assert.deepEqual(tc.itemListElement.map((x) => x.item), [`${O}/`, `${O}/teachers`, `${O}/teacher/ajahn-chah`])
  assert.equal(entityLd(O, `${O}/text/heart-sutra`, { name: 'Heart Sutra', type: 'text', index: 'Texts' })[0].about['@type'], 'CreativeWork')
  assert.equal(entityLd(O, `${O}/practice/metta`, { name: 'Metta', type: 'practice', index: 'Subjects' })[1].itemListElement[1].item, `${O}/topics`)
})

test('one address per page: a trailing slash answers 301 without it, the query kept, never another host', async () => {
  const app = new Hono()
  app.use('*', trailingSlash)
  app.get('*', (c) => c.text('ok'))
  const r = await app.request('https://dharmatube.example/about/?lang=zh')
  assert.equal(r.status, 301)
  assert.equal(r.headers.get('location'), 'https://dharmatube.example/about?lang=zh')
  const evil = await app.request('https://dharmatube.example//evil.example/')
  assert.equal(new URL(evil.headers.get('location')).host, 'dharmatube.example')
  assert.equal((await app.request('https://dharmatube.example/')).status, 200)
})

test('https only: http answers 308, https carries HSTS, local development is left alone', async () => {
  const app = new Hono()
  app.use('*', httpsOnly)
  app.get('*', (c) => c.text('ok'))
  const r = await app.request('http://dharmatube.example/x?y=1', {}, {})
  assert.equal(r.status, 308)
  assert.equal(r.headers.get('location'), 'https://dharmatube.example/x?y=1')
  const s = await app.request('https://dharmatube.example/x', {}, {})
  assert.match(s.headers.get('strict-transport-security'), /max-age=31536000/)
  assert.equal((await app.request('http://127.0.0.1:8799/x', {}, {})).status, 200)
  assert.equal((await app.request('http://100.64.0.1:8799/x', {}, {})).status, 200, 'a Tailscale address is local')
  assert.equal((await app.request('http://192.168.1.20:8799/x', {}, {})).status, 200, 'a home-network address is local')
  assert.equal((await app.request('http://100.20.1.1/x', {}, {})).status, 308, 'a public 100.x address is not')
  const canon = await app.request('https://dharmatube.example.workers.dev/v/abc?x=1', {}, { SITE_ORIGIN: 'https://dharmatube.example' })
  assert.equal(canon.status, 301)
  assert.equal(canon.headers.get('location'), 'https://dharmatube.example/v/abc?x=1')
  assert.match(canon.headers.get('strict-transport-security') ?? '', /max-age=31536000/, 'the 301 from www. or workers.dev carries HSTS too')
  // a path that starts with two slashes stays a path on the canonical host (it used to resolve to another host: an open
  // redirect on www. and the workers.dev address)
  for (const host of ['dharmatube.example.workers.dev', 'www.dharmatube.example']) {
    for (const path of ['//evil.example/x?y=1', '//evil.example', '/\\evil.example/', '///evil.example/', '/%2F%2Fevil.example/']) {
      const r = await app.request(`https://${host}${path}`, {}, { SITE_ORIGIN: 'https://dharmatube.example' })
      const loc = r.headers.get('location') ?? ''
      assert.equal(r.status, 301, `${host}${path}`)
      assert.equal(new URL(loc).host, 'dharmatube.example', `${host}${path} -> ${loc}`)
    }
  }
})

test('per-visitor limits: classes by path, units per class, the first class over refuses, a broken binding lets through', async () => {
  const sp = (s) => new URLSearchParams(s)
  assert.deepEqual(rateClasses('GET', '/search', sp('q=metta')), ['search', 'pages'])
  assert.deepEqual(rateClasses('GET', '/search', sp('')), ['pages'])
  assert.deepEqual(rateClasses('GET', '/api/search/semantic', sp('q=x')), ['search', 'pages'])
  assert.deepEqual(rateClasses('GET', '/text/heart-sutra', sp('spoken=th')), ['heavy', 'pages'])
  assert.deepEqual(rateClasses('GET', '/text/heart-sutra', sp('')), ['pages'])
  assert.deepEqual(rateClasses('POST', '/api/agent', sp('')), [], 'the AI endpoints have their own daily limits')
  assert.deepEqual(rateClasses('POST', '/admin/embed', sp('')), [])
  assert.equal(rateLimitOf({}, 'pages'), 180)
  assert.equal(rateLimitOf({ RATE_SEARCH_PER_MIN: '0' }, 'search'), 0)
  assert.equal(deltaFor(60), RATE_UNITS / 60)
  const counts = new Map()
  const rate = { async limit({ key, delta }) { counts.set(key, (counts.get(key) ?? 0) + delta); return { success: counts.get(key) <= RATE_UNITS } } }
  let over = null
  for (let i = 0; i < 61 && !over; i++) over = await overRate(rate, {}, '2001:db8::1', ['search', 'pages'])
  assert.equal(over, 'search', 'the 61st new search in a minute')
  assert.equal(await overRate({ limit: async () => { throw new Error('x') } }, {}, '1.2.3.4', ['pages']), null)
  assert.equal(await overRate(undefined, {}, '1.2.3.4', ['pages']), null)
})

test('the IPv6 bucket: one /64 is one key however it is written', () => {
  assert.equal(ipBucket('2001:db8::1:2:3:4'), '2001:db8:0:0::/64')
  assert.equal(ipBucket('2001:0db8:0000:0000:ffff::1'), '2001:db8:0:0::/64')
  assert.equal(ipBucket('::ffff:1.2.3.4'), '1.2.3.4')
  assert.equal(ipBucket('203.0.113.9'), '203.0.113.9')
})

test('the default link-preview picture exists at the size the pages name (og:image /brand/share.png, 1200 x 630)', async () => {
  const { readFileSync } = await import('node:fs')
  const png = readFileSync(new URL('../../public/brand/share.png', import.meta.url))
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630])
  const layout = readFileSync(new URL('../views/layout.tsx', import.meta.url), 'utf8')
  assert.match(layout, /brandAsset\('\/brand\/share\.png'\)}`, width: 1200, height: 630/)
})

test('a named crawler is counted as one visitor whatever its addresses; people are not', async () => {
  assert.equal(botOf('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)'), 'claudebot')
  assert.equal(botOf('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)'), 'gptbot')
  assert.equal(botOf('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1'), null)
  const seen = new Map()
  const rate = { limit: async ({ key, delta }) => { const n = (seen.get(key) ?? 0) + delta; seen.set(key, n); return { success: n <= RATE_UNITS } } }
  const ua = 'compatible; GPTBot/1.3'
  let refused = 0
  for (let i = 0; i < 30; i++) if (await overRate(rate, {}, `10.0.${i}.1`, ['pages'], ua)) refused++
  assert.equal(refused, 10, '20 a minute by default: the 21st to 30th are refused, each from a new address')
  assert.equal(await overRate(rate, {}, '10.9.9.9', ['pages'], 'Mozilla/5.0 Safari'), null, 'a person is not in the crawler count')
  assert.equal(await overRate(rate, { RATE_BOT_PER_MIN: '0' }, '10.9.9.8', ['pages'], ua), null, '"0": crawlers are counted per address only')
})

test('the KV brake for named crawlers: one uncached page per slot for each crawler, people never', async () => {
  const store = new Map()
  const kv = { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) }
  const ua = 'compatible; ClaudeBot/1.0'
  const t0 = 1_800_000_000_000
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '6' }, ua, t0), false, 'the first page of a slot passes')
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '6' }, ua, t0 + 3000), true, 'the next within 10 s is refused')
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '6' }, 'compatible; GPTBot/1.3', t0 + 3000), false, 'another crawler has its own slot')
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '6' }, ua, t0 + 10_000), false, 'the next slot passes')
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '6' }, 'Mozilla/5.0 Safari', t0), false, 'a person is never in it')
  assert.equal(await botOver(kv, { RATE_BOT_PER_MIN: '0' }, ua, t0 + 3000), false, '"0" turns it off')
  assert.equal(await botOver({ get: async () => { throw new Error('kv') }, put: async () => {} }, {}, ua, t0), false, 'a failing KV lets the page through')
})
