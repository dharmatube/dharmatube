// The daily ingest as an operation (src/ingest/ingest.ts): off by default, idempotent across runs, every budget stops
// work, the dry run writes nothing, a video that leaves YouTube comes down, and a failure reaches the health check.
// The row-for-row parity with the export is ingest.test.mjs. Run: node --test src/ingest/ingest-ops.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'
import { d1, fakeAi, fakeKv, fakeYouTube, siteDb } from './test-kit.mjs'

const I = await import('./ingest.ts')
const H = await import('../lib/health.ts')
const D = await import('../lib/digest.ts')

const CH = 'UC6M_EhnSSdTG_SXUp6IAWmQ' // on the curated list
const NOW = Date.parse('2026-11-28T12:00:00Z') // 04:00 PT, 07:00 ET
const LATE = Date.parse('2026-11-29T07:55:00Z') // 23:55 PT: the whole day's units are open
const MIN = 60_000

const v = (id, o) => ({ video_id: id, channel_id: CH, description: 'A talk.', duration_sec: 3600, view_count: 10, has_caption: 1, privacy: 'public', embeddable: 1,
  made_for_kids: 0, live_broadcast: 'none', default_audio_language: 'en', default_language: 'en', ...o })
const V2 = v('bbbbbbbbbb2', { title: 'Heart Sutra Course, Part 2 | Ajahn Brahm', published_at: '2026-11-20T10:00:00Z' })
const V8 = v('hhhhhhhhhh8', { title: 'Loving-kindness meditation', published_at: '2026-11-21T10:00:00Z' })
const OLD = v('oooooooooo0', { title: 'An old talk', published_at: '2026-10-01T10:00:00Z' })
const label = (n) => ({ n, ct: 'commentary', dr: 3, ev: 3, q: 3, es: 3, lv: 2, ol: 'en', tz: '心经课程', tc: ['Ajahn Brahm'], tx: ['heart-sutra'], tp: ['emptiness'] })
// one label per video in the request, whatever their number
const reply = (input) => JSON.stringify([...input.messages[1].content.matchAll(/^\{"n":(\d+),/gm)].map((m) => label(Number(m[1]))))

function db() {
  const sq = siteDb()
  sq.exec(`INSERT INTO channels (channel_id, name, school, content, layer, band, band_rank, tradition, language, site_videos)
    VALUES ('${CH}', 'Buddhist Society of Western Australia', 'thai-forest', 'teaching', 'core', '主推', 0, 'theravada', 'en', 0)`)
  sq.exec(`INSERT INTO meta VALUES ('videos', '0'), ('entities', '0'), ('series', '0'), ('language_stats', '{}'), ('tradition_stats', '{}'),
    ('exported_at', '2026-11-20T07:21:57Z')`)
  return sq
}
const world = (videos) => ({ playlists: { ['UU' + CH.slice(2)]: [...videos].sort((a, b) => b.published_at.localeCompare(a.published_at)) }, videos: Object.fromEntries(videos.map((x) => [x.video_id, x])) })
const envOf = (sq, vars = {}, log = null) => ({
  DB: d1(sq, log), RL: fakeKv(), SUBS: { list: async () => ({ objects: [], truncated: false }), delete: async () => undefined },
  INGEST_ENABLED: '1', DHARMATUBE_YOUTUBE_API_KEY: 'test-key', AI_PROVIDER: 'workers-ai', AI_CF_FALLBACK_MODEL: '', AI: fakeAi(reply), ...vars,
})
const count = (sq, sql) => Number(sq.prepare(sql).get().n)
const quiet = async (fn) => {
  const log = console.log
  console.log = () => undefined
  try {
    return await fn()
  } finally {
    console.log = log
  }
}

test('off by default: without INGEST_ENABLED "1" the cron makes no query and no fetch', async () => {
  const log = []
  const sq = db()
  const yt = fakeYouTube(world([V2]))
  try {
    for (const flag of [undefined, '', '0', 'true', 'on']) {
      const env = { ...envOf(sq, {}, log), INGEST_ENABLED: flag }
      assert.equal(await I.scheduledIngest(env), undefined, String(flag))
      const rep = await quiet(() => I.runIngest(env, { source: 'admin' }))
      assert.equal(rep.skipped, 'disabled')
    }
  } finally {
    yt.restore()
  }
  assert.equal(yt.calls.length, 0)
  assert.deepEqual(log, [])
})

test('idempotent: a second run, a forced re-read and a lost staging table never add a video twice', async () => {
  const sq = db()
  const env = envOf(sq, { INGEST_SINCE: '2026-11-17T00:00:00Z' })
  const yt = fakeYouTube(world([V2, V8, OLD]))
  try {
    const r1 = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW }))
    assert.equal(r1.ok, true, r1.error)
    assert.equal(r1.write.added, 2)
    assert.equal(r1.discover.old, 1)
    const snapshot = () => ({ videos: count(sq, 'SELECT count(*) AS n FROM videos'), staged: count(sq, 'SELECT count(*) AS n FROM ingest_videos'),
      entities: count(sq, 'SELECT count(*) AS n FROM video_entities'), site: count(sq, 'SELECT site_videos AS n FROM channels'), meta: count(sq, `SELECT value AS n FROM meta WHERE key = 'videos'`) })
    const after1 = snapshot()
    assert.deepEqual({ videos: after1.videos, site: after1.site, meta: after1.meta }, { videos: 2, site: 2, meta: 2 })
    const r2 = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW + 5 * MIN }))
    assert.equal(r2.discover.polled, 0, 'the channel is not due again 5 minutes later')
    const r3 = await quiet(() => I.runIngest(env, { source: 'admin', channels: [CH], now: NOW + 10 * MIN }))
    assert.equal(r3.discover.polled, 1)
    assert.equal(r3.discover.found, 0)
    assert.equal(r3.write.added, 0)
    sq.exec('DELETE FROM ingest_videos') // the staging rows lost: the videos table alone still says what is known
    const r4 = await quiet(() => I.runIngest(env, { source: 'admin', channels: [CH], now: NOW + 15 * MIN }))
    assert.equal(r4.discover.found, 0)
    assert.equal(r4.write.added, 0)
    assert.deepEqual({ ...snapshot(), staged: after1.staged }, after1)
    assert.equal(env.AI.inputs.length, 1, 'one label request in all')
    assert.equal(await env.RL.get('ingest:lock'), null, 'the lock is released')
  } finally {
    yt.restore()
  }
})

test('a run never overlaps another one (KV lock)', async () => {
  const sq = db()
  const env = envOf(sq)
  await env.RL.put('ingest:lock', 'cron:1')
  const yt = fakeYouTube(world([V2]))
  try {
    const rep = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW }))
    assert.equal(rep.skipped, 'busy')
  } finally {
    yt.restore()
  }
  assert.equal(yt.calls.length, 0)
})

test('YouTube units: never more than INGEST_UNITS_DAY in a Pacific day, paced; quotaExceeded waits for the next day without an alert', async () => {
  const sq = db()
  const env = envOf(sq, { INGEST_UNITS_DAY: '3', INGEST_SINCE: '2026-11-17T00:00:00Z' })
  const yt = fakeYouTube(world([V2]))
  try {
    for (let i = 0; i < 4; i++) await quiet(() => I.runIngest(env, { source: 'admin', channels: [CH], now: LATE + i * MIN }))
    assert.ok(yt.calls.length <= 3, `${yt.calls.length} calls`)
    const early = envOf(db(), { INGEST_UNITS_DAY: '1440' })
    const r = await quiet(() => I.runIngest(early, { source: 'cron', now: Date.parse('2026-11-28T08:10:00Z') })) // 00:10 PT
    assert.ok(r.units.run <= 15, `paced: ${r.units.run} units 10 minutes into the day`)
  } finally {
    yt.restore()
  }
  const sq2 = db()
  const env2 = envOf(sq2)
  const yt2 = fakeYouTube(world([V2]), { quota: 0 })
  try {
    const r1 = await quiet(() => I.runIngest(env2, { source: 'cron', now: NOW }))
    assert.equal(r1.stopped, 'quota_exhausted')
    const r2 = await quiet(() => I.runIngest(env2, { source: 'cron', now: NOW + 5 * MIN }))
    assert.equal(r2.units.run, 0, 'no call for the rest of the Pacific day')
    assert.equal(yt2.calls.length, 1)
  } finally {
    yt2.restore()
  }
  const st = await I.ingestState(env2.DB)
  assert.equal(st.last.ok, true)
  assert.equal(st.last_err, undefined)
  const chk = await H.ingestCheck(env2, NOW + 10 * MIN, 1000)
  assert.equal(chk.ok, true, chk.detail)
})

test('labelling budgets: tokens, dollars and videos a day each stop the model before the request is sent', async () => {
  for (const [vars, cap] of [[{ INGEST_LABEL_DAILY_TOKENS: '1000' }, 'label_tokens'], [{ INGEST_LABEL_DAILY_USD: '0.001' }, 'label_usd'], [{ INGEST_LABEL_DAY: '0' }, null]]) {
    const sq = db()
    const env = envOf(sq, { INGEST_SINCE: '2026-11-17T00:00:00Z', ...vars })
    const yt = fakeYouTube(world([V2]))
    try {
      const rep = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW }))
      if (cap) assert.ok(rep.caps_hit?.includes(cap), `${cap}: ${JSON.stringify(rep.caps_hit)}`) // INGEST_LABEL_DAY "0" = labelling off, not a cap
      assert.equal(env.AI.inputs.length, 0, cap)
      assert.equal(count(sq, `SELECT count(*) AS n FROM ingest_videos WHERE state = 'label'`), 1, `${cap}: waits for tomorrow`)
      assert.equal(count(sq, 'SELECT count(*) AS n FROM videos'), 0)
    } finally {
      yt.restore()
    }
  }
})

test('dry run: lists what it would do, writes nothing, calls no model, spends at most max_units', async () => {
  const log = []
  const sq = db()
  const SHORT = v('ssssssssss1', { title: 'One breath #shorts', duration_sec: 40, published_at: '2026-11-22T10:00:00Z' })
  const PRIV = v('pppppppppp1', { title: 'Members only', privacy: 'private', published_at: '2026-11-23T10:00:00Z' })
  const env = envOf(sq, { INGEST_ENABLED: '0', INGEST_SINCE: '2026-11-17T00:00:00Z' }, log)
  const yt = fakeYouTube(world([V2, SHORT, PRIV, OLD]))
  try {
    const rep = await quiet(() => I.runIngest(env, { source: 'dry', dry: true, maxUnits: 5, now: NOW }))
    assert.equal(rep.ok, true, rep.error)
    assert.deepEqual(Object.fromEntries(rep.would.map((w) => [w.video_id, w.outcome])), { [V2.video_id]: 'label', [SHORT.video_id]: 'skip:short', [PRIV.video_id]: 'skip:private' })
    assert.ok(rep.units.run <= 5)
  } finally {
    yt.restore()
  }
  assert.deepEqual(log.filter((s) => !/^\s*SELECT/i.test(s)), [], 'only reads')
  assert.equal(env.AI.inputs.length, 0)
  assert.equal(await env.RL.get('ingest:lock'), null)
})

test('a video that leaves YouTube after it was added comes down on the recheck', async () => {
  const sq = db()
  const env = envOf(sq, { INGEST_SINCE: '2026-11-17T00:00:00Z' })
  const w = world([V2, V8])
  const yt = fakeYouTube(w)
  try {
    await quiet(() => I.runIngest(env, { source: 'cron', now: NOW }))
    assert.equal(count(sq, 'SELECT count(*) AS n FROM videos'), 2)
    w.videos[V8.video_id] = { ...V8, privacy: 'private' }
    delete w.videos[V2.video_id]
    sq.exec(`UPDATE ingest_videos SET checked_at = '2026-11-01T00:00:00Z'`) // both due for their recheck
    const rep = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW + 60 * MIN }))
    assert.equal(rep.recheck.removed, 2, JSON.stringify(rep.recheck))
  } finally {
    yt.restore()
  }
  assert.equal(count(sq, 'SELECT count(*) AS n FROM videos'), 0)
  assert.equal(count(sq, 'SELECT site_videos AS n FROM channels'), 0)
  assert.deepEqual(sq.prepare(`SELECT video_id, state, reason FROM ingest_videos ORDER BY video_id`).all().map((r) => ({ ...r })),
    [{ video_id: V2.video_id, state: 'skip', reason: 'gone' }, { video_id: V8.video_id, state: 'skip', reason: 'private' }])
})

test('alerts: a rejected key or a failed run reaches the health check; a silent ingest too; the digest has its line', async () => {
  const sq = db()
  const env = envOf(sq)
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'keyInvalid' }] } }), { status: 400 })
  try {
    const rep = await quiet(() => I.runIngest(env, { source: 'cron', now: NOW }))
    assert.equal(rep.stopped, 'api_400_keyInvalid')
  } finally {
    globalThis.fetch = real
  }
  let chk = await H.ingestCheck(env, NOW + 5 * MIN, 1000)
  assert.equal(chk.ok, false)
  assert.match(chk.problems[0].title, /API 密钥/)
  assert.equal(await H.ingestCheck(envOf(sq, { INGEST_ENABLED: '0' }), NOW, 1000), null, 'not checked while off')
  // a run that fails as a whole (D1 refuses its first statement) is recorded too, when D1 lets it
  const flaky = envOf(sq)
  const prep = flaky.DB.prepare
  let n = 0
  flaky.DB.prepare = (sql) => (n++ === 0 ? { bind: () => ({ all: async () => { throw new Error('D1_ERROR: overloaded') } }) } : prep(sql))
  flaky.DB.batch = ((b) => async (stmts) => (n === 1 ? (n++, Promise.reject(new Error('D1_ERROR: overloaded'))) : b(stmts)))(flaky.DB.batch)
  const rep = await quiet(() => I.runIngest(flaky, { source: 'cron', now: NOW + 70 * MIN }))
  assert.equal(rep.ok, false)
  chk = await H.ingestCheck(envOf(sq), NOW + 75 * MIN, 1000)
  assert.equal(chk.ok, false)
  assert.match(chk.problems[0].title, /自动收录出错/)
  // two hours later with no run at all: the ingest has gone quiet
  chk = await H.ingestCheck(envOf(sq), NOW + 200 * MIN, 1000)
  assert.equal(chk.ok, false)
  assert.match(chk.problems[0].title, /分钟没跑/)
  assert.match(D.ingestPart({ added: 12, skipped: 30, removed: 1, units: 3900, labelled: 14, usd_u: 21000 }, 4000), /新增 12.*3,900\/4,000.*\$0\.02/)
})
