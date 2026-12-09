// Checks for the edge page cache and the error answers. Run: node --test src/lib/*.test.mjs   (Node 22.15+ strips types)
// The Cache API is an in-memory stand-in; the app is a small Hono app with the same middleware and onError as index.tsx.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'
import { SITE_NAME } from './brand.ts'
const nameRe = SITE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // the site's name in a pattern (lib/brand.ts)

const { Hono } = await import('hono')
const { barePage, edgeCache, isD1Busy, pageError, PAGE_FRESH_S, STORED_AT } = await import('./page-cache.ts')
const { FRESH_SPREAD } = await import('./kv-swr.ts')

const BUSY = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'

function fakeCache() {
  const m = new Map()
  return {
    m,
    async match(req) {
      const x = m.get(req.url)
      return x ? new Response(x.body, { status: x.status, headers: x.headers }) : undefined
    },
    async put(req, res) {
      m.set(req.url, { body: await res.text(), status: res.status, headers: [...res.headers] })
    },
    /** move every stored copy's time back by `s` seconds */
    age(s) {
      for (const x of m.values()) x.headers = x.headers.map(([k, v]) => (k.toLowerCase() === STORED_AT.toLowerCase() ? [k, String(Number(v) - s * 1000)] : [k, v]))
    },
  }
}

function makeApp() {
  const cache = fakeCache()
  const state = { mode: 'ok', renders: 0 }
  const app = new Hono()
  app.use('*', edgeCache({ cacheable: (_c, url) => !url.pathname.startsWith('/api/'), key: (_c, url) => url, cache: () => cache }))
  app.get('/page', (c) => {
    state.renders++
    if (state.mode === 'busy') throw new Error(BUSY)
    if (state.mode === 'boom') throw new Error('a bug')
    if (state.mode === 'missing') return c.html('<p>not here</p>', 404)
    return c.html(`<p>page ${state.renders}</p>`)
  })
  app.get('/api/x', () => {
    throw Object.assign(new Error('D1_ERROR'), { cause: new Error('D1 DB is overloaded. Requests queued for too long.') })
  })
  app.onError(pageError)
  const left = []
  const ctx = { waitUntil: (p) => left.push(p), passThroughOnException() {}, props: {} }
  const get = async (path) => {
    const res = await app.fetch(new Request('http://dharmatube.test' + path), {}, ctx)
    await Promise.all(left.splice(0))
    return res
  }
  return { cache, state, get }
}

test('a busy D1 is 503 with Retry-After, a bug is 500 without it; JSON under /api/', async () => {
  const { state, get } = makeApp()
  state.mode = 'busy'
  const busy = await get('/page')
  assert.equal(busy.status, 503)
  assert.equal(busy.headers.get('Retry-After'), '10')
  assert.match(await busy.text(), /busy right now/)
  state.mode = 'boom'
  const bug = await get('/page')
  assert.equal(bug.status, 500)
  assert.equal(bug.headers.get('Retry-After'), null)
  const api = await get('/api/x')
  assert.equal(api.status, 503, 'the cause chain is read too')
  assert.deepEqual(await api.json(), { error: 'busy' })
  assert.ok(isD1Busy(new Error('D1 DB storage operation exceeded timeout which caused object to be reset.')))
  assert.ok(isD1Busy(new Error('D1_ERROR: Network connection lost.')))
  assert.ok(isD1Busy(new Error('D1_ERROR: Currently processing a long-running import.')))
  assert.ok(!isD1Busy(new Error('D1_ERROR: no such column: x')))
  assert.ok(!isD1Busy(undefined))
})

test('fresh copies are served as HIT; past fresh time the page renders again', async () => {
  const { cache, state, get } = makeApp()
  const miss = await get('/page')
  assert.equal(miss.headers.get('X-Cache'), 'MISS')
  assert.equal(await miss.text(), '<p>page 1</p>')
  const stored = [...cache.m.values()][0]
  assert.ok(stored.headers.some(([k, v]) => k === 'cache-control' && v === 'public, s-maxage=86400'), 'the edge keeps the copy a day')
  const hit = await get('/page')
  assert.equal(hit.headers.get('X-Cache'), 'HIT')
  assert.equal(hit.headers.get(STORED_AT), null, 'the stored time is not shown')
  assert.match(hit.headers.get('Cache-Control'), /s-maxage=300/)
  assert.equal(await hit.text(), '<p>page 1</p>')
  assert.equal(state.renders, 1)
  cache.age(Math.ceil(PAGE_FRESH_S * (1 + FRESH_SPREAD)) + 1)
  const again = await get('/page')
  assert.equal(again.headers.get('X-Cache'), 'MISS')
  assert.equal(await again.text(), '<p>page 2</p>')
})

test('a page that cannot be rendered is answered from the kept copy (STALE); without one the error stands', async () => {
  const { cache, state, get } = makeApp()
  await get('/page')
  cache.age(Math.ceil(PAGE_FRESH_S * (1 + FRESH_SPREAD)) + 1)
  for (const mode of ['busy', 'boom']) {
    state.mode = mode
    const res = await get('/page')
    assert.equal(res.status, 200, mode)
    assert.equal(res.headers.get('X-Cache'), 'STALE')
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=30')
    assert.equal(res.headers.get('Retry-After'), null, 'the error answer is replaced, not merged')
    assert.equal(res.headers.get(STORED_AT), null)
    assert.equal(await res.text(), '<p>page 1</p>')
  }
  // a 404 is an answer, not a failure: it is not replaced
  state.mode = 'missing'
  assert.equal((await get('/page')).status, 404)
  // the kept copy was not overwritten by any of the failures
  state.mode = 'busy'
  assert.equal(await (await get('/page')).text(), '<p>page 1</p>')
  // a page never stored has nothing to stand in
  const fresh = makeApp()
  fresh.state.mode = 'busy'
  assert.equal((await fresh.get('/page')).status, 503)
})

test('cacheControl: data kept longer in the browser (the suggestion index) says so on MISS and HIT; the edge key is the caller’s', async () => {
  const cache = fakeCache()
  let renders = 0
  const app = new Hono()
  const key = (_c, url) => new URL(url.pathname, url) // one copy whatever ?v= the client sends
  app.use('/api/suggest', edgeCache({ cacheable: () => true, key, cache: () => cache, cacheControl: 'public, max-age=3600' }))
  app.get('/api/suggest', (c) => c.json({ n: ++renders }))
  const ctx = { waitUntil: (p) => left.push(p), passThroughOnException() {}, props: {} }
  const left = []
  const get = async (path) => {
    const res = await app.fetch(new Request('http://dharmatube.test' + path), {}, ctx)
    await Promise.all(left.splice(0))
    return res
  }
  const miss = await get('/api/suggest?v=11')
  assert.equal(miss.headers.get('X-Cache'), 'MISS')
  assert.equal(miss.headers.get('Cache-Control'), 'public, max-age=3600')
  const hit = await get('/api/suggest?v=12')
  assert.equal(hit.headers.get('X-Cache'), 'HIT')
  assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=3600')
  assert.deepEqual(await hit.json(), { n: 1 })
  assert.equal(renders, 1)
})

test('a new page-output version: the previous version’s copy answers (UPDATING) while the page renders behind', async () => {
  const cache = fakeCache()
  const state = { v: '14', renders: 0 }
  const app = new Hono()
  const refreshing = new WeakSet()
  const keyOf = (url, v) => new URL(`${url.pathname}?__v=${v}`, url)
  app.use(
    '*',
    edgeCache({
      cacheable: () => true,
      key: (_c, url) => keyOf(url, state.v),
      previousKey: (_c, k) => keyOf(k, String(Number(state.v) - 1)),
      cache: () => cache,
      refresh: async (c, req) => {
        refreshing.add(req)
        await app.fetch(req, {}, ctx)
      },
      refreshing,
    }),
  )
  app.get('/page', (c) => c.html(`<p>v${state.v} render ${++state.renders}</p>`))
  const left = []
  const ctx = { waitUntil: (p) => left.push(p), passThroughOnException() {}, props: {} }
  const get = async (path) => {
    const res = await app.fetch(new Request('http://dharmatube.test' + path), {}, ctx)
    const body = await res.text()
    while (left.length) await Promise.all(left.splice(0))
    return { res, body }
  }
  assert.equal((await get('/page')).body, '<p>v14 render 1</p>')
  state.v = '15' // a front-end deploy
  const first = await get('/page')
  assert.equal(first.res.headers.get('X-Cache'), 'UPDATING', 'not a cold miss')
  assert.equal(first.body, '<p>v14 render 1</p>')
  assert.equal(state.renders, 2, 'rendered once behind the response')
  const next = await get('/page')
  assert.equal(next.res.headers.get('X-Cache'), 'HIT')
  assert.equal(next.body, '<p>v15 render 2</p>')
  // a page with no copy under either version renders as before
  assert.equal((await get('/other')).res.status, 404)
})

test('the busy page speaks the visitor\'s language, reloads itself and is never stored; the error page too', async () => {
  const app = new Hono()
  app.use('*', async (c, next) => {
    const l = c.req.header('x-lang')
    if (l) c.set('lang', l)
    await next()
  })
  app.get('*', () => {
    throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
  })
  app.onError(pageError)
  const page = async (headers, path = '/v/abcdefghijk') => {
    const r = await app.request('https://dharmatube.test' + path, { headers })
    return { r, body: await r.text() }
  }
  const th = await page({ 'x-lang': 'th' })
  assert.equal(th.r.status, 503)
  assert.equal(th.r.headers.get('cache-control'), 'no-store')
  assert.match(th.body, /<html lang="th">/)
  assert.match(th.body, new RegExp(`${nameRe} กำลังมีผู้ใช้มาก`))
  assert.match(th.body, /<meta http-equiv="refresh" content="\d+">/)
  assert.doesNotMatch(th.body, /<script/i, 'no script: the CSP and a failed layout cannot stop it')
  assert.match((await page({ 'accept-language': 'zh-TW,zh;q=0.9' })).body, /現在有點忙/)
  assert.match((await page({ 'accept-language': 'ja-JP' })).body, /混み合って/)
  assert.match((await page({}, '/search?lang=es')).body, /muy ocupado/)
  assert.match((await page({ 'accept-language': 'de-DE' })).body, /busy right now/, 'another language: English')
  const langs = ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']
  assert.equal(new Set(langs.map((l) => barePage(l, 'busy'))).size, 8, 'eight different pages')
  for (const l of langs) assert.match(barePage(l, 'error'), /href="\/privacy"/)
})
