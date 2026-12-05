// The edge-cache key and the canonical address read a page's query string exactly as its route does (lib/params.ts).
// Finding B1 (11-26): ?type=guided-meditation and ?page=2abc / 99999 were dropped from the key while the route used
// them, so a filtered list could be served as, or stored as, the plain page. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { Hono } = await import('hono')
const { pageBeyond: pageBeyondOf } = await import('./params.ts')
const { canonicalPath, edgeKey, pageOf, schoolOf, searchModeOf, searchQueryOf, channelParamOf, spokenOf, traditionOf, typeOf, SERIES_MAX_PAGE } = await import('./params.ts')
const { canonicalUrl, langAlternates } = await import('./seo.ts')
const { langAddress, noindexPage, pageBeyond } = await import('./params.ts')
const { VIDEO_TYPES, isVideoType } = await import('./ctype.ts')
const { CHANNEL_MAX_PAGE, MAX_PAGE } = await import('./format.ts')

// What each route reads (index.tsx), through Hono's own query parsing: the values the page is rendered from.
const app = new Hono()
const read = (c, names) => JSON.stringify(names.map((n) => n(c)))
const q = (k) => (c) => c.req.query(k)
// a page past the last one is a 404 (finding F5): its own read, the same for every such value
const page = (max) => (c) => (pageBeyondOf(c.req.query('page'), max) ? 'beyond' : pageOf(c.req.query('page'), max))
const type = (c) => typeOf(c.req.query('type'))
const tradition = (c) => traditionOf(c.req.query('tradition'))
const spoken = (c) => spokenOf(c.req.query('spoken'))
app.get('/tradition/:slug', (c) => c.text(read(c, [type, page(MAX_PAGE)])))
app.get('/language/:code', (c) => c.text(read(c, [tradition, type, page(MAX_PAGE)])))
app.get('/s/:school', (c) => {
  const view = c.req.query('view') === 'channels' ? 'channels' : 'videos'
  return c.text(JSON.stringify([view, view === 'videos' ? type(c) : undefined, page(MAX_PAGE)(c)]))
})
app.get('/c/:handle', (c) => {
  const h = c.req.param('handle')
  if (isVideoType(h)) return c.text(c.req.query('view') ? 'redirect' : read(c, [page(MAX_PAGE)]))
  return c.text(read(c, [type, page(CHANNEL_MAX_PAGE)]))
})
for (const t of ['text', 'topic', 'practice', 'teacher'])
  app.get(`/${t}/:slug`, (c) => {
    const tr = tradition(c)
    return c.text(JSON.stringify([spoken(c), tr, type(c), tr ? page(MAX_PAGE)(c) : 1]))
  })
app.get('/series/:id', (c) => c.text(read(c, [page(SERIES_MAX_PAGE)])))
app.get('/search', (c) =>
  c.text(
    JSON.stringify([
      searchQueryOf(c.req.query('q')),
      schoolOf(c.req.query('school')),
      tradition(c),
      channelParamOf(c.req.query('channel')),
      spoken(c),
      type(c),
      searchModeOf({ get: (k) => c.req.query(k) ?? null }),
      page(MAX_PAGE)(c),
    ]),
  ),
)
app.get('*', (c) => c.text('[]'))

const O = 'https://dharmatube.example'
const parsed = async (path) => (await app.request(O + path)).text()
const key = (path, o = {}) => edgeKey(new URL(O + path), { lang: 'en', rail: 'full', v: '15', ...o }).toString()

const BAD_PAGES = ['2abc', '00002', '2.5', '+2', '%202', ' 2', '99999', '0', '-3', '1', 'abc', '', '1e3', '２', '0x2', '2&page=3']
const BASES = ['/tradition/mahayana', '/tradition/secular', '/language/zh', '/language/en?tradition=theravada', '/s/thai-lao', '/s/korean?view=channels', '/c/teaching', '/c/@sansocheaofficials', '/c/UCaaaaaaaaaaaaaaaaaaaaaa', '/text/heart-sutra', '/topic/dharma?tradition=mahayana', '/teacher/san-sochea?spoken=km', '/series/3165a9971652', '/search?q=metta', '/search?q=dharma&sort=new', '/search', '/v/-Mqe1faaZk8', '/']

/** Every URL in the set: two URLs share a key exactly when their route reads the same values. */
async function sameKeyIffSameRead(urls) {
  const rows = await Promise.all(urls.map(async (u) => ({ u, k: key(u), r: (new URL(O + u).pathname) + ' ' + (await parsed(u)) })))
  for (const a of rows)
    for (const b of rows) {
      if (a === b) continue
      if (a.r === b.r) assert.equal(a.k, b.k, `${a.u} and ${b.u} render the same page but have different keys`)
      else assert.notEqual(a.k, b.k, `${a.u} and ${b.u} render different pages (${a.r} / ${b.r}) under one key`)
    }
}

const withParam = (base, s) => base + (base.includes('?') ? '&' : '?') + s

test('every content-type slug is in the key wherever the route filters by it (guided-meditation included)', async () => {
  for (const base of BASES) {
    const urls = [base, withParam(base, 'type=nonsense'), withParam(base, 'type=Guided-Meditation'), ...VIDEO_TYPES.map((t) => withParam(base, `type=${t}`))]
    await sameKeyIffSameRead(urls)
  }
  // the case that was live: the filtered tradition page is not the plain one
  assert.notEqual(key('/tradition/theravada?type=guided-meditation'), key('/tradition/theravada'))
  assert.equal(canonicalUrl(O, '/tradition/theravada?type=guided-meditation'), `${O}/tradition/theravada?type=guided-meditation`)
  // the content-type line itself and a list of channels read no ?type=
  assert.equal(key('/c/teaching?type=qa'), key('/c/teaching'))
  assert.equal(key('/s/korean?view=channels&type=qa'), key('/s/korean?view=channels'))
})

test('bad and odd ?page= values: the key holds the page the route renders', async () => {
  for (const base of BASES) await sameKeyIffSameRead([base, ...BAD_PAGES.map((p) => withParam(base, `page=${p}`)), withParam(base, 'page=2'), withParam(base, 'page=50'), withParam(base, 'page=100')])
  assert.equal(key('/tradition/mahayana?page=2abc'), key('/tradition/mahayana?page=2'))
  // past the last page (finding F5): the route answers 404; one key for all such values, never page 50's
  assert.notEqual(key('/tradition/mahayana?page=99999'), key('/tradition/mahayana?page=50'))
  assert.equal(key('/tradition/mahayana?page=99999'), key('/tradition/mahayana?page=51'))
  assert.equal(key('/c/@x?page=100'), key('/c/@x?page=0100'), "a channel's pages go to 100")
  assert.notEqual(key('/c/@x?page=101'), key('/c/@x?page=100'))
  assert.notEqual(key('/series/s1?page=99999'), key('/series/s1?page=100'))
  assert.equal(key('/tradition/mahayana?page=1'), key('/tradition/mahayana'))
  assert.equal(key('/tradition/mahayana?page=0'), key('/tradition/mahayana'))
  assert.equal(key('/text/heart-sutra?page=3'), key('/text/heart-sutra'), 'no pages without a tradition')
  assert.notEqual(key('/text/heart-sutra?tradition=mahayana&page=3'), key('/text/heart-sutra?tradition=mahayana'))
})

test('the other parameters: traditions, spoken languages, schools, search modes, as the routes read them', async () => {
  await sameKeyIffSameRead([
    '/language/zh', '/language/zh?tradition=mahayana', '/language/zh?tradition=Mahayana', '/language/zh?tradition=foo', '/language/zh?tradition=mahayana&tradition=secular', '/language/zh?tradition=secular&tradition=mahayana',
  ])
  await sameKeyIffSameRead([
    '/search?q=metta', '/search?q=%20metta%20', '/search?q=metta&sort=NEW', '/search?q=metta&sort=new', '/search?q=metta&sort=%20new', '/search?q=metta&sort=old',
    '/search?q=metta&date=Week', '/search?q=metta&date=week', '/search?q=metta&len=4-20', '/search?q=metta&len=x', '/search?q=metta&school=chan', '/search?q=metta&school=nope',
    '/search?q=metta&channel=%40x', '/search?q=metta&channel=%20%40x%20', '/search?q=metta&spoken=th', '/search?q=metta&spoken=thai', '/search?q=metta+sutta', '/search?q=metta%20sutta',
    `/search?q=${'a'.repeat(200)}`, `/search?q=${'a'.repeat(200)}b`, '/search?q=metta&utm_source=x&fbclid=1&lang=th',
  ])
  await sameKeyIffSameRead(['/text/heart-sutra', '/text/heart-sutra?spoken=th', '/text/heart-sutra?spoken=thai', '/text/heart-sutra?spoken=TH', '/text/heart-sutra?tradition=pan', '/text/heart-sutra?tradition=x'])
})

test('language, layout and output version are in the key; tracking parameters are not', () => {
  assert.notEqual(key('/', { lang: 'zh' }), key('/', { lang: 'en' }))
  assert.notEqual(key('/', { rail: 'mini' }), key('/'))
  assert.notEqual(key('/', { v: '16' }), key('/'))
  assert.equal(key('/v/-Mqe1faaZk8?t=30&c=1&utm_source=x'), key('/v/-Mqe1faaZk8'))
  assert.equal(canonicalPath('/tradition/mahayana?utm_source=x&type=qa&page=02'), '/tradition/mahayana?type=qa&page=2')
})

// Finding F1 (11-26): search engines only ever saw English. ?lang=<code> is now the address of each language version.
test('each language version has its own address: ?lang= in the canonical unless English, 8 alternates + x-default, one copy per language', () => {
  assert.equal(canonicalUrl(O, '/tradition/mahayana?page=2&lang=th', 'th'), `${O}/tradition/mahayana?page=2&lang=th`)
  assert.equal(canonicalUrl(O, '/tradition/mahayana?lang=th&utm_source=x', 'th'), `${O}/tradition/mahayana?lang=th`)
  assert.equal(canonicalUrl(O, '/tradition/mahayana?lang=th', 'en'), `${O}/tradition/mahayana`, 'English is the bare address')
  assert.equal(canonicalUrl(O, '/tradition/mahayana', 'zh-Hant'), `${O}/tradition/mahayana?lang=zh-Hant`)
  assert.equal(langAddress('/', 'ja'), '/?lang=ja')
  const tags = [['zh', 'zh-Hans'], ['zh-Hant', 'zh-Hant'], ['en', 'en'], ['ja', 'ja'], ['ko', 'ko'], ['vi', 'vi'], ['th', 'th'], ['es', 'es']].map(([code, tag]) => ({ code, tag }))
  const alt = langAlternates(O, '/text/heart-sutra?lang=th&page=3', tags)
  assert.equal(alt.length, 9)
  assert.deepEqual(alt.find((a) => a.hreflang === 'x-default'), { hreflang: 'x-default', href: `${O}/text/heart-sutra` })
  assert.equal(alt.find((a) => a.hreflang === 'en').href, `${O}/text/heart-sutra`)
  assert.equal(alt.find((a) => a.hreflang === 'zh-Hans').href, `${O}/text/heart-sutra?lang=zh`)
  assert.equal(alt.find((a) => a.hreflang === 'th').href, `${O}/text/heart-sutra?lang=th`)
  // the edge key: ?lang= adds nothing of its own (the resolved language is __lang), so the bare address read in Thai and
  // ?lang=th share one copy, and every language has its own
  assert.equal(key('/tradition/mahayana?lang=th', { lang: 'th' }), key('/tradition/mahayana', { lang: 'th' }))
  assert.notEqual(key('/tradition/mahayana?lang=th', { lang: 'th' }), key('/tradition/mahayana?lang=th', { lang: 'en' }))
  const langs = new Set(['zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'es'].map((lang) => key('/v/-Mqe1faaZk8', { lang })))
  assert.equal(langs.size, 8)
})

// Findings F5 and F7 (11-26): pages past the last one answered 200 with a self canonical; search, personal and filtered
// pages carried self canonicals and no noindex.
test('past the last page is beyond; search, personal and filtered pages are noindex, paged lists are not', () => {
  assert.equal(pageBeyond('51', 50), true)
  assert.equal(pageBeyond('50', 50), false)
  assert.equal(pageBeyond('51abc', 50), true)
  assert.equal(pageBeyond('abc', 50), false)
  assert.equal(pageBeyond(null, 50), false)
  const no = (u) => {
    const x = new URL(u, O)
    return noindexPage(x.pathname, x.searchParams)
  }
  for (const u of ['/search?q=metta', '/search', '/ask', '/ask?q=what', '/later', '/history', '/foryou', '/tradition/mahayana?type=qa', '/text/heart-sutra?spoken=th',
    '/text/heart-sutra?tradition=mahayana&page=2', '/language/zh?tradition=mahayana', '/s/chan?view=channels', '/c/@x?type=lecture'])
    assert.equal(no(u), true, u)
  for (const u of ['/', '/tradition/mahayana', '/tradition/mahayana?page=3', '/text/heart-sutra', '/text/heart-sutra?utm_source=x', '/v/-Mqe1faaZk8', '/c/@x?page=2', '/series/s1', '/language/th?lang=zh', '/about', '/teachers'])
    assert.equal(no(u), false, u)
})

test('?q=: control characters (a NUL, an escape, line breaks) become one space; the key and the canonical address agree', () => {
  assert.equal(searchQueryOf('\u0000'), '')
  assert.equal(searchQueryOf('metta\u0000bhavana'), 'metta bhavana')
  assert.equal(searchQueryOf(' heart\r\n\tsutra \u001b[0m '), 'heart sutra [0m')
  assert.equal(searchQueryOf('心经　讲解'), '心经 讲解')
  assert.equal(canonicalPath('/search?q=metta%00bhavana'), canonicalPath('/search?q=metta+bhavana'))
})
