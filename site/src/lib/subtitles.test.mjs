// The subtitle loop (migration 0011 ai_langs, ai/subs.ts, ai/store.ts resumeOf, POST /api/translate, the subtitle state
// of the watch page, GET /api/subs and /api/tr): the whole app bundled as wrangler bundles it, on a real SQLite built from
// the migrations, an in-memory R2 and KV, and the offline mock provider (no model is called).
// Run: node --test src/lib/subtitles.test.mjs   (or the whole folder: node --test src/lib/*.test.mjs)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dt-subs-test-'))
const out = join(dir, 'app.mjs')
await build({
  stdin: { contents: `export { default } from './ai/worker.ts'\nexport { resetReservations } from './ai/guard.ts'`, resolveDir: SRC, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', outfile: out, logLevel: 'silent',
})
const mod = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const app = mod.default

const CH = 'UC' + 't'.repeat(22)
const A = 'aaaaaaaaaaa' // a Thai talk with an AI transcript
const B = 'bbbbbbbbbbb' // a talk whose YouTube tracks list English first, with the site's own Thai transcript
const N = 'nnnnnnnnnnn' // no transcript at all

/** A SQLite database from the site's migrations, wrapped as D1 (prepare/bind/all/first/run/batch, ?N parameters). */
function library() {
  const sq = new DatabaseSync(':memory:')
  const migrations = new URL('../../migrations/', import.meta.url)
  for (const f of readdirSync(migrations).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(new URL(f, migrations), 'utf8'))
  sq.prepare(`INSERT INTO channels (channel_id, handle, name, tradition, layer, band_rank, score, site_videos) VALUES (?,?,?,?,?,?,?,?)`).run(CH, '@t', 'Wat Test', 'theravada', 'core', 0, 50, 3)
  const ins = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, orig_lang, published_at, duration_sec, tradition, rank_score, rank_trad, restricted, live_status, sub_langs, ai_langs)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  ins.run(A, CH, 'Dhamma talk', 'th', '2026-01-01T00:00:00Z', 1800, 'theravada', 300, 400, 0, 'none', null, 'subs:th')
  ins.run(B, CH, 'Second talk', 'th', '2026-01-02T00:00:00Z', 1800, 'theravada', 300, 400, 0, 'none', 'en', 'subs:th')
  ins.run(N, CH, 'Third talk', 'th', '2026-01-03T00:00:00Z', 1800, 'theravada', 300, 400, 0, 'none', null, null)
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: sq.prepare(sql).all(...args), success: true, meta: {} }),
    first: async () => sq.prepare(sql).get(...args) ?? null,
    run: async () => {
      const r = sq.prepare(sql).run(...args)
      return { success: true, meta: { changes: r.changes } }
    },
    raw: async () => sq.prepare(sql).all(...args).map((r) => Object.values(r)),
  })
  return { sq, d1: { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) } }
}

/** R2 stand-in: get (with an etag), put, delete, list. */
function r2() {
  const m = new Map()
  let n = 0
  return {
    m,
    async get(key) {
      const v = m.get(key)
      if (!v) return null
      const bytes = new TextEncoder().encode(v.body)
      return { key, httpEtag: `"${v.etag}"`, etag: v.etag, arrayBuffer: async () => bytes.buffer.slice(0), text: async () => v.body, json: async () => JSON.parse(v.body) }
    },
    async head(key) {
      const v = m.get(key)
      return v ? { key, httpEtag: `"${v.etag}"`, etag: v.etag } : null
    },
    async put(key, value) {
      m.set(key, { body: String(value), etag: `e${++n}` })
    },
    async delete(k) {
      for (const x of Array.isArray(k) ? k : [k]) m.delete(x)
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }
    },
  }
}
function kv() {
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
function world() {
  const lib = library()
  const subs = r2()
  const e = {
    DB: lib.d1, SUBS: subs, RL: kv(), PAGE_DATA: kv(), ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    PAGE_DATA_KV: 'off', AI_PROVIDER: 'mock', AI_VECTOR: 'off', SEARCH_VECTOR_DAILY_MAX: '0', ADMIN_TOKEN: 'secret',
  }
  return { ...lib, subs, env: e }
}
const lines = (n, from = 0, text = (i) => `บรรทัด ${i} เรื่องกรรม`) => Array.from({ length: n }, (_, k) => ({ s: (from + k) * 3000, d: 2500, t: text(from + k) }))
const transcript = (id, lang, ls, more = {}) => ({ video_id: id, lang, is_auto: true, kind: 'ai', source: 'ai', provider: 'vertex', model: 'gemini', lines: ls, ...more })

async function call(e, method, path, body, headers = {}) {
  mod.resetReservations()
  const left = []
  const res = await app.fetch(
    new Request('https://dharmatube.example' + path, {
      method,
      headers: { 'cf-connecting-ip': '203.0.113.9', 'accept-language': 'en', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
    e,
    { waitUntil: (p) => left.push(p), passThroughOnException() {} },
  )
  const text = await res.text()
  await Promise.allSettled(left)
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { res, text, json }
}
const translate = (e, id, lang) => call(e, 'POST', '/api/translate', { video_id: id, lang })
const aiLangsOf = (sq, id) => sq.prepare('SELECT ai_langs FROM videos WHERE video_id = ?').get(id).ai_langs

// ---------------------------------------------------------------- item 1: which languages a video has

test('an AI transcript known only from ai_langs: translated, the original taken from the doc, the finished translation recorded once', async () => {
  const w = world()
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(30))))
  const r = await translate(w.env, A, 'en')
  assert.equal(r.res.status, 200, r.text)
  assert.equal(r.json.from, 'th')
  assert.equal(r.json.source, 'ai')
  assert.equal(r.json.partial, false)
  assert.equal(r.json.lines.length, 30)
  assert.match(r.json.lines[0].t, /^〔mock en〕บรรทัด 0/)
  assert.equal(aiLangsOf(w.sq, A), 'subs:th,tr:en')
  const stored = JSON.parse(w.subs.m.get(`tr/${A}/en.json`).body)
  assert.equal(stored.from, 'th')
  assert.ok(stored.lines.every((l) => typeof l.h === 'string'), 'each line keeps its source fingerprint')
  // again: the stored copy, no second entry
  const again = await translate(w.env, A, 'en')
  assert.equal(again.json.cached, true)
  assert.equal(aiLangsOf(w.sq, A), 'subs:th,tr:en')
  // the reader's own language is the transcript itself: no model call, not an AI translation
  const th = await translate(w.env, A, 'th')
  assert.equal(th.json.source, 'original')
  assert.equal(aiLangsOf(w.sq, A), 'subs:th,tr:en')
})

test('the original is the stored transcript doc, not the first entry of sub_langs', async () => {
  const w = world()
  // B: the export lists an English YouTube track first; the site's own transcript is the Thai talk itself
  await w.subs.put(`subs/${B}/en.json`, JSON.stringify({ video_id: B, lang: 'en', is_auto: true, lines: lines(5, 0, (i) => `english auto ${i}`) }))
  await w.subs.put(`subs/${B}/th.json`, JSON.stringify(transcript(B, 'th', lines(5))))
  const zh = await translate(w.env, B, 'zh')
  assert.equal(zh.json.from, 'th')
  assert.match(zh.json.lines[0].t, /^〔mock zh〕บรรทัด 0/)
  // the English track is still served as it is to an English reader
  const en = await translate(w.env, B, 'en')
  assert.equal(en.json.source, 'subtitles')
  assert.equal(en.json.from, 'en')
  // the doc's own lang decides when it differs from where it is stored
  w.sq.prepare(`UPDATE videos SET ai_langs = 'subs:zh' WHERE video_id = ?`).run(A)
  await w.subs.put(`subs/${A}/zh.json`, JSON.stringify(transcript(A, 'zh-Hant', lines(3, 0, (i) => `繁體第${i}行`))))
  const hant = await translate(w.env, A, 'zh-Hant')
  assert.equal(hant.json.source, 'original')
  assert.equal(hant.json.from, 'zh-Hant')
  // and a talk with nothing stored says so
  assert.equal((await translate(w.env, N, 'en')).json.error, 'no_subtitles')
})

test('the watch page finds a transcript known only from ai_langs', async () => {
  const w = world()
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(3))))
  const page = await call(w.env, 'GET', `/v/${A}`)
  assert.equal(page.res.status, 200)
  const data = JSON.parse(/<script[^>]*id="watch-data"[^>]*>([^<]*)<\/script>/.exec(page.text)[1])
  assert.equal(data.orig, 'th')
  assert.match(page.text, /data-transcript="yes"/)
  const none = await call(w.env, 'GET', `/v/${N}`)
  assert.equal(JSON.parse(/<script[^>]*id="watch-data"[^>]*>([^<]*)<\/script>/.exec(none.text)[1]).orig, null)
})

// ---------------------------------------------------------------- item 3: a transcript that grows

/** The handler's log line for one translation (evt: "translate"): where it started and what it spent. */
async function logged(fn) {
  const seen = []
  const log = console.log
  console.log = (...a) => {
    try {
      const o = JSON.parse(String(a[0]))
      if (o?.evt === 'translate') return void seen.push(o)
    } catch {}
    log(...a)
  }
  try {
    const r = await fn()
    return { r, seen }
  } finally {
    console.log = log
  }
}

test('a transcript that grows: the translation continues from its first new line; what was translated is kept, not paid again', async () => {
  const w = world()
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(400), { partial: true })))
  const one = await logged(() => translate(w.env, A, 'en'))
  assert.equal(one.r.json.partial, false, 'every line there is, translated')
  assert.equal(one.seen[0].from_line, 0)
  // mark what is stored, so a line made again would show
  const key = `tr/${A}/en.json`
  const doc = JSON.parse(w.subs.m.get(key).body)
  doc.lines = doc.lines.map((l) => ({ ...l, t: `KEPT ${l.t}` }))
  await w.subs.put(key, JSON.stringify(doc))
  // the next segments arrive: 600 more lines appended (same start times for the first 400)
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(1000))))
  const two = await logged(() => translate(w.env, A, 'en'))
  assert.equal(two.r.res.status, 200, two.r.text)
  assert.equal(two.seen[0].from_line, 400, 'starts at the first line not translated yet')
  assert.ok(two.seen[0].tin < one.seen[0].tin * 2, 'pays for the new lines only (600 lines, not 1,000)')
  assert.equal(two.r.json.lines.length, 1000)
  assert.ok(two.r.json.lines.slice(0, 400).every((l) => l.t.startsWith('KEPT ')), 'the first 400 lines are the stored ones')
  assert.ok(two.r.json.lines.slice(400).every((l) => /^〔mock en〕/.test(l.t)))
  // nothing new: served as stored, no model call
  const three = await logged(() => translate(w.env, A, 'en'))
  assert.equal(three.r.json.cached, true)
  assert.equal(three.seen.length, 0)
  // a line fixed in the middle (same time, new words): translated again from there, the lines before it kept
  const fixed = lines(1000).map((l, i) => (i === 700 ? { ...l, t: 'บรรทัดที่แก้แล้ว' } : l))
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', fixed)))
  const four = await logged(() => translate(w.env, A, 'en'))
  assert.equal(four.seen[0].from_line, 700)
  assert.ok(four.r.json.lines[699].t.startsWith('〔mock en〕') && four.r.json.lines[0].t.startsWith('KEPT '))
  assert.equal(four.r.json.lines[700].t, '〔mock en〕บรรทัดที่แก้แล้ว')
})

// ---------------------------------------------------------------- item 4: what browsers keep, and pages older than their transcript

test('/api/subs and /api/tr: a doc still being written and a missing one are never kept; a finished one for minutes, with its ETag', async () => {
  const w = world()
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(3), { partial: true })))
  await w.subs.put(`tr/${A}/en.json`, JSON.stringify({ video_id: A, lang: 'en', from: 'th', source: 'ai', partial: true, done: 1, lines: lines(3) }))
  const ps = await call(w.env, 'GET', `/api/subs/${A}/th`)
  assert.equal(ps.res.status, 200)
  assert.equal(ps.res.headers.get('cache-control'), 'no-store')
  assert.equal(ps.res.headers.get('etag'), null)
  assert.equal((await call(w.env, 'GET', `/api/tr/${A}/en`)).res.headers.get('cache-control'), 'no-store')
  // finished
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(3))))
  const done = await call(w.env, 'GET', `/api/subs/${A}/th`)
  assert.equal(done.res.headers.get('cache-control'), 'public, max-age=300')
  const etag = done.res.headers.get('etag')
  assert.ok(etag)
  assert.equal(done.json.lines.length, 3)
  const again = await call(w.env, 'GET', `/api/subs/${A}/th`, null, { 'if-none-match': etag })
  assert.equal(again.res.status, 304)
  assert.equal(again.text, '')
  // rewritten (a fix): a new ETag, the new lines
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(4))))
  const fixed = await call(w.env, 'GET', `/api/subs/${A}/th`, null, { 'if-none-match': etag })
  assert.equal(fixed.res.status, 200)
  assert.equal(fixed.json.lines.length, 4)
  // missing: not kept either (it may appear any minute)
  const none = await call(w.env, 'GET', `/api/tr/${N}/en`)
  assert.equal(none.res.status, 204)
  assert.equal(none.res.headers.get('cache-control'), 'no-store')
  assert.equal((await call(w.env, 'GET', `/api/subs/${N}/th`)).res.headers.get('cache-control'), 'no-store')
})

test('/api/sub-state: nothing new says nothing (one KV read, no D1); a registered transcript is told to pages rendered before it', async () => {
  const w = world()
  let d1Reads = 0
  const prepare = w.env.DB.prepare
  w.env.DB = { ...w.env.DB, prepare: (sql) => (d1Reads++, prepare(sql)) }
  const before = await call(w.env, 'GET', `/api/sub-state/${N}`)
  assert.equal(before.res.status, 200)
  assert.deepEqual(before.json, { video_id: N })
  assert.equal(before.res.headers.get('cache-control'), 'public, max-age=60')
  w.env.PAGE_DATA.m.set(`subs:${N}`, JSON.stringify({ orig: 'th', sub_langs: [], ai_langs: 'subs:th', at: '2026-11-28T00:00:00Z' }))
  const after = await call(w.env, 'GET', `/api/sub-state/${N}`)
  assert.equal(after.json.orig, 'th')
  assert.equal(after.json.ai_langs, 'subs:th')
  assert.equal(d1Reads, 0, 'the database is never read')
  assert.equal((await call(w.env, 'GET', '/api/sub-state/short')).res.status, 400)
})

// ---------------------------------------------------------------- item 2: registering a batch upload

const register = (e, body, token = 'secret') => call(e, 'POST', '/admin/subs/register', body, token ? { authorization: `Bearer ${token}` } : {})

test('POST /admin/subs/register: an uploaded transcript and its translation become known at once (ai_langs, lists, cached watch pages)', async () => {
  const w = world()
  // what pipeline/transcribe.py writes, gzip or not (here plain), uploaded under subs/ and tr/
  await w.subs.put(`subs/${N}/th.json`, JSON.stringify(transcript(N, 'th', lines(12))))
  await w.subs.put(`tr/${N}/zh.json`, JSON.stringify({ video_id: N, lang: 'zh', from: 'th', source: 'ai', provider: 'vertex', model: 'gemini', glossary: 'g', prompt: 'sub-1', created_at: 'x', lines: lines(12, 0, (i) => `第${i}行`) }))
  // the page as cached before the upload
  const cached = await call(w.env, 'GET', `/v/${N}`)
  assert.match(cached.text, /data-transcript="no"/)
  // a translation before its transcript is refused
  assert.equal((await register(w.env, { video_id: N, lang: 'zh', kind: 'translation' })).res.status, 409)
  const t = await register(w.env, { video_id: N, lang: 'th', kind: 'transcript' })
  assert.equal(t.res.status, 200, t.text)
  assert.deepEqual([t.json.ok, t.json.key, t.json.lines, t.json.ai_langs, t.json.state.orig], [true, `subs/${N}/th.json`, 12, 'subs:th', 'th'])
  assert.equal(t.res.headers.get('cache-control'), 'no-store')
  const tr = await register(w.env, { video_id: N, lang: 'zh', kind: 'translation' })
  assert.equal(tr.json.ai_langs, 'subs:th,tr:zh')
  assert.equal(tr.json.state, null, 'a translation is fetched by the page itself')
  // twice: the same, nothing added
  assert.equal((await register(w.env, { video_id: N, lang: 'th', kind: 'transcript' })).json.ai_langs, 'subs:th,tr:zh')
  assert.equal(aiLangsOf(w.sq, N), 'subs:th,tr:zh')
  // the page rendered before the upload asks, and learns of it (without D1)
  const st = await call(w.env, 'GET', `/api/sub-state/${N}`)
  assert.equal(st.json.orig, 'th')
  // a page rendered now has it baked in; a zh reader's translation is served as stored, an en one is made on request
  assert.match((await call(w.env, 'GET', `/v/${N}`)).text, /data-transcript="yes"/)
  const zh = await translate(w.env, N, 'zh')
  assert.equal(zh.json.cached, true)
  assert.equal(zh.json.lines[3].t, '第3行')
  assert.equal(zh.json.partial, false, 'a stored translation from the batch (no fingerprints) matches the transcript by time')
  // and for the lists: a zh reader follows it now, every reader can have it translated
  const { understands, hasTranscript } = await import('./reader-first.ts')
  const row = w.sq.prepare('SELECT orig_lang, sub_langs, ai_langs FROM videos WHERE video_id = ?').get(N)
  assert.ok(understands(row, 'zh') && !understands(row, 'ja') && hasTranscript(row))
})

test('POST /admin/subs/register refuses what it cannot vouch for', async () => {
  const w = world()
  await w.subs.put(`subs/${N}/th.json`, JSON.stringify(transcript(N, 'th', lines(2))))
  await w.subs.put(`subs/${N}/en.json`, JSON.stringify(transcript(A, 'en', lines(2))))
  await w.subs.put(`subs/${N}/ko.json`, JSON.stringify(transcript(N, 'ko', [])))
  await w.subs.put(`subs/${N}/ja.json`, JSON.stringify(transcript(N, 'th', lines(2))))
  await w.subs.put(`tr/${A}/en.json`, JSON.stringify({ video_id: A, lang: 'en', from: 'th', source: 'ai', partial: true, done: 1, lines: lines(2) }))
  assert.equal((await register(w.env, { video_id: N, lang: 'th', kind: 'transcript' }, '')).res.status, 401)
  assert.equal((await register(w.env, { video_id: N, lang: 'th', kind: 'transcript' }, 'wrong')).res.status, 401)
  assert.equal((await register({ ...w.env, ADMIN_TOKEN: '' }, { video_id: N, lang: 'th', kind: 'transcript' })).res.status, 404, 'no secret: no route')
  assert.equal((await register(w.env, { video_id: 'bad', lang: 'th', kind: 'transcript' })).json.field, 'video_id')
  assert.equal((await register(w.env, { video_id: N, lang: 'th', kind: 'subtitle' })).json.field, 'kind')
  assert.equal((await register(w.env, { video_id: N, lang: 'my', kind: 'translation' })).json.field, 'lang', 'translations are into the site\'s languages')
  assert.equal((await register(w.env, { video_id: 'zzzzzzzzzzz', lang: 'th', kind: 'transcript' })).res.status, 404)
  const missing = await register(w.env, { video_id: N, lang: 'vi', kind: 'transcript' })
  assert.deepEqual([missing.res.status, missing.json.error, missing.json.key], [404, 'no_object', `subs/${N}/vi.json`])
  assert.match((await register(w.env, { video_id: N, lang: 'en', kind: 'transcript' })).json.why, /video_id/)
  assert.match((await register(w.env, { video_id: N, lang: 'ko', kind: 'transcript' })).json.why, /no lines/)
  assert.match((await register(w.env, { video_id: N, lang: 'ja', kind: 'transcript' })).json.why, /lang is th/)
  assert.match((await register(w.env, { video_id: A, lang: 'en', kind: 'translation' })).json.why, /partial/)
  assert.equal(aiLangsOf(w.sq, N), null, 'nothing refused was recorded')
  // a .gz upload (the pipeline's own files) is read as well
  const { gzipSync } = await import('node:zlib')
  w.subs.m.set(`subs/${N}/km.json.gz`, { body: '', etag: 'g' })
  const gz = gzipSync(JSON.stringify(transcript(N, 'km', lines(2))))
  w.subs.get = ((get) => async (k) => (k === `subs/${N}/km.json.gz` ? { key: k, httpEtag: '"g"', arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.length) } : get(k)))(w.subs.get.bind(w.subs))
  assert.equal((await register(w.env, { video_id: N, lang: 'km', kind: 'transcript' })).json.ai_langs, 'subs:km')
})

test('the watch page always carries the language choice (hidden while there is no transcript), so a late transcript can use it', async () => {
  const w = world()
  const page = await call(w.env, 'GET', `/v/${N}`)
  assert.match(page.text, /<select id="sub-lang"/)
  assert.match(page.text, /id="sub-strip"[^>]*data-state="none"|data-state="none"[^>]*id="sub-strip"/)
})

// ---------------------------------------------------------------- item 5: YouTube's own captions

test('the embed never forces YouTube\'s captions on; it still prefers the reader\'s language when they turn them on', async () => {
  const w = world()
  await w.subs.put(`subs/${A}/th.json`, JSON.stringify(transcript(A, 'th', lines(3))))
  for (const id of [A, N]) {
    const src = /src="(https:\/\/www\.youtube\.com\/embed\/[^"]+)"/.exec((await call(w.env, 'GET', `/v/${id}`)).text)[1]
    const u = new URL(src.replace(/&amp;/g, '&'))
    assert.equal(u.searchParams.get('cc_load_policy'), null, id)
    assert.equal(u.searchParams.get('cc_lang_pref'), 'en', id)
  }
})
