// Checks for the KV page data (stale-while-revalidate). Run: node --test src/lib/*.test.mjs   (Node 22.15+ strips types)
// KV is an in-memory stand-in; waitUntil collects the work a request leaves behind its response.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { keyHash, swr, swrPut, FRESH_SPREAD } = await import('./kv-swr.ts')

function fakeKv() {
  const m = new Map()
  const kv = {
    m,
    gets: 0,
    puts: 0,
    failGet: false,
    async get(key, type) {
      kv.gets++
      if (kv.failGet) throw new Error('kv down')
      const s = m.get(key)
      if (s == null) return null
      return type === 'json' ? JSON.parse(s) : s
    },
    async put(key, value) {
      kv.puts++
      m.set(key, String(value))
    },
    /** move a stored value's time back by `s` seconds */
    age(key, s) {
      const box = JSON.parse(m.get(key))
      box.at -= s * 1000
      m.set(key, JSON.stringify(box))
    },
  }
  return kv
}
/** one request's context: its own waitUntil list */
function request(kv) {
  const left = []
  return { c: { kv, waitUntil: (p) => left.push(p) }, settle: () => Promise.all(left) }
}
const O = { freshS: 600, keepS: 3600 }
/** past any key's fresh time (fresh times are spread by up to FRESH_SPREAD per key) */
const STALE = Math.ceil(600 * (1 + FRESH_SPREAD)) + 1

test('miss loads and stores behind the response; fresh is served without D1', async () => {
  const kv = fakeKv()
  let loads = 0
  const load = async () => ({ n: ++loads })
  const a = request(kv)
  assert.deepEqual(await swr(a.c, 'k', O, load), { n: 1 })
  await a.settle()
  assert.equal(kv.puts, 1)
  const b = request(kv)
  assert.deepEqual(await swr(b.c, 'k', O, load), { n: 1 }, 'the stored copy, after a JSON round trip')
  assert.equal(loads, 1, 'fresh: no load')
})

test('stale is served at once; a refresh that fails keeps the stored value', async () => {
  const kv = fakeKv()
  await swrPut(kv, 'k', { v: 'old' }, 3600)
  kv.age('k', STALE)
  const a = request(kv)
  let tries = 0
  const busy = async () => {
    tries++
    throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
  }
  assert.deepEqual(await swr(a.c, 'k', O, busy), { v: 'old' }, 'stale answers the request, the refresh runs behind it')
  await a.settle()
  assert.equal(tries, 1)
  assert.equal(JSON.parse(kv.m.get('k')).v.v, 'old', 'the failed refresh did not touch the stored value')
  const b = request(kv)
  assert.deepEqual(await swr(b.c, 'k', O, busy), { v: 'old' }, 'still served')
  await b.settle()
  assert.equal(tries, 1, 'not tried again within the refresh spacing (one per key per minute, everywhere)')
  kv.m.delete('swr:space:k') // the marker's minute is over
  const c = request(kv)
  assert.deepEqual(await swr(c.c, 'k', O, busy), { v: 'old' })
  await c.settle()
  assert.equal(tries, 2, 'tried again by a later request')
})

test('one refresh for many readers of a stale value in this isolate; the new value lands', async () => {
  const kv = fakeKv()
  await swrPut(kv, 'k', 'old', 3600)
  kv.age('k', STALE)
  let loads = 0
  let release
  const gate = new Promise((r) => (release = r))
  const load = async () => {
    loads++
    await gate
    return 'new'
  }
  const reqs = Array.from({ length: 12 }, () => request(kv))
  const got = await Promise.all(reqs.map((r) => swr(r.c, 'k', O, load)))
  assert.ok(got.every((x) => x === 'old'))
  await new Promise((r) => setTimeout(r, 0)) // the refresh checks its spacing marker first
  assert.equal(loads, 1, 'one refresh, not twelve')
  release()
  await Promise.all(reqs.map((r) => r.settle()))
  const after = request(kv)
  assert.equal(await swr(after.c, 'k', O, load), 'new')
  assert.equal(loads, 1)
})

test('no promise crosses requests: a request whose read never settles cannot hold up another', async () => {
  const kv = fakeKv()
  // request A misses and its load never settles (in Workers: A ended and its I/O was cancelled)
  const a = request(kv)
  const hangs = () => new Promise(() => {})
  const pa = swr(a.c, 'k', O, hangs)
  // request B misses the same key while A is still waiting: it must do its own read and finish
  const b = request(kv)
  let bLoads = 0
  const pb = swr(b.c, 'k', O, async () => (++bLoads, 'b'))
  assert.notEqual(pa, pb)
  const r = await Promise.race([pb, new Promise((res) => setTimeout(() => res('hung'), 200))])
  assert.equal(r, 'b', 'B answered from its own read')
  assert.equal(bLoads, 1)
  // a stale value whose refresh hangs in A: B is answered from the stored copy, never from A's refresh
  await swrPut(kv, 's', 'old', 3600)
  kv.age('s', STALE)
  const a2 = request(kv)
  assert.equal(await swr(a2.c, 's', O, hangs), 'old')
  const b2 = request(kv)
  const r2 = await Promise.race([swr(b2.c, 's', O, hangs), new Promise((res) => setTimeout(() => res('hung'), 200))])
  assert.equal(r2, 'old')
})

test('keep=false is not stored; spacing lets one heavy refresh start per slot; a broken KV reads D1', async () => {
  const kv = fakeKv()
  const a = request(kv)
  assert.equal(await swr(a.c, 'small', { ...O, keep: (v) => v.big }, async () => ({ big: false })).then((v) => v.big), false)
  await a.settle()
  assert.equal(kv.m.has('small'), false)
  // two stale large entities: the second refresh waits for the next slot
  await swrPut(kv, 'e1', 1, 3600)
  await swrPut(kv, 'e2', 2, 3600)
  kv.age('e1', STALE)
  kv.age('e2', STALE)
  let loads = 0
  const spacing = { name: 'entity', everyS: 20 }
  const r1 = request(kv)
  await swr(r1.c, 'e1', { ...O, spacing }, async () => (++loads, 10))
  await r1.settle()
  const r2 = request(kv)
  await swr(r2.c, 'e2', { ...O, spacing: () => spacing }, async () => (++loads, 20))
  await r2.settle()
  assert.equal(loads, 1, 'one refresh per slot')
  assert.equal(JSON.parse(kv.m.get('e2')).v, 2, 'the other keeps its stored copy until its turn')
  // KV unreachable: the page still works, straight from D1
  kv.failGet = true
  const r3 = request(kv)
  assert.equal(await swr(r3.c, 'e1', O, async () => 'direct'), 'direct')
  // a stored value of another shape is treated as missing
  kv.failGet = false
  kv.m.set('odd', JSON.stringify({ something: 'else' }))
  const r4 = request(kv)
  assert.equal(await swr(r4.c, 'odd', O, async () => 'loaded'), 'loaded')
  assert.match(await keyHash('般若 heart sutra'), /^[0-9a-f]{32}$/)
  assert.notEqual(await keyHash('a\nb'), await keyHash('a b'))
})

test('standIn: a miss answers with the stand-in at once, the full load runs behind it (spaced) and is what later requests get', async () => {
  const kv = fakeKv()
  let full = 0
  let cheap = 0
  const o = { freshS: 600, keepS: 3600, spacing: { name: 'fill', everyS: 10 }, standIn: async () => ({ v: 'bounded', n: ++cheap }) }
  const load = async () => ({ v: 'deep', n: ++full })
  const a = request(kv)
  assert.deepEqual(await swr(a.c, 'k', o, load), { v: 'bounded', n: 1 })
  assert.equal(full, 0, 'the deep read did not run in the request')
  await a.settle()
  assert.equal(full, 1, 'it ran behind the response')
  assert.equal(JSON.parse(kv.m.get('k')).v.v, 'deep', 'and was stored; the stand-in never is')
  const b = request(kv)
  assert.deepEqual(await swr(b.c, 'k', o, load), { v: 'deep', n: 1 })
  // another key inside the spacing: the stand-in now, no second deep read until everyS has passed
  const c = request(kv)
  assert.deepEqual(await swr(c.c, 'k2', o, load), { v: 'bounded', n: 2 })
  await c.settle()
  assert.equal(full, 1, 'one deep read per spacing interval site-wide')
  assert.equal(kv.m.has('k2'), false)
})
