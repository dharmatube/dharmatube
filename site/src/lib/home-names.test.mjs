// The home page's name shelves (lib/home-names.ts): how a name is found in a title, the cover of a tile per reader,
// the subjects shelf's order, the stored names. Bundled with esbuild first (the module imports home-mix.ts and
// home-pick.ts without an extension). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const out = await build({
  stdin: { contents: "export * from './home-names.ts'", resolveDir: dirname(fileURLToPath(import.meta.url)), loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
})
const N = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

const NOW = Date.parse('2026-12-04T12:00:00Z')
const HEART = { type: 'text', slug: 'heart-sutra', name: 'Heart Sutra', names: JSON.stringify({ en: 'Heart Sutra', zh: '心经', 'zh-Hant': '心經', ja: '般若心経', skt: 'Prajñāpāramitāhṛdaya', bo: 'ཤེས་རབ་སྙིང་པོ' }), count: 18098 }
let n = 0
/** A sample video: a long English teaching from a core channel, 2024, that does not name anything, unless overridden. */
const vid = (o = {}) => ({
  video_id: `v${String(++n).padStart(10, '0')}`,
  channel_id: `UC${n}`,
  title: 'A talk',
  title_en: null,
  title_zh: null,
  published_at: '2024-05-01T00:00:00Z',
  duration_sec: 3600,
  content_type: 'teaching',
  rank_score: 400,
  orig_lang: 'en',
  layer: 'core',
  ...o,
})
const pick = (sample, e = HEART, group = 'en', used = new Set(), channels = new Set()) => N.pickCover(sample, e, used, channels, group)?.video_id ?? null

test('a name is found in any of the titles, in any of its names, whatever the case, accents or spacing', () => {
  const names = N.foldedNames(HEART)
  assert.ok(names.includes('heartsutra') && names.includes('心经') && names.includes('般若心経'))
  assert.ok(N.titleNames({ title: 'THE HEART  SUTRA, line by line' }, names))
  assert.ok(N.titleNames({ title: '心經講記 第三講' }, names)) // the Traditional form is one of its names
  assert.ok(N.titleNames({ title: 'Bài giảng', title_en: 'On the Heart Sutra', title_zh: null }, names)) // the English title
  assert.ok(N.titleNames({ title: 'prajnaparamitahrdaya explained' }, names)) // without the diacritics
  assert.ok(!N.titleNames({ title: 'The Diamond Sutra' }, names))
  // a name of one letter is no name to look for
  assert.deepEqual(N.foldedNames({ name: 'x', slug: 'x', names: null }), [])
})

test('the cover: a talk on the subject in a language the reader follows; never a clip or a cover already used', () => {
  const plain = vid()
  const named = vid({ title: 'Heart Sutra, session 2' })
  const clip = vid({ title: 'Heart Sutra in one minute', duration_sec: 60 })
  assert.equal(pick([plain, named, clip]), named.video_id)
  assert.equal(pick([plain, named], HEART, 'en', new Set([named.video_id])), plain.video_id)
  assert.equal(pick([clip]), null)
  // a Japanese reader gets a Japanese talk when the sample has one; an English reader the English one
  const ja = vid({ title: '般若心経 講義', orig_lang: 'ja' })
  assert.equal(pick([named, ja], HEART, 'ja'), ja.video_id)
  assert.equal(pick([named, ja], HEART, 'en'), named.video_id)
  // without one, the best of the others
  assert.equal(pick([vid({ orig_lang: 'th' }), ja], HEART, 'ko'), ja.video_id)
})

test('the cover: soft old pictures, shouted titles, day-long streams and a channel the shelf already shows come later', () => {
  const good = vid({ title: 'Heart Sutra' })
  assert.equal(pick([vid({ title: 'Heart Sutra', published_at: '2011-01-01T00:00:00Z' }), good]), good.video_id)
  assert.equal(pick([vid({ title: 'HEART SUTRA: THE SECRET THEY NEVER TOLD YOU' }), good]), good.video_id)
  assert.equal(pick([vid({ title: 'Heart Sutra!' }), good]), good.video_id)
  assert.equal(pick([vid({ title: 'Heart Sutra', duration_sec: 8 * 3600 }), good]), good.video_id)
  const other = vid({ title: 'Heart Sutra' })
  assert.equal(pick([good, other], HEART, 'en', new Set(), new Set([good.channel_id])), other.video_id)
  // a teacher's tile wants a talk that names the teacher above a better-ranked one that does not
  const teacher = { type: 'teacher', slug: 'ajahn-chah', name: 'Ajahn Chah', names: JSON.stringify({ en: 'Ajahn Chah', th: 'หลวงพ่อชา' }), count: 900 }
  const his = vid({ title: 'หลวงพ่อชา สุภัทโท เทศน์', orig_lang: 'th', rank_score: 300 })
  assert.equal(pick([vid({ rank_score: 465 }), his], teacher, 'th'), his.video_id)
})

test('subjects: topics and practices by count, one tile per slug, the format words left out', () => {
  const t = (slug, count, type = 'topic') => ({ type, slug, name: slug, names: null, count })
  const order = N.topicOrder([t('dharma', 900), t('meditation', 800), t('karma', 300), t('dharma-talk', 700)], [t('meditation', 500, 'practice'), t('metta', 400, 'practice')])
  assert.deepEqual(order.map((e) => `${e.type}:${e.slug}`), ['topic:meditation', 'practice:metta', 'topic:karma'])
})

test('the shelves: no video covers two tiles for one reader; other groups keep their own cover only where it differs', () => {
  const lotus = { type: 'text', slug: 'lotus-sutra', name: 'Lotus Sutra', names: JSON.stringify({ en: 'Lotus Sutra', zh: '法华经', skt: 'Saddharmapuṇḍarīka', bo: 'དམ་ཆོས' }), count: 19607 }
  const chah = { type: 'teacher', slug: 'ajahn-chah', name: 'Ajahn Chah', names: null, count: 900 }
  const empty = { type: 'text', slug: 'no-talks', name: 'No Talks', names: null, count: 5 }
  const shared = vid({ title: 'Heart Sutra and Lotus Sutra' })
  const zh = vid({ title: '法华经讲记', orig_lang: 'zh' })
  const samples = new Map([
    ['text:heart-sutra', [shared]],
    ['text:lotus-sutra', [shared, vid({ title: 'Lotus Sutra 2' }), zh]],
    ['teacher:ajahn-chah', [vid({ title: 'Ajahn Chah' })]],
    ['text:no-talks', [vid({ duration_sec: 30 })]],
  ])
  const h = N.homeNames({ texts: [HEART, empty, lotus], teachers: [chah], topics: [] }, samples, NOW)
  assert.equal(h.at, NOW)
  assert.deepEqual(h.texts.map((c) => c.slug), ['heart-sutra', 'lotus-sutra']) // a name without a usable cover is left out
  assert.equal(h.texts[0].cover, shared.video_id)
  assert.notEqual(h.texts[1].cover, shared.video_id) // taken by the Heart Sutra
  assert.equal(h.texts[1].by?.zh, zh.video_id) // a Chinese reader's Lotus Sutra is a Chinese talk
  assert.equal(N.coverFor(h.texts[1], 'zh-Hant'), zh.video_id)
  assert.equal(N.coverFor(h.texts[1], 'en'), h.texts[1].cover)
  assert.equal(h.texts[0].by, undefined) // nothing better for anyone: no per-group entry
  assert.equal(h.teachers.length, 1)
  // the stored names keep the UI languages only (the tile shows one name, in the reader's language)
  assert.deepEqual(JSON.parse(h.texts[0].names), { en: 'Heart Sutra', zh: '心经', 'zh-Hant': '心經', ja: '般若心経' })
  // at most NAMES_PER_SHELF tiles
  const many = Array.from({ length: N.NAMES_PER_SHELF + 5 }, (_, i) => ({ type: 'text', slug: `t${i}`, name: `Text ${i}`, names: null, count: 100 - i }))
  const ms = new Map(many.map((e) => [`text:${e.slug}`, [vid()]]))
  assert.equal(N.homeNames({ texts: many, teachers: [], topics: [] }, ms, NOW).texts.length, N.NAMES_PER_SHELF)
})
