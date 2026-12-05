// Exact scoring of Vectorize reads (vec-score.ts) with fakes: the exact stage (returnValues, topK 50) orders and scores;
// late or failed = the approximate order lifted by floor − approxFloor (so the approximate floor applies); n > 50 reads
// the approximate candidates outside the exact 50 back with getByIds (≤ 20 per call); the debug view's two orders,
// scores and floors. vec-score.ts has only a type import, so node runs it directly. Run: node --test src/ai/vec-score.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PROFILES } from './embed-model.ts'
import { cosine, debugView, scoredQuery } from './vec-score.ts'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const id = (i) => `v${String(i).padStart(10, '0')}`
/** A unit vector at cosine c with e0 (the query): [c, sqrt(1 − c²), 0 …], 256 dims. */
const at = (c) => [c, Math.sqrt(1 - c * c), ...new Array(254).fill(0)]
const Q = at(1)

/**
 * Vectorize fake over `docs` ({id: true cosine}): the approximate query scores each doc 0.2 low and with noise that swaps
 * neighbours (like product quantization); returnValues = the true order and the stored values. Records every call.
 */
function fakeVec(docs, o = {}) {
  const calls = []
  const ids = Object.keys(docs)
  const approxScore = (i) => docs[i] - 0.2 + (o.noise?.[i] ?? 0)
  return {
    calls,
    async query(v, q) {
      calls.push({ kind: 'query', topK: q.topK, values: q.returnValues, filter: q.filter })
      if (q.returnValues) {
        if (o.exactMs) await sleep(o.exactMs)
        if (o.exactFails) throw new Error('vectorize 500')
        if (q.topK > 50) throw new Error('topK > 50 with values')
        const top = [...ids].sort((a, b) => docs[b] - docs[a]).slice(0, q.topK)
        return { count: top.length, matches: top.map((i) => ({ id: i, score: 0, values: at(docs[i]) })) } // score ignored: cosine of the values
      }
      if (o.approxFails) throw new Error('vectorize 503')
      const top = [...ids].sort((a, b) => approxScore(b) - approxScore(a)).slice(0, q.topK)
      return { count: top.length, matches: top.map((i) => ({ id: i, score: approxScore(i) })) }
    },
    async getByIds(list) {
      calls.push({ kind: 'getByIds', n: list.length })
      if (list.length > 20) throw new Error('max id count is 20')
      if (o.getMs) await sleep(o.getMs)
      return list.filter((i) => i in docs).map((i) => ({ id: i, values: at(docs[i]) }))
    },
  }
}
const g = PROFILES.q256

test('cosine: unit and non-unit vectors; mismatched or zero = NaN', () => {
  assert.ok(Math.abs(cosine(at(0.8), Q) - 0.8) < 1e-12)
  assert.ok(Math.abs(cosine([2, 0], [3, 3]) - Math.SQRT1_2) < 1e-12)
  assert.ok(Number.isNaN(cosine([1, 0], [1, 0, 0])))
  assert.ok(Number.isNaN(cosine([0, 0], [1, 0])))
})

test('n ≤ 50: the exact query (returnValues, topK 50) orders and scores; the approximate one only stands by', async () => {
  // 30 docs; b is truly second but the approximate scores put it 4th
  const docs = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [id(i), 0.84 - i * 0.004]))
  const vec = fakeVec(docs, { noise: { [id(1)]: -0.02 } })
  const r = await scoredQuery(vec, Q, { n: 24, profile: g, filter: { tradition: 'theravada' } })
  assert.equal(r.stage, 'exact')
  assert.equal(r.matches.length, 24)
  assert.deepEqual(r.matches.slice(0, 2).map((m) => m.id), [id(0), id(1)])
  assert.ok(Math.abs(r.matches[1].score - 0.836) < 1e-9, 'exact cosine of the stored values')
  assert.deepEqual(vec.calls.map((c) => [c.topK, !!c.values, c.filter?.tradition]), [[24, false, 'theravada'], [50, true, 'theravada']])
  assert.equal(r.tail, undefined)
})

test('the exact stage late or failed: the approximate order, its scores lifted by floor − approxFloor (never no floor)', async () => {
  const docs = { [id(1)]: 0.82, [id(2)]: 0.75, [id(3)]: 0.72 }
  const late = await scoredQuery(fakeVec(docs, { exactMs: 200 }), Q, { n: 8, profile: g, exactMs: 30 })
  assert.deepEqual([late.stage, late.fallback], ['approx', 'timeout'])
  const lift = g.floor - g.approxFloor // 0.02
  assert.deepEqual(late.matches.map((m) => [m.id, Math.round(m.score * 1000) / 1000]), [[id(1), 0.64], [id(2), 0.57], [id(3), 0.54]])
  // lifted scores against the exact floor = approximate scores against the approximate floor
  for (const m of late.matches) assert.equal(m.score >= g.floor, m.score - lift >= g.approxFloor)
  const failed = await scoredQuery(fakeVec(docs, { exactFails: true }), Q, { n: 8, profile: g })
  assert.deepEqual([failed.stage, failed.fallback, failed.matches.length], ['approx', 'error', 3])
  // a profile with no gap between the floors leaves the approximate scores as they came
  const q = await scoredQuery(fakeVec(docs, { exactFails: true }), Q, { n: 8, profile: { ...g, approxFloor: g.floor } })
  assert.ok(Math.abs(q.matches[0].score - 0.62) < 1e-9)
  await assert.rejects(() => scoredQuery(fakeVec(docs, { exactFails: true, approxFails: true }), Q, { n: 8, profile: g }), /503/)
})

test('n > 50: the approximate 100 outside the exact 50 are read back (≤ 20 ids per getByIds) and scored here', async () => {
  const docs = Object.fromEntries(Array.from({ length: 140 }, (_, i) => [id(i), 0.9 - i * 0.002]))
  const vec = fakeVec(docs)
  const r = await scoredQuery(vec, Q, { n: 72, profile: g, keep: true })
  assert.deepEqual([r.stage, r.tail, r.matches.length], ['exact', 'ok', 72])
  assert.deepEqual(r.matches.map((m) => m.id), Array.from({ length: 72 }, (_, i) => id(i))) // the true top 72
  const gets = vec.calls.filter((c) => c.kind === 'getByIds')
  assert.deepEqual(gets.map((c) => c.n), [20, 20, 10]) // 100 approximate candidates − the 50 exact ones
  assert.deepEqual(vec.calls.filter((c) => c.kind === 'query').map((c) => [c.topK, !!c.values]), [[100, false], [50, true]])
  assert.equal(r.exact.length, 100)
  assert.equal(r.approx.length, 100)
  // the tail late: the exact 50 alone, still exact
  const t = await scoredQuery(fakeVec(docs, { getMs: 200 }), Q, { n: 72, profile: g, exactMs: 60 })
  assert.deepEqual([t.stage, t.tail, t.matches.length], ['exact', 'timeout', 50])
})

test('debug view: both orders with both scores, kept under each floor, the budget', async () => {
  // a: exact 0.82 / approx 0.62; b: exact 0.74 / approx 0.56 (over both floors); c: exact 0.72 (under 0.73) / approx 0.55
  // (floors passed to the debug view directly: it compares against whatever floors the caller reads)
  const docs = { a0000000000: 0.82, b0000000000: 0.74, c0000000000: 0.72 }
  const vec = fakeVec(docs, { noise: { b0000000000: 0.02, c0000000000: 0.03 } })
  const r = await scoredQuery(vec, Q, { n: 72, profile: g, keep: true, exactMs: 15_000 })
  const d = debugView(r, { n: 72, floor: 0.73, approxFloor: 0.54, budgetMs: 1000 })
  assert.equal(d.order, 'exact')
  assert.deepEqual(d.matches, [
    { id: 'a0000000000', exact: 0.82, approx: 0.62 },
    { id: 'b0000000000', exact: 0.74, approx: 0.56 },
    { id: 'c0000000000', exact: 0.72, approx: 0.55 },
  ])
  assert.deepEqual(d.approx_order.map((m) => m.id), ['a0000000000', 'b0000000000', 'c0000000000'])
  assert.deepEqual(d.kept, { exact: 2, approx: 3 })
  assert.equal(d.exact_in_budget, true)
  assert.equal(typeof d.ms.exact, 'number')
  // the exact stage failed: the debug view says so and still lists the approximate order
  const f = await scoredQuery(fakeVec(docs, { exactFails: true }), Q, { n: 72, profile: g, keep: true })
  const df = debugView(f, { n: 72, floor: 0.73, approxFloor: 0.54, budgetMs: 1000 })
  assert.deepEqual([df.order, df.fallback, df.kept.exact, df.exact_in_budget, df.matches[0].exact], ['approx', 'error', 0, false, null])
})

test('budget 0 (AI_VECTOR_EXACT_MS "0"): the exact stage is off, the approximate order with its floor', async () => {
  const docs = { [id(1)]: 0.82, [id(2)]: 0.75 }
  // exactFails would make a sent exact query report "error": off never sends it
  const off = await scoredQuery(fakeVec(docs, { exactFails: true }), Q, { n: 8, profile: g, exactMs: 0 })
  assert.deepEqual([off.stage, off.fallback, off.matches.length], ['approx', 'off', 2])
  for (const m of off.matches) assert.equal(m.score >= g.floor, m.score - (g.floor - g.approxFloor) >= g.approxFloor)
})
