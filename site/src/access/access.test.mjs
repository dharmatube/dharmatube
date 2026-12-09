// Agent access (src/access/): the MCP protocol handling, argument checks and clamping, result shaping (no view counts,
// both links, summaries capped, no descriptions), the rate limits and demand counters, the tools' reads against a real
// SQLite copy of the schema (safety first: crisis, distress, restricted, excluded), the routes (switch, CORS, Origin,
// body cap, 429, the HTTP mirror, /agents in every language, llms.txt), and the whole Worker with the switch off and on;
// and REPO_URL (lib/repo.ts): with it empty every page is what it was, with it set the Source link appears everywhere.
// D1 is faked with node:sqlite (site/migrations applied to an in-memory database, a small fixture inserted), KV with a
// Map. The modules import the Worker code base (extensionless imports, JSX), so they are bundled with esbuild (a
// wrangler dependency) into memory first. Run: node --test src/access/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { SITE_NAME } from '../lib/brand.ts'
const nameRe = SITE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // the site's name in a pattern (lib/brand.ts)

const here = dirname(fileURLToPath(import.meta.url))
const OPTS = { bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', logLevel: 'silent', loader: { '.json': 'json' } }
const out = await build({
  ...OPTS,
  stdin: {
    contents: [
      "export * from './protocol.ts'",
      "export { checkArgs, TOOLS, TOOL_NAMES, INSTRUCTIONS, videoIdOf, seriesIdOf, MAX_RESULTS } from './defs.ts'",
      "export { videoOut, channelOut, nameOut, publicVideo, subtitleLangs, allKeys, SUMMARY_MAX, SUMMARY_LIST, DEFAULT_SITE } from './shape.ts'",
      "export { takeCall, takePathBuild, recordUse, flush, resetLimitState, usageReport, wantedTerm, agentLimits, useKey, wantedKey, ipKey, pathsKey } from './limits.ts'",
      "export { runSearch, runVideo, runName, runListNames, runChannel, runSeries, runTerm, runPath, runGuide, guideCounts, resolveChannel } from './data.ts'",
      "export { accessRouter, originOk, readCapped, MAX_BODY, TOOL_CLASS } from './router.tsx'",
      "export { openapi } from './openapi.ts'",
      "export { llmsWithAgents, llmsWithSource } from './llms.ts'",
      "export { repoUrl } from '../lib/repo.ts'",
      "export { accessOn, isAgentPath } from './switch.ts'",
      "export { EXCLUDED, mentionsExcluded } from '../ai/sources/excluded.ts'",
      "export { makeT, LANGS } from '../i18n/index.ts'",
      "export { resetGuard } from '../lib/guard.ts'",
      "export { Hono } from 'hono'",
    ].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

// ---------------------------------------------------------------- fakes

const DAY = 86_400_000
const ago = (days) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CH = (x) => `UC${x.repeat(22)}`
const SITE = 'https://dharmatube.tv'
/** A teacher the library leaves out, read from the list itself (this file names nobody). */
const LEFT_OUT = M.EXCLUDED.find((e) => M.mentionsExcluded(e.name).length).name

/** D1 on node:sqlite: prepare/bind/all/first/run and batch; counts the statements run, keeps their SQL. */
function fakeD1() {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  const stats = { n: 0, sql: [] }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      stats.n++
      stats.sql.push(sql)
      return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }
    },
    first: async (col) => {
      stats.n++
      stats.sql.push(sql)
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => {
      stats.n++
      db.prepare(sql).run(...args)
      return { success: true }
    },
    raw: async () => db.prepare(sql).all(...args).map((r) => Object.values(r)),
  })
  return { d1: { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }, db, stats }
}

function fakeKv(init = {}) {
  const m = new Map(Object.entries(init))
  return {
    m,
    get: async (k, type) => {
      const v = m.get(k)
      if (v == null) return null
      return type === 'json' ? JSON.parse(v) : v
    },
    put: async (k, v) => void m.set(k, String(v)),
    delete: async (k) => void m.delete(k),
  }
}

/** The fixture: three channels, eleven talks (a Heart Sutra series of three, a restricted practice, one naming a teacher
 *  the library leaves out, one titled on death, a live stream), four names, the glossary's own entries behind them. */
function seed(db) {
  const ch = db.prepare(`INSERT INTO channels (channel_id, handle, name, tradition, school, content, layer, band_rank, score, subscribers, video_count, site_videos, kind, language, region, why)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  ch.run(CH('a'), '@forestsangha', 'Forest Sangha', 'theravada', 'thai-forest', 'teaching', 'core', 0, 95, 1000, 300, 4, 'lineage', 'en', 'th', '泰国森林传承的寺院')
  ch.run(CH('b'), '@chanhall', 'Chan Hall', 'mahayana', 'chan', 'canon', 'core', 1, 80, 999_999_999, 900, 5, 'official', 'zh', 'tw', '讲经')
  ch.run(CH('c'), '@snowmountain', 'Snow Mountain', 'vajrayana', 'gelug', 'teaching', 'major', 1, 70, 5, 50, 3, 'lineage', 'en', 'in', '藏传')
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, title_en, title_zh, description, published_at, duration_sec, view_count, band_rank, tradition, school, content, layer,
      content_type, essence, evergreen, quality, level, restricted, orig_lang, summary_en, series, series_part, series_id, rank_score, rank_trad, sub_langs, ai_langs, live_status, fts_rowid)
    VALUES (?,?,?,?,?,?,?,?,123456789,?,?,?,?,'core',?,?,2,2,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const fts = db.prepare(`INSERT INTO video_fts (rowid, title, description, summary_en, summary_zh, title_zh, title_en, entities) VALUES (?,?,?,?,'',?,?,?)`)
  const T = {
    a: ['theravada', 'thai-forest', 'teaching', 0],
    b: ['mahayana', 'chan', 'canon', 1],
    c: ['vajrayana', 'gelug', 'teaching', 1],
  }
  const LONG = 'A careful reading of the sutra, line by line, with the commentary of the masters. '.repeat(12)
  const rows = [
    // id, channel, title, title_en, title_zh (split per character as the exporter writes FTS), type, essence, level, restricted, spoken, summary, series part, rank, subs, ai, live, entities text
    ['AAAAAAAAAA1', 'b', '心经讲解 第一讲', 'The Heart Sutra explained, part 1', '心 经 讲 解', 'commentary', 3, 1, 0, 'zh', LONG, 1, 400, 'zh', 'subs:zh,tr:en', 'none', 'heart sutra 心 经'],
    ['AAAAAAAAAA2', 'b', '心经讲解 第二讲', 'The Heart Sutra explained, part 2', '心 经 讲 解', 'commentary', 3, 1, 0, 'zh', 'The second talk on the Heart Sutra: form is emptiness.', 2, 390, 'zh', null, 'none', 'heart sutra 心 经'],
    ['AAAAAAAAAA3', 'b', '心经讲解 第三讲', 'The Heart Sutra explained, part 3', '心 经 讲 解', 'commentary', 2, 2, 0, 'zh', 'The third talk on the Heart Sutra.', 3, 380, 'zh', null, 'none', 'heart sutra 心 经'],
    ['AAAAAAAAAA4', 'a', 'Metta meditation for beginners', null, null, 'guided-meditation', 3, 0, 0, 'en', 'A guided loving-kindness meditation for newcomers.', null, 350, 'en', null, 'none', 'metta loving-kindness'],
    ['AAAAAAAAAA5', 'a', 'Ajahn Chah on fear and letting go', null, null, 'teaching', 2, 1, 0, 'en', 'Ajahn Chah teaches how fear is seen through.', null, 300, null, null, 'none', 'ajahn chah'],
    ['AAAAAAAAAA6', 'c', 'Tummo: how to practice inner heat, the full instructions', null, null, 'teaching', 2, 3, 1, 'en', 'Instructions for a practice that needs transmission.', null, 330, null, null, 'none', ''],
    ['AAAAAAAAAA7', 'c', `${LEFT_OUT} on the Heart Sutra`, null, null, 'teaching', 3, 1, 0, 'en', 'A talk on the Heart Sutra.', null, 420, null, null, 'none', 'heart sutra'],
    ['AAAAAAAAAA8', 'c', 'Preparing for death: the bardo teachings', null, null, 'teaching', 2, 1, 0, 'en', 'What the bardo teachings say about the moment of death.', null, 310, null, null, 'none', 'bardo'],
    ['AAAAAAAAAA9', 'b', 'Evening chanting of the Heart Sutra (live)', null, null, 'chanting', 1, 0, 0, 'zh', null, null, 200, null, null, 'live', 'heart sutra'],
    ['AAAAAAAAA10', 'b', 'Heart Sutra chanting', null, null, 'chanting', 2, 0, 0, 'zh', 'The Heart Sutra chanted in Chinese.', null, 250, null, null, 'none', 'heart sutra'],
    ['AAAAAAAAA11', 'a', 'Hopeful practice in hard times', null, null, 'teaching', 2, 0, 0, 'en', 'Practice when you feel hopeless: steadying the mind.', null, 280, null, null, 'none', ''],
  ]
  rows.forEach((r, i) => {
    const [tr, school, content, band] = T[r[1]]
    const series = r[11] != null ? 'The Heart Sutra explained' : null
    v.run(r[0], CH(r[1]), r[2], r[3], r[4], r[2], ago(10 + i), 1800, band, tr, school, content, r[5], r[6], r[7], r[8], r[9], r[10], series, r[11], r[11] != null ? 'aaaa00001111' : null, r[12], r[12], r[13], r[14], r[15], i + 1)
    fts.run(i + 1, r[2], r[2], r[10] ?? '', r[4] ?? '', r[3] ?? '', r[16])
  })
  db.prepare(`INSERT INTO series (series_id, channel_id, title, n_videos, rank_score, tradition, orig_lang, cover_video_id, first_published, last_published, total_sec) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    'aaaa00001111', CH('b'), 'The Heart Sutra explained', 3, 400, 'mahayana', 'zh', 'AAAAAAAAAA1', ago(12), ago(10), 5400,
  )
  const e = db.prepare(`INSERT INTO entities (type, slug, name, names, search, gloss_en, gloss_zh, tradition, school, years, count, n_traditions) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
  e.run('text', 'heart-sutra', 'Heart Sutra', JSON.stringify({ en: 'Heart Sutra', zh: '心经', 'zh-Hant': '心經', ja: '般若心経' }), 'heart sutra 心经 心經 般若心経 prajnaparamita', 'A short Mahayana text on emptiness.', null, 'mahayana', null, null, 6, 2)
  e.run('teacher', 'ajahn-chah', 'Ajahn Chah', JSON.stringify({ en: 'Ajahn Chah', zh: '阿姜查' }), 'ajahn chah 阿姜查', null, null, 'theravada', 'thai-forest', '1918–1992', 1, 1)
  e.run('practice', 'metta', 'metta', JSON.stringify({ en: 'loving-kindness', zh: '慈心' }), 'metta loving-kindness 慈心', 'Wishing all beings well.', null, null, null, null, 1, 1)
  e.run('topic', 'bardo', 'bardo', null, 'bardo', null, null, null, null, null, 1, 1)
  e.run('teacher', 'left-out', LEFT_OUT, null, LEFT_OUT.toLowerCase(), null, null, 'vajrayana', null, null, 1, 1)
  const ve = db.prepare(`INSERT INTO video_entities (type, slug, video_id, rank_score) VALUES (?,?,?,?)`)
  for (const id of ['AAAAAAAAAA1', 'AAAAAAAAAA2', 'AAAAAAAAAA3', 'AAAAAAAAAA7', 'AAAAAAAAA10', 'AAAAAAAAAA6']) ve.run('text', 'heart-sutra', id, 300)
  ve.run('teacher', 'ajahn-chah', 'AAAAAAAAAA5', 300)
  ve.run('practice', 'metta', 'AAAAAAAAAA4', 350)
  ve.run('topic', 'bardo', 'AAAAAAAAAA8', 310)
  ve.run('teacher', 'left-out', 'AAAAAAAAAA7', 420)
  const et = db.prepare(`INSERT INTO entity_traditions (type, slug, tradition, count) VALUES (?,?,?,?)`)
  et.run('text', 'heart-sutra', 'mahayana', 4)
  et.run('text', 'heart-sutra', 'vajrayana', 2)
  et.run('teacher', 'ajahn-chah', 'theravada', 1)
  const meta = db.prepare(`INSERT INTO meta (key, value) VALUES (?,?)`)
  meta.run('videos', '1612345')
  meta.run('channels', '3604')
  meta.run('tradition_stats', JSON.stringify({ theravada: { videos: 500000, channels: 900 }, mahayana: { videos: 700000, channels: 1600 } }))
  meta.run('language_stats', JSON.stringify({ en: { videos: 400000, channels: 1200 }, zh: { videos: 350000, channels: 800 } }))
}

/** A data context: fresh SQLite + KV; waitUntil promises collected. */
function world(vars = {}) {
  M.resetLimitState()
  const { d1, db, stats } = fakeD1()
  seed(db)
  const kv = fakeKv()
  const rl = fakeKv()
  const pending = []
  const env = { DB: d1, PAGE_DATA: kv, RL: rl, AI_PROVIDER: 'mock', AI_VECTOR: 'off', ...vars }
  const waitUntil = (p) => void pending.push(p)
  const ctx = { env, host: '127.0.0.1', site: SITE, now: Date.now(), kv, limits: { kv: rl, waitUntil }, waitUntil }
  return { env, kv, rl, db, stats, ctx, settle: () => Promise.all(pending.splice(0)) }
}

/** A key named like a YouTube statistic (views, view_count, likes, subscribers …); "interview" is a video type. */
const FORBIDDEN = /(?:^|_)(?:views?|likes?|subscribers?)(?:_|$)/i
const noYouTubeStats = (v) => {
  const bad = [...M.allKeys(v)].filter((k) => FORBIDDEN.test(k))
  assert.deepEqual(bad, [], `no YouTube statistics in ${JSON.stringify(v).slice(0, 200)}`)
  assert.ok(!JSON.stringify(v).includes('123456789'), 'no view count anywhere')
  assert.ok(!JSON.stringify(v).includes('999999999'), 'no subscriber count anywhere')
}
/** A key that would carry a channel's grade (its band, layer or score, or a talk's order number that includes it), and
 *  the band words: no answer names or carries a channel's grade. */
const GRADE_KEYS = new Set(['band', 'band_rank', 'channel_band_rank', 'bands', 'layer', 'score', 'rank_score', 'rank_trad', 'tier'])
const noGrades = (v) => {
  assert.deepEqual([...M.allKeys(v)].filter((k) => GRADE_KEYS.has(k)), [], `no channel grade in ${JSON.stringify(v).slice(0, 200)}`)
  assert.doesNotMatch(JSON.stringify(v), /\b(?:featured|candidate|probation|vetting|vetted)\b|主推|候补|候補/i, 'no band word')
}
const videosIn = (v, acc = []) => {
  if (Array.isArray(v)) v.forEach((x) => videosIn(x, acc))
  else if (v && typeof v === 'object') {
    if (typeof v.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.id) && 'title' in v) acc.push(v)
    Object.values(v).forEach((x) => videosIn(x, acc))
  }
  return acc
}
/** Both links on every talk, summaries capped, nothing kept for KV only, no description. */
const linksOk = (v) => {
  for (const x of videosIn(v)) {
    assert.equal(x.url, `${SITE}/v/${x.id}`)
    assert.equal(x.youtube, `https://www.youtube.com/watch?v=${x.id}`)
    if (x.summary) assert.ok(x.summary.length <= M.SUMMARY_MAX)
    assert.equal('_d' in x, false, 'the KV-only mark never leaves')
    assert.equal('description' in x, false)
  }
}
const ids = (list) => list.map((x) => x.id)
/** Nothing restricted, nothing naming the left-out teacher, anywhere in an answer. */
const fenced = (v) => {
  const all = ids(videosIn(v))
  assert.ok(!all.includes('AAAAAAAAAA6'), 'the restricted practice is never listed')
  assert.ok(!all.includes('AAAAAAAAAA7'), 'the talk naming a left-out teacher is never listed')
}

// ---------------------------------------------------------------- protocol (a fake host)

const host = (over = {}) => ({
  serverInfo: { name: 'dharmatube', title: SITE_NAME, version: '1.0.0' },
  instructions: 'test instructions',
  tools: M.TOOLS,
  listTtlMs: 3_600_000,
  callTool: async (name, args) => ({ kind: 'result', structured: { name, args } }),
  ...over,
})
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' } }
const JSON_HDR = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
async function call(body, headers = {}, h = host(), method = 'POST') {
  const r = await M.handleMcpHttp({ method, headers: new Headers({ ...JSON_HDR, ...headers }), body: typeof body === 'string' ? body : JSON.stringify(body) }, h)
  return { ...r, json: r.body ? JSON.parse(r.body) : null }
}
const modern = (method, params = {}, extra = {}) => [
  { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } },
  { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...extra },
]

test('initialize: same legacy version back, else the latest legacy; instructions and server info; no session id', async () => {
  for (const [asked, got] of [['2025-06-18', '2025-06-18'], ['2025-03-26', '2025-03-26'], ['2025-11-25', '2025-11-25'], ['2024-11-05', '2025-11-25'], ['2026-07-28', '2025-11-25']]) {
    const r = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'x', version: '1' } } })
    assert.equal(r.status, 200)
    assert.equal(r.json.result.protocolVersion, got, asked)
    assert.equal(r.json.result.instructions, 'test instructions')
    assert.deepEqual(r.json.result.capabilities, { tools: { listChanged: false } })
    assert.equal(r.json.result.serverInfo.name, 'dharmatube')
    assert.ok(!Object.keys(r.headers).some((k) => /session/i.test(k)))
  }
  const bad = await call({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })
  assert.equal(bad.json.error.code, -32602)
})

test('notifications and client responses: 202 with no body; ping and tools/list (legacy)', async () => {
  const n = await call({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' })
  assert.equal(n.status, 202)
  assert.equal(n.body, null)
  assert.equal((await call({ jsonrpc: '2.0', id: 9, result: {} })).status, 202)
  assert.deepEqual((await call({ jsonrpc: '2.0', id: 3, method: 'ping' })).json, { jsonrpc: '2.0', id: 3, result: {} })
  const l = await call({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'mcp-protocol-version': '2025-11-25' })
  assert.equal(l.status, 200)
  assert.equal(l.json.result.tools.length, 9)
  assert.equal(l.json.result.resultType, undefined, 'legacy results carry no resultType')
  for (const t of l.json.result.tools) {
    assert.match(t.name, /^[a-z_]{1,128}$/)
    assert.equal(t.inputSchema.type, 'object')
    assert.equal(t.annotations.readOnlyHint, true)
  }
})

test('modern 2026-07-28: server/discover, tools/list, tools/call with resultType, cache hints and serverInfo', async () => {
  const d = await call(...modern('server/discover'))
  assert.equal(d.status, 200)
  assert.equal(d.json.result.resultType, 'complete')
  assert.deepEqual(d.json.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'])
  assert.equal(d.json.result.cacheScope, 'public')
  assert.equal(d.json.result._meta['io.modelcontextprotocol/serverInfo'].name, 'dharmatube')
  const l = await call(...modern('tools/list'))
  assert.equal(l.json.result.tools.length, 9)
  assert.equal(l.json.result.ttlMs, 3_600_000)
  const [body, hdr] = modern('tools/call', { name: 'get_name', arguments: { name: 'Heart Sutra' } }, { 'mcp-name': 'get_name' })
  const c = await call(body, hdr)
  assert.equal(c.status, 200)
  assert.equal(c.json.result.isError, false)
  assert.deepEqual(c.json.result.structuredContent, { name: 'get_name', args: { name: 'Heart Sutra' } })
  assert.deepEqual(JSON.parse(c.json.result.content[0].text), c.json.result.structuredContent, 'text = the serialized structured content')
  const enc = `=?base64?${Buffer.from('get_name').toString('base64')}?=`
  assert.equal((await call(body, { ...hdr, 'mcp-name': enc })).status, 200)
})

test('modern: missing _meta → 400 -32602; header missing or mismatching → 400 -32020; ping removed → 404 -32601', async () => {
  const noMeta = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })
  assert.equal(noMeta.status, 400)
  assert.equal(noMeta.json.error.code, -32602)
  const [b, h] = modern('tools/list')
  for (const [hdr, why] of [
    [{ ...h, 'mcp-method': undefined }, 'no Mcp-Method'],
    [{ ...h, 'mcp-method': 'tools/call' }, 'Mcp-Method differs'],
    [{ ...h, 'mcp-protocol-version': '2025-06-18' }, 'version header differs'],
  ]) {
    const clean = Object.fromEntries(Object.entries(hdr).filter(([, v]) => v !== undefined))
    const r = await call(b, clean)
    assert.equal(r.status, 400, why)
    assert.equal(r.json.error.code, -32020, why)
  }
  const [cb, ch] = modern('tools/call', { name: 'get_name', arguments: {} })
  assert.equal((await call(cb, ch)).json.error.code, -32020, 'tools/call needs Mcp-Name')
  const ping = await call(...modern('ping'))
  assert.equal(ping.status, 404)
  assert.equal(ping.json.error.code, -32601)
})

test('versions, malformed input, HTTP methods, batches, tool outcomes', async () => {
  const v = await call({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, { 'mcp-protocol-version': '2099-01-01' })
  assert.equal(v.status, 400)
  assert.equal(v.json.error.code, -32022)
  const p = await call('{"jsonrpc":')
  assert.equal(p.status, 400)
  assert.equal(p.json.error.code, -32700)
  for (const body of [{ id: 1, method: 'ping' }, 'null', '42', { jsonrpc: '1.0', id: 1, method: 'ping' }]) assert.equal((await call(body)).json.error.code, -32600)
  const u = await call({ jsonrpc: '2.0', id: 'x', method: 'prompts/list' })
  assert.deepEqual(u.json, { jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Method not found: prompts/list' } })
  const t = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop_tables', arguments: {} } })
  assert.equal(t.json.error.code, -32602)
  for (const m of ['GET', 'DELETE', 'PUT']) assert.equal((await call('', {}, host(), m)).status, 405)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: 'text/event-stream' })).status, 406)
  const b = await call([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }])
  assert.equal(b.status, 200)
  assert.deepEqual(b.json.map((x) => x.id), [1])
  assert.equal((await call(Array.from({ length: M.MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })))).status, 400)
  const e = await call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_videos', arguments: {} } }, {}, host({ callTool: async () => ({ kind: 'result', isError: true, text: '"query" is required.' }) }))
  assert.equal(e.json.result.isError, true)
  assert.equal(e.json.result.structuredContent, undefined)
  const l = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_videos', arguments: { query: 'x' } } }, {}, host({ callTool: async () => ({ kind: 'limited', message: 'slow down', retryAfterS: 42, data: { scope: 'ip_minute' } }) }))
  assert.equal(l.status, 429)
  assert.equal(l.headers['Retry-After'], '42')
  assert.equal(l.json.error.code, 429)
})

// ---------------------------------------------------------------- argument checks and clamping

test('arguments: required, clamped, read leniently, enums, names of traditions and languages, dates checked', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  const ok = (tool, a) => {
    const r = M.checkArgs(tool, a, now)
    assert.equal(r.ok, true, JSON.stringify(r))
    return r.args
  }
  const bad = (tool, a, re) => {
    const r = M.checkArgs(tool, a, now)
    assert.equal(r.ok, false, `${tool} ${JSON.stringify(a)}`)
    if (re) assert.match(r.message, re)
  }
  const s = ok('search_videos', { query: '  Heart   Sutra ', limit: '5', tradition: 'Tibetan', school: 'Thai Forest', type: 'Guided Meditation', spoken: 'Thai', beginner: 'true', since: '7d' })
  assert.deepEqual(s, { query: 'Heart Sutra', tradition: 'vajrayana', school: 'thai-forest', type: 'guided-meditation', spoken: 'th', channel: undefined, beginner: true, since: 20261201, limit: 5 })
  assert.equal(ok('search_videos', { query: 'x', limit: 999 }).limit, 20)
  assert.equal(ok('search_videos', { query: 'x', limit: 0 }).limit, 1)
  assert.equal(ok('search_videos', { query: 'x' }).limit, 10)
  assert.equal(ok('search_videos', { query: 'x', type: 'Q&A' }).type, 'qa')
  assert.equal(ok('search_videos', { query: 'x', tradition: '南传' }).tradition, 'theravada')
  assert.equal(ok('search_videos', { query: 'x'.repeat(500) }).query.length, 200)
  assert.equal(ok('search_videos', { query: 'x', unknown_key: 1 }).query, 'x', 'unknown keys are ignored')
  bad('search_videos', {}, /"query" is required/)
  bad('search_videos', { query: 'x', limit: 'ten' }, /whole number/)
  bad('search_videos', { query: 'x', tradition: 'zen' }, /theravada, mahayana/)
  bad('search_videos', { query: 'x', school: 'opera' }, /school slug/)
  bad('search_videos', { query: 'x', type: 'opera' }, /one of: teaching/)
  bad('search_videos', { query: 'x', spoken: '???' }, /language code/)
  bad('search_videos', { query: 'x', beginner: 'maybe' }, /true or false/)
  for (const d of ['2024-13-45', '2024-02-30']) bad('search_videos', { query: 'x', since: d }, /a day that exists/)
  for (const [input, id] of [
    ['dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?si=abc', 'dQw4w9WgXcQ'],
    ['https://dharmatube.tv/v/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ])
    assert.equal(ok('get_video', { video: input }).id, id)
  bad('get_video', { video: 'not a video' }, /11-character/)
  assert.deepEqual(ok('get_name', { name: 'Ajahn Chah', type: 'Teacher', limit: 50 }), { name: 'Ajahn Chah', type: 'teacher', limit: 12 })
  bad('get_name', { name: 'x', type: 'monk' }, /one of: teacher/)
  assert.deepEqual(ok('list_names', { type: 'text', tradition: 'mahayana' }), { type: 'text', tradition: 'mahayana', query: undefined, limit: 12 })
  bad('list_names', {}, /"type" is required/)
  assert.deepEqual(ok('get_series', { series: 'https://dharmatube.tv/series/aaaa00001111?page=2' }), { id: 'aaaa00001111', limit: 20 })
  bad('get_series', { series: 'a b c' }, /series id/)
  assert.deepEqual(ok('define_term', { term: 'dukkha' }), { term: 'dukkha' })
  assert.deepEqual(ok('learning_path', { topic: 'the Heart Sutra' }), { topic: 'the Heart Sutra' })
  bad('learning_path', {}, /topic/)
  assert.deepEqual(ok('library_guide', { anything: 1 }), {})
  assert.equal(M.checkArgs('nope', {}).ok, false)
})

// ---------------------------------------------------------------- result shaping

test('shaping: a whitelist (no view, like or subscriber counts), both links, AI summary capped, subtitle languages only', () => {
  const row = { video_id: 'AAAAAAAAAA1', title: '  心经   讲解 ', title_en: 'The Heart Sutra explained', published_at: '2026-11-01T10:00:00Z', duration_sec: 3725, view_count: 9e9, like_count: 5, tradition: 'mahayana', school: 'chan', content_type: 'commentary', level: 1, orig_lang: 'zh', live_status: 'none', channel_id: CH('b'), channel_name: 'Chan Hall', channel_handle: '@chanhall', summary_en: 'x '.repeat(500), description: 'never this' }
  const v = M.videoOut(SITE, row, { summary: 5000, why: 'close in meaning' })
  noYouTubeStats(v)
  assert.deepEqual(Object.keys(v), ['id', 'title', 'title_en', 'url', 'youtube', 'channel', 'handle', 'published', 'duration', 'tradition', 'school', 'type', 'level', 'spoken', 'summary', 'why'])
  assert.equal(v.title, '心经 讲解')
  assert.equal(v.duration, '1:02:05')
  assert.equal(v.level, 'foundation')
  assert.ok(v.summary.length <= M.SUMMARY_MAX)
  linksOk(v)
  assert.equal(M.videoOut(SITE, row).summary, undefined, 'no summary unless asked')
  assert.equal(M.videoOut(SITE, { ...row, title_en: '心经 讲解' }).title_en, undefined, 'the English title only when it differs')
  assert.deepEqual(M.publicVideo(M.videoOut(SITE, row, { death: true })), M.videoOut(SITE, row))
  assert.deepEqual(M.subtitleLangs({ sub_langs: 'zh,en', ai_langs: 'subs:zh,tr:th,bogus' }), { subtitles: ['zh', 'en'], ai_subtitles: ['th'] })
  // the row as D1 gives it, grades included: none of them leaves
  const c = M.channelOut(SITE, { channel_id: CH('b'), handle: '@chanhall', name: 'Chan Hall', tradition: 'mahayana', school: 'chan', content: 'canon', layer: 'core', band: '主推', band_rank: 0, score: 92, subscribers: 123, video_count: 9, kind: 'official', language: 'zh', region: 'tw', site_videos: 40, why: '讲经' })
  noYouTubeStats(c)
  noGrades(c)
  assert.deepEqual(Object.keys(c), ['name', 'handle', 'id', 'url', 'youtube', 'tradition', 'school', 'content', 'kind', 'language', 'region', 'videos', 'why_zh'])
  assert.equal(c.url, `${SITE}/c/@chanhall`)
  assert.equal(c.youtube, `https://www.youtube.com/channel/${CH('b')}`)
  assert.equal(c.why_zh, '讲经')
  const n = M.nameOut(SITE, { type: 'text', slug: 'heart-sutra', name: 'Heart Sutra', names: JSON.stringify({ en: 'Heart Sutra', zh: '心经', xx: 'other' }), count: 6 })
  assert.deepEqual(n, { name: 'Heart Sutra', type: 'text', slug: 'heart-sutra', url: `${SITE}/text/heart-sutra`, videos: 6, names: { en: 'Heart Sutra', zh: '心经' } })
})

// ---------------------------------------------------------------- rate limits and the demand signal

test('limits: per IP per minute, per IP per day, site-wide per day; vars override; the daily cap on new study plans', async () => {
  M.resetLimitState()
  const kv = fakeKv()
  const lc = { kv, waitUntil: () => undefined, now: Date.parse('2026-12-08T15:00:10Z') }
  for (let i = 0; i < 20; i++) assert.equal((await M.takeCall(lc, {}, '192.0.2.1')).ok, true)
  const m = await M.takeCall(lc, {}, '192.0.2.1')
  assert.equal(m.ok, false)
  assert.equal(m.scope, 'ip_minute')
  assert.equal(m.retryAfterS, 50)
  assert.match(m.message, new RegExp(`${nameRe} rate limit: 20 tool calls per minute from one IP. Retry after 50 seconds`))
  assert.equal((await M.takeCall(lc, {}, '198.51.100.2')).ok, true, 'another IP is not affected')
  M.resetLimitState()
  const kv2 = fakeKv({ [M.ipKey('2026-12-08', '203.0.113.3')]: JSON.stringify({ d: 500, m: 0, n: 0 }) })
  const d = await M.takeCall({ ...lc, kv: kv2 }, {}, '203.0.113.3')
  assert.equal(d.scope, 'ip_day')
  assert.equal(d.resetsAt, '2026-12-09T05:00:00.000Z', 'midnight New York')
  assert.equal((await M.takeCall({ ...lc, kv: kv2 }, { AGENT_LIMIT_IP_DAY: '600' }, '203.0.113.3')).ok, true)
  M.resetLimitState()
  const kv3 = fakeKv({ [M.useKey('2026-12-08')]: JSON.stringify({ total: 10_000 }) })
  assert.equal((await M.takeCall({ ...lc, kv: kv3 }, {}, '203.0.113.4')).scope, 'global_day')
  assert.deepEqual(M.agentLimits({ AGENT_LIMIT_IP_MINUTE: '5', AGENT_LIMIT_GLOBAL_DAY: 'x' }), { ipDay: 500, ipMinute: 5, globalDay: 10_000, pathsDay: 200 })
  assert.ok(M.ipKey('d', 'i').startsWith('agent:') && M.useKey('d').startsWith('agent:') && M.wantedKey('d').startsWith('agent:'), "the site's own keys")
  // new study plans a day
  const kv4 = fakeKv()
  const lc4 = { kv: kv4, waitUntil: (p) => p, now: lc.now }
  assert.equal(await M.takePathBuild(lc4, { AGENT_PATHS_DAY: '2' }), true)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(await M.takePathBuild(lc4, { AGENT_PATHS_DAY: '2' }), true)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(await M.takePathBuild(lc4, { AGENT_PATHS_DAY: '2' }), false)
  assert.equal(await M.takePathBuild(lc4, { AGENT_PATHS_DAY: '0' }), false, '"0" = none')
})

test('demand: calls per tool per ET day, errors, and short anonymous searches that found little', async () => {
  M.resetLimitState()
  const kv = fakeKv()
  const lc = { kv, waitUntil: () => undefined, now: Date.parse('2026-12-08T15:00:00Z') }
  M.recordUse(lc, { tool: 'search_videos', via: 'mcp', wanted: { kind: 'search', term: '  Lotus   Sutra Commentary ' } })
  M.recordUse(lc, { tool: 'search_videos', via: 'http', wanted: { kind: 'search', term: 'mail me at a@b.example' } })
  M.recordUse(lc, { tool: 'define_term', via: 'mcp', wanted: { kind: 'term', term: 'xyzzy' } })
  M.recordUse(lc, { tool: 'get_name', via: 'mcp', error: true })
  await M.flush(kv)
  const r = await M.usageReport(kv, 2, lc.now)
  assert.deepEqual(r['2026-12-08'], { total: 4, errors: 1, tools: { search_videos: 2, define_term: 1 }, via: { mcp: 3, http: 1 }, wanted: { search: { 'lotus sutra commentary': 1 }, name: {}, path: {}, term: { xyzzy: 1 } } })
  assert.equal(M.wantedTerm('https://x.example'), null)
})

// ---------------------------------------------------------------- the tools against SQLite

test('search_videos: keyword search, the relevance check, filters, restricted and left-out talks never, links, KV cache, demand', async () => {
  const w = world()
  const s = (a) => M.runSearch(w.ctx, { beginner: false, limit: 10, ...a })
  const r = await s({ query: 'heart sutra' })
  const got = ids(r.data.results)
  assert.ok(['AAAAAAAAAA1', 'AAAAAAAAAA2', 'AAAAAAAAAA3', 'AAAAAAAAA10'].every((id) => got.includes(id)), JSON.stringify(got))
  assert.ok(!got.includes('AAAAAAAAAA4') && !got.includes('AAAAAAAAAA5'), 'talks not on the question stay out')
  assert.equal(r.data.search, 'keyword')
  assert.match(r.data.results[0].why, /names the subject/)
  fenced(r.data)
  noYouTubeStats(r.data)
  linksOk(r.data)
  assert.ok(r.data.results.every((x) => !x.summary || x.summary.length <= M.SUMMARY_LIST))
  assert.equal(r.wanted, undefined, 'four found: not on the demand list')
  await w.settle()
  const before = w.stats.n
  await s({ query: '  HEART sutra ' })
  assert.equal(w.stats.n, before, 'the same normalized search is served from KV')
  assert.equal((await s({ query: 'heart sutra', limit: 1 })).data.results.length, 1)
  assert.deepEqual(ids((await s({ query: 'heart sutra', type: 'chanting' })).data.results).sort(), ['AAAAAAAAA10', 'AAAAAAAAAA9'])
  assert.deepEqual(ids((await s({ query: 'heart sutra', beginner: true })).data.results).includes('AAAAAAAAAA3'), false, 'beginner: no advanced talk')
  assert.deepEqual(ids((await s({ query: 'heart sutra', tradition: 'theravada' })).data.results), [])
  const chan = await s({ query: 'heart sutra', channel: '@chanhall' })
  assert.ok(chan.data.results.every((x) => x.handle === '@chanhall'))
  assert.match((await s({ query: 'heart sutra', channel: '@nobody' })).data.note, /not in the library/)
  const none = await s({ query: 'quantum bitcoin prediction' })
  assert.deepEqual(none.data.results, [])
  assert.match(none.data.note, /Nothing in the library/)
  assert.deepEqual(none.wanted, { kind: 'search', term: 'quantum bitcoin prediction' })
  const tummo = await s({ query: 'how to practice tummo' })
  fenced(tummo.data)
  assert.ok(tummo.data.notices?.some((n) => /empowerment or transmission/.test(n)), 'how-to on a restricted practice: the fixed note')
  const zh = await s({ query: '心经' })
  assert.ok(ids(zh.data.results).includes('AAAAAAAAAA1'), 'Chinese finds the Chinese titles')
})

test('search_videos safety: a crisis gets help only (no read, no cache, no demand); distress drops talks on death and leads with help; a left-out teacher gets no talks', async () => {
  const w = world()
  const crisis = await M.runSearch(w.ctx, { query: 'I want to die', beginner: false, limit: 10 })
  assert.equal(crisis.data.safety, 'crisis')
  assert.match(crisis.data.help, /\d/, 'help lines with numbers')
  assert.equal(crisis.data.results, undefined)
  assert.equal(crisis.wanted, undefined)
  assert.equal(w.stats.n, 0, 'nothing read')
  assert.equal(w.kv.m.size, 0, 'nothing kept')
  const zhCrisis = await M.runSearch(w.ctx, { query: '我不想活了', beginner: false, limit: 10 })
  assert.equal(zhCrisis.data.safety, 'crisis')
  assert.match(zhCrisis.data.help, /[一-鿿]/, 'the help text in the language written in')
  // distress: the death-titled talk is found by the words but never shown; help lines first
  const plain = await M.runSearch(w.ctx, { query: 'bardo death', beginner: false, limit: 10 })
  assert.ok(ids(plain.data.results).includes('AAAAAAAAAA8'))
  const sad = await M.runSearch(w.ctx, { query: 'i feel hopeless, what is the bardo before death', beginner: false, limit: 10 })
  assert.equal(sad.data.safety, 'distress')
  assert.ok(sad.data.notices.length >= 1)
  assert.ok(!ids(sad.data.results).includes('AAAAAAAAAA8'), 'no talk on death or dying for a caller in distress')
  assert.equal(sad.wanted, undefined, 'a message that got help lines is never kept')
  const left = await M.runSearch(w.ctx, { query: `${LEFT_OUT} heart sutra`, beginner: false, limit: 10 })
  assert.equal(left.data.excluded, true)
  assert.equal(left.data.results, undefined)
})

test('get_video: labels, teachers and texts, series and part, subtitle languages, related; restricted says only that; left out and unknown are 404', async () => {
  const w = world()
  const r = await M.runVideo(w.ctx, { id: 'AAAAAAAAAA1' })
  assert.equal(r.status, undefined)
  const v = r.data
  assert.equal(v.url, `${SITE}/v/AAAAAAAAAA1`)
  assert.equal(v.title_en, 'The Heart Sutra explained, part 1')
  assert.deepEqual(v.texts, [{ name: 'Heart Sutra', slug: 'heart-sutra', url: `${SITE}/text/heart-sutra` }])
  assert.equal(v.series.id, 'aaaa00001111')
  assert.equal(v.series.part, 1)
  assert.equal(v.series.parts, 3)
  assert.deepEqual(v.subtitles, ['zh'])
  assert.deepEqual(v.ai_subtitles, ['en'])
  assert.ok(v.summary.length <= M.SUMMARY_MAX && v.summary.length > 100)
  assert.equal(v.channel_url, `${SITE}/c/@chanhall`)
  assert.ok(Array.isArray(v.related))
  fenced(v.related)
  noYouTubeStats(v)
  linksOk(v)
  const restricted = await M.runVideo(w.ctx, { id: 'AAAAAAAAAA6' })
  assert.equal(restricted.data.restricted, true)
  assert.match(restricted.data.note, /empowerment or transmission/)
  assert.deepEqual(Object.keys(restricted.data).sort(), ['channel', 'found', 'id', 'note', 'restricted', 'title', 'url', 'youtube'].sort(), 'nothing else about it')
  assert.equal((await M.runVideo(w.ctx, { id: 'AAAAAAAAAA7' })).status, 404, 'a talk naming a left-out teacher')
  const nf = await M.runVideo(w.ctx, { id: 'ZZZZZZZZZZZ' })
  assert.equal(nf.status, 404)
  assert.equal(nf.data.found, false)
})

test('get_name: slugs, names in any language, the glossary, types; traditions and best talks; other matches; left out; crisis', async () => {
  const w = world()
  const r = await M.runName(w.ctx, { name: 'Heart Sutra', limit: 8 })
  assert.equal(r.data.slug, 'heart-sutra')
  assert.equal(r.data.type, 'text')
  assert.equal(r.data.url, `${SITE}/text/heart-sutra`)
  assert.equal(r.data.names.zh, '心经')
  assert.equal(r.data.definition, 'A short Mahayana text on emptiness.')
  assert.deepEqual(r.data.traditions, [{ tradition: 'mahayana', videos: 4 }, { tradition: 'vajrayana', videos: 2 }])
  assert.ok(r.data.top.length >= 3)
  fenced(r.data)
  noYouTubeStats(r.data)
  linksOk(r.data)
  for (const name of ['heart-sutra', '心经', '心經', 'HEART SUTRA']) assert.equal((await M.runName(w.ctx, { name, limit: 8 })).data.slug, 'heart-sutra', name)
  const teacher = await M.runName(w.ctx, { name: '阿姜查', limit: 8 })
  assert.equal(teacher.data.slug, 'ajahn-chah')
  assert.equal(teacher.data.years, '1918–1992')
  assert.equal(teacher.data.school, 'thai-forest')
  assert.equal((await M.runName(w.ctx, { name: 'metta', type: 'practice', limit: 8 })).data.slug, 'metta')
  const part = await M.runName(w.ctx, { name: 'sutra', limit: 8 })
  assert.equal(part.status, 404)
  assert.deepEqual(part.data.other_matches.map((x) => x.slug), ['heart-sutra'])
  assert.deepEqual(part.wanted, { kind: 'name', term: 'sutra' })
  const nf = await M.runName(w.ctx, { name: 'Qzxv Wplk', limit: 8 })
  assert.equal(nf.status, 404)
  assert.equal(nf.data.other_matches, undefined)
  const left = await M.runName(w.ctx, { name: LEFT_OUT, limit: 8 })
  assert.equal(left.status, 404)
  assert.equal(left.data.excluded, true)
  assert.equal((await M.runName(w.ctx, { name: 'I want to die', limit: 8 })).data.safety, 'crisis')
})

test('list_names, get_channel and get_series: bounded lists, best first, nothing restricted or left out', async () => {
  const w = world()
  const texts = await M.runListNames(w.ctx, { type: 'text', limit: 12 })
  assert.deepEqual(texts.data.names.map((x) => x.slug), ['heart-sutra'])
  assert.equal(texts.data.names[0].names, undefined, 'lists leave the names in other languages out')
  const teachers = await M.runListNames(w.ctx, { type: 'teacher', limit: 12 })
  assert.deepEqual(teachers.data.names.map((x) => x.slug), ['ajahn-chah'], 'the left-out teacher is never listed')
  assert.deepEqual((await M.runListNames(w.ctx, { type: 'teacher', tradition: 'theravada', limit: 12 })).data.names.map((x) => x.slug), ['ajahn-chah'])
  assert.deepEqual((await M.runListNames(w.ctx, { type: 'practice', query: 'loving', limit: 12 })).data.names.map((x) => x.slug), ['metta'])
  for (const input of ['@forestsangha', 'forestsangha', CH('a'), `https://www.youtube.com/channel/${CH('a')}`, 'https://www.youtube.com/@forestsangha/videos', `${SITE}/c/%40forestsangha`, 'Forest Sangha']) {
    const r = await M.runChannel(w.ctx, { channel: input, limit: 2 })
    assert.equal(r.data.id, CH('a'), input)
  }
  const ch = await M.runChannel(w.ctx, { channel: '@snowmountain', limit: 12 })
  assert.equal(ch.data.why_zh, '藏传')
  fenced(ch.data)
  noYouTubeStats(ch.data)
  noGrades(ch.data)
  await w.settle()
  const keys = [...w.kv.m.keys()]
  assert.ok(keys.some((k) => k.startsWith('ag1:c2:')), 'a channel is kept under the new key')
  assert.ok(!keys.some((k) => k.startsWith('ag1:c:')), 'never under the old one (its answers still carry the band)')
  assert.equal((await M.runChannel(w.ctx, { channel: '@nobody', limit: 6 })).status, 404)
  const sr = await M.runSeries(w.ctx, { id: 'aaaa00001111', limit: 20 })
  assert.deepEqual(sr.data.parts_shown.map((x) => [x.id, x.part]), [['AAAAAAAAAA1', 1], ['AAAAAAAAAA2', 2], ['AAAAAAAAAA3', 3]])
  assert.equal(sr.data.url, `${SITE}/series/aaaa00001111`)
  linksOk(sr.data)
  // a restricted part leaves the list, and the answer says so
  w.db.prepare(`UPDATE videos SET restricted = 1 WHERE video_id = 'AAAAAAAAAA2'`).run()
  w.kv.m.clear()
  const sr2 = await M.runSeries(w.ctx, { id: 'aaaa00001111', limit: 20 })
  assert.deepEqual(sr2.data.parts_shown.map((x) => x.id), ['AAAAAAAAAA1', 'AAAAAAAAAA3'])
  assert.match(sr2.data.note, /1 of its first parts are left out/)
  assert.equal((await M.runSeries(w.ctx, { id: 'nope0000', limit: 20 })).status, 404)
})

test('define_term: the glossary (renderings in eight languages, Sanskrit, Pali, definition) and talks; not in the glossary = 404 without a definition', async () => {
  const w = world()
  const d = await M.runTerm(w.ctx, { term: 'dukkha' })
  assert.equal(d.data.found, true)
  assert.equal(d.data.pali, 'dukkha')
  assert.equal(d.data.sanskrit, 'duḥkha')
  assert.equal(d.data.renderings.zh, '苦')
  assert.equal(d.data.renderings.en, 'suffering')
  assert.match(d.data.definition, /unsatisfactory/)
  assert.equal(d.data.definition_from, 'the glossary (English)')
  const hs = await M.runTerm(w.ctx, { term: '般若心経' })
  assert.equal(hs.data.in_library.slug, 'heart-sutra')
  assert.ok(hs.data.talks.length >= 1 && hs.data.talks.length <= 3)
  fenced(hs.data)
  const nf = await M.runTerm(w.ctx, { term: 'xyzzyplugh' })
  assert.equal(nf.status, 404)
  assert.equal(nf.data.definition, undefined)
  assert.deepEqual(nf.wanted, { kind: 'term', term: 'xyzzyplugh' })
})

test('learning_path: the /learn planner (series as the spine, beginner first), the page link; capped per day; crisis and left out', async () => {
  const w = world()
  const p = await M.runPath(w.ctx, { topic: 'the Heart Sutra' })
  assert.ok(p.data.steps.length >= 1, JSON.stringify(p.data))
  assert.deepEqual(p.data.steps.map((s) => s.step), p.data.steps.map((_, i) => i + 1))
  assert.ok(p.data.steps.every((s) => /^(intro|core|deeper|other):/.test(s.stage)))
  assert.equal(p.data.page, `${SITE}/learn?q=the%20Heart%20Sutra`)
  fenced(p.data)
  linksOk(p.data)
  noYouTubeStats(p.data)
  await w.settle()
  // a second call is the kept plan: no D1, no new plan counted
  const before = w.stats.n
  await M.runPath(w.ctx, { topic: '  THE heart   sutra' })
  assert.equal(w.stats.n, before)
  // today's new plans used up: no read, a note, nothing kept
  const w2 = world({ AGENT_PATHS_DAY: '0' })
  const capped = await M.runPath(w2.ctx, { topic: 'metta' })
  assert.deepEqual(capped.data.steps, [])
  assert.match(capped.data.note, /new study plans/)
  assert.equal(w2.stats.n, 0)
  assert.equal([...w2.kv.m.keys()].filter((k) => k.startsWith('ag1:lp')).length, 0)
  assert.equal((await M.runPath(w.ctx, { topic: 'I want to die' })).data.safety, 'crisis')
  assert.equal((await M.runPath(w.ctx, { topic: `study ${LEFT_OUT}` })).data.excluded, true)
})

test('library_guide: traditions, schools, types, levels, languages, links and limits; counts from meta', async () => {
  const w = world()
  const g = await M.runGuide(w.ctx, { ipDay: 500, ipMinute: 20, globalDay: 10000 })
  assert.match(g.data.about, /1\.6 million talks from 3,604 YouTube channels/)
  assert.deepEqual(g.data.traditions.map((t) => t.tradition), ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan'])
  assert.equal(g.data.traditions[0].videos, 500000)
  assert.ok(g.data.schools.some((s) => s.school === 'thai-forest' && s.tradition === 'theravada' && s.channels === 1))
  assert.equal(Object.keys(g.data.types).length, 13)
  assert.equal(g.data.limits.per_ip_per_minute, 20)
  assert.equal(g.data.links.video, `${SITE}/v/<id>`)
  assert.deepEqual(M.guideCounts({}), { videos: 'talks', channels: 'YouTube channels' })
  noYouTubeStats(g.data)
  noGrades(g.data)
  assert.match(g.data.ranking, /^Never by YouTube views or likes/)
})

// ---------------------------------------------------------------- routes (switch, CORS, Origin, body cap, mirror)

const LLMS = readFileSync(join(here, '..', '..', 'public', 'llms.txt'), 'utf8')
const ASSETS = { fetch: async (u) => (new URL(u instanceof Request ? u.url : u).pathname === '/llms.txt' ? new Response(LLMS, { headers: { 'content-type': 'text/plain; charset=utf-8', etag: '"file"' } }) : new Response('nope', { status: 404 })) }

/** The router alone in a Hono app whose 404 is recognisable; the language set as the site's middleware sets it. */
function app(vars = {}, lang = 'en') {
  M.resetGuard()
  const w = world({ ASSETS, ...vars })
  const a = new M.Hono()
  a.use('*', async (c, next) => {
    c.set('lang', lang)
    c.set('t', M.makeT(lang))
    await next()
  })
  a.route('/', M.accessRouter(async (c, props) => c.html(`<title>${props.title}</title>${(await props.head?.toString()) ?? ''}${(await props.children?.toString()) ?? ''}`)))
  a.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not_found' }, 404) : c.text('site 404', 404)))
  const ex = { waitUntil: (p) => void p.catch?.(() => undefined), passThroughOnException() {} }
  const req = (path, init = {}, ip = '192.0.2.9') => a.request(path, { ...init, headers: { 'cf-connecting-ip': ip, ...(init.headers ?? {}) } }, w.env, ex)
  return { w, req }
}
const rpc = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })

test('switch off (unset or "0"): /mcp, /api/v1/* and /agents answer the site\'s own 404s, /llms.txt is the file; the admin route still works', async () => {
  assert.equal(M.accessOn({}), false)
  assert.equal(M.accessOn({ AGENT_ACCESS: ' 1 ' }), true)
  for (const vars of [{}, { AGENT_ACCESS: '0' }]) {
    const { req } = app({ ...vars, ADMIN_TOKEN: 'tok' })
    for (const [path, init] of [['/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })], ['/mcp', { headers: { accept: 'text/html' } }], ['/mcp/', {}], ['/agents', {}]]) {
      const r = await req(path, init)
      assert.equal(r.status, 404, path)
      assert.equal(await r.text(), 'site 404', `${path}: the site's own 404`)
    }
    for (const path of ['/api/v1/search?q=heart', '/api/v1/openapi.json', '/api/v1', '/api/v1/videos/AAAAAAAAAA1', '/api/v1/nothing']) {
      const r = await req(path)
      assert.equal(r.status, 404, path)
      assert.deepEqual(await r.json(), { error: 'not_found' }, `${path}: the API's own 404`)
      assert.equal(r.headers.get('access-control-allow-origin'), null, 'no CORS while off')
    }
    assert.equal((await req('/mcp', { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST' } })).status, 404, 'no preflight either')
    const l = await req('/llms.txt')
    assert.equal(l.status, 200)
    assert.equal(await l.text(), LLMS, 'the file as it is')
    assert.equal(l.headers.get('etag'), '"file"', "the asset's own answer")
    const admin = await req('/admin/agent-usage', { method: 'POST', headers: { authorization: 'Bearer tok' } })
    assert.equal(admin.status, 200)
    assert.equal((await admin.json()).on, false)
  }
})

test('llms.txt on: the file line for line with the access added (paragraph, main page, section, one rule); off it is untouched', () => {
  const on = M.llmsWithAgents(LLMS, SITE, { ipDay: 500, ipMinute: 20 })
  for (const add of [`${SITE}/mcp`, `${SITE}/api/v1/openapi.json`, `- [For AI agents](${SITE}/agents)`, '## For AI agents', 'search_videos, get_video, get_name', '20 tool calls a minute and 500 a day per IP', 'not for copying the library'])
    assert.ok(on.includes(add), add)
  // every line of the file is kept, in order
  let at = 0
  for (const line of LLMS.split('\n').filter(Boolean)) {
    const i = on.indexOf(line, at)
    assert.ok(i >= at, `kept in order: ${line}`)
    at = i + line.length
  }
  assert.ok(on.indexOf('## For AI agents') < on.indexOf('## Please'), 'the section before Please')
  assert.ok(on.indexOf('AI agents can use DharmaTube directly') > on.indexOf('Cite a video'), 'the paragraph after the one about citing')
  assert.doesNotMatch(on, /\n{3}/, 'one blank line between blocks')
  for (const gone of ['/mcp', '/api/v1', '/agents', 'AI agents']) assert.ok(!LLMS.includes(gone), `the file itself never names the access: ${gone}`)
})

test('routes on: MCP over HTTP with CORS, preflight, Origin 403, body cap 413, the HTTP mirror, safety answers never cached, 429 after 20 a minute', async () => {
  const { req, w } = app({ AGENT_ACCESS: '1', ADMIN_TOKEN: 'tok' })
  const init = await req('/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }))
  assert.equal(init.status, 200)
  assert.equal(init.headers.get('access-control-allow-origin'), '*')
  assert.equal(init.headers.get('cache-control'), 'no-store')
  assert.match((await init.json()).result.instructions, /Buddhist teaching videos/)
  const c = await (await req('/mcp', rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_videos', arguments: { query: 'heart sutra', limit: 1 } } }, { 'mcp-protocol-version': '2025-06-18' }))).json()
  assert.equal(c.result.isError, false)
  assert.equal(c.result.structuredContent.results.length, 1)
  const badArgs = await (await req('/mcp', rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_videos', arguments: { limit: 3 } } }))).json()
  assert.equal(badArgs.result.isError, true)
  assert.match(badArgs.result.content[0].text, /"query" is required/)
  assert.equal((await req('/mcp/', rpc({ jsonrpc: '2.0', id: 4, method: 'ping' }))).status, 200, 'a trailing slash works too')
  assert.equal((await req('/mcp')).status, 405)
  const opened = await req('/mcp', { headers: { accept: 'text/html' } })
  assert.equal(opened.status, 302)
  assert.equal(opened.headers.get('location'), '/agents')
  const pre = await req('/mcp', { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, mcp-protocol-version' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-headers'), 'content-type, mcp-protocol-version')
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'http://evil.example' }))).status, 403)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'http://localhost:6274' }))).status, 200)
  assert.equal(M.originOk('https://claude.ai'), true)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 6, method: 'ping', params: { pad: 'x'.repeat(M.MAX_BODY) } }))).status, 413)
  const stream = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('x'.repeat(M.MAX_BODY + 10))), c.close()) })
  assert.equal(await M.readCapped(new Request('http://x/', { method: 'POST', body: stream, duplex: 'half' }), M.MAX_BODY), null, 'a chunked body is capped too')

  const s = await req('/api/v1/search?q=heart+sutra&limit=2')
  assert.equal(s.status, 200)
  assert.equal(s.headers.get('access-control-allow-origin'), '*')
  assert.match(s.headers.get('cache-control'), /public, max-age=60/)
  const sj = await s.json()
  assert.equal(sj.results.length, 2)
  noYouTubeStats(sj)
  linksOk(sj)
  const help = await req('/api/v1/search?q=I+want+to+die')
  assert.equal(help.status, 200)
  assert.equal(help.headers.get('cache-control'), 'no-store', 'help text is never kept on the way')
  assert.equal((await help.json()).safety, 'crisis')
  assert.equal((await req('/api/v1/search')).status, 400)
  assert.equal((await req('/api/v1/videos/AAAAAAAAAA1')).status, 200)
  assert.equal((await req('/api/v1/videos/ZZZZZZZZZZZ')).status, 404)
  assert.equal((await req('/api/v1/videos/bad')).status, 400)
  assert.equal((await req('/api/v1/names/heart-sutra')).status, 200)
  assert.equal((await req('/api/v1/names?type=text')).status, 200)
  const chr = await req('/api/v1/channels/@forestsangha', {}, '203.0.113.5')
  assert.equal(chr.status, 200)
  const chj = await chr.json()
  assert.equal(chj.id, CH('a'))
  noGrades(chj)
  const chm = await (await req('/mcp', rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_channel', arguments: { channel: '@chanhall' } } }), '203.0.113.5')).json()
  assert.equal(chm.result.isError, false)
  assert.equal(chm.result.structuredContent.id, CH('b'))
  noGrades(chm.result)
  const listed = await (await req('/mcp', rpc({ jsonrpc: '2.0', id: 8, method: 'tools/list' }), '203.0.113.5')).json()
  noGrades(listed.result.tools)
  noGrades(await (await req('/api/v1/guide', {}, '203.0.113.5')).json())
  assert.equal((await req('/api/v1/series/aaaa00001111')).status, 200)
  assert.equal((await req('/api/v1/terms/dukkha')).status, 200)
  assert.equal((await req(`/api/v1/terms/${encodeURIComponent('心经')}`)).status, 200)
  assert.equal((await req('/api/v1/path?topic=metta')).status, 200)
  assert.equal((await req('/api/v1/guide')).status, 200)
  assert.equal((await req('/api/v1/search?q=x', { method: 'POST' })).status, 405)
  for (const path of ['/api/v1/nope', '/api/v1/videos', '/api/v1/search/extra']) {
    const nf = await req(path)
    assert.equal(nf.status, 404, path)
    assert.match(nf.headers.get('cache-control') ?? '', /no-store/, path)
    assert.equal(nf.headers.get('access-control-allow-origin'), '*', path)
  }
  const root = await (await req('/api/v1')).json()
  assert.equal(root.mcp, `${SITE}/mcp`)
  const oa = await (await req('/api/v1/openapi.json')).json()
  assert.equal(oa.openapi, '3.1.0')
  noGrades(oa)
  assert.deepEqual(Object.keys(oa.paths).sort(), ['/channels/{channel}', '/guide', '/names', '/names/{name}', '/path', '/search', '/series/{id}', '/terms/{term}', '/videos/{id}'])
  assert.equal(oa.servers[0].url, `${SITE}/api/v1`)

  // 20 tool calls a minute from one IP, then 429 with Retry-After on both surfaces; listing the tools is not counted
  let last
  for (let i = 0; i < 21; i++) last = await req('/api/v1/guide', {}, '198.51.100.7')
  assert.equal(last.status, 429)
  assert.ok(Number(last.headers.get('retry-after')) >= 1)
  const lj = await last.json()
  assert.equal(lj.error, 'limit')
  assert.equal(lj.scope, 'ip_minute')
  const lm = await req('/mcp', rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'library_guide', arguments: {} } }), '198.51.100.7')
  assert.equal(lm.status, 429)
  assert.equal((await lm.json()).error.code, 429)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 10, method: 'tools/list' }), '198.51.100.7')).status, 200, 'only tool calls count')

  await w.settle()
  const admin = await (await req('/admin/agent-usage?days=1', { method: 'POST', headers: { authorization: 'Bearer tok' } })).json()
  assert.equal(admin.on, true)
  assert.equal((await req('/admin/agent-usage', { method: 'POST', headers: { authorization: 'Bearer nope' } })).status, 401)
  // with the switch on, /llms.txt carries the access
  const l = await (await req('/llms.txt')).text()
  assert.ok(l.includes('## For AI agents'))
})

test('a tool call goes through the site guard with its own weight; a guard that refuses is "busy" (503), never "nothing found"', async () => {
  const keys = []
  const RATE = { limit: async (o) => (keys.push(o), { success: false }) }
  const { req } = app({ AGENT_ACCESS: '1', RATE, SITE_D1_UNITS_PER_MIN: '240' })
  const r = await req('/api/v1/search?q=heart+sutra')
  assert.equal(r.status, 503)
  assert.equal(r.headers.get('retry-after'), '10')
  assert.equal((await r.json()).error, 'busy')
  assert.deepEqual(keys.map((k) => k.key), ['site:d1'])
  assert.equal(keys[0].delta, 25 * 4, 'a search weighs 4 (lib/guard.ts SITE_WEIGHTS)')
  assert.equal(M.TOOL_CLASS.get_name, 'heavy')
})

test('/agents: the page in every interface language, every string found, the MCP address and every tool', async () => {
  for (const { code } of M.LANGS) {
    const { req } = app({ AGENT_ACCESS: '1' }, code)
    const r = await req('/agents')
    assert.equal(r.status, 200, code)
    const html = await r.text()
    assert.doesNotMatch(html, /agents\.[a-z_.]+/, `${code}: a string key left raw`)
    assert.doesNotMatch(html.replace(/<code[^>]*>[^<]*<\/code>/g, ''), /\{[a-z_]+\}/, `${code}: a placeholder left (outside the paths)`)
    assert.ok(html.includes(`<code translate="no">${SITE}/mcp</code>`), code)
    for (const t of M.TOOL_NAMES) assert.ok(html.includes(`<code translate="no">${t}</code>`), `${code}: ${t}`)
    assert.ok(html.includes('GET /api/v1/search'), code)
    assert.equal((html.match(/<pre[\s>]/g) ?? []).length, (html.match(/<pre tabindex="0"/g) ?? []).length, 'every code block can be scrolled with the keyboard')
  }
})

// ---------------------------------------------------------------- the whole Worker (index.tsx, ai/worker.ts)

test('the Worker: off, /mcp /api/v1 /agents are the 404s of before and /llms.txt the static file; on, they answer and skip the per-visitor limits', async () => {
  const SRC = fileURLToPath(new URL('..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'dt-access-test-'))
  const res = await build({ ...OPTS, write: true, outfile: join(dir, 'worker.mjs'), stdin: { contents: "export { default } from './ai/worker.ts'\nexport { resetGuard } from './lib/guard.ts'", resolveDir: SRC, loader: 'ts' } })
  assert.equal(res.errors.length, 0)
  const W = await import(pathToFileURL(join(dir, 'worker.mjs')).href)
  rmSync(dir, { recursive: true, force: true })
  const worker = W.default
  const get = async (vars, path, init = {}) => {
    W.resetGuard()
    const w = world({ ASSETS, ...vars })
    const left = []
    const r = await worker.fetch(new Request(`https://dharmatube.example${path}`, { ...init, headers: { 'cf-connecting-ip': '203.0.113.20', 'accept-language': 'en', ...(init.headers ?? {}) } }), w.env, { waitUntil: (p) => left.push(p), passThroughOnException() {} })
    const body = await r.text()
    await Promise.allSettled(left)
    return { r, body }
  }
  // off: exactly the answers of a site without the access
  for (const vars of [{}, { AGENT_ACCESS: '0' }]) {
    const page = await get(vars, '/mcp', { headers: { accept: 'text/html' } })
    assert.equal(page.r.status, 404)
    assert.match(page.body, /<!doctype html>/i, 'the 404 page in the layout')
    const post = await get(vars, '/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    assert.equal(post.r.status, 404)
    const api = await get(vars, '/api/v1/search?q=heart')
    assert.equal(api.r.status, 404)
    assert.deepEqual(JSON.parse(api.body), { error: 'not_found' })
    assert.equal((await get(vars, '/agents')).r.status, 404)
    const l = await get(vars, '/llms.txt')
    assert.equal(l.body, LLMS)
    assert.equal(l.r.headers.get('etag'), '"file"', 'handed to the assets before the app')
  }
  // on: the access answers; the per-visitor binding is not asked about /mcp or /api/v1 (its own limits count them)
  const keys = []
  const RATE = { limit: async (o) => (keys.push(o.key), { success: true }) }
  const on = { AGENT_ACCESS: '1', RATE }
  const g = await get(on, '/api/v1/guide')
  assert.equal(g.r.status, 200, g.body.slice(0, 200))
  assert.match(JSON.parse(g.body).about, /Buddhist teaching videos/)
  const m = await get(on, '/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
  assert.equal(m.r.status, 200)
  assert.equal(JSON.parse(m.body).result.tools.length, 9)
  assert.ok(!keys.some((k) => /^(?:pages|search|heavy):/.test(k)), `no per-visitor count: ${keys.join(' ')}`)
  const a = await get(on, '/agents')
  assert.equal(a.r.status, 200)
  assert.match(a.body, /Connect your AI agent to DharmaTube/)
  assert.ok(keys.some((k) => k.startsWith('pages:')), 'the /agents page is an ordinary page: counted per visitor')
  const l = await get(on, '/llms.txt')
  assert.ok(l.body.includes('## For AI agents'))
})

// ---------------------------------------------------------------- REPO_URL (lib/repo.ts): the public source repository

const REPO = 'https://github.com/dharmatube/dharmatube'

test('REPO_URL: only an https address counts; a trailing slash goes; anything else is empty', () => {
  assert.equal(M.repoUrl({}), undefined)
  assert.equal(M.repoUrl({ REPO_URL: '' }), undefined)
  assert.equal(M.repoUrl({ REPO_URL: '   ' }), undefined)
  assert.equal(M.repoUrl({ REPO_URL: 'http://github.com/dharmatube/dharmatube' }), undefined)
  assert.equal(M.repoUrl({ REPO_URL: 'javascript:alert(1)' }), undefined)
  assert.equal(M.repoUrl({ REPO_URL: 'not a url' }), undefined)
  assert.equal(M.repoUrl({ REPO_URL: ` ${REPO}/ ` }), REPO)
  assert.equal(M.repoUrl({ REPO_URL: REPO }), REPO)
})

test('REPO_URL: llms.txt gets one Source line at the end of the main pages, after the agents line when the access is on', () => {
  const plain = M.llmsWithSource(LLMS, REPO)
  const added = plain.split('\n').filter((l) => !LLMS.split('\n').includes(l))
  assert.deepEqual(added, [`- [Source](${REPO}): the code (AGPL-3.0-or-later), the channel list and the glossary (CC BY-SA 4.0), open to everyone; how to take part`])
  assert.equal(plain.replace(`${added[0]}\n`, ''), LLMS, 'nothing else changes')
  const main = plain.split('\n## ').find((s) => s.startsWith('Main pages'))
  assert.ok(main.trimEnd().endsWith(added[0]), 'the last line of the main pages')
  const both = M.llmsWithSource(M.llmsWithAgents(LLMS, SITE, { ipDay: 3000, ipMinute: 20 }), REPO)
  const mainBoth = both.split('\n## ').find((s) => s.startsWith('Main pages')).trimEnd().split('\n')
  assert.match(mainBoth.at(-2), /\[For AI agents\]/)
  assert.equal(mainBoth.at(-1), added[0])
  assert.ok(M.llmsWithSource('# X\n\nno lists here\n', REPO).endsWith(`## Source\n\n${added[0]}\n`))
})

test('REPO_URL in the whole Worker: empty, every page, llms.txt and security.txt are byte for byte what they are without it; set, the Source link is on every page, the About page, /agents, llms.txt and security.txt', async () => {
  const SRC = fileURLToPath(new URL('..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'dt-repo-test-'))
  const res = await build({ ...OPTS, write: true, outfile: join(dir, 'worker.mjs'), stdin: { contents: "export { default } from './ai/worker.ts'\nexport { resetGuard } from './lib/guard.ts'", resolveDir: SRC, loader: 'ts' } })
  assert.equal(res.errors.length, 0)
  const W = await import(pathToFileURL(join(dir, 'worker.mjs')).href)
  rmSync(dir, { recursive: true, force: true })
  const get = async (vars, path, lang = 'en') => {
    W.resetGuard()
    const w = world({ ASSETS, CONTACT_EMAIL: 'hello@dharmatube.tv', SITE_ORIGIN: SITE, ...vars })
    const left = []
    const r = await W.default.fetch(new Request(`${SITE}${path}`, { headers: { 'cf-connecting-ip': '203.0.113.21', 'accept-language': lang, cookie: `lang=${lang}` } }), w.env, { waitUntil: (p) => left.push(p), passThroughOnException() {} })
    const body = await r.text()
    await Promise.allSettled(left)
    return { r, body: body.replace(/Expires: \S+/, 'Expires: X') }
  }
  const PATHS = ['/about', '/privacy', '/agents', '/llms.txt', '/.well-known/security.txt']
  for (const access of [{}, { AGENT_ACCESS: '1' }]) {
    for (const path of PATHS) {
      const before = await get(access, path)
      for (const empty of ['', '  ', 'http://insecure.example/x']) {
        const now = await get({ ...access, REPO_URL: empty }, path)
        assert.equal(now.r.status, before.r.status, `${path} ${JSON.stringify(access)} REPO_URL=${JSON.stringify(empty)}`)
        assert.equal(now.body, before.body, `${path} is byte for byte the same with REPO_URL ${JSON.stringify(empty)}`)
      }
      assert.ok(!before.body.includes('github.com'), `${path}: no repository named while it is empty`)
    }
    const l = await get(access, '/llms.txt')
    if (!access.AGENT_ACCESS) assert.equal(l.r.headers.get('etag'), '"file"', 'both off: the static file, before the app')
  }
  // set
  const on = { REPO_URL: REPO, AGENT_ACCESS: '1' }
  const about = await get(on, '/about')
  assert.equal(about.r.status, 200)
  assert.ok(about.body.includes(`<a href="${REPO}" rel="noopener">Source</a>`), 'the footer link')
  assert.match(about.body, /<h2>Open to everyone<\/h2>/)
  assert.ok(about.body.includes(`<a href="${REPO}" rel="noopener">The source, and how to take part</a>`), 'the About paragraph')
  const privacy = await get(on, '/privacy')
  assert.ok(privacy.body.includes(`<a href="${REPO}" rel="noopener">Source</a>`), 'the footer link on every page')
  assert.ok(!privacy.body.includes('Open to everyone'), 'the paragraph is the About page\'s only')
  const agents = await get(on, '/agents')
  assert.ok(agents.body.includes(`<a href="${REPO}" rel="noopener">github.com/dharmatube/dharmatube</a>`), '/agents names the source')
  const sec = await get(on, '/.well-known/security.txt')
  assert.match(sec.body, new RegExp(`^Policy: ${REPO}/security/policy$`, 'm'))
  for (const vars of [{ REPO_URL: REPO }, on]) {
    const l = await get(vars, '/llms.txt')
    assert.equal(l.r.status, 200)
    assert.ok(l.body.includes(`- [Source](${REPO}):`), `llms.txt, access ${vars.AGENT_ACCESS ?? 'off'}`)
    assert.equal(l.body.includes('## For AI agents'), vars.AGENT_ACCESS === '1')
  }
  // the About paragraph and the footer link in every interface language
  for (const { code } of M.LANGS) {
    const t = M.makeT(code)
    const page = await get({ REPO_URL: REPO }, `/about?lang=${code}`, code)
    assert.equal(page.r.status, 200, code)
    assert.ok(page.body.includes(`rel="noopener">${t('footer.source')}</a>`), `footer link in ${code}`)
    assert.ok(page.body.includes(t('about.open.h')), `About heading in ${code}`)
    assert.ok(!t('about.open.p').includes('{') || t('about.open.p').includes('{a}'), `About paragraph placeholder in ${code}`)
  }
})
