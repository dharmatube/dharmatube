// Checks for the home page's daily rotation and language mix (home-mix.ts) and the title fallback (db.ts localized).
// Run: node --test src/lib/*.test.mjs   (Node 22.15+ strips types)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { etDay, dayKey, tieKeySql, stringKey, KEY_P, spokenGroup, uiGroup, spokenGroupSql, mixByTurn, normTitle } = await import('./home-mix.ts')
const { localized, sameTitle } = await import('./db.ts')
const { DatabaseSync } = await import('node:sqlite')

test('etDay: the New York calendar day, across EST and EDT', () => {
  assert.equal(etDay(Date.parse('2026-11-20T04:59:59Z')), '2026-11-19') // 23:59 EST
  assert.equal(etDay(Date.parse('2026-11-20T05:00:00Z')), '2026-11-20') // 00:00 EST
  assert.equal(etDay(Date.parse('2026-07-01T03:59:59Z')), '2026-06-30') // 23:59 EDT
  assert.equal(etDay(Date.parse('2026-07-01T04:00:00Z')), '2026-07-01')
  assert.equal(etDay(Date.parse('2026-03-08T07:30:00Z')), '2026-03-08') // the night the clocks change
})

test('dayKey: fixed for a day, different across days and salts, constants in range', () => {
  assert.deepEqual(dayKey('2026-11-20'), dayKey('2026-11-20'))
  const seen = new Set()
  for (let d = 1; d <= 60; d++) {
    for (const salt of ['', 'shelf', 'series']) {
      const k = dayKey(`2026-11-${String(d).padStart(2, '0')}`, salt)
      assert.ok(Number.isSafeInteger(k.a) && k.a >= 1 && k.a < KEY_P)
      assert.ok(Number.isSafeInteger(k.b) && k.b >= 0 && k.b < KEY_P)
      seen.add(`${k.a}:${k.b}`)
    }
  }
  assert.equal(seen.size, 180)
})

test('tieKeySql: refuses anything but in-range integers and a plain column', () => {
  assert.throws(() => tieKeySql({ day: 'x', a: 0, b: 1 }))
  assert.throws(() => tieKeySql({ day: 'x', a: KEY_P, b: 1 }))
  assert.throws(() => tieKeySql({ day: 'x', a: 1.5, b: 1 }))
  assert.throws(() => tieKeySql({ day: 'x', a: 3, b: -1 }))
  assert.throws(() => tieKeySql(dayKey('2026-11-20'), 'fts_rowid; DROP TABLE videos'))
  assert.match(tieKeySql(dayKey('2026-11-20')), /^\(\(abs\(COALESCE\(fts_rowid, 0\) % 2147483647\) \* \d+ \+ \d+\) % 2147483647\)$/)
})

/** 63-bit values like videos.fts_rowid (BigInt: beyond JS's safe integers), deterministic. */
function rowids(n) {
  let x = 0x9e3779b97f4a7c15n
  const out = []
  for (let i = 0; i < n; i++) {
    x = (x * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn
    out.push(x >> 1n) // 63 bits, non-negative
  }
  return out
}

function sqliteWith(ids) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE v (id INTEGER PRIMARY KEY, fts_rowid INTEGER)')
  const ins = db.prepare('INSERT INTO v (id, fts_rowid) VALUES (?, ?)')
  ids.forEach((r, i) => ins.run(i, r))
  return db
}

test('tie key in SQL: exact integer arithmetic on 63-bit ids, same as BigInt, below 2^31', () => {
  const ids = rowids(2000)
  ids.push(9223372036854775807n, 0n)
  const db = sqliteWith(ids)
  const k = dayKey('2026-11-20')
  const st = db.prepare(`SELECT id, ${tieKeySql(k)} AS tk, typeof(${tieKeySql(k)}) AS ty FROM v ORDER BY id`)
  st.setReadBigInts(true)
  for (const r of st.all()) {
    const want = ((ids[Number(r.id)] % BigInt(KEY_P)) * BigInt(k.a) + BigInt(k.b)) % BigInt(KEY_P)
    assert.equal(r.ty, 'integer')
    assert.equal(r.tk, want)
  }
})

test('tie key in SQL: a different order every day (the top 6 of 5000 ties barely overlap day to day)', () => {
  const db = sqliteWith(rowids(5000))
  const top = (day) => db.prepare(`SELECT id FROM v ORDER BY ${tieKeySql(dayKey(day))}, id LIMIT 6`).all().map((r) => r.id)
  const days = Array.from({ length: 30 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`)
  const tops = days.map(top)
  assert.deepEqual(top(days[0]), tops[0], 'same day, same order')
  let overlap = 0
  for (let i = 1; i < tops.length; i++) overlap += tops[i].filter((x) => tops[i - 1].includes(x)).length
  assert.ok(overlap <= 2, `overlap ${overlap}`)
  // and every row gets its turn: over 30 days the tops are spread, not stuck on a few
  assert.ok(new Set(tops.flat()).size >= 170)
})

test('stringKey: per day, per id', () => {
  const k1 = dayKey('2026-11-20', 'series')
  const k2 = dayKey('2026-11-21', 'series')
  assert.equal(stringKey(k1, 'PLabc'), stringKey(k1, 'PLabc'))
  assert.notEqual(stringKey(k1, 'PLabc'), stringKey(k2, 'PLabc'))
})

test('language groups: zh and zh-Hant read zh and yue; other UI languages their own code', () => {
  assert.equal(uiGroup('zh-Hant'), 'zh')
  assert.equal(uiGroup('th'), 'th')
  assert.equal(spokenGroup('yue'), 'zh')
  assert.equal(spokenGroup('zh'), 'zh')
  assert.equal(spokenGroup('es'), 'es')
  assert.equal(spokenGroup('my'), '')
  assert.equal(spokenGroup(null), '')
  const db = new DatabaseSync(':memory:')
  for (const l of ['zh', 'yue', 'en', 'ja', 'ko', 'vi', 'th', 'es', 'my', 'bo']) {
    assert.equal(db.prepare(`SELECT ${spokenGroupSql('x')} AS g FROM (SELECT ? AS x)`).get(l)?.g ?? '', spokenGroup(l), l)
  }
})

// --------------------------------------------------------------- mixByTurn

/** id "<tradition><n>-<lang>", channel "<tradition>c<n>" unless given */
const lists = (spec) =>
  spec.map((langs, ti) => langs.map((l, i) => ({ id: `${ti}.${i}-${l}`, ch: typeof l === 'object' ? l.ch : `${ti}c${i}`, lang: typeof l === 'object' ? l.lang : l })))
const mix = (ls, own, n = 6) => mixByTurn(ls, { n, own: (x) => x.lang === own, id: (x) => x.id, channel: (x) => x.ch })
const trads = (out) => out.map((x) => Number(x.id.split('.')[0]))

test('mix: plenty of both -> own, other, own, other..., traditions in turn', () => {
  const ls = lists([
    ['en', 'zh', 'zh', 'en'],
    ['zh', 'en', 'en', 'zh'],
    ['en', 'en', 'zh', 'zh'],
    ['zh', 'zh', 'en', 'en'],
    ['en', 'zh', 'en', 'zh'],
  ])
  const out = mix(ls, 'zh')
  assert.deepEqual(out.map((x) => x.lang), ['zh', 'en', 'zh', 'en', 'zh', 'en'])
  assert.deepEqual(trads(out), [0, 1, 2, 3, 4, 0])
  assert.equal(out.filter((x) => x.lang === 'zh').length, 3)
})

test('mix: own language only in one tradition -> still half, taken from there; the others fill in turn', () => {
  // like a Thai viewer: Thai teachings in Theravada, almost none elsewhere
  const ls = lists([['th', 'th', 'th', 'en', 'th'], ['zh', 'ko'], ['en', 'bo'], ['en'], ['ja', 'en']])
  const out = mix(ls, 'th')
  assert.equal(out.filter((x) => x.lang === 'th').length, 3)
  assert.deepEqual(out.map((x) => x.lang === 'th'), [true, false, true, false, true, false])
  assert.deepEqual(new Set(trads(out.filter((x) => x.lang !== 'th'))), new Set([1, 2, 3]))
})

test('mix: no own language anywhere -> traditions in turn, as before', () => {
  const ls = lists([['en', 'en'], ['zh', 'zh'], ['en'], ['en'], ['ko']])
  const out = mix(ls, 'es')
  assert.deepEqual(trads(out), [0, 1, 2, 3, 4, 0])
})

test('mix: only own language -> all own (nothing else to show)', () => {
  const out = mix(lists([['ko', 'ko', 'ko'], ['ko', 'ko'], ['ko']]), 'ko')
  assert.equal(out.length, 6)
  assert.ok(out.every((x) => x.lang === 'ko'))
})

test('mix: one per channel and per id, across traditions; short lists give a short shelf', () => {
  const ls = lists([
    [{ lang: 'zh', ch: 'A' }, { lang: 'en', ch: 'A' }, { lang: 'zh', ch: 'B' }],
    [{ lang: 'zh', ch: 'A' }, { lang: 'en', ch: 'C' }],
  ])
  const out = mix(ls, 'zh')
  const chs = out.map((x) => x.ch)
  assert.equal(new Set(chs).size, chs.length)
  assert.deepEqual(chs.sort(), ['A', 'B', 'C'])
})

test('mix: a list holds its best first: within a tradition the order given is kept', () => {
  const out = mix(lists([['zh', 'zh', 'zh']]), 'zh', 2)
  assert.deepEqual(out.map((x) => x.id), ['0.0-zh', '0.1-zh'])
})

test('normTitle: spacing, punctuation, width and case do not make a different series', () => {
  assert.equal(normTitle('秒懂楞严'), normTitle('秒懂 楞严！'))
  assert.equal(normTitle('《秒懂楞严》'), normTitle('秒懂楞严'))
  assert.equal(normTitle('ＡＢＣ Sutta'), normTitle('abc sutta'))
  assert.notEqual(normTitle('Heart Sutra 1'), normTitle('Heart Sutra 2'))
})

// --------------------------------------------------------------- localized: titles in the languages with no stored title

const V = { video_id: 'v1', title: 'မေတ္တာ တရားတော်', title_zh: '慈心开示', title_en: 'A talk on loving-kindness', summary_zh: null, summary_en: null, orig_lang: 'my' }

test('localized: a talk in another language shows the English label in ja, ko, vi, th, es', () => {
  for (const l of ['ja', 'ko', 'vi', 'th', 'es']) {
    const r = localized(V, l)
    assert.equal(r.title, V.title_en, l)
    assert.equal(r.fallback, 'en', l)
  }
})

test('localized: zh-Hant takes the Chinese label first, in Traditional characters (finding F2), then English', () => {
  assert.deepEqual([localized(V, 'zh-Hant').title, localized(V, 'zh-Hant').fallback], ['慈心開示', undefined])
  const noZh = { ...V, title_zh: null }
  assert.deepEqual([localized(noZh, 'zh-Hant').title, localized(noZh, 'zh-Hant').fallback], [V.title_en, 'en'])
})

test('localized: own language keeps the original; a stored translation wins; no label keeps the original', () => {
  assert.equal(localized({ ...V, orig_lang: 'th', title: 'ธรรมะ' }, 'th').title, 'ธรรมะ')
  assert.equal(localized({ ...V, orig_lang: 'yue', title: '心經' }, 'zh-Hant').title, '心經')
  const i18n = new Map([['v1', { video_id: 'v1', lang: 'ko', title: '자애 법문', summary: null, model: 'x', created_at: null }]])
  assert.deepEqual(localized(V, 'ko', i18n), { title: '자애 법문', summary: null })
  assert.equal(localized({ ...V, title_en: null }, 'ko').title, V.title)
  assert.equal(localized({ ...V, title_en: null }, 'ko').fallback, undefined)
  // zh and en unchanged
  assert.equal(localized(V, 'zh').title, '慈心开示')
  assert.equal(localized(V, 'en').title, V.title_en)
})

// --------------------------------------------------------------- the "AI translation" mark (walkthrough 11-28)
// Only a title that differs from the original and came from the translator is marked: an English talk in English kept
// its tidied label ("Ajahn Brahm - " cut off) under the mark, and in ja/ko/vi/es the English original showed as an
// English "translation" with the mark.

const EN_TALK = { video_id: 'v2', title: 'Ajahn Brahm - Wisdom at Dawn', title_zh: '黎明的智慧', title_en: 'Wisdom at Dawn', summary_zh: null, summary_en: null, orig_lang: 'en' }

test('AI mark: an English talk keeps its own title in English and, with no translation stored, in ja, ko, vi, th, es', () => {
  assert.equal(localized(EN_TALK, 'en').title, EN_TALK.title)
  for (const l of ['ja', 'ko', 'vi', 'th', 'es']) {
    const r = localized(EN_TALK, l)
    assert.equal(r.title, EN_TALK.title, l)
    assert.equal(r.fallback, undefined, `${l}: no stand-in, so no "AI translation" over it`)
  }
  // a real translation still shows (and is marked by the page: it differs from the original)
  const i18n = new Map([['v2', { video_id: 'v2', lang: 'ja', title: '夜明けの智慧', summary: null, model: 'x', created_at: null }]])
  assert.equal(localized(EN_TALK, 'ja', i18n).title, '夜明けの智慧')
  // Chinese readers get the Chinese label, Traditional readers it converted: those are translations
  assert.equal(localized(EN_TALK, 'zh').title, '黎明的智慧')
  assert.equal(localized(EN_TALK, 'zh-Hant').title, '黎明的智慧')
})

test('AI mark: a talk in the reader\'s language keeps its title even when a translation was stored; equal titles are the same', () => {
  const ja = { ...EN_TALK, title: '夜明けの智慧', orig_lang: 'ja' }
  const i18n = new Map([['v2', { video_id: 'v2', lang: 'ja', title: '夜明けの知恵', summary: null, model: 'x', created_at: null }]])
  assert.equal(localized(ja, 'ja', i18n).title, '夜明けの智慧')
  assert.ok(sameTitle('Wisdom  at Dawn ', 'wisdom at dawn'), 'spaces and case')
  assert.ok(sameTitle('ＡＢＣ', 'abc'), 'NFKC')
  assert.ok(!sameTitle('Wisdom at Dawn', 'Ajahn Brahm - Wisdom at Dawn'))
  // a talk in another language still shows the English label as a stand-in (finding F2): that one is a translation
  assert.equal(localized(V, 'ja').fallback, 'en')
})
