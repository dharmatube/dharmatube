// The daily ingest (src/ingest): a new upload goes online with the very rows the pipeline's export would give it, the
// export's exclusions hold, every cap stops work, and a video that leaves YouTube is taken down.
// The parity test runs the pipeline itself (parity_export.py: label_batch.store_reply, build_request, export_d1.py) on
// the same fixture and compares every table. Run: node --test src/ingest/ingest.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'
import { applySeed, d1, dump, fakeAi, fakeKv, fakeYouTube, pipeline, siteDb } from './test-kit.mjs'

const I = await import('./ingest.ts')
const W = await import('./write.ts')
const L = await import('./label.ts')
const R = await import('./rules.ts')

const CH = 'UC6M_EhnSSdTG_SXUp6IAWmQ' // Buddhist Society of Western Australia: on the curated list
const OFF = 'UCnotOnTheCuratedList0000' // a channel D1 still has but the curated list no longer does (excluded)
const NOW = Date.parse('2026-11-28T12:00:00Z') // 04:00 PT: about a sixth of the day's units are open
const channelRow = {
  channel_id: CH, handle: '@BuddhistSocietyWA', name: 'Buddhist Society of Western Australia', api_title: 'Buddhist Society of Western Australia',
  category: 'thai-forest', language: 'en', region: 'au', tradition: 'theravada', kind: 'official', dharma: 'core', band: '主推', score: 97,
  school: 'thai-forest', content: 'teaching', layer: 'core', api_subscribers: 400000, api_video_count: 9000, why: '示例',
}
const v = (id, o) => ({ video_id: id, channel_id: CH, description: '', duration_sec: 3600, view_count: 10, has_caption: 1, privacy: 'public', embeddable: 1,
  made_for_kids: 0, live_broadcast: 'none', default_audio_language: 'en', default_language: 'en', ...o })
const SHARED = 'Support the monastery: https://www.bswa.org/donate?ref=yt\nFollow us https://facebook.com/bswa'
const V1 = v('aaaaaaaaaa1', { title: 'Heart Sutra Course, Part 1', description: `Part one of the course.\n${SHARED}`, published_at: '2026-11-10T10:00:00Z' })
const V2 = v('bbbbbbbbbb2', { title: 'Heart Sutra Course, Part 2 | Ajahn Brahm', description: `Form is emptiness, emptiness is form.\n\n\n\n${SHARED}`, published_at: '2026-11-20T10:00:00Z', duration_sec: 4200 })
const V3 = v('ccccccccc_3', { title: 'พิธีทอดกฐินสามัคคี ณ วัดโพธิญาณ', description: `งานบุญกฐินประจำปี\n${SHARED}`, published_at: '2026-11-25T03:00:00Z', duration_sec: 23000,
  actual_start: '2026-11-25T03:00:00Z' })
const V4 = v('dddddddd-d4', { title: 'On compassion – Placeholder Teacher', published_at: '2026-11-24T10:00:00Z' }) // an excluded teacher's talk
const V5 = v('eeeeeeeeee5', { title: 'One breath #shorts', published_at: '2026-11-23T10:00:00Z', duration_sec: 45, is_short: 1 })
const V6 = v('fffffffff_6', { title: 'Sunday Dhamma Talk (live)', published_at: '2026-11-27T10:00:00Z', duration_sec: 0, is_live: 1, live_broadcast: 'upcoming',
  scheduled_start: '2026-11-30T10:00:00Z' })
const V7 = v('ggggggggg_7', { title: 'Amulets for sale – order now', description: SHARED, published_at: '2026-11-22T10:00:00Z' })
// the model's replies (v2 short keys), in the order the requests list the videos
const REPLY_V1 = JSON.stringify([{ n: 1, ct: 'commentary', dr: 3, ev: 3, q: 2, es: 2, lv: 1, ol: 'en', tz: '心经课程 第一讲', te: 'Heart Sutra Course, Part 1',
  tc: ['Ajahn Brahm', 'Venerable Example Zed'], tx: ['Heart Sutra'], tp: ['emptiness', 'Form and Its Absence'], sr: 'Heart Sutra Course', sp: 1 }])
const REPLY = '```json\n' + JSON.stringify([
  { n: 1, ct: 'ritual', dr: 3, ev: 2, q: 2, es: 3, lv: 0, ol: 'en', tz: '团结功德衣供养法会', te: 'Kathina Ceremony', tc: ['Venerable Example Zed'], tp: ['generosity'], sr: 'Dharma Talk' },
  { n: 2, ct: 'other', dr: 1, ev: 0, q: 0, es: 0, lv: 0, cm: 1, ol: 'en', tz: '护身符出售', te: 'Amulets for sale' },
  { n: 3, ct: 'commentary', dr: 3, ev: 3, q: 3, es: 3, lv: 2, ol: 'en', tz: '心经课程 第二讲', tc: ['Ajahn Brahm', 'Venerable Example Zed'], tx: ['heart-sutra'],
    tp: ['emptiness', 'Form and Its Absence', 'A Brand New Topic'], pr: ['anapanasati'], sr: 'Heart Sutra Course', sp: 2 },
], null, 1) + '\n```'
const ORDER = [V3.video_id, V7.video_id, V2.video_id] // the Worker packs one channel's videos newest first, as label_batch orders them

function world(videos) {
  return { playlists: { ['UU' + CH.slice(2)]: [...videos].sort((a, b) => b.published_at.localeCompare(a.published_at)) }, videos: Object.fromEntries(videos.map((x) => [x.video_id, x])) }
}
const baseEnv = (sq, vars = {}) => ({
  DB: d1(sq), RL: fakeKv(), SUBS: fakeR2(), INGEST_ENABLED: '1', DHARMATUBE_YOUTUBE_API_KEY: 'test-key', INGEST_SINCE: '2026-11-17T00:00:00Z', AI_PROVIDER: 'workers-ai',
  AI_CF_FALLBACK_MODEL: '', ...vars,
})
function fakeR2(keys = []) {
  const store = new Set(keys)
  return {
    store,
    async list({ prefix }) {
      return { objects: [...store].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }
    },
    async delete(k) {
      for (const x of Array.isArray(k) ? k : [k]) store.delete(x)
    },
  }
}
const q = (sq, sql, ...a) => sq.prepare(sql).all(...a).map((r) => ({ ...r }))

// ---------------------------------------------------------------- the parity test

const py = pipeline({
  channels: [channelRow],
  videos: [V1, V2, V3, V4, V5, V6, V7],
  replies: [{ ids: [V1.video_id], text: REPLY_V1 }, { ids: ORDER, text: REPLY }],
  requests: [ORDER],
  exports: { base: [V1.video_id], full: [V1, V2, V3, V4, V5, V6, V7].map((x) => x.video_id) },
})

test('a new upload goes online with the rows the export would give it (every table, compared with export_d1.py)', { skip: py ? false : 'python3 not found' }, async () => {
  const expected = siteDb({ readableFts: true })
  applySeed(expected, `${py.dir}/seed-full`)
  const sq = siteDb({ readableFts: true })
  applySeed(sq, `${py.dir}/seed-base`)
  const ai = fakeAi(REPLY)
  const yt = fakeYouTube(world([V1, V2, V3, V4, V5, V6, V7]))
  try {
    const rep = await I.runIngest({ ...baseEnv(sq), AI: ai }, { source: 'cron', now: NOW })
    assert.equal(rep.ok, true, rep.error)
    assert.deepEqual(rep.fetch, { label: 3, live: 1, 'skip:excluded_teacher': 1, 'skip:short': 1 })
    assert.deepEqual(rep.write.skipped, { commercial: 1 })
  } finally {
    yt.restore()
  }
  // the request is label_batch.build_request's, word for word
  assert.equal(ai.inputs.length, 1)
  const msgs = ai.inputs[0].input.messages
  assert.equal(msgs[0].content, py.requests[0].system)
  assert.equal(msgs[1].content, py.requests[0].user)
  assert.equal(ai.inputs[0].input.max_tokens, py.requests[0].max_tokens)
  assert.equal(ai.inputs[0].input.reasoning_effort, 'none')
  // the labels the Worker keeps are the pipeline's labels.json, byte for byte
  for (const id of ORDER) assert.equal(q(sq, 'SELECT json FROM ingest_labels WHERE video_id = ?', id)[0]?.json, py.labels[id], id)
  const tables = [
    ['videos', 'video_id', ['embedded_at']],
    ['video_fts', 'rowid', []],
    ['video_entities', 'type, slug, video_id', []],
    ['entities', 'type, slug', []],
    ['entity_traditions', 'type, slug, tradition', []],
    ['series', 'series_id', []],
    ['channels', 'channel_id', []],
  ]
  for (const [t, order, omit] of tables) assert.deepEqual(dump(sq, t, order, omit), dump(expected, t, order, omit), t)
  const meta = (db) => dump(db, 'meta', 'key').filter((r) => r.key !== 'exported_at')
  assert.deepEqual(meta(sq), meta(expected), 'meta')
  // what the fixture covers, so a change to it cannot quietly drop a case
  const got = Object.fromEntries(q(sq, 'SELECT video_id, live_status, orig_lang, essence, series_id, rank_score FROM videos').map((r) => [r.video_id, r]))
  assert.deepEqual(Object.keys(got).sort(), [V1, V2, V3, V6].map((x) => x.video_id).sort()) // V4 excluded teacher, V5 Short, V7 commercial
  assert.equal(got[V3.video_id].orig_lang, 'th') // Thai title, label said en (script_lang)
  assert.equal(got[V3.video_id].essence, 1) // ritual: essence capped
  assert.equal(got[V3.video_id].live_status, 'archive')
  assert.equal(got[V3.video_id].series_id, null) // "Dharma Talk": a series named for its format, detached
  assert.equal(got[V6.video_id].live_status, 'upcoming')
  assert.equal(got[V2.video_id].series_id, got[V1.video_id].series_id)
  assert.equal(q(sq, `SELECT n_videos FROM series WHERE series_id = ?`, got[V2.video_id].series_id)[0].n_videos, 2)
  assert.equal(q(sq, `SELECT tradition, count FROM entities WHERE type = 'teacher' AND slug = 'venerable-example-zed'`)[0]?.tradition, 'theravada') // 3 videos: majority
})

test('the real D1 schema (contentless FTS) takes the same writes, and a removal puts every count back', async () => {
  const sq = siteDb()
  sq.exec(`INSERT INTO channels (channel_id, name, school, content, layer, band, band_rank, tradition, language, site_videos)
    VALUES ('${CH}', 'BSWA', 'thai-forest', 'teaching', 'core', '主推', 0, 'theravada', 'en', 0)`)
  sq.exec(`INSERT INTO meta VALUES ('videos', '0'), ('entities', '0'), ('series', '0'), ('language_stats', '{}'), ('tradition_stats', '{}')`)
  const db = d1(sq)
  const [label] = L.validateLabel(L.expand(JSON.parse(REPLY.slice(8, -4))[2], V2.title)[0])
  const ex = W.exportRow({ ...V2, is_live: 0, scheduled_start: null, actual_start: null }, q(sq, 'SELECT * FROM channels')[0], label, 'none')
  assert.equal(ex.ok, true)
  const before = { e: dump(sq, 'entities', 'type, slug'), m: dump(sq, 'meta', 'key'), c: dump(sq, 'channels', 'channel_id') }
  const add = await W.addVideos(db, [ex.out])
  assert.equal(add.added, 1)
  assert.equal(q(sq, `SELECT count(*) AS n FROM video_fts WHERE video_fts MATCH 'emptiness'`)[0].n, 1)
  assert.equal(q(sq, `SELECT site_videos FROM channels`)[0].site_videos, 1)
  assert.ok(q(sq, `SELECT count(*) AS n FROM entities`)[0].n >= 5)
  const rm = await W.removeVideos(db, [V2.video_id])
  assert.equal(rm.removed, 1)
  assert.equal(q(sq, `SELECT count(*) AS n FROM video_fts WHERE video_fts MATCH 'emptiness'`)[0].n, 0)
  assert.deepEqual(dump(sq, 'entities', 'type, slug'), before.e)
  assert.deepEqual(dump(sq, 'channels', 'channel_id'), before.c)
  assert.deepEqual(dump(sq, 'meta', 'key').map((r) => [r.key, r.key.endsWith('stats') ? JSON.parse(r.value) : r.value]),
    before.m.map((r) => [r.key, r.key.endsWith('stats') ? JSON.parse(r.value) : r.value]))
  assert.equal(q(sq, 'SELECT count(*) AS n FROM series')[0].n, 0)
})

test('spokenLang: an unlabelled stream takes the listed channel language over the uploader default "en"', () => {
  assert.equal(R.spokenLang({}, { title: '【直播】護國息災百七繫念法會', default_audio_language: 'en' }, 'zh-Hant'), 'zh')
  assert.equal(R.spokenLang({}, { title: 'KHÓA LỄ NIỆM PHẬT', default_audio_language: 'en' }, 'vi'), 'vi')
  assert.equal(R.spokenLang({}, { title: 'Sunday Dharma talk', default_audio_language: 'en' }, 'zh'), 'en')
  assert.equal(R.spokenLang({ orig_lang: 'en' }, { title: 'Café talk' }, 'zh'), 'en')
  assert.equal(R.spokenLang({}, { title: '봉은사 사시불공', default_audio_language: 'en' }, null), 'ko')
})
