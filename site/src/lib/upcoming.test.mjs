// Stale "upcoming" videos (lib/db.ts STALE_UPCOMING_S, feedSql, liveStatusSql, upcomingStmt): a video still marked upcoming
// whose scheduled start is more than a day ago, or missing, is an ordinary video; the upcoming shelf reads a bounded range
// of idx_videos_live. On a real SQLite built from the migrations. Run: node --test src/lib/upcoming.test.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const db = await import('./db.ts')
const { hydrate } = await import('../ai/retrieve.ts')
const { DatabaseSync } = await import('node:sqlite')

const H = 3_600_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CH = 'UC' + 'u'.repeat(22)

function library() {
  const sq = new DatabaseSync(':memory:')
  const migrations = new URL('../../migrations/', import.meta.url)
  for (const f of readdirSync(migrations).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(new URL(f, migrations), 'utf8'))
  sq.prepare(`INSERT INTO channels (channel_id, handle, name, tradition, layer, band_rank, score, site_videos) VALUES (?,?,?,?,?,?,?,?)`).run(CH, '@u', 'Stream Hall', 'mahayana', 'core', 0, 50, 9)
  const now = Date.now()
  const ins = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, orig_lang, published_at, duration_sec, tradition, rank_score, rank_trad, restricted, live_status, scheduled_start, actual_start)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const v = (id, status, published, scheduled, score = 300) => ins.run(id, CH, id, 'en', iso(published), 0, 'mahayana', score, score, 0, status, scheduled == null ? null : iso(scheduled), status === 'live' ? iso(now - H) : null)
  v('normal00001', 'none', now - 30 * 24 * H, null, 400)
  v('livenow0001', 'live', now - 2 * H, null, 390)
  v('soon0000001', 'upcoming', now - 5 * 24 * H, now + 48 * H, 380) // a real upcoming stream
  v('started3h01', 'upcoming', now - 5 * 24 * H, now - 3 * H, 370) // just begun: still on the shelf
  v('late12h0001', 'upcoming', now - 5 * 24 * H, now - 12 * H, 360) // off the shelf, still upcoming for a day
  v('stale3days1', 'upcoming', now - 9 * 24 * H, now - 72 * H, 350) // stale: an ordinary video
  v('notime00001', 'upcoming', now - 9 * 24 * H, null, 340) // no time at all: an ordinary video
  v('oldlead0001', 'upcoming', now - 3 * 365 * 24 * H, now + 24 * H, 330) // created 3 years before its start: outside the lead
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: sq.prepare(sql).all(...args) }),
    first: async () => sq.prepare(sql).get(...args) ?? null,
  })
  return { sq, d1: { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) } }
}
const ids = (rows) => rows.map((r) => r.video_id)

test('the upcoming shelf: a scheduled start no more than 6 h ago, soonest first; no time or a stale one is not there', async () => {
  const { d1 } = library()
  const [rows] = await db.batchCards(d1, [db.upcomingStmt(d1, 24)])
  assert.deepEqual(ids(rows), ['started3h01', 'soon0000001'])
  assert.ok(rows.every((r) => r.live_status === 'upcoming'))
  const [live] = await db.batchCards(d1, [db.liveNowStmt(d1, 24)])
  assert.deepEqual(ids(live), ['livenow0001'])
})

test('a stale upcoming video is an ordinary one: in the feeds, without the upcoming state', async () => {
  const { d1 } = library()
  const feed = ids(await db.ranked(d1, { limit: 50, perChannel: 50 }))
  assert.deepEqual(feed, ['normal00001', 'stale3days1', 'notime00001'], 'live and upcoming streams stay out, the stale ones come in')
  assert.deepEqual(ids(await db.newest(d1, { limit: 50 })).sort(), ['normal00001', 'notime00001', 'stale3days1'])
  assert.deepEqual(ids(await db.ranked(d1, { tradition: 'mahayana', limit: 50, perChannel: 50 })), feed)
  // the card and the watch page read it as "none": no badge, no countdown, the view recorded at once (pages.tsx upcoming)
  const cards = new Map((await db.videosByIds(d1, ['stale3days1', 'notime00001', 'late12h0001', 'soon0000001', 'livenow0001', 'normal00001'])).map((c) => [c.video_id, c.live_status]))
  assert.deepEqual(Object.fromEntries(cards), { stale3days1: 'none', notime00001: 'none', late12h0001: 'upcoming', soon0000001: 'upcoming', livenow0001: 'live', normal00001: 'none' })
  assert.equal((await db.videoFull(d1, 'stale3days1')).live_status, 'none')
  assert.equal((await db.videoFull(d1, 'soon0000001')).live_status, 'upcoming')
  // the curator's rows too (ai/retrieve.ts hydrate)
  const rows = await hydrate(d1, ['stale3days1', 'soon0000001'])
  assert.equal(rows.get('stale3days1').live_status, 'none')
  assert.equal(rows.get('soon0000001').live_status, 'upcoming')
})

test('the shelf\'s read is a range of idx_videos_live, never a scan of videos; the feeds keep their own indexes', async () => {
  const { sq, d1 } = library()
  const plan = (st) => sq.prepare(`EXPLAIN QUERY PLAN ${st.sql}`).all(...st.args).map((r) => r.detail)
  const shelf = plan(db.upcomingStmt(d1, 24))
  assert.ok(shelf.some((d) => /SEARCH v USING INDEX idx_videos_live \(live_status=\? AND published_at>\?\)/.test(d)), shelf.join(' | '))
  const feed = plan(db.rankedStmt(d1, { tradition: 'mahayana', limit: 24 }))
  assert.ok(feed.some((d) => /idx_videos_tradition_trad/.test(d)), feed.join(' | '))
  for (const d of [...shelf, ...feed]) assert.ok(!/^SCAN (v|videos)$/.test(d), d)
  assert.equal(db.STALE_UPCOMING_S, 86_400)
})
