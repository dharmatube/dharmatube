// Checks for the per-isolate value cache. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isolateCache } from './isolate-cache.ts'

test('one read per request while nothing is cached; the settled value is shared afterwards', async () => {
  const c = isolateCache(60_000)
  let reads = 0
  const load = () => {
    reads++
    return new Promise((r) => setTimeout(() => r({ n: reads }), 5))
  }
  const a = {}
  const b = {}
  const pa1 = c.get(a, load)
  const pa2 = c.get(a, load)
  const pb = c.get(b, load)
  assert.equal(pa1, pa2, 'the same request shares its read in flight')
  assert.notEqual(pa1, pb, 'another request never gets a promise it did not create')
  assert.equal(reads, 2)
  await Promise.all([pa1, pb])
  const later = await c.get({}, load)
  assert.equal(reads, 2, 'a settled value answers later requests without a read')
  assert.ok(later.n === 1 || later.n === 2)
})

test('a failed read is not kept; clear() drops the value; ttl 0 always reads', async () => {
  const c = isolateCache(60_000)
  let reads = 0
  await assert.rejects(c.get({}, () => (reads++, Promise.reject(new Error('down')))))
  assert.equal(await c.get({}, () => (reads++, Promise.resolve('ok'))), 'ok')
  assert.equal(reads, 2)
  c.clear()
  assert.equal(await c.get({}, () => (reads++, Promise.resolve('again'))), 'again')
  assert.equal(reads, 3)
  const none = isolateCache(0)
  let n = 0
  await none.get({}, () => (n++, Promise.resolve(1)))
  await none.get({}, () => (n++, Promise.resolve(1)))
  assert.equal(n, 2)
  const forever = isolateCache(Infinity)
  await forever.get({}, () => (n++, Promise.resolve(1)))
  await forever.get({}, () => (n++, Promise.resolve(1)))
  assert.equal(n, 3)
})
