// The composed search page's pure parts (search/logic.ts). Run: node --test src/search/*.test.mjs
//   question detection in the 8 UI languages, the Ask chips, the entity the whole query names, duplicate collapsing,
//   re-ranking and head composition, related names, sort and filters, the recent walk, the late semantic results, the
//   D1 pattern limit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  arrangeResults,
  ASK_KEYS,
  askable,
  askKind,
  collapseDuplicates,
  composeHead,
  DEFAULT_MODE,
  fitsD1Pattern,
  fitsFilters,
  fitsLen,
  hasFilter,
  isConceptQuery,
  isDefaultMode,
  isQuestion,
  mergeNewest,
  modeKey,
  packWalk,
  parseSearchMode,
  pickQueryEntity,
  rankTopics,
  rerankWindow,
  searchHref,
  semanticHits,
  sinceDayNum,
  sinceIso,
  titleNamesEntity,
  unpackWalk,
  walkCovers,
  walkPick,
} from './logic.ts'

const card = (id, o = {}) => ({ video_id: id.padEnd(11, '0').slice(0, 11), channel_id: 'UCa', title: `talk ${id}`, duration_sec: 1800, layer: 'listed', rank_score: 100, essence: 2, ...o })

test('isQuestion: question marks, question words in every UI language, long queries', () => {
  for (const q of ['what is emptiness', 'How do I start meditating', '什么是空性', '心经讲什么', '空とは', '瞑想はどうすればいい', '공이란 무엇인가요', 'สุญญตาคืออะไร', 'Tánh Không là gì', '¿qué es la vacuidad?', 'metta?', '心经？', 'a few words about loving kindness practice at home'])
    assert.ok(isQuestion(q), q)
  for (const q of ['heart sutra', '心经', 'metta', 'Ajahn Chah', 'tánh không', '', '   ']) assert.ok(!isQuestion(q), q)
})

test('Ask chips by what the query names; a teacher may lead with short clips, everything else is a concept', () => {
  assert.deepEqual([askKind('text'), askKind('teacher'), askKind('topic'), askKind('practice'), askKind(null), askKind('channel')], ['text', 'teacher', 'term', 'term', 'other', 'other'])
  for (const keys of Object.values(ASK_KEYS)) assert.ok(keys.length >= 2 && keys.every((k) => k.startsWith('ask.')))
  assert.equal(isConceptQuery('teacher'), false)
  assert.equal(isConceptQuery('text'), true)
  assert.equal(isConceptQuery(null), true)
  // no chips of a query with no letter or digit, or one that reads as markup; any script counts
  assert.deepEqual(['🙏✨', '???', 'metta', '心经', 'ธรรม', '108', '<script>x', 'a &amp; b', 'javascript:alert'].map(askable), [false, false, true, true, true, true, false, false, false])
})

test('pickQueryEntity: the whole query is one of its names, in any language; 3+ videos; the largest wins', () => {
  const heart = { type: 'text', slug: 'heart-sutra', name: 'Heart Sutra', names: JSON.stringify({ zh: '心经', ja: '般若心経', vi: 'Bát Nhã Tâm Kinh' }), count: 2000 }
  const small = { type: 'topic', slug: 'heart', name: 'Heart', names: null, count: 2 }
  const chah = { type: 'teacher', slug: 'ajahn-chah', name: 'Ajahn Chah', names: JSON.stringify({ th: 'หลวงพ่อชา' }), count: 900 }
  assert.equal(pickQueryEntity('心经', [heart, chah])?.slug, 'heart-sutra')
  assert.equal(pickQueryEntity('heart sutra?', [heart])?.slug, 'heart-sutra')
  assert.equal(pickQueryEntity('BÁT NHÃ TÂM KINH', [heart])?.slug, 'heart-sutra')
  assert.equal(pickQueryEntity('หลวงพ่อชา', [heart, chah])?.slug, 'ajahn-chah')
  assert.equal(pickQueryEntity('heart', [small, heart]), null, 'too small, and "heart" alone is not the sutra')
  assert.equal(pickQueryEntity('talks on the heart sutra', [heart]), null, 'a name among other words is not the whole query')
  assert.equal(pickQueryEntity('heart-sutra', [heart])?.slug, 'heart-sutra', 'the slug as words')
})

test('collapseDuplicates: the same talk twice keeps the better channel\'s copy at the first place', () => {
  const a = card('a', { channel_id: 'UCa', title: 'Dhammapada Verse 1', duration_sec: 3600, layer: 'listed' })
  const b = card('b', { channel_id: 'UCb', title: 'Dhammapada verse 1!', duration_sec: 3601, layer: 'core' })
  const c = card('c', { channel_id: 'UCa', title: 'Dhammapada Verse 2', duration_sec: 3600 })
  assert.deepEqual(collapseDuplicates([a, c, b]).map((x) => x.video_id.slice(0, 1)), ['b', 'c'])
  // same channel, same title (two uploads of one recording)
  const d = card('d', { title: 'Evening chanting' })
  const e = card('e', { title: 'Evening Chanting', duration_sec: 900 })
  assert.equal(collapseDuplicates([d, e]).length, 1)
})

test('composeHead: ≤ 2 per channel, never two of one channel back to back, held kinds wait for their lead', () => {
  const list = ['a', 'a', 'a', 'b', 'b', 'c'].map((ch, i) => ({ video_id: `v${i}`, channel_id: ch }))
  const head = composeHead(list, { first: 5, perChannel: 2 })
  assert.deepEqual(head.slice(0, 5).map((x) => x.channel_id), ['a', 'b', 'a', 'b', 'c'])
  assert.equal(head.length, list.length, 'nothing dropped: the rest follows')
  const clips = [{ video_id: 'k1', channel_id: 'x', clip: true }, ...['p', 'q', 'r'].map((ch) => ({ video_id: ch, channel_id: ch }))]
  const held = composeHead(clips, { first: 4, holds: [{ held: (v) => !!v.clip, lead: 2 }] })
  assert.deepEqual(held.map((x) => x.video_id), ['p', 'q', 'k1', 'r'])
})

test('arrangeResults: the named entity\'s talks rise, essence and core channels help, very short clips are held back', () => {
  const clip = card('clip', { channel_id: 'UCc', title: 'Heart Sutra in 30 seconds', duration_sec: 30 })
  const plain = Array.from({ length: 8 }, (_, i) => card(`p${i}`, { channel_id: `UC${i}`, title: `Dharma talk ${i}`, essence: 1 }))
  const named = card('named', { channel_id: 'UCn', title: 'The Heart Sutra, verse by verse', essence: 3 })
  const list = [clip, ...plain, named]
  const named1 = titleNamesEntity(['Heart Sutra', '心经'])
  const out = arrangeResults(list, { concept: true, signals: { tagged: new Set([named.video_id]), named: named1 } })
  assert.equal(out[0].video_id, named.video_id)
  assert.ok(out.findIndex((x) => x === clip) >= 6, 'a clip waits behind 6 substantial talks')
  assert.equal(new Set(out.map((x) => x.video_id)).size, list.length)
  assert.ok(named1('般若波罗蜜多心经讲记'), 'a Han name inside a title')
  assert.ok(!named1('Heart of the Matter'))
  // deterministic: the same window gives the same order
  assert.deepEqual(rerankWindow(list).map((x) => x.video_id), rerankWindow(list).map((x) => x.video_id))
})

test('rankTopics: names common among the top results, a very broad one discounted, the entity itself skipped', () => {
  const rows = [
    { type: 'topic', slug: 'emptiness', name: 'Emptiness', count: 5000, n: 6 },
    { type: 'text', slug: 'heart-sutra', name: 'Heart Sutra', count: 2000, n: 9 },
    { type: 'teacher', slug: 'thich-nhat-hanh', name: 'Thích Nhất Hạnh', count: 300, n: 4 },
    { type: 'topic', slug: 'once', name: 'Once', count: 10, n: 1 },
  ]
  assert.deepEqual(rankTopics(rows, { skip: new Set(['heart-sutra']), max: 5 }).map((r) => r.slug), ['thich-nhat-hanh', 'emptiness'])
})

test('sort and filters: parsed with defaults, keys and links keep the page\'s filters, bounds as stored', () => {
  assert.deepEqual(parseSearchMode({}), DEFAULT_MODE)
  assert.deepEqual(parseSearchMode({ sort: 'NEW', date: 'week', len: 'over20' }), { sort: 'new', date: 'week', len: 'over20' })
  assert.deepEqual(parseSearchMode({ sort: 'views', date: 'decade', len: 'x' }), DEFAULT_MODE, 'no "most viewed": unknown values are the default')
  assert.ok(isDefaultMode(DEFAULT_MODE) && !hasFilter(DEFAULT_MODE))
  assert.equal(modeKey(DEFAULT_MODE), '')
  assert.equal(modeKey({ sort: 'new', date: 'any', len: '4-20' }), 'new.any.4-20')
  assert.equal(
    searchHref({ q: 'metta', tradition: 'theravada', spoken: 'th', handle: '@x', type: 'qa' }, { sort: 'new', date: 'month', len: 'any' }),
    '/search?q=metta&tradition=theravada&spoken=th&channel=%40x&type=qa&sort=new&date=month',
  )
  const now = Date.parse('2026-11-23T12:00:00Z')
  assert.equal(sinceIso('week', now), '2026-11-16T12:00:00Z')
  assert.equal(sinceIso('any', now), null)
  assert.equal(sinceDayNum('2026-11-16T12:00:00Z'), 20261116)
  assert.ok(fitsLen(239, 'under4') && !fitsLen(240, 'under4') && fitsLen(240, '4-20') && fitsLen(1201, 'over20'))
  assert.ok(!fitsLen(null, 'under4') && fitsLen(null, 'any'), 'a stream without a length fits no length filter')
  assert.ok(fitsFilters({ published_at: '2026-11-20T00:00:00Z', duration_sec: 600 }, '2026-11-16T12:00:00Z', '4-20'))
  assert.ok(!fitsFilters({ published_at: '2026-11-01T00:00:00Z', duration_sec: 600 }, '2026-11-16T12:00:00Z', 'any'))
  assert.deepEqual(
    mergeNewest([{ video_id: 'a', published_at: '2026-11-01' }], [{ video_id: 'b', published_at: '2026-11-05' }, { video_id: 'a', published_at: '2026-11-01' }]).map((x) => x.video_id),
    ['b', 'a'],
  )
})

test('the recent walk: packed and unpacked whole, 63-bit rowids kept as text, picked by date, length and channel', () => {
  const rows = [
    { video_id: 'aaaaaaaaaaa', rid: '9223372036854775001', published_at: '2026-11-20T10:00:00Z', duration_sec: 600, channel_id: 'UCx' },
    { video_id: 'bbbbbbbbbbb', rid: '1234', published_at: '2026-11-10T10:00:00Z', duration_sec: null, channel_id: 'UCy' },
  ]
  const w = { at: 1, from: '2026-10-22T00:00:00Z', rows }
  const back = unpackWalk(JSON.parse(JSON.stringify(packWalk(w))))
  assert.deepEqual(back, w)
  assert.equal(back.rows[0].rid, '9223372036854775001', 'never through a JS number')
  assert.equal(unpackWalk({ v: 1 }), null)
  assert.deepEqual(walkPick(w, { since: '2026-11-15T00:00:00Z', len: 'any' }).map((r) => r.video_id), ['aaaaaaaaaaa'])
  assert.deepEqual(walkPick(w, { since: null, len: 'any', channelId: 'UCy' }).map((r) => r.video_id), ['bbbbbbbbbbb'])
  assert.ok(walkCovers(w, '2026-11-16T00:00:00Z') && !walkCovers(w, '2026-10-01T00:00:00Z') && !walkCovers(w, null))
})

test('late semantic results: over the floor, not on the page yet, never throws', async () => {
  const deps = (o = {}) => ({
    vector: async () => ({ v: [1, 0], state: 'ok' }),
    query: async () => [{ id: 'a', score: 0.8 }, { id: 'b', score: 0.7 }, { id: 'c', score: 0.4 }],
    shown: async () => ['a'],
    floor: 0.52,
    limit: 12,
    ...o,
  })
  assert.deepEqual(await semanticHits(deps()), { state: 'ok', ids: ['b'] })
  assert.deepEqual(await semanticHits(deps({ vector: async () => ({ v: null, state: 'timeout' }) })), { state: 'timeout', ids: [] })
  assert.deepEqual(await semanticHits(deps({ query: async () => Promise.reject(new Error('503')) })), { state: 'error', ids: [] })
  assert.deepEqual(await semanticHits(deps({ shown: async () => ['a', 'b'] })), { state: 'empty', ids: [] })
})

test('D1 refuses LIKE or GLOB patterns over 50 bytes: the check counts bytes, not characters', () => {
  assert.ok(fitsD1Pattern('%heart sutra%'))
  assert.ok(!fitsD1Pattern(`%${'a'.repeat(49)}%`))
  assert.ok(!fitsD1Pattern(`%${'般若波罗蜜多心经'.repeat(3)}%`), '24 Han characters are 72 bytes')
})
