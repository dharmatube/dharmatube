// Fakes for ingest.test.mjs, ingest-ops.test.mjs and scripts/ingest-dry-run.mjs (d1 only; not a test file itself): D1 over node:sqlite, the site's schema from
// site/migrations, a YouTube Data API stand-in, a Workers AI stand-in, and the pipeline itself (parity_export.py).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const SITE = join(HERE, '..', '..')

/** Just enough of the D1 API over node:sqlite: prepare().bind().all/first/run, and batch() in one transaction.
 *  meta.rows_written is SQLite's change count (D1 also counts index entries, so real numbers are higher). */
export function d1(sq, log = null) {
  const exec = (sql, args) => {
    log?.push(sql)
    const p = sq.prepare(sql)
    if (p.columns().length) return { results: p.all(...args), meta: { rows_written: 0 } }
    const r = p.run(...args)
    return { results: [], meta: { rows_written: Number(r.changes) } }
  }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => exec(sql, args),
    first: async () => exec(sql, args).results[0] ?? null,
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  })
  return {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      sq.exec('BEGIN')
      try {
        const out = stmts.map((s) => s._exec())
        sq.exec('COMMIT')
        return out
      } catch (e) {
        sq.exec('ROLLBACK')
        throw e
      }
    },
  }
}

/** A fresh D1: every migration in order. readableFts: video_fts as a plain table, so tests can read back what was written
 *  (the real one is contentless: it keeps the index only). */
export function siteDb({ readableFts = false } = {}) {
  const sq = new DatabaseSync(':memory:')
  for (const f of readdirSync(join(SITE, 'migrations')).sort()) sq.exec(readFileSync(join(SITE, 'migrations', f), 'utf8'))
  if (readableFts) {
    sq.exec(`DROP TABLE video_fts; CREATE TABLE video_fts (rowid INTEGER PRIMARY KEY, title, description, summary_en, summary_zh, title_zh, title_en, entities)`)
  }
  return sq
}

/** Apply an export_d1.py seed directory (its *.sql files in order). */
export function applySeed(sq, dir) {
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(join(dir, f), 'utf8'))
}

/** Every row of a table, integers as BigInt (FTS rowids are 63-bit), in primary-key order. */
export function dump(sq, table, orderBy, omit = []) {
  const p = sq.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`)
  p.setReadBigInts(true)
  return p.all().map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !omit.includes(k))))
}

export function fakeKv() {
  const m = new Map()
  return {
    m,
    async get(k, t) {
      const v = m.get(k)
      if (v == null) return null
      return (typeof t === 'string' ? t : t?.type) === 'json' ? JSON.parse(v) : v
    },
    async put(k, v) {
      m.set(k, String(v))
    },
    async delete(k) {
      m.delete(k)
    },
  }
}

const isoDur = (s) => (s === 0 ? 'P0D' : `PT${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}H` : ''}${Math.floor((s % 3600) / 60) ? `${Math.floor((s % 3600) / 60)}M` : ''}${s % 60 ? `${s % 60}S` : ''}`)

/** A videos.list item for a pipeline-style video row. */
export function apiItem(v) {
  return {
    id: v.video_id,
    snippet: {
      channelId: v.channel_id, title: v.title, description: v.description, publishedAt: v.published_at, liveBroadcastContent: v.live_broadcast ?? 'none',
      ...(v.default_language ? { defaultLanguage: v.default_language } : {}), ...(v.default_audio_language ? { defaultAudioLanguage: v.default_audio_language } : {}),
    },
    contentDetails: { duration: v.duration_sec == null ? undefined : isoDur(v.duration_sec), caption: v.has_caption ? 'true' : 'false' },
    statistics: { viewCount: String(v.view_count ?? 0) },
    status: { privacyStatus: v.privacy ?? 'public', embeddable: v.embeddable !== 0, madeForKids: v.made_for_kids === 1 },
    ...(v.scheduled_start || v.actual_start ? { liveStreamingDetails: { ...(v.scheduled_start ? { scheduledStartTime: v.scheduled_start } : {}), ...(v.actual_start ? { actualStartTime: v.actual_start } : {}) } } : {}),
  }
}

/** The YouTube Data API: uploads playlists and videos.list from `world` ({playlists: {UU…: [video rows]}, videos: {id: row}}).
 *  Every call is logged; `quota` = calls answered before it says quotaExceeded. */
export function fakeYouTube(world, { quota = Infinity } = {}) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.hostname !== 'www.googleapis.com') throw new Error(`unexpected fetch ${u.hostname}`)
    calls.push({ endpoint: u.pathname.split('/').pop(), params: Object.fromEntries(u.searchParams), key: init.headers?.['X-Goog-Api-Key'] })
    if (calls.length > quota) return new Response(JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 })
    const ep = u.pathname.split('/').pop()
    if (ep === 'playlistItems') {
      const list = world.playlists[u.searchParams.get('playlistId')]
      if (!list) return new Response(JSON.stringify({ error: { errors: [{ reason: 'playlistNotFound' }] } }), { status: 404 })
      const start = Number(u.searchParams.get('pageToken') ?? 0)
      const page = list.slice(start, start + 50)
      return Response.json({ items: page.map((v) => ({ contentDetails: { videoId: v.video_id, videoPublishedAt: v.published_at } })), ...(start + 50 < list.length ? { nextPageToken: String(start + 50) } : {}) })
    }
    if (ep === 'videos') {
      const want = u.searchParams.get('id').split(',')
      return Response.json({ items: want.filter((id) => world.videos[id]).map((id) => apiItem(world.videos[id])) })
    }
    return new Response('{}', { status: 400 })
  }
  return { calls, restore: () => (globalThis.fetch = real) }
}

/** Workers AI: answers every request with reply(input) (a string), and records the inputs. */
export function fakeAi(reply, usage = { prompt_tokens: 3000, completion_tokens: 900 }) {
  const inputs = []
  return {
    inputs,
    async run(model, input) {
      inputs.push({ model, input })
      return { choices: [{ message: { content: typeof reply === 'function' ? reply(input) : reply } }], usage }
    },
  }
}

/** Runs the pipeline (parity_export.py) on a spec; returns its JSON and the output directory. Null without python3. */
export function pipeline(spec) {
  const dir = mkdtempSync(join(tmpdir(), 'dt-ingest-'))
  writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec))
  try {
    const out = execFileSync('python3', ['-I', join(HERE, 'parity_export.py'), join(dir, 'spec.json'), dir], { encoding: 'utf8', maxBuffer: 64 << 20 })
    return { ...JSON.parse(out), dir }
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
