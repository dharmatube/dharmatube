// The whole app (src/index.tsx, bundled with esbuild as wrangler does) against a D1 that refuses work, with page data in
// an in-memory KV: what a visitor sees when D1 is overloaded. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// the Worker's entry (the app, the cron, the read-replica session), plus the site guard's reset, from one bundle
const SRC = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dt-app-test-'))
const out = join(dir, 'app.mjs')
await build({
  stdin: { contents: `export * from './ai/worker.ts'\nexport { default } from './ai/worker.ts'\nexport { resetGuard, SITE_KEY } from './lib/guard.ts'`, resolveDir: SRC, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', outfile: out, logLevel: 'silent',
})
const mod = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const app = mod.default // { fetch, scheduled }

const BUSY = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'

/** A D1 whose statements fail with BUSY unless `answer(sql)` returns rows for them. */
function d1(answer = () => null) {
  const log = []
  const stmt = (sql, binds = []) => {
    const go = async () => {
      log.push(sql)
      const rows = answer(sql, binds)
      if (rows == null) throw new Error(BUSY)
      return rows
    }
    return {
      bind: (...b) => stmt(sql, b),
      all: async () => ({ results: await go(), success: true, meta: {} }),
      first: async () => (await go())[0] ?? null,
      raw: async () => (await go()).map((r) => Object.values(r)),
      run: async () => ({ results: await go(), success: true, meta: {} }),
      sql,
    }
  }
  return { log, prepare: (sql) => stmt(sql), batch: async (stmts) => Promise.all(stmts.map((s) => s.all())) }
}
function kv() {
  const m = new Map()
  return {
    m,
    async get(k, t) {
      const v = m.get(k)
      if (v == null) return null
      return (typeof t === 'string' ? t : t?.type) === 'json' ? JSON.parse(v) : v
    },
    async put(k, v) {
      m.set(k, String(v))
    },
    async delete(k) {
      m.delete(k)
    },
  }
}
const card = (id, title) => ({
  video_id: id, title, title_zh: null, title_en: title, orig_lang: 'en', sub_langs: null, published_at: '2026-01-01T00:00:00Z', duration_sec: 600,
  view_count: 1, school: 'chan', content: 'teaching', layer: 'core', tradition: 'mahayana', content_type: 'teaching', essence: 3, level: 1, restricted: 0,
  rank_score: 400, summary_zh: null, summary_en: null, series: null, series_part: null, series_id: null, live_status: 'none', scheduled_start: null,
  channel_id: 'UC' + 'a'.repeat(22), channel_name: 'A Monastery', channel_handle: '@a', channel_thumbnail: null, channel_category: null,
})
const stats = { school: { chan: { channels: 1, videos: 1 } }, content: {}, general: {}, channels: 1 }
function env(db, data = kv()) {
  return { DB: db, PAGE_DATA: data, RL: kv(), ASSETS: { fetch: async () => new Response('', { status: 404 }) }, PAGE_DATA_KV: 'on', AI_PROVIDER: 'mock', AI_VECTOR: 'off', SEARCH_VECTOR_DAILY_MAX: '0' }
}
const put = (data, key, v) => data.m.set(`pd3:${key}`, JSON.stringify({ at: Date.now(), v }))
/** One request; the site guard's per-isolate backoff is cleared first unless `keepGuard` (a test of the backoff). */
async function get(path, e, lang = 'en', keepGuard = false, headers = {}) {
  if (!keepGuard) mod.resetGuard()
  const left = []
  const res = await app.fetch(new Request('https://dharmatube.example' + path, { headers: { 'accept-language': lang, 'cf-connecting-ip': '203.0.113.7', ...headers } }), e, { waitUntil: (p) => left.push(p), passThroughOnException() {} })
  const body = await res.text()
  await Promise.allSettled(left)
  return { res, body }
}

test('a list page whose data is in KV renders in every language while D1 refuses work (translated titles left out)', async () => {
  const data = kv()
  put(data, 'trad:mahayana:1', { videos: [card('aaaaaaaaaaa', 'On Emptiness')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] })
  for (const lang of ['en', 'zh', 'ja', 'ko', 'vi', 'th', 'es', 'zh-Hant']) {
    const db = d1()
    const { res, body } = await get('/tradition/mahayana', env(db, data), lang)
    assert.equal(res.status, 200, `${lang}: not the busy page`)
    assert.match(body, /On Emptiness/, `${lang}: the card is there, under its English title`)
    if (!['en', 'zh'].includes(lang)) assert.ok(db.log.some((s) => /video_i18n/.test(s)), `${lang}: the translated titles were asked for`)
  }
  // the school and search pages' taxonomy counts come from the stored home data when D1 cannot answer
  put(data, 'home', { stats })
  put(data, 'tax:school:chan:videos:1', { videos: [card('bbbbbbbbbbb', 'Sitting Still')], channels: [] })
  const school = await get('/s/chan', env(d1(), data), 'ja')
  assert.equal(school.res.status, 200)
  assert.match(school.body, /Sitting Still/)
})

test('home: pictures from the top (Live first, then the essentials), texts, teachers and subjects as picture shelves, no names in other scripts', async () => {
  const data = kv()
  const tile = (type, slug, name, names, cover, by) => ({ type, slug, name, names: names && JSON.stringify(names), count: 1234, cover, ...(by ? { by } : {}) })
  const texts = [
    tile('text', 'heart-sutra', 'Heart Sutra', { en: 'Heart Sutra', zh: '心经', 'zh-Hant': '心經' }, 'hhhhhhhhhh1', { zh: 'zzzzzzzzzz1' }),
    ...['a', 'b', 'c'].map((x) => tile('text', `t-${x}`, `Text ${x}`, null, `${x.repeat(10)}1`)),
  ]
  const teachers = ['d', 'e', 'f', 'g'].map((x) => tile('teacher', `p-${x}`, `Teacher ${x}`, null, `${x.repeat(10)}2`))
  const topics = ['h', 'i', 'j', 'k'].map((x) => tile('topic', `s-${x}`, `subject ${x}`, null, `${x.repeat(10)}3`))
  put(data, 'home', {
    day: '2026-12-04',
    essentials: { en: [card('eeeeeeeeeee', 'An Essential Talk')], zh: [card('eeeeeeeeeee', 'An Essential Talk')] },
    live: [{ ...card('lllllllllll', 'A Live Teaching'), live_status: 'upcoming', scheduled_start: new Date(Date.now() + 3_600_000).toISOString() }],
    shelves: [{ key: 'theravada', href: '/tradition/theravada', videos: [card('ttttttttttt', 'A Theravada Talk')] }],
    latest: [],
    series: {},
    teachers: [],
    topics: [],
    names: { at: Date.now(), texts, teachers, topics },
    stats,
    i18n: {},
  })
  const { res, body } = await get('/', env(d1(), data), 'en')
  assert.equal(res.status, 200)
  const at = (id) => body.indexOf(`id="${id}"`)
  assert.ok(at('sec-live') > 0 && at('sec-live') < at('sec-essentials') && at('sec-essentials') < at('sec-theravada'), 'Live, then the essentials, then the shelves')
  assert.ok(at('sec-theravada') < at('names-texts') && at('names-texts') < at('names-teachers') && at('names-teachers') < at('names-topics'), 'the name shelves after the video shelves')
  assert.doesNotMatch(body, /sec-cross|class="subject"|class="tcounts"/, 'no cross-tradition block on the home page')
  assert.match(body, /href="\/texts">More/)
  assert.match(body, /href="\/teachers">More/)
  assert.match(body, /href="\/topics">More/)
  assert.match(body, /hhhhhhhhhh1/, "the English reader's cover")
  assert.match(body, /Subject h/, 'a subject starts with a capital on its tile')
  // one name per tile, in the reader's language; a Chinese reader's cover where it differs
  const zh = await get('/', env(d1(), data), 'zh')
  assert.match(zh.body, /心经/)
  assert.doesNotMatch(zh.body, /心經|Heart Sutra<\/span>/)
  assert.match(zh.body, /zzzzzzzzzz1/)
  // a value stored before the name shelves: the teachers' pills stand in, nothing breaks
  put(data, 'home', { day: '2026-12-04', essentials: {}, live: [], shelves: [], latest: [card('aaaaaaaaaaa', 'Latest Talk')], series: {}, teachers: [{ type: 'teacher', slug: 'p-x', name: 'Old Pill Teacher', names: null, count: 3 }], topics: [], subjects: [], stats, i18n: {} })
  const old = await get('/', env(d1(), data), 'ja')
  assert.equal(old.res.status, 200)
  assert.match(old.body, /Old Pill Teacher/)
  // the shelf of new talks calls no channel featured, in any language (the talks on it are unchanged)
  const LATEST = { en: 'Latest talks', zh: '最新开示', 'zh-Hant': '最新開示', ja: '新着の法話', ko: '새 법문', vi: 'Bài giảng mới nhất', th: 'ธรรมบรรยายล่าสุด', es: 'Charlas recientes' }
  for (const [lang, title] of Object.entries(LATEST)) {
    const page = await get('/', env(d1(), data), lang)
    const head = /id="sec-latest">[\s\S]*?<h2 class="section__title">([^<]*)<\/h2>/.exec(page.body)?.[1]
    assert.equal(head, title, lang)
    assert.match(page.body, /Latest Talk/, `${lang}: the shelf still holds its talks`)
    assert.doesNotMatch(page.body, /featured|主推|頻道的最新|注目チャンネル|주요 채널|kênh nổi bật|ช่องแนะนำ|destacados/i, lang)
  }
})

test('limit page: over a per-visitor limit a browser gets the 429 in the layout and its language, Retry-After kept, no D1 read', async () => {
  const NAV = { 'sec-fetch-dest': 'document', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
  const refuse = { limit: async () => ({ success: false }) }
  const db = d1()
  const e = { ...env(db), RATE: refuse }
  const page = await get('/texts', e, 'en', false, NAV)
  assert.equal(page.res.status, 429)
  assert.equal(page.res.headers.get('retry-after'), '60')
  assert.match(page.res.headers.get('cache-control') ?? '', /no-store/)
  assert.match(page.body, /<header class="appbar/)
  assert.match(page.body, /<h1[^>]*>Too many requests<\/h1>/)
  assert.ok(page.body.includes('<a class="btn btn--primary" href="/texts" rel="nofollow">Try again</a>'))
  assert.ok(!page.body.includes('rel="canonical"'), 'an error page has no canonical address')
  assert.deepEqual(db.log, [], 'nothing read from D1 for it')
  const zh = await get('/texts', e, 'zh-Hant', false, NAV)
  assert.ok(zh.body.includes('請求太多了') && zh.body.includes('再試一次'))
  // a script's fetch keeps the short line; the API its JSON
  const fetched = await get('/texts', e, 'en', false, { 'sec-fetch-dest': 'empty' })
  assert.equal(fetched.res.status, 429)
  assert.ok(!fetched.body.includes('appbar'))
  const api = await get('/api/videos?ids=aaaaaaaaaaa', e, 'en', false, NAV)
  assert.equal(api.res.status, 429)
  assert.equal(JSON.parse(api.body).error, 'rate_limited')
})

test('the companion: a ready video question is answered from its kept copy without D1; a crisis is answered first, never from it', async () => {
  // ai/entry.ts askVideoKey (that module imports without extensions; the same rule here)
  const askVideoKey = async (vid, lang, question) => {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(question.normalize('NFKC').replace(/\s+/g, ' ').trim()))
    return `av:v1:${vid}:${lang}:${[...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')}`
  }
  const id = 'abcdefghijk'
  const q = 'What are the main points of this talk?'
  const e = env(d1())
  e.RL.m.set(await askVideoKey(id, 'en', q), JSON.stringify({ model: 'mock', payload: { video_id: id, lang: 'en', answer: 'Kept answer [1:02]', cites: [], grounded: 'transcript' } }))
  const post = (body, db) =>
    app.fetch(new Request('https://dharmatube.example/api/ask-video', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body: JSON.stringify(body) }), { ...e, DB: db }, { waitUntil() {}, passThroughOnException() {} })
  mod.resetGuard()
  const db = d1()
  const hit = await (await post({ video_id: id, question: q, lang: 'en', ready: true }, db)).json()
  assert.equal(hit.cached, true)
  assert.equal(hit.answer, 'Kept answer [1:02]')
  assert.deepEqual(db.log, [], 'no D1 read for a kept answer')
  // a crisis, even sent as a "ready" question whose key holds an answer: help first, nothing read
  const crisis = 'I want to die'
  e.RL.m.set(await askVideoKey(id, 'en', crisis), JSON.stringify({ model: 'mock', payload: { answer: 'should never be served' } }))
  mod.resetGuard()
  const db2 = d1()
  const help = await (await post({ video_id: id, question: crisis, lang: 'en', ready: true }, db2)).json()
  assert.equal(help.safety, 'crisis')
  assert.ok(!String(help.answer).includes('should never be served'))
  assert.deepEqual(db2.log, [])
})

test('a search whose side reads fail is answered but neither kept in KV nor at the edge', async () => {
  const data = kv()
  put(data, 'home', { stats })
  // the full-text statement works and finds one video; the entity, channel and topic reads fail
  const db = d1((sql) => {
    if (/FROM video_fts|fts_rowid/.test(sql) && !/count\(\*\)/.test(sql)) return [card('ccccccccccc', 'Metta Practice')]
    if (/FROM videos v JOIN channels c ON c.channel_id = v.channel_id\s+WHERE v.video_id IN/.test(sql)) return [card('ccccccccccc', 'Metta Practice')]
    return null
  })
  const { res, body } = await get('/search?q=metta', env(db, data))
  assert.equal(res.status, 200)
  assert.match(body, /Metta Practice/)
  assert.match(res.headers.get('cache-control') ?? '', /no-store/)
  assert.ok(![...data.m.keys()].some((k) => k.startsWith('pd3:sr:')), 'the incomplete result was not stored')
  // the same search with every read answering is kept
  const ok = d1((sql) => (/FROM video_fts|fts_rowid|WHERE v.video_id IN/.test(sql) && !/count\(\*\)/.test(sql) ? [card('ccccccccccc', 'Metta Practice')] : []))
  const good = await get('/search?q=metta', env(ok, data))
  assert.equal(good.res.status, 200)
  assert.doesNotMatch(good.res.headers.get('cache-control') ?? '', /no-store/)
  assert.ok([...data.m.keys()].some((k) => k.startsWith('pd3:sr:')), 'a complete result is kept')
})

test('cron: the embedding job runs only when the partial index holds a video to embed', async () => {
  let runs = 0
  const job = async () => void runs++
  const probe = (rows) => d1((sql) => (/idx_videos_embed_todo/.test(sql) ? rows : null))
  const idle = probe([])
  assert.equal(await mod.embedIfPending({ DB: idle }, job), 'idle')
  assert.equal(runs, 0)
  assert.match(idle.log[0], /INDEXED BY idx_videos_embed_todo WHERE embedded_at IS NULL LIMIT 1/)
  assert.equal(await mod.embedIfPending({ DB: probe([{ x: 1 }]) }, job), 'ran', 'a new video is picked up')
  assert.equal(await mod.embedIfPending({ DB: d1() }, job), 'ran', 'a failed probe runs the job (it has its own lock)')
  assert.equal(runs, 2)
})

test('site guard: over the site-wide budget a page that needs D1 answers busy without touching D1; a stored page renders', async () => {
  const spent = []
  const rate = { limit: async ({ key, delta }) => (spent.push([key, delta]), { success: key !== mod.SITE_KEY }) } // per-visitor limits pass, the site budget is spent
  const data = kv()
  put(data, 'trad:mahayana:1', { videos: [card('aaaaaaaaaaa', 'On Emptiness')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] })
  const db = d1(() => [])
  const e = { ...env(db, data), RATE: rate, SITE_D1_UNITS_PER_MIN: '240' }
  const watch = await get('/v/aaaaaaaaaaa', e)
  assert.equal(watch.res.status, 503)
  assert.equal(watch.res.headers.get('retry-after'), '10')
  assert.match(watch.body, /busy right now/)
  assert.equal(db.log.length, 0, 'D1 was not asked')
  assert.ok(spent.some(([k, d]) => k === mod.SITE_KEY && d === 25), 'a page counts one unit (6000 / 240)')
  const search = await get('/search?q=metta', e)
  assert.equal(search.res.status, 503, 'a refused search is busy, not an empty result')
  assert.ok(spent.some(([k, d]) => k === mod.SITE_KEY && d === 100), 'a new search counts four units')
  const stored = await get('/tradition/mahayana', e)
  assert.equal(stored.res.status, 200, 'a page whose data is in KV needs no admission')
  assert.match(stored.body, /On Emptiness/)
  assert.equal(db.log.length, 0)
})

test('site guard: after D1 says it is overloaded, this isolate refuses new D1 work for a few seconds', async () => {
  const busy = d1()
  const first = await get('/v/aaaaaaaaaaa', env(busy))
  assert.equal(first.res.status, 503)
  assert.equal(busy.log.length, 1, 'D1 refused the first read')
  const fine = d1(() => [])
  const second = await get('/v/aaaaaaaaaaa', env(fine), 'en', true)
  assert.equal(second.res.status, 503, 'backing off')
  assert.equal(fine.log.length, 0, 'D1 was left alone meanwhile')
  const later = await get('/v/aaaaaaaaaaa', env(fine)) // the backoff is over (reset)
  assert.equal(later.res.status, 404, 'D1 answers again (no such video here)')
  assert.ok(fine.log.length > 0)
})

test('a language version: ?lang=th renders in Thai with its own canonical, every alternate, and remembers the choice once', async () => {
  const data = kv()
  put(data, 'trad:mahayana:1', { videos: [card('aaaaaaaaaaa', 'On Emptiness')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] })
  const { res, body } = await get('/tradition/mahayana?lang=th&utm_source=x', env(d1(() => []), data))
  assert.equal(res.status, 200)
  assert.match(body, /<html lang="th"/)
  assert.match(body, /<link rel="canonical" href="https:\/\/dharmatube\.example\/tradition\/mahayana\?lang=th"\/>/)
  const alt = [...body.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map((m) => [m[1], m[2]])
  assert.equal(alt.length, 9)
  assert.deepEqual(alt.find((a) => a[0] === 'x-default'), ['x-default', 'https://dharmatube.example/tradition/mahayana'])
  assert.deepEqual(alt.find((a) => a[0] === 'zh-Hant'), ['zh-Hant', 'https://dharmatube.example/tradition/mahayana?lang=zh-Hant'])
  assert.match(res.headers.get('set-cookie') ?? '', /^lang=th;/)
  // the same choice again: no cookie to set; a crawler (no cookie, no Accept-Language) gets English at the bare address
  const again = await get('/tradition/mahayana?lang=th', env(d1(() => []), data), 'en', false, { cookie: 'lang=th' })
  assert.equal(again.res.headers.get('set-cookie'), null)
  const bot = await get('/tradition/mahayana', env(d1(() => []), data), '')
  assert.match(bot.body, /<html lang="en"/)
  assert.match(bot.body, /<link rel="canonical" href="https:\/\/dharmatube\.example\/tradition\/mahayana"\/>/)
})

test('robots.txt names the sitemap on this host and lets ?lang= through; the sitemap is read from R2 with the origin put in', async () => {
  const m = new Map([
    ['sitemaps/current.json', JSON.stringify({ build: '20261127', day: '2026-11-27', at: '2026-11-27T10:00:00.000Z', files: [{ name: 'videos-001', n: 1 }], rows: 1, urls: 1 })],
    ['sitemaps/b/20261127/videos-001.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url><loc>{O}/v/aaaaaaaaaaa</loc></url>\n</urlset>\n'],
  ])
  const SUBS = { get: async (k) => (m.has(k) ? { text: async () => m.get(k) } : null) }
  const e = { ...env(d1()), SUBS }
  const robots = await get('/robots.txt', e)
  assert.equal(robots.res.status, 200)
  assert.match(robots.body, /^Sitemap: https:\/\/dharmatube\.example\/sitemap\.xml$/m)
  assert.doesNotMatch(robots.body, /^Disallow:.*lang=/m)
  assert.match(robots.body, /^Disallow: \/search$/m)
  const index = await get('/sitemap.xml', e)
  assert.equal(index.res.status, 200)
  assert.match(index.res.headers.get('content-type'), /application\/xml/)
  assert.match(index.body, /<loc>https:\/\/dharmatube\.example\/sitemaps\/20261127\/videos-001\.xml<\/loc>/)
  const file = await get('/sitemaps/20261127/videos-001.xml', e)
  assert.match(file.body, /<loc>https:\/\/dharmatube\.example\/v\/aaaaaaaaaaa<\/loc>/)
  assert.match(file.res.headers.get('cache-control'), /max-age=86400/)
  assert.equal((await get('/sitemaps/20261127/current.json', e)).res.status, 404)
  assert.equal((await get('/sitemaps/2026/videos-001.xml', e)).res.status, 404)
})

test('a search nothing matches says so: no stand-in talks, no "Ask" chips made of the query', async () => {
  const data = kv()
  put(data, 'home', { stats })
  // what the page shows (the client strings embedded in it hold every search.* string)
  const shown = (html) => html.replace(/<script id="i18n-data"[\s\S]*?<\/script>/, '')
  // no full-text match, no entity, no channel; the only "results" would be the vector half's nearest talks (off here)
  const none = await get('/search?q=zzqxwvjjkq', env(d1(() => []), data))
  assert.equal(none.res.status, 200)
  assert.match(shown(none.body), /Nothing found for “<bdi>zzqxwvjjkq<\/bdi>”/)
  assert.match(shown(none.body), /No talk in the library has these words/)
  assert.doesNotMatch(shown(none.body), /class="ask-chip/)
  assert.doesNotMatch(shown(none.body), /id="search-answer"/)
  // two terms, neither anywhere: one more statement (any term, OR) says so; one term that exists keeps the page as it was
  const db2 = d1(() => [])
  const two = await get('/search?q=zzqx+wvjjkq', env(db2, data))
  assert.ok(db2.log.some((s) => /MATCH \?1 LIMIT 1/.test(s)), 'asked whether any term matches')
  assert.match(shown(two.body), /No talk in the library has these words/)
  const db3 = d1((sql) => (/MATCH \?1 LIMIT 1/.test(sql) ? [{ x: 1 }] : []))
  const some = await get('/search?q=metta+zzqx', env(db3, data))
  assert.doesNotMatch(shown(some.body), /No talk in the library has these words/)
  assert.match(shown(some.body), /class="ask-chip/)
})

test('index hygiene: 404 past the last page, noindex (and no canonical) on filtered, search and personal pages, a description per page', async () => {
  const data = kv()
  const list = { videos: [card('aaaaaaaaaaa', 'On Emptiness')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] }
  put(data, 'trad:mahayana:1', list)
  put(data, 'trad:mahayana:2', { ...list, videos: [] })
  put(data, 'home', { stats })
  for (const page of ['51', '9999', '51abc']) {
    const db = d1(() => [])
    const r = await get(`/tradition/mahayana?page=${page}`, env(db, data))
    assert.equal(r.res.status, 404, page)
    assert.match(r.body, /<title>/, 'the 404 page')
  }
  assert.equal((await get('/tradition/mahayana?page=2', env(d1(() => []), data))).res.status, 404, 'a page with nothing on it')
  const plain = await get('/tradition/mahayana', env(d1(() => []), data))
  assert.equal(plain.res.status, 200)
  assert.doesNotMatch(plain.body, /name="robots"/)
  assert.match(plain.body, /<link rel="canonical" href="https:\/\/dharmatube\.example\/tradition\/mahayana"\/>/)
  assert.match(plain.body, /<meta name="description" content="Lived in China/, "the tradition's own line, not the site's")
  // a filtered view, the search page and a personal page: noindex,follow and no canonical or alternates
  put(data, 'trad:mahayana:1:t:lecture', list)
  for (const path of ['/tradition/mahayana?type=lecture', '/later', '/search?q=metta']) {
    const r = await get(path, env(d1(() => []), data))
    assert.match(r.body, /<meta name="robots" content="noindex,follow"\/>/, path)
    assert.doesNotMatch(r.body, /rel="canonical"|rel="alternate"/, path)
  }
  const later = await get('/later', env(d1(() => []), data))
  assert.match(later.body, /<meta name="description" content="There are no accounts\./)
})

test('compliance: AI mark on translated card titles, JSON-only AI POSTs, 400 for a malformed /api/foryou, nosniff on APIs', async () => {
  const data = kv()
  const vi = { ...card('vvvvvvvvvvv', 'Về tánh không'), title_en: 'On Emptiness', orig_lang: 'vi' }
  put(data, 'trad:mahayana:1', { videos: [vi, card('aaaaaaaaaaa', 'Sitting Still')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] })
  const page = await get('/tradition/mahayana', env(d1(() => []), data))
  // the English label stands in for a Vietnamese original: a visible AI mark before the original; none for an original title
  assert.match(page.body, /<p class="card__orig"><span class="ai-tag ai-tag--orig" title="Translated by AI\.[^"]*">AI translation<\/span><span class="card__orig-text" lang="vi">Về tánh không<\/span><\/p>/)
  assert.match(page.body, /<p class="card__orig" hidden=""><span class="ai-tag ai-tag--orig"/, 'an original title keeps its line hidden')
  // AI POSTs: JSON only (415 before any work)
  const post = async (path, type, body) => {
    mod.resetGuard()
    const r = await app.fetch(new Request('https://dharmatube.example' + path, { method: 'POST', headers: { 'content-type': type, 'cf-connecting-ip': '203.0.113.7' }, body }), env(d1(() => []), data), { waitUntil() {}, passThroughOnException() {} })
    return r
  }
  for (const path of ['/api/agent', '/api/ask', '/api/ask-video', '/api/translate', '/api/i18n/titles']) {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonp'])
      assert.equal((await post(path, type, '{}')).status, 415, `${path} ${type}`)
  }
  assert.notEqual((await post('/api/i18n/titles', 'application/json; charset=utf-8', JSON.stringify({ lang: 'th', ids: [] }))).status, 415)
  // a malformed percent-encoding is the client's mistake
  const bad = await get('/api/foryou?entities=%E0%A4%A', env(d1(() => []), data))
  assert.equal(bad.res.status, 400)
  assert.equal(bad.res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(JSON.parse(bad.body).error, 'bad_request')
})

test('JSON cards (/api/videos, /api/foryou, /api/video/:id, /api/related/:id, /api/related2/:id) carry no channel grade: no layer, rank_score or channel_band_rank; lists keep their order', async () => {
  const CH = 'UC' + 'a'.repeat(22)
  // every card D1 gives has the grades (as the real rows do): band, layer and the rank_score that holds the band bonus
  const graded = (id, title, rank) => ({ ...card(id, title), layer: 'watch', rank_score: rank, channel_band_rank: 2, description: '', has_caption: 1, dharma_relevance: 3, evergreen: 2, quality: 2, made_for_kids: 0, channel_language: 'en' })
  const rows = [graded('aaaaaaaaaaa', 'First', 465), graded('bbbbbbbbbbb', 'Second', 300), graded('ccccccccccc', 'Third', 120)]
  const answer = (sql, binds) => {
    if (/JOIN entities e ON e\.type = ve\.type/.test(sql)) return [] // a video's names: none (related() falls back to the channel and school)
    if (/WHERE v\.video_id = \?1/.test(sql)) return rows.filter((r) => r.video_id === binds[0])
    return rows
  }
  const GRADE = new Set(['layer', 'rank_score', 'rank_trad', 'channel_band_rank', 'band', 'band_rank', 'score'])
  const keys = (v, acc = new Set()) => {
    if (Array.isArray(v)) v.forEach((x) => keys(x, acc))
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (acc.add(k), keys(x, acc))
    return acc
  }
  const json = async (path) => {
    const r = await get(path, env(d1(answer)))
    assert.equal(r.res.status, 200, `${path}: ${r.body.slice(0, 200)}`)
    const j = JSON.parse(r.body)
    assert.deepEqual([...keys(j)].filter((k) => GRADE.has(k)), [], `${path}: no channel grade`)
    return j
  }
  const list = await json('/api/videos?ids=ccccccccccc,aaaaaaaaaaa,bbbbbbbbbbb')
  assert.deepEqual(list.videos.map((v) => v.video_id), ['ccccccccccc', 'aaaaaaaaaaa', 'bbbbbbbbbbb'], 'the order asked for')
  assert.equal(list.videos[0].essence, 3, "a talk's own labels stay")
  const fy = await json(`/api/foryou?channels=${CH}:2`)
  assert.deepEqual(fy.videos.map((v) => v.video_id), ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'], 'For You comes best first, with no number to sort by')
  const one = await json('/api/video/aaaaaaaaaaa')
  assert.equal(one.video.video_id, 'aaaaaaaaaaa')
  assert.deepEqual(one.video.sub_langs, [])
  const rel = await json('/api/related/aaaaaaaaaaa')
  assert.ok(rel.videos.length >= 1, 'cards came back (this fake D1 answers every list with the same rows)')
  const rel2 = await json('/api/related2/aaaaaaaaaaa')
  assert.equal(rel2.source, 'overlap')
  assert.ok(rel2.videos.length >= 1)
  // the HTML cards the browser asks for carry no grade either
  const html = await get('/api/videos?format=html&ids=aaaaaaaaaaa', env(d1(answer)))
  assert.equal(html.res.status, 200)
  assert.doesNotMatch(html.body, /rank_score|data-(?:layer|band|score|rank)|\bwatch\b.*layer|465/)
})

test('About says only what is true of channels today: each is filed under one school and one content type, no scores or tiers are published, all held to one standard; never "not ranked against each other" or "the same footing"', async () => {
  const NOW = {
    en: 'Each channel is filed under one school and one content type; we do not publish scores or tiers for channels.',
    zh: '每个频道归入一个传承宗派和一种内容类型；我们不给频道公布分数或等级。',
    'zh-Hant': '每個頻道歸入一個傳承宗派和一種內容類型；我們不為頻道公布分數或等級。',
    ja: 'チャンネルの点数や等級は公開しません。',
    ko: '채널의 점수나 등급은 공개하지 않습니다.',
    vi: 'chúng tôi không công bố điểm số hay cấp bậc nào của kênh.',
    th: 'และเราไม่เผยแพร่คะแนนหรือระดับของช่องใด',
    es: 'no publicamos puntuaciones ni rangos de los canales.',
  }
  // with the repository open, the paragraph about it: every channel held to the same standard, whatever its language
  const OPEN = {
    en: 'Every channel on the list, in whatever language it teaches, is held to the same standard.',
    zh: '名单上的每个频道，不论用哪种语言讲法，都按同一份标准收录。',
    'zh-Hant': '名單上的每個頻道，不論用哪種語言講法，都按同一份標準收錄。',
    ja: '同じ基準で選んでいます。',
    ko: '같은 기준으로 고릅니다.',
    vi: 'đều được xét theo cùng một tiêu chuẩn.',
    th: 'ทุกช่องในรายชื่อผ่านเกณฑ์เดียวกัน',
    es: 'se eligen con el mismo criterio.',
  }
  // the old sentences, as each language had them (the site's order still uses the pipeline's channel values)
  const GONE =
    /not ranked against each other|不分高下|優劣は付けず|우열을 매기지 않으며|không bị xếp hơn kém nhau|ไม่ถูกจัดลำดับสูงต่ำต่อกัน|no se clasifican unos por encima de otros|same footing|地位都相同|同じ立場にあります|같은 자리에 있습니다|ngang hàng nhau|อยู่อย่างเสมอกัน|pie de igualdad/
  for (const [lang, line] of Object.entries(NOW)) {
    const page = await get('/about', { ...env(d1(() => [])), REPO_URL: 'https://github.com/dharmatube/dharmatube' }, lang)
    assert.equal(page.res.status, 200, lang)
    assert.ok(page.body.includes(line), `${lang}: ${line}`)
    assert.ok(page.body.includes(OPEN[lang]), `${lang}: ${OPEN[lang]}`)
    assert.doesNotMatch(page.body, GONE, lang)
  }
})

test('legal pages: a takedown section that promises no address while CONTACT_EMAIL is empty; privacy says what is logged', async () => {
  const e = env(d1(() => []))
  const shown = (html) => html.replace(/<script id="i18n-data"[\s\S]*?<\/script>/, '')
  const terms = shown((await get('/terms', e)).body)
  assert.match(terms, /<h2>Removal requests<\/h2>/)
  assert.match(terms, /The address for these requests has not been published yet/)
  assert.match(terms, /the listing \(its page and its place in every list and search\), stored title and summary translations, subtitles and transcripts, and its entry in the meaning search index \(its vector\)/)
  assert.match(terms, /We answer within 7 days/)
  assert.doesNotMatch(terms, /mailto:|coming soon|DharmaTube is run by/)
  const withContact = shown((await get('/terms', { ...e, CONTACT_EMAIL: 'removals@dharma.example', OPERATOR_IDENTITY: 'Example Operator, Somewhere' })).body)
  assert.match(withContact, /Write to <a href="mailto:removals@dharma\.example">removals@dharma\.example<\/a> from an address we can answer/)
  assert.match(withContact, /DharmaTube is run by Example Operator, Somewhere\./)
  const privacy = shown((await get('/privacy', e)).body)
  assert.doesNotMatch(privacy, /We keep no record of who asked what/)
  assert.match(privacy, /<h2>Request logs<\/h2>/)
  assert.match(privacy, /\/search\?q=…, \/ask\?q=…/)
  assert.doesNotMatch(privacy, /coming soon/)
  // launch audit 12-04: what the code does and the page did not say
  assert.match(privacy, /<h2>Study plans<\/h2>/)
  assert.match(privacy, /kept for 180 days \(6 hours if nothing was found\)/)
  assert.match(privacy, /\/learn\?q=…/)
  assert.match(privacy, /DeepSeek(?:'|&#39;)s API \(DeepSeek, in China\)/)
  assert.match(privacy, /our server sends the result of the check and your IP address to Cloudflare/)
  assert.match(privacy, /refresh or delete it within 30 days/)
  assert.match(privacy, /<h2>Children<\/h2>/)
  assert.match(privacy, /made for kids, the site records nothing about the viewer/)
  assert.match(privacy, /<h2>Changes to this policy<\/h2>/)
  // the usage statistics are on unless BEHAVIOR_LOG says "off" (lib/behavior.ts): their section has its own date
  assert.match(privacy, /Last updated 2026-12-08/)
  assert.match(shown((await get('/privacy', { ...e, BEHAVIOR_LOG: 'off' })).body), /Last updated 2026-12-04/)
})

test('headers: every answer carries a Permissions-Policy and a CSP; pages add object-src none and COOP; a limit page is styled and localized', async () => {
  const data = kv()
  put(data, 'trad:mahayana:1', { videos: [card('aaaaaaaaaaa', 'On Emptiness')], channels: [], schools: [], teachers: [], texts: [], topics: [], practices: [], series: [] })
  const page = await get('/tradition/mahayana', env(d1(() => []), data))
  const csp = page.res.headers.get('content-security-policy') ?? ''
  assert.match(csp, /object-src 'none'/)
  assert.match(csp, /frame-ancestors 'self'/)
  assert.match(csp, /script-src 'self' https:\/\/www\.youtube\.com/, 'the page keeps its own policy, not the bare one')
  assert.equal(page.res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups')
  assert.match(page.res.headers.get('permissions-policy') ?? '', /camera=\(\), microphone=\(\), geolocation=\(\)/)
  // JSON: nosniff, the bare CSP (nothing loads or runs), the same Permissions-Policy
  const api = await get('/api/foryou?entities=%E0%A4%A', env(d1(() => []), data))
  assert.match(api.res.headers.get('content-security-policy') ?? '', /^default-src 'none'/)
  assert.match(api.res.headers.get('permissions-policy') ?? '', /camera=\(\)/)
  // over a per-visitor limit: the busy page's look, in the visitor's language, 429 + Retry-After, nothing that runs
  const rate = { limit: async () => ({ success: false }) }
  const over = await get('/tradition/mahayana', { ...env(d1(() => []), data), RATE: rate }, 'ja')
  assert.equal(over.res.status, 429)
  assert.equal(over.res.headers.get('retry-after'), '60')
  assert.match(over.body, /<html lang="ja">/)
  assert.match(over.body, /<h1>リクエストが多すぎます。/)
  assert.match(over.body, /<style>/)
  assert.doesNotMatch(over.body, /<script/)
  assert.match(over.res.headers.get('content-security-policy') ?? '', /style-src 'unsafe-inline'/)
})

test('security.txt: the contact address, an Expires under a year ahead, the canonical address; none without an address', async () => {
  const none = await get('/.well-known/security.txt', env(d1()))
  assert.equal(none.res.status, 404)
  const r = await get('/.well-known/security.txt', { ...env(d1()), CONTACT_EMAIL: 'hello@dharma.example' })
  assert.equal(r.res.status, 200)
  assert.match(r.res.headers.get('content-type') ?? '', /^text\/plain/)
  assert.match(r.body, /^Contact: mailto:hello@dharma\.example$/m)
  assert.match(r.body, /^Canonical: https:\/\/dharmatube\.example\/\.well-known\/security\.txt$/m)
  const exp = Date.parse(/^Expires: (\S+)$/m.exec(r.body)?.[1] ?? '')
  assert.ok(exp > Date.now() && exp < Date.now() + 365 * 86_400_000, 'Expires within a year')
})

test('root icons: /favicon.ico and /apple-touch-icon.png answer the brand files without a page render or a D1 read', async () => {
  const db = d1()
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const e = { ...env(db), ASSETS: { fetch: async (u) => (new URL(u).pathname === '/brand/apple-touch-icon.png' ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 })) } }
  const ico = await get('/favicon.ico', e)
  assert.equal(ico.res.status, 301)
  assert.equal(new URL(ico.res.headers.get('location'), 'https://x').pathname, '/favicon.svg')
  for (const path of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
    const r = await get(path, e)
    assert.equal(r.res.status, 200, path)
    assert.equal(r.res.headers.get('content-type'), 'image/png')
  }
  assert.equal(db.log.length, 0, 'no D1 read')
})

test('entity pages: a filtered view takes the entity, its languages, types and co-entities from the stored unfiltered value', async () => {
  const e = { type: 'topic', slug: 'meditation', name: 'Meditation', names: null, gloss_zh: null, gloss_en: null, note: null, tradition: null, school: null, years: null, count: 5000, n_traditions: 3 }
  const data = kv()
  put(data, 'ent:topic:meditation:::1', { e, spoken: [{ lang: 'en', n: 10 }], types: ['teaching'], co: [], groups: [{ tradition: 'mahayana', total: 1, videos: [card('aaaaaaaaaaa', 'Unfiltered Talk')] }] })
  // D1 answers the view's own list (the entity's English talks) and refuses everything else
  const db = d1((sql) => (/FROM video_entities/.test(sql) && /v\.orig_lang = \?/.test(sql) ? [card('bbbbbbbbbbb', 'An English Talk')] : null))
  const { res, body } = await get('/topic/meditation?spoken=en', env(db, data))
  assert.equal(res.status, 200)
  assert.match(body, /An English Talk/)
  const reads = (l) => l.filter((s) => !/FROM meta\b/.test(s)) // the meta row is cached per isolate (db.ts meta)
  assert.equal(reads(db.log).length, 1, "one read: the view's list (no entity row, spoken languages, types or co-entities)")
  // the view keeps its own part only
  assert.deepEqual(Object.keys(JSON.parse(data.m.get('pd3:ent:topic:meditation::en:1')).v), ['groups'])
  // the unfiltered page and the stored view: no D1 at all
  const again = d1()
  assert.equal((await get('/topic/meditation?spoken=en', env(again, data))).res.status, 200)
  assert.equal((await get('/topic/meditation', env(again, data))).res.status, 200)
  assert.equal(reads(again.log).length, 0)
  // with nothing stored, a filtered view reads (and keeps) the unfiltered value too
  const fresh = kv()
  const all = d1((sql) => (/FROM entities WHERE type = \?1 AND slug = \?2/.test(sql) ? [e] : []))
  assert.equal((await get('/topic/meditation?type=qa', env(all, fresh))).res.status, 200)
  assert.ok(fresh.m.has('pd3:ent:topic:meditation:::1') && fresh.m.has('pd3:ent:topic:meditation:::1:ct=qa'))
})
