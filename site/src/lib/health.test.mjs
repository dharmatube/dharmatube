// The hourly health check (lib/health.ts) against fakes: D1, KV, Workers AI, Vectorize, and the app itself (bundled with
// esbuild as wrangler does, so the render probe goes through the real handler). No model, network or Cloudflare call.
// Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { fakeKv, SECRETS, stubFetch } from './ops-test-kit.mjs'
import { SITE_NAME } from './brand.ts'
const nameRe = SITE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // the site's name in a pattern (lib/brand.ts)

const SRC = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dt-health-test-'))
const out = join(dir, 'health.mjs')
await build({
  stdin: {
    contents: [
      `export { default as worker } from './ai/worker.ts'`,
      `export * from './lib/health.ts'`,
      `export { openAlerts, ALERT_PREFIX } from './lib/notify.ts'`,
      `export { noteBusy, flushBusy, busyMinutes, resetBusy } from './lib/busy.ts'`,
      `export { modelKey } from './ai/provider.ts'`,
      `export { resetGuard } from './lib/guard.ts'`,
    ].join('\n'),
    resolveDir: SRC,
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', outfile: out, logLevel: 'silent',
})
const h = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

const PRIMARY = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
const FALLBACK = '@cf/qwen/qwen3.8-27b'
const VID = 'abcdefghijk'
const FAST = { timeoutMs: 200, retryDelayMs: 1 }

/** A D1 whose statements answer `answer(sql, binds)` (null = the statement fails as an overloaded D1). */
function d1(answer = () => []) {
  const log = []
  const stmt = (sql, binds = []) => {
    const go = async () => {
      log.push(sql)
      const rows = await answer(sql, binds)
      if (rows == null) throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.')
      return rows
    }
    return {
      bind: (...b) => stmt(sql, b),
      all: async () => ({ results: await go(), success: true, meta: {} }),
      first: async () => (await go())[0] ?? null,
      raw: async () => (await go()).map((r) => Object.values(r)),
      run: async () => ({ results: await go(), success: true, meta: {} }),
    }
  }
  return { log, prepare: (sql) => stmt(sql), batch: async (stmts) => Promise.all(stmts.map((s) => s.all())) }
}

const video = {
  video_id: VID, title: 'On Patience', title_zh: null, title_en: 'On Patience', orig_lang: 'en', sub_langs: null, published_at: '2026-11-17T13:00:38Z', duration_sec: 1800,
  view_count: 10, school: 'chan', content: 'teaching', layer: 'core', tradition: 'mahayana', content_type: 'teaching', essence: 3, level: 1, restricted: 0,
  rank_score: 400, summary_zh: null, summary_en: 'A talk on patience in daily life.', series: null, series_part: null, series_id: null, live_status: 'none', scheduled_start: null,
  channel_id: 'UC' + 'a'.repeat(22), channel_name: 'A Monastery', channel_handle: '@a', channel_thumbnail: null, channel_category: 'chan',
  description: 'A Dharma talk on patience.', has_caption: 1, dharma_relevance: 3, evergreen: 1, quality: 3, made_for_kids: 0, channel_language: 'en', channel_band_rank: 0,
}
/** The library: one video, its channel, nothing else. */
const library = (sql) => {
  if (/max\(rowid\)/.test(sql)) return [{ n: 1601955 }]
  if (/WHERE v\.rowid >= \?1/.test(sql)) return [{ video_id: VID }]
  if (/ORDER BY published_at DESC LIMIT 1/.test(sql)) return [{ published_at: '2026-11-17T13:00:38Z' }]
  if (/v\.description, v\.has_caption/.test(sql)) return [video]
  return []
}

const unit = (seed) => Array.from({ length: 1024 }, (_, i) => Math.sin(i * 0.37 + seed))
/** Workers AI: chat models answer or fail as `chat[model]` says; the embedding model returns a fixed vector. */
function fakeAi(chat = {}, embedSeed = 1) {
  const calls = []
  return {
    calls,
    async run(model, input) {
      calls.push(model)
      if (input.documents || input.queries) return { data: (input.documents ?? input.queries).map(() => unit(embedSeed)), shape: [1, 1024] }
      const how = chat[model] ?? 'ok'
      if (how === 'retired') throw new Error('AiError: 5028: This model has been deprecated and is no longer available')
      if (how === 'error') throw new Error('AiError: 3040: Capacity temporarily exceeded')
      if (how === 'hang') return new Promise(() => {})
      return { response: 'ok', usage: { prompt_tokens: 20, completion_tokens: 1 } }
    },
  }
}
function fakeVec(count = 1601955) {
  return { count, async describe() { return { vectorCount: this.count, dimensions: 256 } }, async query() { return { matches: [{ id: VID, score: 0.6 }], count: 1 } } }
}

function env(over = {}) {
  const PAGE_DATA = fakeKv()
  PAGE_DATA.m.set('pd3:home', { v: JSON.stringify({ at: Date.now() - 4 * 60_000, v: { stats: {} } }), meta: null })
  return {
    DB: d1(library), RL: fakeKv(), PAGE_DATA, PAGE_DATA_KV: 'on', ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    AI: fakeAi(), VEC: fakeVec(), AI_PROVIDER: 'workers-ai', AI_CF_MODEL: PRIMARY, AI_CF_FALLBACK_MODEL: FALLBACK, AI_VECTOR: 'off', SEARCH_VECTOR_DAILY_MAX: '0',
    OPS_DIGEST: '0', // the digest has its own test
    ...over,
  }
}
const ctx = () => {
  const left = []
  return { left, waitUntil: (p) => left.push(p), passThroughOnException() {} }
}
const byKey = (checks) => Object.fromEntries(checks.map((c) => [c.key, c]))

test('all well: every probe passes, the page is rendered by the app itself (not the edge copy), nothing is pushed', async () => {
  const f = stubFetch()
  try {
    const e = env({ ...SECRETS, HEALTH_LIBRARY_MAX_DAYS: '100000' }) // whatever day the test runs
    h.resetGuard()
    const c = ctx()
    const rep = await h.hourlyHealth(e, { ...FAST, render: h.appRenderer(e, c), origin: 'https://dharmatube.example' })
    const k = byKey(rep.checks)
    for (const key of ['ai_chat', 'ai_breaker', 'embed', 'vectorize', 'db', 'db_busy', 'home', 'render']) assert.equal(k[key].ok, true, `${key}: ${k[key].detail}`)
    assert.equal(rep.ok, true)
    assert.equal(k.render.data.status, 200)
    assert.ok(k.render.data.bytes > 3000, `a full page (${k.render.data.bytes} bytes)`)
    assert.ok(e.DB.log.some((s) => /v\.description, v\.has_caption/.test(s)), 'the watch page read D1: it was rendered, not served from a copy')
    assert.equal(f.calls.length, 0, 'nothing pushed')
    assert.deepEqual(e.AI.calls.filter((m) => m !== '@cf/qwen/qwen3-embedding-0.6b'), [PRIMARY], 'one chat call, on the primary')
    assert.ok(e.RL.m.has(h.CANARY_KEY), 'the canary vector is kept as the baseline')
    assert.equal(JSON.parse(e.RL.m.get(h.VEC_COUNT_KEY).v).n, 1601955)
  } finally {
    f.restore()
  }
})

test('a retired primary alerts at once although the fallback keeps answering', async () => {
  const f = stubFetch()
  try {
    const e = env({ ...SECRETS, AI: fakeAi({ [PRIMARY]: 'retired' }) })
    const rep = await h.hourlyHealth(e, FAST)
    const chat = byKey(rep.checks).ai_chat
    assert.equal(chat.ok, false)
    assert.equal(chat.data.retired, true)
    assert.equal(chat.data.fallback_answering, FALLBACK)
    assert.equal(e.AI.calls.filter((m) => m === PRIMARY).length, 1, 'retired is final: not asked twice')
    assert.equal(rep.alerts.actions.ai_chat, 'sent')
    const bark = f.calls.find((c) => c.url.includes('api.day.app'))
    assert.match(bark.body.title, /AI 主模型已被 Cloudflare 下线/)
    assert.match(bark.body.body, new RegExp(`备用模型 ${FALLBACK.replace(/[.\\/]/g, '\\$&')} 在回答`))
    assert.ok(!byKey(rep.checks).ai_breaker.problems.length, 'one event, one alert: the breaker does not repeat the primary')
  } finally {
    f.restore()
  }
})

test('a fallback the circuit breaker marked retired alerts while the primary answers every request', async () => {
  const f = stubFetch()
  try {
    const e = env(SECRETS)
    e.RL.m.set(h.modelKey(FALLBACK), { v: JSON.stringify({ state: 'retired', fails: 1, until: Date.now() + 600_000, at: new Date(Date.now() - 5 * 86_400_000).toISOString(), reason: 'retired' }), meta: null })
    // an old "retired" record of the primary, which answers the probe now, is stale and stays quiet
    e.RL.m.set(h.modelKey(PRIMARY), { v: JSON.stringify({ state: 'retired', fails: 1, until: 0, at: new Date(Date.now() - 86_400_000).toISOString(), reason: 'retired' }), meta: null })
    const rep = await h.hourlyHealth(e, FAST)
    const k = byKey(rep.checks)
    assert.equal(k.ai_chat.ok, true)
    assert.equal(k.ai_breaker.ok, false)
    assert.deepEqual(k.ai_breaker.problems.map((p) => p.key), [`ai_breaker:${FALLBACK}`])
    assert.equal(rep.alerts.actions[`ai_breaker:${FALLBACK}`], 'sent')
    assert.match(f.calls[0].body.title ?? f.calls[0].body.text, /备用 AI 模型 已退役/)
    // the owner swaps the fallback: the alert clears with one message
    const n = f.calls.length
    const fixed = await h.hourlyHealth({ ...e, AI_CF_FALLBACK_MODEL: '@cf/openai/gpt-oss-120b' }, FAST)
    assert.equal(fixed.alerts.actions[`ai_breaker:${FALLBACK}`], 'recovered')
    assert.match(f.calls.slice(n).map((c) => c.body.title ?? c.body.text).join(' '), /已恢复/)
  } finally {
    f.restore()
  }
})

test('a probe that hangs times out; the other probes and the run finish', async () => {
  const f = stubFetch()
  try {
    const hang = new Promise(() => {})
    const e = env({ ...SECRETS, AI: fakeAi({ [PRIMARY]: 'hang', [FALLBACK]: 'hang' }), VEC: { describe: () => hang, query: () => hang } })
    const t0 = Date.now()
    const rep = await h.hourlyHealth(e, { timeoutMs: 100, retryDelayMs: 1 })
    assert.ok(Date.now() - t0 < 2000, `finished in ${Date.now() - t0} ms`)
    const k = byKey(rep.checks)
    assert.equal(k.ai_chat.ok, false)
    assert.match(k.ai_chat.detail, /超时/)
    assert.equal(k.vectorize.ok, false)
    assert.match(k.vectorize.detail, /超时/)
    assert.equal(k.db.ok, true, 'the database probe was not held up')
    assert.equal(k.home.ok, true)
    assert.ok(rep.alerts.actions.ai_chat && rep.alerts.actions.vectorize)
  } finally {
    f.restore()
  }
})

test('no secrets configured: the run completes, problems are logged, nothing throws or leaves the Worker', async () => {
  const f = stubFetch(() => {
    throw new Error('no request may leave without a channel')
  })
  const log = console.log
  const logged = []
  console.log = (...a) => logged.push(a.join(' '))
  try {
    const e = env({ DB: d1(() => null) }) // D1 refuses everything
    const rep = await h.hourlyHealth(e, { ...FAST, render: h.appRenderer(e, ctx()) })
    const k = byKey(rep.checks)
    assert.equal(k.db.ok, false)
    assert.equal(k.render.ok, null, 'no id to render: skipped, not failed twice')
    assert.equal(rep.alerts.actions.db, 'sent')
    assert.equal(f.calls.length, 0)
    assert.ok(logged.some((l) => /"channels":"none"/.test(l) && /数据库读不出来/.test(l)))
    // the Worker's fetch with no RL binding at all and no secrets still answers
    const res = await h.worker.fetch(new Request('https://dharmatube.example/v/abc'), { ...env(), RL: undefined }, ctx())
    assert.equal(res.status, 404)
  } finally {
    console.log = log
    f.restore()
  }
})

test('overload minutes: counted once a minute per isolate, the last hour alerts, a quiet hour clears', async () => {
  const f = stubFetch()
  try {
    h.resetBusy()
    const kv = fakeKv()
    const now = Date.now()
    const c = ctx()
    h.noteBusy('d1', now - 10 * 60_000)
    h.flushBusy(kv, c.waitUntil)
    h.flushBusy(kv, c.waitUntil) // same minute: no second write
    await Promise.all(c.left)
    assert.equal(kv.puts, 1)
    assert.equal(await h.busyMinutes(kv, 'd1', now - 3600_000, now), 1)
    for (let m = 1; m <= 6; m++) kv.m.set(`ops:busy:guard:${new Date(now - m * 60_000).toISOString().replace(/[-:T]/g, '').slice(0, 12)}`, { v: '1', meta: null })
    assert.equal(await h.busyMinutes(kv, 'guard', now - 3600_000, now), 6)
    const e = env({ ...SECRETS, RL: kv })
    const rep = await h.hourlyHealth(e, FAST)
    const busy = byKey(rep.checks).db_busy
    assert.equal(busy.ok, false)
    assert.deepEqual(busy.data, { d1_minutes: 1, guard_minutes: 6 })
    assert.equal(rep.alerts.actions.db_busy, 'sent')
    const later = await h.hourlyHealth(e, { ...FAST, now: now + 2 * 3600_000 })
    assert.equal(later.alerts.actions.db_busy, 'recovered')
  } finally {
    f.restore()
  }
})

test('home data gone stale, vectors dropped, embedding output changed: each is its own alert', async () => {
  const f = stubFetch()
  try {
    const e = env(SECRETS)
    await h.hourlyHealth(e, FAST) // baselines: canary vector, vector count
    e.PAGE_DATA.m.set('pd3:home', { v: JSON.stringify({ at: Date.now() - 45 * 60_000, v: {} }), meta: null })
    e.VEC.count = 1_500_000
    e.AI = fakeAi({}, 2) // the same text now gives another vector
    const rep = await h.hourlyHealth(e, FAST)
    const k = byKey(rep.checks)
    assert.match(k.home.problems[0].title, /首页数据 45 分钟没更新/)
    assert.match(k.vectorize.problems[0].title, /向量数减少了 101,955 条/)
    assert.match(k.embed.problems[0].title, /向量模型的输出变了/)
    // the owner accepts the lower count
    assert.equal(await h.rebaselineVectors(e), 1_500_000)
    const k2 = byKey((await h.hourlyHealth(e, FAST)).checks)
    assert.equal(k2.vectorize.ok, true)
  } finally {
    f.restore()
  }
})

test('daily: the library age check runs once a day at the digest hour; the default does not fire on the 11-17 snapshot', async () => {
  const f = stubFetch()
  try {
    const e = env(SECRETS)
    const at9 = Date.UTC(2026, 10, 27, 14, 0) // 09:00 ET
    const rep = await h.hourlyHealth(e, { ...FAST, now: at9 })
    assert.equal(rep.daily, true)
    const lib = byKey(rep.checks).library
    assert.equal(lib.ok, true, lib.detail)
    assert.equal(lib.data.days, 10)
    assert.equal(lib.data.max_days, h.DEFAULT_LIBRARY_MAX_DAYS)
    const again = await h.hourlyHealth(e, { ...FAST, now: at9 + 3600_000 })
    assert.equal(again.daily, false, 'once a day')
    assert.equal(byKey(again.checks).library, undefined)
    const early = await h.hourlyHealth(env(SECRETS), { ...FAST, now: Date.UTC(2026, 10, 27, 11, 0) }) // 06:00 ET
    assert.equal(early.daily, false)
    const old = await h.hourlyHealth(env({ ...SECRETS, HEALTH_LIBRARY_MAX_DAYS: '7' }), { ...FAST, now: at9 })
    assert.match(byKey(old.checks).library.problems[0].title, /片库 10 天没有新视频/)
  } finally {
    f.restore()
  }
})

test('cron: the health check runs with the run at minute 0 only, and a failing check never breaks the other jobs', async () => {
  const f = stubFetch()
  try {
    const e = env({ ...SECRETS, HEALTH_LIBRARY_MAX_DAYS: '100000' })
    const at = (min) => ({ scheduledTime: Date.UTC(2026, 10, 27, 15, min), cron: '*/5 * * * *' })
    const c5 = ctx()
    h.worker.scheduled(at(5), e, c5)
    await Promise.all(c5.left)
    assert.ok(!e.RL.m.has(h.CANARY_KEY), 'minute 5: no health check')
    const c0 = ctx()
    h.worker.scheduled(at(0), e, c0)
    assert.equal(c0.left.length, 4, 'home refresh, embedding job, daily ingest (off: returns at once), health check')
    const results = await Promise.allSettled(c0.left)
    assert.ok(results.every((r) => r.status === 'fulfilled'), 'nothing the cron waits on rejects')
    assert.ok(e.RL.m.has(h.CANARY_KEY), 'minute 0: the health check ran')
    // everything broken at once (D1 refuses, AI and Vectorize throw): still nothing rejects
    const broken = env({ ...SECRETS, DB: d1(() => null), AI: { run: async () => { throw new Error('down') } }, VEC: { describe: async () => { throw new Error('down') } } })
    const cb = ctx()
    h.worker.scheduled(at(0), broken, cb)
    assert.ok((await Promise.allSettled(cb.left)).every((r) => r.status === 'fulfilled'))
  } finally {
    f.restore()
  }
})

test('POST /admin/health: bearer token, the probes as JSON (503 when one fails), ?alert=1 sends a test message', async () => {
  const f = stubFetch()
  try {
    h.resetGuard()
    const e = env({ ...SECRETS, ADMIN_TOKEN: 'admin-secret', HEALTH_LIBRARY_MAX_DAYS: '100000' })
    const post = (path, token = 'admin-secret') =>
      h.worker.fetch(new Request(`https://dharmatube.example${path}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} }), e, ctx())
    assert.equal((await post('/admin/health', '')).status, 401)
    assert.equal((await post('/admin/health', 'wrong')).status, 401)
    assert.equal((await h.worker.fetch(new Request('https://dharmatube.example/admin/health', { method: 'POST' }), env(), ctx())).status, 404, 'no ADMIN_TOKEN: the route does not exist')
    const res = await post('/admin/health')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const rep = await res.json()
    assert.equal(rep.ok, true)
    assert.deepEqual(rep.checks.map((c) => c.key), ['ai_chat', 'ai_breaker', 'embed', 'vectorize', 'db', 'render', 'db_busy', 'home', 'library', 'refresh'])
    assert.equal(rep.checks.find((c) => c.key === 'render').data.status, 200, 'rendered by the app through the registered renderer')
    assert.deepEqual(rep.channels, { bark: true, telegram: true })
    assert.equal(rep.test_alert, undefined)
    assert.equal(f.calls.length, 0, 'a report only: nothing pushed, no alert state')
    const withAlert = await (await post('/admin/health?alert=1')).json()
    assert.deepEqual(withAlert.test_alert, { bark: true, telegram: true })
    assert.match(f.calls.find((c) => c.url.includes('api.day.app')).body.title, new RegExp(`${nameRe} 测试`))
    e.DB = d1(() => null)
    const bad = await post('/admin/health')
    assert.equal(bad.status, 503)
    assert.equal((await bad.json()).checks.find((c) => c.key === 'db').ok, false)
    assert.equal([...e.RL.m.keys()].filter((k) => k.startsWith(h.ALERT_PREFIX)).length, 0, 'the admin report opens no alert')
  } finally {
    f.restore()
  }
})

test('daily digest: one line to Telegram at the digest hour about the ET day before, from the existing counters', async () => {
  const GQL = { data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 12345, errors: 3 } }] }] } } }
  let tgDown = false
  const f = stubFetch((u) => (u.includes('graphql') ? Response.json(GQL) : new Response('{}', { status: u.includes('telegram') && tgDown ? 502 : 200 })))
  try {
    const e = env({ ...SECRETS, OPS_DIGEST: '1', CF_ACCOUNT_ID: 'acct123', CF_ANALYTICS_TOKEN: 'analytics-token-value', SEARCH_VECTOR_DAILY_MAX: '5000', AI_DAILY_TOKEN_BUDGET: '1000000' })
    const day = '2026-11-26'
    const set = (k, v) => e.RL.m.set(k, { v: String(v), meta: null })
    for (const [ep, n] of Object.entries({ agent: 10, ask: 2, ask_video: 3, summary: 40, translate: 0, titles: 5 })) set(`ai:${day}:${ep}:g`, n)
    set(`ai:${day}:tokens`, 81234)
    set(`ai:${day}:summary:tokens`, 52000)
    set(`searchvec:${day}:n`, 30)
    set('ai:2026-11-27:agent:g', 99) // today: not in yesterday's line
    set('ops:busy:d1:202611261500', 1) // 10:00 ET on the 26th
    set('ops:busy:guard:202611261500', 1)
    set('ops:busy:guard:202611261501', 1)
    set('ops:busy:d1:202611270600', 1) // 01:00 ET on the 27th: today
    const at9 = Date.UTC(2026, 10, 27, 14, 0) // 09:00 ET
    tgDown = true
    const failed = await h.hourlyHealth(e, { ...FAST, now: at9 })
    assert.equal(failed.digest.sent, false)
    tgDown = false
    const n = f.calls.length
    const rep = await h.hourlyHealth(e, { ...FAST, now: at9 + 3600_000 })
    assert.equal(rep.daily, true, 'Telegram refused it at 09:00: tried again at 10:00')
    assert.equal(rep.digest.sent, true)
    assert.equal(
      rep.digest.line,
      `${SITE_NAME} 日报 11-26：请求 12,345（出错 3） · AI 回答 15（对话 12、单视频 3） · 摘要 40 · 翻译 0 · 标题 5 · 词元 81k/1M（8%） · 摘要词元 52k/5M（1%） · 查询向量 30/5,000 · 数据库过载 1 分钟（限流 2 分钟） · 未解决报警 0`,
    )
    const sent = f.calls.slice(n)
    const tg = sent.filter((c) => c.url.includes('telegram'))
    assert.equal(tg.length, 1)
    assert.equal(tg[0].body.text, rep.digest.line, 'one line')
    assert.ok(!sent.some((c) => c.url.includes('api.day.app')), 'not pushed to Bark')
    const gql = sent.find((c) => c.url.includes('graphql'))
    assert.deepEqual(gql.body.variables, { a: 'acct123', s: 'dharmatube', from: '2026-11-26T05:00:00.000Z', to: '2026-11-27T04:59:59.000Z' })
    assert.ok(!JSON.stringify(gql.body).includes('analytics-token-value'), 'the token goes in the header only')
    const later = await h.hourlyHealth(e, { ...FAST, now: at9 + 2 * 3600_000 })
    assert.equal(later.daily, false, 'once a day')
    // without the analytics token, the line says so; OPS_DIGEST "0" sends nothing
    const plain = await h.hourlyHealth(env({ ...SECRETS, OPS_DIGEST: '1' }), { ...FAST, now: at9 })
    assert.match(plain.digest.line, /请求 —（未接分析令牌）/)
    assert.equal((await h.hourlyHealth(env(SECRETS), { ...FAST, now: at9 })).digest, null)
  } finally {
    f.restore()
  }
})

test('the home key the check reads is the one index.tsx writes', () => {
  const src = readFileSync(join(SRC, 'index.tsx'), 'utf8')
  const v = /const PAGE_DATA_V = '([^']+)'/.exec(src)?.[1]
  const k = /const HOME_KEY = '([^']+)'/.exec(src)?.[1]
  assert.equal(h.HOME_KEY, `${v}:${k}`)
})

test('daily: the refresh check alerts when the library export passes HEALTH_REFRESH_MAX_DAYS (YouTube 30-day rule)', async () => {
  const f = stubFetch()
  try {
    const withExport = (at) => (sql) => (/FROM meta WHERE key = 'exported_at'/.test(sql) ? [{ value: at }] : library(sql))
    const at9 = Date.UTC(2026, 11, 4, 14, 0) // 09:00 ET, 12-04
    const fresh = await h.hourlyHealth(env({ ...SECRETS, DB: d1(withExport('2026-11-20T07:21:57Z')) }), { ...FAST, now: at9 })
    const r = byKey(fresh.checks).refresh
    assert.equal(r.ok, true, r.detail)
    assert.equal(r.data.days, 14)
    assert.equal(r.data.max_days, h.DEFAULT_REFRESH_MAX_DAYS)
    const stale = await h.hourlyHealth(env({ ...SECRETS, DB: d1(withExport('2026-11-05T00:00:00Z')) }), { ...FAST, now: at9 })
    const s = byKey(stale.checks).refresh
    assert.equal(s.ok, false)
    assert.match(s.problems[0].title, /YouTube 数据快到 30 天/)
    assert.match(s.problems[0].fix, /refresh-stale/)
    const none = await h.hourlyHealth(env(SECRETS), { ...FAST, now: at9 })
    assert.equal(byKey(none.checks).refresh.ok, null, 'no export date: skipped, not an alert')
  } finally {
    f.restore()
  }
})
