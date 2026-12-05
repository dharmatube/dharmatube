// POST /admin/purge (purge.ts): the vectors and R2 subs/ tr/ objects of videos that left the site are deleted; nothing of
// another video is touched; dry=1 deletes nothing; bad input and a missing bearer token are refused before any delete.
// Vectorize and R2 are in-memory stand-ins (the same shape as vector.test.mjs's fakeVec). Run: node --test src/ai/purge.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import './test-setup.mjs'

const { Hono } = await import('hono')
const { parseIds, purgeDerived, purgeRoute, PURGE_MAX_IDS, R2_LIST_PARALLEL, VEC_GET_CHUNK } = await import('./purge.ts')

const A = 'aaaaaaaaaaa'
const B = 'bbbbbbbbbbb'
const KEEP = 'keepkeepkee'

/** Vectorize stand-in: vectors kept by id; every call recorded. */
function fakeVec(ids) {
  const store = new Map(ids.map((id) => [id, { id, values: [1, 0] }]))
  const calls = []
  return {
    store,
    calls,
    async deleteByIds(xs) {
      calls.push(['deleteByIds', xs.length])
      assert.ok(xs.length <= 1000, 'Vectorize: at most 1000 ids per call')
      for (const x of xs) store.delete(x)
      return { mutationId: `m${calls.length}` }
    },
    async getByIds(xs) {
      calls.push(['getByIds', xs.length])
      // Vectorize's own limit: a call with more ids fails (the live dry run of 21+ ids answered 500)
      if (xs.length > 20) throw new Error('VECTOR_GET_ERROR (code = 40007): too many ids')
      return xs.filter((x) => store.has(x)).map((x) => store.get(x))
    },
  }
}

/** R2 stand-in: list() pages `page` keys at a time (truncated + cursor), delete() takes a key or an array of ≤ 1000. */
function fakeR2(keys, page = 2, latencyMs = 0) {
  const store = new Map(keys.map((k) => [k, 'x']))
  const calls = []
  const flight = { now: 0, max: 0 }
  return {
    store,
    calls,
    flight,
    async list({ prefix = '', cursor } = {}) {
      calls.push(['list', prefix])
      flight.max = Math.max(flight.max, ++flight.now)
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs))
      flight.now--
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
      const from = cursor ? Number(cursor) : 0
      const objects = all.slice(from, from + page).map((key) => ({ key }))
      const truncated = from + page < all.length
      return { objects, truncated, cursor: truncated ? String(from + page) : undefined, delimitedPrefixes: [] }
    },
    async delete(k) {
      const ks = Array.isArray(k) ? k : [k]
      calls.push(['delete', ks.length])
      assert.ok(ks.length <= 1000, 'R2: at most 1000 keys per delete')
      for (const x of ks) store.delete(x)
    },
  }
}

const R2_KEYS = [
  `subs/${A}/en.json`, `subs/${A}/th.json`, `subs/${A}/zh-Hant.json`, `tr/${A}/zh.json`, `tr/${A}/ja.json`,
  `subs/${B}/ko.json`,
  `subs/${KEEP}/en.json`, `tr/${KEEP}/zh.json`,
  `subs/${A}x/en.json`, // a longer key that starts with A's id: not A's
]

/** The route behind a real Hono app, with router.ts's adminDenied rule (bearer `secret`). */
function app(env) {
  const denied = async (c) => {
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    return given === 'secret' ? null : c.json({ error: 'unauthorized' }, 401)
  }
  const a = new Hono()
  a.post('/admin/purge', (c) => purgeRoute(c, denied))
  return (body, { token = 'secret', query = '' } = {}) =>
    a.request(`https://dharmatube.example/admin/purge${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }, env)
}

test('ids: 11-character YouTube ids only, 1..PURGE_MAX_IDS of them, duplicates folded', () => {
  assert.deepEqual(parseIds({ ids: [A, B, A] }), [A, B])
  assert.equal(parseIds({ ids: [] }), 'ids')
  assert.equal(parseIds({ ids: ['short'] }), 'ids')
  assert.equal(parseIds({ ids: [`${A}/../x`] }), 'ids')
  assert.equal(parseIds({ ids: [A, 7] }), 'ids')
  assert.equal(parseIds({ ids: Array.from({ length: PURGE_MAX_IDS + 1 }, (_, i) => `v${String(i).padStart(10, '0')}`) }), 'ids')
  assert.equal(parseIds([A]), 'body')
  assert.equal(parseIds(null), 'body')
})

test('purge: the videos\' vectors and subs/ tr/ objects go, every page of a listing is read, other videos stay', async () => {
  const VEC = fakeVec([A, B, KEEP])
  const SUBS = fakeR2(R2_KEYS)
  const r = await app({ VEC, SUBS })({ ids: [A, B] })
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('cache-control'), 'no-store')
  const rep = await r.json()
  assert.equal(rep.ids, 2)
  assert.equal(rep.dry, false)
  assert.deepEqual([...VEC.store.keys()], [KEEP])
  assert.deepEqual(rep.vectors.mutation_ids, ['m1'])
  assert.equal(rep.r2.listed, 6)
  assert.equal(rep.r2.deleted, 6)
  assert.deepEqual([...SUBS.store.keys()].sort(), [`subs/${A}x/en.json`, `subs/${KEEP}/en.json`, `tr/${KEEP}/zh.json`])
  assert.ok(SUBS.calls.filter(([k, p]) => k === 'list' && p === `subs/${A}/`).length >= 2, 'a truncated listing is followed')
  // a second call finds nothing left to delete and changes nothing
  const again = await (await app({ VEC, SUBS })({ ids: [A, B] })).json()
  assert.equal(again.r2.listed, 0)
  assert.equal(SUBS.store.size, 3)
  assert.deepEqual([...VEC.store.keys()], [KEEP])
})

test('dry=1 counts vectors and lists objects, deletes nothing', async () => {
  const VEC = fakeVec([A, KEEP])
  const SUBS = fakeR2(R2_KEYS)
  const rep = await (await app({ VEC, SUBS })({ ids: [A, B] }, { query: '?dry=1' })).json()
  assert.equal(rep.dry, true)
  assert.equal(rep.vectors.found, 1)
  assert.equal(rep.r2.listed, 6)
  assert.equal(rep.r2.deleted, 0)
  assert.ok(rep.r2.sample.includes(`tr/${A}/zh.json`))
  assert.equal(VEC.store.size, 2)
  assert.equal(SUBS.store.size, R2_KEYS.length)
  assert.ok(!VEC.calls.some(([k]) => k === 'deleteByIds') && !SUBS.calls.some(([k]) => k === 'delete'))
})

test('refused before anything is deleted: no or wrong token, bad ids, bad JSON, too large', async () => {
  const VEC = fakeVec([A])
  const SUBS = fakeR2(R2_KEYS)
  const call = app({ VEC, SUBS })
  assert.equal((await call({ ids: [A] }, { token: '' })).status, 401)
  assert.equal((await call({ ids: [A] }, { token: 'wrong' })).status, 401)
  const bad = await call({ ids: ['nope'] })
  assert.equal(bad.status, 400)
  assert.deepEqual(await bad.json(), { error: 'bad_request', field: 'ids', max_ids: PURGE_MAX_IDS })
  assert.equal((await call('{not json')).status, 400)
  assert.equal((await call({ ids: [A], pad: 'x'.repeat(20_000) })).status, 413)
  assert.equal(VEC.calls.length + SUBS.calls.length, 0)
})

test('no Vectorize binding (wrangler dev): R2 is still cleaned, the report says the index was not there', async () => {
  const SUBS = fakeR2(R2_KEYS)
  const rep = await purgeDerived({ SUBS }, [A])
  assert.equal(rep.vectors.unbound, true)
  assert.equal(rep.r2.deleted, 5)
})

test('a full batch stays inside the binding-call budget: one delete per 1,000 keys, ids in Vectorize chunks', async () => {
  const ids = Array.from({ length: PURGE_MAX_IDS }, (_, i) => `v${String(i).padStart(10, '0')}`)
  const keys = ids.flatMap((id) => [`subs/${id}/en.json`, `subs/${id}/th.json`, `tr/${id}/zh.json`, `tr/${id}/ja.json`, `tr/${id}/ko.json`, `tr/${id}/vi.json`])
  const VEC = fakeVec(ids)
  const SUBS = fakeR2(keys, 1000)
  const rep = await purgeDerived({ VEC, SUBS }, ids)
  assert.equal(rep.r2.deleted, keys.length)
  assert.equal(rep.r2.delete_calls, Math.ceil(keys.length / 1000))
  assert.equal(SUBS.store.size, 0)
  assert.equal(VEC.store.size, 0)
  const calls = VEC.calls.length + SUBS.calls.length
  assert.ok(calls <= 2 * PURGE_MAX_IDS + 10, `binding calls ${calls}`)
})

test('a dry run of a full batch: Vectorize asked 20 ids at a time, R2 listed 6 at a time, the same report as one by one', async () => {
  const ids = Array.from({ length: PURGE_MAX_IDS }, (_, i) => `v${String(i).padStart(10, '0')}`)
  // every third video has files, in both prefixes; listings come back in pages of 2, so some are followed
  const keys = ids.filter((_, i) => i % 3 === 0).flatMap((id) => [`subs/${id}/en.json`, `subs/${id}/th.json`, `subs/${id}/zh.json`, `tr/${id}/ja.json`])
  const VEC = fakeVec(ids.slice(0, 150))
  const SUBS = fakeR2(keys, 2, 2)
  const t0 = Date.now()
  const rep = await purgeDerived({ VEC, SUBS }, ids, true)
  const ms = Date.now() - t0
  assert.equal(rep.vectors.found, 150, '21+ ids no longer fail the dry run')
  const gets = VEC.calls.filter(([k]) => k === 'getByIds').map(([, n]) => n)
  assert.deepEqual(gets, Array(PURGE_MAX_IDS / VEC_GET_CHUNK).fill(VEC_GET_CHUNK))
  assert.equal(SUBS.flight.max, R2_LIST_PARALLEL, 'six listings in flight, never more')
  // the report: every key, in id order then prefix order, as the one-by-one version gave it
  const want = ids.flatMap((id) => ['subs/', 'tr/'].flatMap((p) => keys.filter((k) => k.startsWith(`${p}${id}/`)).sort()))
  assert.equal(rep.r2.listed, keys.length)
  assert.deepEqual(rep.r2.sample, want.slice(0, 20))
  assert.equal(rep.r2.deleted, 0)
  assert.equal(SUBS.store.size, keys.length, 'a dry run deletes nothing')
  // 400 prefixes (+ follow-up pages) at 2 ms each: about a sixth of the one-by-one time
  const lists = SUBS.calls.filter(([k]) => k === 'list').length
  assert.ok(ms < (lists * 2) / 2, `${ms} ms for ${lists} listings`)
  // the route answers 200 for the same batch (it was a 500)
  const r = await app({ VEC, SUBS })({ ids }, { query: '?dry=1' })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).vectors.found, 150)
})
