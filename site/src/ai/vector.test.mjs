// Checks for vector search, no framework, no network, no model. Run: node src/ai/vector.test.mjs  (Node 22.15+ strips types)
//   embed-model.ts  qwen3-embedding contract: 256-dim cut + re-normalize, documents vs queries, no half emoji sent
//   embed.ts        the embedding job on real SQLite with every migration: batches of 32, a refused video set aside as
//                   'failed:<time>' instead of blocking the queue, the model being down stops the run; status without a
//                   table scan
//   search.ts       /search: minimum cosine score, daily cap, kill switches, timeout, hybrid paging over real FTS5
// Workers AI, Vectorize and KV are in-memory stand-ins; D1 is node:sqlite with site/migrations applied.
import assert from 'node:assert/strict'
import './test-setup.mjs'

const { readdirSync, readFileSync } = await import('node:fs')
const { DatabaseSync } = await import('node:sqlite')
const M = await import('./embed-model.ts')
const { embedStatus, FAILED_PREFIX, PENDING_COUNT_MAX, runEmbedJob } = await import('./embed.ts')
const S = await import('./search.ts')
const { searchVideos } = await import('../lib/db.ts')
const { etDay } = await import('../lib/format.ts')

let n = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const norm = (v) => Math.sqrt(v.reduce((a, x) => a + x * x, 0))
const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps

/** Deterministic unit vector of length n for a text. */
function vecOf(text, len) {
  let h = 2166136261
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 16777619)
  const v = []
  for (let i = 0; i < len; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177)
    v.push((h >>> 0) / 2 ** 32 - 0.5)
  }
  const s = norm(v)
  return v.map((x) => x / s)
}

/** Workers AI stand-in for qwen3-embedding-0.6b: 1024-dim unit vectors, 10 billed tokens per text. Like the real model it
 *  answers 3043 for the whole call when any text holds a lone surrogate; `refuse` marks texts it will never take. */
function fakeAi({ refuse = /REFUSE/, down = false, never = false } = {}) {
  const calls = []
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input })
      if (never) return new Promise(() => {})
      const texts = input.documents ?? input.queries
      if (down || texts.some((t) => LONE.test(t) || refuse.test(t))) throw new Error('3043: Internal server error')
      return { shape: [texts.length, 1024], data: texts.map((t) => vecOf(t, 1024)), usage: { prompt_tokens: texts.length * 10 } }
    },
  }
}

/** Vectorize stand-in: upserts kept by id; query() answers with `scored` (best first) and records its options. */
function fakeVec(scored = []) {
  const store = new Map()
  const queries = []
  return {
    store,
    queries,
    async upsert(vs) {
      assert.ok(vs.length <= 1000, 'Workers binding: at most 1000 vectors per upsert')
      for (const v of vs) store.set(v.id, v)
      return { mutationId: 'm' }
    },
    async query(v, o) {
      queries.push({ v, o })
      const top = scored.slice(0, o.topK)
      if (!o.returnValues) return { matches: top, count: top.length }
      // the exact stage (vec-score.ts) asks for the stored values: give each match values whose cosine with the query is
      // its score, so the exact scores equal the scores this fake was given
      assert.ok(o.topK <= 50, 'Vectorize: topK ≤ 50 with returnValues')
      const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0))
      const q = v.map((x) => x / norm)
      let u = q.map((_, i) => (i === 0 ? 1 : 0))
      const d = u.reduce((a, x, i) => a + x * q[i], 0)
      u = u.map((x, i) => x - d * q[i])
      const un = Math.sqrt(u.reduce((a, x) => a + x * x, 0))
      u = u.map((x) => x / un)
      return { matches: top.map((m) => ({ ...m, values: q.map((x, i) => m.score * x + Math.sqrt(Math.max(0, 1 - m.score * m.score)) * u[i]) })), count: top.length }
    },
    async getByIds(ids) {
      return ids.map((id) => store.get(id)).filter(Boolean)
    },
    async describe() {
      return { dimensions: 256, vectorCount: store.size }
    },
  }
}

function fakeKv(init = {}) {
  const m = new Map(Object.entries(init))
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, String(v)), delete: async (k) => void m.delete(k) }
}

/** D1 over node:sqlite with every migration in site/migrations; logs the SQL it runs. */
const MIGRATIONS = new URL('../../migrations/', import.meta.url).pathname
function d1() {
  const raw = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(MIGRATIONS + f, 'utf8'))
  const log = []
  const prepare = (sql) => {
    let args = []
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      all: async () => (log.push(sql), { results: raw.prepare(sql).all(...args).map((r) => ({ ...r })) }),
      first: async () => {
        log.push(sql)
        const r = raw.prepare(sql).get(...args)
        return r ? { ...r } : null
      },
      run: async () => (log.push(sql), raw.prepare(sql).run(...args), { success: true }),
    }
    return stmt
  }
  const batch = async (stmts) => {
    const out = []
    for (const s of stmts) out.push(await s.all())
    return out
  }
  return { prepare, batch, raw, log }
}

/** Channels UCa (core) and UCb (listed); videos v000… with FTS rows (contentless: rowid = videos.fts_rowid). */
function seed(raw, videos) {
  raw.exec(`INSERT INTO channels (channel_id, handle, name, band_rank, score, language, school, layer, tradition) VALUES
    ('UCa', '@forest', 'Forest Sangha', 0, 90, 'en', 'thai-forest', 'core', 'theravada'),
    ('UCb', '@hall', 'Chan Hall', 1, 50, 'zh-Hant', 'chan', 'listed', 'mahayana')`)
  const ins = raw.prepare(`INSERT INTO videos (video_id, channel_id, title, description, published_at, school, content, tradition, orig_lang, rank_score, fts_rowid)
    VALUES (?, ?, ?, ?, ?, ?, 'teaching', ?, ?, ?, ?)`)
  const fts = raw.prepare(`INSERT INTO video_fts (rowid, title, description, summary_en, summary_zh, title_zh, title_en, entities) VALUES (?, ?, ?, '', '', '', '', '')`)
  videos.forEach((v, i) => {
    const ch = v.channel ?? 'UCa'
    ins.run(v.id, ch, v.title, v.description ?? '', v.published ?? `2024-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`, ch === 'UCa' ? 'thai-forest' : 'chan', ch === 'UCa' ? 'theravada' : 'mahayana', ch === 'UCa' ? 'en' : 'zh', v.rank ?? 100, i + 1)
    fts.run(i + 1, v.title, v.description ?? '')
  })
}
const ids = (k, prefix = 'v') => Array.from({ length: k }, (_, i) => `${prefix}${String(i).padStart(10 - prefix.length, '0')}`)
const embeddedAt = (raw, id) => raw.prepare('SELECT embedded_at FROM videos WHERE video_id = ?').get(id).embedded_at

// ---------------------------------------------------------------- embed-model.ts

test('model: first 256 of 1024 dims, unit length again; short, non-numeric and zero vectors are refused', () => {
  const full = vecOf('x', 1024)
  const v = M.truncateNormalize(full)
  assert.equal(v.length, 256)
  assert.ok(close(norm(v), 1), 'unit length')
  const s = norm(full.slice(0, 256))
  v.forEach((x, i) => assert.ok(close(x, full[i] / s), `component ${i} is the prefix, rescaled`))
  assert.ok(close(M.truncateNormalize([3, 4, 99], 2)[0], 0.6) && close(M.truncateNormalize([3, 4, 99], 2)[1], 0.8))
  assert.throws(() => M.truncateNormalize(new Array(255).fill(0.1)), /at least 256/)
  assert.throws(() => M.truncateNormalize([...new Array(255).fill(0.1), NaN]), /not a finite number/)
  assert.throws(() => M.truncateNormalize(new Array(256).fill(0)), /zero vector/)
  assert.deepEqual([M.EMBED_MODEL, M.EMBED_MODEL_DIMS, M.EMBED_DIMS, M.EMBED_BATCH], ['@cf/qwen/qwen3-embedding-0.6b', 1024, 256, 32])
})

test('model: output parsing (data or response), count check, billed tokens', () => {
  const rows = [vecOf('a', 1024), vecOf('b', 1024)]
  const out = M.parseEmbeddings({ shape: [2, 1024], data: rows, usage: { prompt_tokens: 17 } }, 2)
  assert.equal(out.vectors.length, 2)
  assert.ok(out.vectors.every((v) => v.length === 256 && close(norm(v), 1)))
  assert.equal(out.tokens, 17)
  assert.equal(M.parseEmbeddings({ response: rows }, 2).tokens, null, 'no usage: null, the job estimates')
  assert.throws(() => M.parseEmbeddings({ data: rows }, 3), /expected 3 vectors, got 2/)
  assert.throws(() => M.parseEmbeddings({ data: [rows[0], 'x'] }, 2), /not an array/)
  assert.throws(() => M.parseEmbeddings(null, 1), /got none/)
})

test('model: documents without instruction, queries with it; half emoji stripped, never empty, queries capped', () => {
  const docs = M.documentInput(['a\ud83d', '\udc4f', 'ok 🙏', ''])
  assert.deepEqual(Object.keys(docs), ['documents'])
  assert.deepEqual(docs.documents, ['a', '-', 'ok 🙏', '-'])
  const qs = M.queryInput(['what to do when the mind will not settle'])
  assert.deepEqual(Object.keys(qs).sort(), ['instruction', 'queries'])
  assert.equal(qs.instruction, 'Given a Buddhist teaching video search query, retrieve videos whose title and description match it')
  assert.ok(!/Instruct:|Query:/.test(qs.queries[0]), 'Workers AI adds the Qwen3 prefix itself')
  // the 500-character cap lands inside an emoji: the half is dropped
  const cut = M.queryInput(['あ'.repeat(499) + '🙏'])
  assert.equal(cut.queries[0], 'あ'.repeat(499))
  assert.ok(!LONE.test(cut.queries[0]))
})

// ---------------------------------------------------------------- embed.ts

const jobEnv = (db, over = {}) => ({ DB: db, RL: fakeKv(), AI: fakeAi(), VEC: fakeVec(), ...over })

test('job: 32 texts per call as documents, 256-dim unit vectors with metadata, billed tokens; a half emoji in a description does no harm', async () => {
  const db = d1()
  const vids = ids(70)
  seed(db.raw, vids.map((id, i) => ({ id, title: `Talk ${i}`, channel: i % 2 ? 'UCb' : 'UCa', description: i === 5 ? 'あ'.repeat(299) + '🙏 tail' : 'On breath.' })))
  const env = jobEnv(db)
  const rep = await runEmbedJob(env, { n: 2000, source: 'admin' })
  assert.equal(rep.ok, true, rep.error)
  assert.deepEqual([rep.selected, rep.embedded, rep.batches, rep.failed], [70, 70, 3, undefined])
  assert.equal(rep.tokens, 700, 'as billed by the model (usage.prompt_tokens)')
  assert.deepEqual(env.AI.calls.map((c) => c.input.documents.length), [32, 32, 6])
  for (const c of env.AI.calls) {
    assert.equal(c.model, '@cf/qwen/qwen3-embedding-0.6b')
    assert.deepEqual(Object.keys(c.input), ['documents'], 'no instruction for documents')
    assert.ok(c.input.documents.every((t) => !LONE.test(t)))
  }
  assert.equal(env.VEC.store.size, 70)
  for (const v of env.VEC.store.values()) assert.ok(v.values.length === 256 && close(norm(v.values), 1))
  assert.deepEqual(env.VEC.store.get(vids[1]).metadata, { channel_id: 'UCb', school: 'chan', content: 'teaching', published_at: 20240102, lang: 'zh-Hant', tradition: 'mahayana', orig_lang: 'zh' })
  assert.match(embeddedAt(db.raw, vids[0]), /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(env.RL.m.get(`embed:${etDay()}:n`), '70')
  assert.equal(env.RL.m.get(`embed:${etDay()}:tok`), '700')
  assert.equal(env.RL.m.has('embed:lock'), false, 'lock released')
})

test('job: a video the model refuses is set aside as failed:<time>; the rest of its batch is stored; it is not picked again', async () => {
  const db = d1()
  const vids = ids(70)
  seed(db.raw, vids.map((id, i) => ({ id, title: i === 40 ? 'REFUSE me' : `Talk ${i}` })))
  const env = jobEnv(db)
  const rep = await runEmbedJob(env, { n: 2000, source: 'cron' })
  assert.equal(rep.ok, true, rep.error)
  assert.deepEqual([rep.embedded, rep.failed, rep.failed_ids], [69, 1, [vids[40]]])
  assert.equal(rep.tokens, 690, 'the retried batch bills its 31 single calls')
  assert.ok(embeddedAt(db.raw, vids[40]).startsWith(FAILED_PREFIX), embeddedAt(db.raw, vids[40]))
  assert.ok(!env.VEC.store.has(vids[40]))
  assert.equal(env.VEC.store.size, 69)
  // the failing call of 32, then each text alone (the refused one twice)
  const single = env.AI.calls.filter((c) => c.input.documents.length === 1)
  assert.equal(single.length, 31 + 2)
  // next run: nothing left, the refused video is not selected again
  const again = await runEmbedJob(env, { n: 2000, source: 'cron' })
  assert.equal(again.skipped, 'nothing_to_do')
  // status: failed counted, pending 0, embedded = vectorCount
  db.log.length = 0
  const st = await embedStatus(env)
  assert.deepEqual(st.videos, { pending: 0, failed: 1 })
  assert.deepEqual([st.model, st.dims, st.index.vectorCount], ['@cf/qwen/qwen3-embedding-0.6b', 256, 69])
  // and it read no table: every statement it ran is answered from an index
  assert.ok(db.log.length >= 2)
  for (const sql of db.log) {
    const plan = db.raw.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ')
    assert.ok(!/SCAN videos(?! USING)/.test(plan), `table scan: ${plan}`)
  }
  // retrying is the documented UPDATE, also on the index
  const retry = db.raw.prepare(`EXPLAIN QUERY PLAN UPDATE videos SET embedded_at = NULL WHERE embedded_at LIKE 'failed:%'`).all().map((r) => r.detail).join(' | ')
  assert.match(retry, /idx_videos_embed_failed/)
})

test('job: the model down: the run stops, nothing is stamped or set aside, and the rows stay pending', async () => {
  const db = d1()
  seed(db.raw, ids(70).map((id, i) => ({ id, title: `Talk ${i}` })))
  const env = jobEnv(db, { AI: fakeAi({ down: true }) })
  const rep = await runEmbedJob(env, { n: 2000, source: 'cron' })
  assert.equal(rep.ok, false)
  assert.match(rep.error, /3043/)
  assert.deepEqual([rep.embedded, rep.failed], [0, undefined])
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM videos WHERE embedded_at IS NULL').get().n, 70)
  assert.equal(env.RL.m.has('embed:lock'), false)
})

test('job: many refusals in one group read as the model failing: good rows stored, none set aside, run stops', async () => {
  const db = d1()
  const vids = ids(200)
  seed(db.raw, vids.map((id, i) => ({ id, title: i >= 10 && i < 20 ? `REFUSE ${i}` : `Talk ${i}` })))
  const env = jobEnv(db)
  const rep = await runEmbedJob(env, { n: 2000, source: 'cron' })
  assert.equal(rep.ok, false)
  assert.equal(rep.failed, undefined)
  assert.equal(rep.embedded, 118, 'the first group of 128 minus the 10 refused; the second group never ran')
  assert.equal(db.raw.prepare(`SELECT COUNT(*) AS n FROM videos WHERE embedded_at LIKE 'failed:%'`).get().n, 0)
  assert.equal(embeddedAt(db.raw, vids[12]), null, 'still pending')
})

test('job: the last pending rows all refused: a known-good text tells bad rows from a model that is down', async () => {
  // model up: the two are set aside and the queue is empty
  const db = d1()
  const vids = ids(2)
  seed(db.raw, vids.map((id) => ({ id, title: 'REFUSE' })))
  const env = jobEnv(db)
  const rep = await runEmbedJob(env, { n: 2000, source: 'cron' })
  assert.equal(rep.ok, true, rep.error)
  assert.deepEqual([rep.embedded, rep.failed], [0, 2])
  assert.ok(env.AI.calls.some((c) => c.input.documents.length === 1 && c.input.documents[0] === 'Dharma talk'), 'canary asked')
  assert.equal((await runEmbedJob(env, { n: 2000, source: 'cron' })).skipped, 'nothing_to_do')
  // model down, same rows: nothing set aside
  const db2 = d1()
  seed(db2.raw, ids(3).map((id) => ({ id, title: 'Talk' })))
  const env2 = jobEnv(db2, { AI: fakeAi({ down: true }) })
  const rep2 = await runEmbedJob(env2, { n: 2000, source: 'cron' })
  assert.deepEqual([rep2.ok, rep2.failed], [false, undefined])
  assert.equal(db2.raw.prepare('SELECT COUNT(*) AS n FROM videos WHERE embedded_at IS NULL').get().n, 3)
})

test('job: AI_EMBED_LAYERS scope and the daily cap still apply', async () => {
  const db = d1()
  seed(db.raw, ids(10).map((id, i) => ({ id, title: `Talk ${i}`, channel: i < 4 ? 'UCa' : 'UCb' })))
  const env = jobEnv(db, { AI_EMBED_LAYERS: 'core' })
  const rep = await runEmbedJob(env, { n: 2000, source: 'admin' })
  assert.deepEqual([rep.embedded, rep.layers], [4, ['core']])
  const capped = jobEnv(db, { RL: fakeKv({ [`embed:${etDay()}:n`]: '600000' }) })
  assert.equal((await runEmbedJob(capped, { n: 2000, source: 'cron' })).skipped, 'cap')
  assert.equal(capped.AI.calls.length, 0)
})

test('status: pending counted up to 100,000 on the to-do index; without migration 0009 an error, never a table scan', async () => {
  const db = d1()
  db.raw.exec(`INSERT INTO channels (channel_id, name, band_rank) VALUES ('UCa', 'a', 0)`)
  db.raw.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${PENDING_COUNT_MAX + 5})
    INSERT INTO videos (video_id, channel_id) SELECT printf('v%010d', i), 'UCa' FROM k`)
  db.raw.exec(`UPDATE videos SET embedded_at = 'failed:2026-11-15T00:00:00Z' WHERE video_id IN ('v0000000001', 'v0000000002')`)
  const st = await embedStatus(jobEnv(db))
  assert.deepEqual(st.videos, { pending: PENDING_COUNT_MAX, pending_capped: true, failed: 2 })
  db.raw.exec('DROP INDEX idx_videos_embed_failed')
  const st2 = await embedStatus(jobEnv(db))
  assert.match(st2.videos.error, /0009_embed_failed\.sql not applied/)
})

// ---------------------------------------------------------------- search.ts

const HOST = 'dharmatube.org'
function searchCtx(env) {
  const pending = []
  return { ctx: { env, hostname: HOST, waitUntil: (p) => pending.push(p) }, settle: () => Promise.all(pending) }
}
const SCORED = [
  { id: 'a', score: 0.71 },
  { id: 'b', score: 0.57 },
  { id: 'c', score: 0.52 },
  { id: 'd', score: 0.519 },
  { id: 'e', score: 0.48 },
]

test('search: vector hits under the floor (exact cosine) are dropped (default 0.52; SEARCH_VECTOR_MIN_SCORE overrides)', async () => {
  const run = async (over, scored = SCORED) => {
    const env = { DB: d1(), RL: fakeKv(), AI: fakeAi(), VEC: fakeVec(scored), ...over }
    const { ctx, settle } = searchCtx(env)
    const r = await S.searchVectorIds(ctx, '  Mind  will not SETTLE ', {}, 72)
    await settle()
    return { r, env }
  }
  const { r, env } = await run({})
  assert.equal(M.PROFILES.q256.floor, 0.52)
  assert.deepEqual(r, { ids: ['a', 'b', 'c'], state: 'ok' })
  assert.deepEqual((await run({ SEARCH_VECTOR_MIN_SCORE: '0.6' })).r.ids, ['a'])
  assert.deepEqual((await run({ SEARCH_VECTOR_MIN_SCORE: '0' })).r.ids, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual((await run({}, SCORED.slice(3))).r, { ids: [], state: 'empty' }, 'only unrelated neighbours: keyword results alone')
  // the query went in as a query, with the instruction, normalized; one counted cache miss; 72 asked: the approximate
  // query takes topK 100 and the exact one (returnValues) 50, side by side (vec-score.ts)
  const call = env.AI.calls[0]
  assert.deepEqual(call.input, { queries: ['mind will not settle'], instruction: M.QUERY_INSTRUCTION })
  assert.equal(env.RL.m.get(`searchvec:${etDay()}:n`), '1')
  assert.deepEqual(env.VEC.queries.map((x) => [x.o.topK, !!x.o.returnValues]), [[100, false], [50, true]])
  assert.equal(env.VEC.queries[0].v.length, 256)
})

test('search: daily cap, kill switch, the local mock and cap 0 make no model call; a model error is reported', async () => {
  const state = async (over, host = HOST) => {
    const env = { DB: d1(), RL: fakeKv(), AI: fakeAi(), VEC: fakeVec(SCORED), ...over }
    const r = await S.searchVectorIds({ env, hostname: host, waitUntil() {} }, 'breath', {}, 72)
    return [r.state, env.AI.calls.length]
  }
  assert.deepEqual(await state({ RL: fakeKv({ [`searchvec:${etDay()}:n`]: '5000' }) }), ['cap', 0])
  assert.deepEqual(await state({ AI_VECTOR: 'off' }), ['off', 0])
  assert.deepEqual(await state({}, 'localhost'), ['off', 0])
  assert.deepEqual(await state({ SEARCH_VECTOR_DAILY_MAX: '0' }), ['off', 0])
  assert.deepEqual(await state({ VEC: undefined }), ['off', 0])
  assert.deepEqual(await state({ AI: fakeAi({ down: true }) }), ['error', 1])
})

test('search: a model slower than the timeout leaves the page to keywords', async () => {
  const env = { DB: d1(), RL: fakeKv(), AI: fakeAi({ never: true }), VEC: fakeVec(SCORED) }
  const t0 = Date.now()
  const r = await S.searchVectorIds({ env, hostname: HOST, waitUntil() {} }, 'breath', {}, 72)
  assert.deepEqual(r, { ids: [], state: 'timeout' })
  assert.ok(Date.now() - t0 >= S.SEARCH_VECTOR_TIMEOUT_MS - 50 && Date.now() - t0 < S.SEARCH_VECTOR_TIMEOUT_MS + 1000)
})

test('search page: off = the same keyword query as before; on = fused, paging reaches every keyword hit once; filters reach both sides', async () => {
  const db = d1()
  const kw = ids(100, 'k')
  const vids = [...kw.map((id, i) => ({ id, title: `breath meditation ${i}`, rank: 400 - i * 3 })), { id: 'only000001', title: 'anapanasati sutta' }, { id: 'only000002', title: 'satipatthana' }, { id: 'low0000001', title: 'unrelated' }]
  seed(db.raw, vids)
  const page = (ctx, p, o = {}) => S.searchVideosHybrid(ctx, 'breath', { page: p, size: 24, ...o })
  // off (no VEC): exactly what the route ran before
  const off = await page({ env: { DB: db, RL: fakeKv() }, hostname: HOST, waitUntil() {} }, 2)
  assert.equal(off.vector, 'off')
  assert.deepEqual(off.videos.map((v) => v.video_id), (await searchVideos(db, 'breath', { limit: 24, offset: 24 })).map((v) => v.video_id))
  // on: two vector-only hits above the minimum score, one keyword hit far down the keyword list, one under the minimum
  const keywordOrder = (await searchVideos(db, 'breath', { limit: 100, offset: 0 })).map((v) => v.video_id)
  const deep = keywordOrder[90]
  const scored = [{ id: 'only000001', score: 0.8 }, { id: 'only000002', score: 0.7 }, { id: deep, score: 0.65 }, { id: 'low0000001', score: 0.4 }]
  const env = { DB: db, RL: fakeKv(), AI: fakeAi(), VEC: fakeVec(scored) }
  const ctx = { env, hostname: HOST, waitUntil() {} }
  const first = await page(ctx, 1)
  assert.equal(first.vector, 'ok')
  assert.equal(first.videos.length, 24)
  assert.ok(first.videos.slice(0, 5).some((v) => v.video_id === 'only000001'), 'a meaning-only hit near the top')
  assert.ok(first.videos.slice(0, 5).some((v) => v.video_id === deep), 'a keyword hit both sides agree on rises')
  const seen = []
  for (let p = 1; p <= 6; p++) seen.push(...(await page(ctx, p)).videos.map((v) => v.video_id))
  assert.equal(new Set(seen).size, seen.length, 'no video twice across pages')
  assert.equal(seen.length, 102, '100 keyword hits + 2 vector-only hits')
  assert.ok(kw.every((id) => seen.includes(id)), 'every keyword hit is reachable')
  assert.ok(!seen.includes('low0000001'), 'under the minimum score')
  // filters: school, tradition, spoken language and channel go to Vectorize as metadata filters
  env.VEC.queries.length = 0
  await page(ctx, 1, { school: 'thai-forest', tradition: 'theravada', origLang: 'en', handle: 'forest' })
  assert.deepEqual(env.VEC.queries[0].o.filter, { school: 'thai-forest', channel_id: 'UCa', tradition: 'theravada', orig_lang: 'en' })
})

test('search page: with a filter, the keyword window widens only when the old one-page query would have (4a651a8)', async () => {
  // 30 filtered matches: page 1 (24) is full in the first window, pages 2-3 are short and widen, as before
  const db = d1()
  seed(db.raw, ids(60).map((id, i) => ({ id, title: `breath ${i}`, channel: i % 2 ? 'UCb' : 'UCa' })))
  const ftsQueries = () => db.log.filter((sql) => /video_fts MATCH/.test(sql)).length
  const env = { DB: db, RL: fakeKv(), AI: fakeAi(), VEC: fakeVec([{ id: ids(60)[1], score: 0.9 }]) }
  for (let p = 1; p <= 3; p++) {
    db.log.length = 0
    await searchVideos(db, 'breath', { school: 'chan', limit: 24, offset: (p - 1) * 24 })
    const before = ftsQueries()
    db.log.length = 0
    const r = await S.searchVideosHybrid({ env, hostname: HOST, waitUntil() {} }, 'breath', { school: 'chan', page: p, size: 24 })
    assert.equal(r.vector, 'ok')
    assert.equal(ftsQueries(), before, `page ${p}: ${before} keyword queries before, as many now`)
  }
  assert.equal((await searchVideos(db, 'breath', { school: 'chan', limit: 72, offset: 0, enough: 24 })).length, 30)
})

// ----------------------------------------------------------------

for (const [name, fn] of queue) {
  await fn()
  n++
  console.log('ok', name)
}
console.log(`\n${n} tests passed`)
