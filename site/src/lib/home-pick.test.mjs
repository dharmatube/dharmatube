// The home page's choice per reader language (lib/home-pick.ts). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseLang, pickForReader, readable } from './home-pick.ts'

/** Cards named by their spoken language and position: 'th1' = the first Thai talk. */
const cards = (...langs) => {
  const n = {}
  return langs.map((l) => {
    const k = l ?? 'none'
    n[k] = (n[k] ?? 0) + 1
    return { video_id: `${k}${n[k]}`, orig_lang: l }
  })
}
const ids = (list) => list.map((x) => x.video_id)

test("readable: the reader's own language and English; regional variants read as their base language", () => {
  assert.ok(readable('th', 'th'))
  assert.ok(readable('en', 'th'))
  assert.ok(!readable('my', 'th'))
  assert.ok(!readable('th', 'en'))
  // zh-Hant and zh readers both follow a talk spoken in zh (and Cantonese)
  assert.ok(readable('zh', 'zh-Hant'))
  assert.ok(readable('zh', 'zh'))
  assert.ok(readable('yue', 'zh-Hant'))
  assert.ok(readable('zh-TW', 'zh'))
  assert.ok(readable('EN_GB', 'vi'))
  assert.ok(!readable('ja', 'zh-Hant'))
  assert.deepEqual(['zh-Hant', 'zh', 'yue', 'cmn', ' VI ', 'pi'].map(baseLang), ['zh', 'zh', 'zh', 'zh', 'vi', 'pi'])
})

test('a missing or unknown spoken language counts as readable', () => {
  for (const l of [null, undefined, '', 'und', 'zxx', 'mul', '??']) assert.ok(readable(l, 'ko'), String(l))
  assert.deepEqual(ids(pickForReader(cards(null, 'my', undefined, 'und'), 'ko', 4, false)), ['none1', 'none2', 'und1'])
})

test('order kept among readable; the others only fill, after every readable one, in their own order', () => {
  const c = cards('vi', 'en', 'th', 'vi', 'my', 'en', 'th')
  assert.deepEqual(ids(pickForReader(c, 'vi', 4, true)), ['vi1', 'en1', 'vi2', 'en2'], 'enough readable: no fill')
  assert.deepEqual(ids(pickForReader(c, 'vi', 6, true)), ['vi1', 'en1', 'vi2', 'en2', 'th1', 'my1'], 'short: the first others fill')
  assert.deepEqual(ids(pickForReader(c, 'en', 3, true)), ['en1', 'en2', 'vi1'])
})

test('Live (no fill): readable streams only, and nothing when none is readable', () => {
  const c = cards('th', 'th', 'en', 'my')
  assert.deepEqual(ids(pickForReader(c, 'en', 6, false)), ['en1'])
  assert.deepEqual(ids(pickForReader(c, 'th', 6, false)), ['th1', 'th2', 'en1'])
  assert.deepEqual(pickForReader(cards('th', 'my', 'si'), 'es', 6, false), [])
  assert.deepEqual(pickForReader([], 'en', 6, false), [])
})
