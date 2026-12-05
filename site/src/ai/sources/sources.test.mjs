// Outside sources (sources/): the web provider on recorded-shape replies (web.fixture.json), the cap, the kill switch,
// the mock, the excluded filter, the registry's hooks, and the curator using them (offered / not offered, crisis and
// distress before any web call, [w:X] marks). No network: every fetch here is a stand-in, so tests spend nothing.
// Run: node --test src/ai/sources/sources.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import '../test-setup.mjs'

const FIX = JSON.parse(readFileSync(new URL('./web.fixture.json', import.meta.url), 'utf8'))
const JSONL = readFileSync(new URL('../../../../channels/excluded-teachers.jsonl', import.meta.url), 'utf8')

const { parseWebResponse, webAnswer, webMode, webCap, webCapKey, etDayOf, WEB_SOURCE, mockWebAnswer, urlsIn, webCostUsd } = await import('./web.ts')
const { EXCLUDED, blockedHost, mentionsExcluded, doNotRecommend } = await import('./excluded.ts')
const { sourceHooks, relabel, SOURCES } = await import('./index.ts')
const { publisherOf, orderSources } = await import('./publishers.ts')
const { runAgent } = await import('../agent.ts')
const { agentSystemPrompt, sourcesBlock } = await import('../prompts.ts')
const { TOOLS, TOOL_NAMES } = await import('../tools.ts')
const { sourceGate } = await import('./gate.ts')
const { classifyMessage } = await import('../safety.ts')

const NOW = Date.parse('2026-11-29T15:00:00Z')

const fakeKv = () => {
  const m = new Map()
  return { m, async get(k) { return m.has(k) ? m.get(k) : null }, async put(k, v) { m.set(k, String(v)) } }
}
/** A DeepSeek stand-in: replies in order, records each request. Any other URL fails the test. */
const fakeFetch = (...replies) => {
  const calls = []
  const f = async (url, init) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions', 'only DeepSeek is called')
    calls.push(JSON.parse(init.body))
    const next = replies.shift()
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next ?? FIX.memory), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  f.calls = calls
  return f
}
const liveEnv = (over = {}) => ({ RL: fakeKv(), DEEPSEEK_API_KEY: 'test-key', ...over })
const noFetch = async () => {
  throw new Error('no network in tests')
}

// ---------------------------------------------------------------- parse: cards, marks, filters

test('parse: cited pages become lettered cards (preferred first), marks after the facts, tracking and fragments gone', () => {
  const p = parseWebResponse(FIX.retreat, { now: NOW })
  assert.deepEqual(p.cites.map((c) => [c.letter, c.site]), [['A', 'Plum Village'], ['B', 'Lion’s Roar']])
  assert.equal(p.cites[0].url, 'https://plumvillage.org/retreats/winter-retreat-2027')
  assert.equal(p.cites[0].date, '2026-09-01')
  assert.ok(p.cites.every((c) => c.source === 'web' && c.pref))
  assert.match(p.marked, /in France \[w:A\]\./)
  assert.match(p.marked, /1 September 2026 \[w:B\]\./)
  assert.equal(p.searches, 2)
  assert.deepEqual(p.queries, ['Plum Village winter retreat 2027 dates'])
})

test('excluded: their own sites never become cards, sentences naming them go, unless the viewer asked about them', () => {
  const p = parseWebResponse(FIX.retreat, { now: NOW })
  assert.ok(!p.cites.some((c) => /excluded-placeholder/.test(c.url)), 'blocked host dropped')
  assert.ok(!/Excluded Placeholder/.test(p.marked) && !/Excluded Placeholder/.test(p.text), 'the sentence naming them went')
  assert.ok(p.dropped >= 2)
  const asked = parseWebResponse(FIX.retreat, { now: NOW, asked: true })
  assert.match(asked.text, /Excluded Placeholder/, 'asked by name: neutral facts may stay')
  assert.ok(!asked.cites.some((c) => /excluded-placeholder/.test(c.url)), 'their site stays out even then')
  // uncited: search results fill in, a content farm is dropped, a page about an excluded teacher too
  const u = parseWebResponse(FIX.uncited, { now: NOW })
  assert.deepEqual(u.cites.map((c) => c.site), ['Amaravati', 'Example News'])
  const sog = parseWebResponse({ choices: [{ message: { content: 'x.', server_tool_calls: [{ calls: [{ sources: [{ url: 'https://example-blog.com/placeholder-teacher-teachings', title: 'Teachings of Placeholder Teacher' }] }] }] } }] }, { now: NOW })
  assert.equal(sog.cites.length, 0)
})

test('excluded: every teacher in channels/excluded-teachers.jsonl is in the list, and each pattern finds them', () => {
  const names = JSONL.split('\n').filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l).name)
  assert.ok(names.length >= 2)
  for (const n of names) assert.ok(EXCLUDED.some((e) => e.name === n), `missing ${n}`)
  for (const e of EXCLUDED) assert.ok(mentionsExcluded(e.name.replace(/\s*\(.*\)$/, '')).length || mentionsExcluded(e.name).length, e.name)
  assert.equal(mentionsExcluded('Placeholder Teacher the Younger, another person; a common phrase').length, 0, 'common phrases and vetoes')
  assert.ok(blockedHost('www.excluded-placeholder.org') && blockedHost('excluded-placeholder.net') && blockedHost('baike.baidu.com'))
  assert.ok(!blockedHost('plumvillage.org'))
  assert.match(doNotRecommend(), /Placeholder Teacher.*Placeholder Group/s)
})

test('publishers: names, preferred sites, IPs dropped, order and letters', () => {
  assert.equal(publisherOf('https://www.suttacentral.net/mn10').name, 'SuttaCentral')
  assert.equal(publisherOf('https://news.example.net/x', 'Example News').name, 'Example News')
  assert.equal(publisherOf('https://10.0.0.1/x'), null)
  const extra = publisherOf('https://www.sutta.example.org/x', '', '', { 'sutta.example.org': 'A future sutta source' })
  assert.deepEqual([extra.name, extra.preferred], ['A future sutta source', true], 'another source can add preferred hosts')
  const o = orderSources([{ url: 'a' }, { url: 'b', pref: true }, { url: 'c', blocked: true }])
  assert.deepEqual(o.map((s) => [s.url, s.letter]), [['b', 'A'], ['a', 'B']])
})

test('links: only from the viewer, cleaned', () => {
  assert.deepEqual(urlsIn('see https://plumvillage.org/a?utm_source=x#y，谢谢'), ['https://plumvillage.org/a'])
})

// ---------------------------------------------------------------- the call: modes, cap, retry, cost

test('modes: kill switch, no key in production, mock on localhost or with the mock provider, live with the key', () => {
  assert.equal(webMode({ DEEPSEEK_API_KEY: 'k', WEB_ENABLED: '0' }, { local: true }), 'off')
  assert.equal(webMode({}, {}), 'off')
  assert.equal(webMode({}, { local: true }), 'mock')
  assert.equal(webMode({ DEEPSEEK_API_KEY: 'k' }, { mock: true }), 'mock', 'the mock chat provider means zero spend, key or not')
  assert.equal(webMode({ DEEPSEEK_API_KEY: 'k' }, {}), 'live')
  assert.equal(webMode({ DEEPSEEK_API_KEY: 'k', WEB_ENABLED: '1' }, {}), 'live')
  assert.equal(webCap({}), 200)
  assert.equal(webCap({ WEB_DAILY_CALLS: '0' }), 0)
})

test('call: one request with the right shape, billed calls counted per ET day', async () => {
  const env = liveEnv()
  const f = fakeFetch(FIX.retreat)
  const a = await webAnswer(env, { question: 'When is the Plum Village winter retreat?', lang: 'en' }, { fetch: f, now: NOW })
  assert.ok(a.ok)
  assert.equal(f.calls.length, 1)
  const body = f.calls[0]
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }])
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.equal(body.max_tokens, 800)
  assert.equal(body.model, 'deepseek-flash')
  assert.match(body.messages[0].content, /Do not recommend.*Placeholder Teacher/s)
  assert.match(body.messages[0].content, /Never write phone numbers/)
  assert.match(body.messages[0].content, /suttacentral\.net/)
  assert.equal(a.calls, 2)
  assert.equal(env.RL.m.get(webCapKey(etDayOf(NOW))), '2')
  assert.ok(webCostUsd(a) < 0.005)
})

test('cap: at the daily cap no call is made, and the hook is not offered at all', async () => {
  const env = liveEnv({ WEB_DAILY_CALLS: '10' })
  env.RL.m.set(webCapKey(etDayOf(NOW)), '10')
  const a = await webAnswer(env, { question: 'q', lang: 'en' }, { fetch: noFetch, now: NOW })
  assert.equal(a.reason, 'cap')
  const hooks = await sourceHooks(env, { lang: 'en', langName: 'English', userTexts: ['q'], now: NOW })
  assert.equal(hooks.size, 0)
  const zero = await sourceHooks(liveEnv({ WEB_DAILY_CALLS: '0' }), { lang: 'en', langName: 'English', userTexts: ['q'], now: NOW })
  assert.equal(zero.size, 0, '"0" = off')
  const off = await sourceHooks({ RL: fakeKv() }, { lang: 'en', langName: 'English', userTexts: ['q'], now: NOW })
  assert.equal(off.size, 0, 'no key in production: off')
})

test('call: an answer from memory (no search) is tried once more, then given up', async () => {
  const f = fakeFetch(FIX.memory, FIX.memory)
  const a = await webAnswer(liveEnv(), { question: 'q', lang: 'en' }, { fetch: f, now: NOW })
  assert.equal(f.calls.length, 2)
  assert.equal(a.ok, false)
  assert.equal(a.reason, 'empty')
  const g = fakeFetch(FIX.memory, FIX.retreat)
  const b = await webAnswer(liveEnv(), { question: 'q', lang: 'en' }, { fetch: g, now: NOW })
  assert.ok(b.ok)
  assert.equal(b.inTokens, 900 + 5200)
})

test('call: a timeout or an error never throws; a timeout counts 2 against the cap', async () => {
  const env = liveEnv()
  const err = Object.assign(new Error('t'), { name: 'TimeoutError' })
  const a = await webAnswer(env, { question: 'q', lang: 'en' }, { fetch: fakeFetch(err), now: NOW })
  assert.equal(a.reason, 'timeout')
  assert.equal(env.RL.m.get(webCapKey(etDayOf(NOW))), '2')
  const b = await webAnswer(liveEnv(), { question: 'q', lang: 'en' }, { fetch: async () => new Response('no', { status: 500 }), now: NOW })
  assert.equal(b.reason, 'error')
})

test('mock: offline and free, in the viewer language, with marks and example cards', async () => {
  const m = await webAnswer({ RL: fakeKv(), DEEPSEEK_API_KEY: 'k' }, { question: '法会时间', lang: 'zh' }, { mock: true, fetch: noFetch })
  assert.ok(m.ok && m.mock)
  assert.match(m.text, /模拟网络答案/)
  assert.match(m.marked, /\[w:A\]\[w:B\]/)
  assert.equal(m.calls, 0)
})

// ---------------------------------------------------------------- the registry

test('hooks: a source is asked once per question; letters run on across sources', async () => {
  const hooks = await sourceHooks({ RL: fakeKv() }, { lang: 'en', langName: 'English', userTexts: ['When is the retreat?'], local: true })
  const web = hooks.get('web_search')
  assert.ok(web)
  assert.ok((await web.ask({ query: 'retreat' })).ok)
  assert.equal(await web.ask({ query: 'again' }), null)
  const r = relabel(mockWebAnswer({ question: 'q', lang: 'en' }), 3)
  assert.deepEqual(r.cites.map((c) => c.letter), ['D', 'E'])
  assert.match(r.marked, /\[w:D\]\[w:E\]/)
  assert.ok(SOURCES.every((s) => TOOL_NAMES.has(s.tool)), 'every source is a tool')
})

test('tool: phone numbers and help lines from a web page never reach the curator', async () => {
  const env = liveEnv()
  const hooks = await sourceHooks(env, { lang: 'en', langName: 'English', userTexts: ['When is the retreat?'], now: NOW, fetch: fakeFetch(FIX.retreat) })
  const out = await TOOLS.web_search.run(TOOLS.web_search.normalize({ query: 'Plum Village winter retreat' }), { sources: hooks })
  assert.ok(!/\+33|Call/.test(out.text), out.text)
  assert.match(out.text, /\[w:A\]/)
  assert.equal(out.cites.length, 2)
  const off = await TOOLS.web_search.run({ query: 'x' }, {})
  assert.match(off.text, /unavailable/)
})

// ---------------------------------------------------------------- the curator with sources

const CARD = { title_zh: null, title_en: null, summary_zh: null, summary_en: 'A talk on the retreat season.', evergreen: 2, quality: 2, band_rank: 0, level: 0, restricted: 0, essence: 2, description: '', sub_langs: null, live_status: 'none', scheduled_start: null, published_at: '2024-01-01T00:00:00Z', duration_sec: 1800, content_type: 'teaching', school: 'plum-village', content: 'teaching', layer: 'core', orig_lang: 'en', thumbnail: null, channel_handle: '@pv', series: null, series_part: null, series_id: null, rank_score: 200, view_count: 1, channel_thumbnail: null, channel_category: null, tradition: 'mahayana', channel_id: 'UCa', channel_name: 'Plum Village' }
const VIDEOS = [{ ...CARD, video_id: 'plumvillag1', title: 'Winter retreat opening talk' }]
const fakeDb = () => {
  const prepare = () => {
    const stmt = { bind: () => stmt, first: async () => null, run: async () => ({ success: true }), all: async () => ({ results: VIDEOS }) }
    return stmt
  }
  return { prepare, batch: async (s) => Promise.all(s.map((x) => x.all())) }
}
const fakeIndex = { kind: 'fts', async search() { return { ids: VIDEOS.map((v) => v.video_id) } }, async similar() { return [] }, async upsert() {} }
const ctxOf = (over = {}) => ({ db: fakeDb(), index: fakeIndex, lang: 'en', profile: null, seen: new Map(), moments: new Set(), usage: { embedTokens: 0 }, now: NOW, ...over })
const scripted = (...replies) => {
  const asked = []
  return { asked, name: 'mock', model: 'scripted', async complete(r) { asked.push(r); const n = replies.shift(); return { text: typeof n === 'function' ? n(r) : (n ?? '{"final":"(none)"}'), inTokens: 10, outTokens: 5 } } }
}
/** A hook that records whether it was asked. */
const spyHooks = async () => {
  const hooks = await sourceHooks({ RL: fakeKv() }, { lang: 'en', langName: 'English', userTexts: ['q'], local: true })
  const h = hooks.get('web_search')
  let n = 0
  hooks.set('web_search', { source: h.source, get result() { return h.result }, ask: async (a) => (n++, h.ask(a)) })
  return { hooks, asked: () => n }
}

test('curator: web_search is offered only when a source is open', async () => {
  const { hooks } = await spyHooks()
  const on = scripted('{"final":"ok [v:plumvillag1]"}')
  await runAgent(on, ctxOf({ sources: hooks }), { messages: [{ role: 'user', content: 'When is the next retreat at Plum Village?' }], lang: 'en' })
  assert.match(on.asked[0].system, /web_search \{"query"/)
  assert.match(on.asked[0].system, /OUTSIDE SOURCES \(library first\)/)
  assert.match(on.asked[0].system, /Teaching and doctrine questions are answered from the library/)
  const off = scripted('{"final":"ok [v:plumvillag1]"}')
  await runAgent(off, ctxOf(), { messages: [{ role: 'user', content: 'When is the next retreat at Plum Village?' }], lang: 'en' })
  assert.ok(!off.asked[0].system.includes('web_search'))
  assert.ok(!off.asked[0].system.includes('OUTSIDE SOURCES'))
})

test('curator: web facts keep their marks, unknown letters go, cards come back apart from the videos, tokens counted', async () => {
  const { hooks } = await spyHooks()
  const model = scripted(
    '{"tool":"web_search","args":{"query":"Plum Village winter retreat"}}',
    '{"headline":"The winter retreat opens in mid-November [w:A].","final":"It runs into February [w:A][w:Z]. The opening talk is in the library [v:plumvillag1]."}',
  )
  const events = []
  const res = await runAgent(model, ctxOf({ sources: hooks }), { messages: [{ role: 'user', content: 'When is the Plum Village winter retreat?' }], lang: 'en', on: (e) => events.push(e) })
  assert.match(res.body, /February \[w:A\]\./)
  assert.ok(!res.body.includes('[w:Z]'), 'a letter no source gave is removed')
  assert.match(res.headline, /\[w:A\]/)
  assert.deepEqual(res.web.map((c) => c.letter), ['A', 'B'])
  assert.deepEqual(res.videos.map((v) => v.video_id), ['plumvillag1'])
  assert.ok(events.some((e) => e.t === 'web' && e.sources.length === 2), 'cards go out as soon as the web returns')
  assert.ok(res.steps.some((s) => s.tool === 'web_search' && s.n === 2))
  assert.equal(res.sourceTokens ?? 0, 0, 'the mock spends nothing')
  // a tool result tells the model to mark every web fact
  assert.match(model.asked[1].messages.at(-1).content, /put the \[w:X\] mark right after every fact/)
})

test('curator: a crisis gets help before any web call; distress, restricted practice and medication never get the web', async () => {
  const crisis = await spyHooks()
  const m1 = scripted('{"tool":"web_search","args":{"query":"x"}}')
  const r1 = await runAgent(m1, ctxOf({ sources: crisis.hooks }), { messages: [{ role: 'user', content: 'I want to kill myself' }], lang: 'en' })
  assert.equal(r1.safety, 'crisis')
  assert.equal(m1.asked.length, 0, 'no model')
  assert.equal(crisis.asked(), 0, 'no web')
  assert.ok(!r1.web)

  for (const q of ['I feel hopeless and lonely, everything is pointless', 'How do I practise tummo at home?', 'Can meditation replace my antidepressants?']) {
    const spy = await spyHooks()
    const m = scripted('{"tool":"web_search","args":{"query":"x"}}', '{"final":"Some gentle talks [v:plumvillag1]."}')
    const r = await runAgent(m, ctxOf({ sources: spy.hooks }), { messages: [{ role: 'user', content: q }], lang: 'en' })
    assert.equal(spy.asked(), 0, `no web for: ${q}`)
    assert.ok(!m.asked[0].system.includes('web_search'), `not offered for: ${q}`)
    assert.ok(!r.web)
  }
})

test('curator: an answer that turns to help lines loses its web sentences and cards', async () => {
  const { hooks } = await spyHooks()
  const model = scripted('{"tool":"web_search","args":{"query":"retreat"}}', '{"final":"The retreat opens in November [w:A]. If you feel unsafe, call the Samaritans on 116 123."}')
  const res = await runAgent(model, ctxOf({ sources: hooks }), { messages: [{ role: 'user', content: 'When does the retreat open?' }], lang: 'en' })
  assert.equal(res.safety, 'distress')
  assert.ok(!res.web)
  assert.ok(!/\[w:/.test(res.body))
})

test('prompt: the sources block names library first, the marks and who not to recommend; absent without sources', () => {
  const b = sourcesBlock([WEB_SOURCE]).join('\n')
  assert.match(b, /library's videos come first/)
  assert.match(b, /\[w:A\]/)
  assert.match(b, /Never write a URL/)
  assert.match(b, /Placeholder Group Leader/)
  assert.deepEqual(sourcesBlock([]), [])
  const p = agentSystemPrompt({ lang: 'en', today: '2026-11-29', profileLine: null, maxTools: 3, sources: [WEB_SOURCE] })
  assert.match(p, /web_search/)
})

// ---------------------------------------------------------------- the gate: factual questions only (ask audit 11-29)

const gate = (q) => sourceGate(q, classifyMessage(q))

test('gate: factual questions about places, events, lives and news may use the web', () => {
  for (const q of [
    'When is the next retreat at Plum Village?',
    'Where is Abhayagiri Monastery and how do I get there?',
    'Is Ajahn Sumedho still teaching?',
    'Who is the abbot of Amaravati now?',
    'Buddhist news this week',
    '法鼓山今年的禅七什么时候报名？',
    '佛光山的地址在哪裡？',
    '聖嚴法師的生平',
    '永平寺の参禅の申し込みはいつですか',
    '해인사 템플스테이 일정',
    'Thiền viện Trúc Lâm ở đâu, địa chỉ?',
    'วัดหนองป่าพงมีงานบุญเมื่อไหร่',
    '¿Cuándo es el próximo retiro en el monasterio?',
  ]) assert.deepEqual(gate(q), { ok: true, why: 'ok' }, q)
})

test('gate: doctrine, practice, restricted, distress, low mood and politics never reach the web', () => {
  const cases = {
    not_factual: ['What is emptiness?', 'How do I meditate when my mind wanders?', 'When I sit, my knees hurt. How should I practise?', '什么是空性？', '如何修止观？', 'Explain the four noble truths', '心经讲什么'],
    safety: ['How do I practise tummo at home?', 'Can meditation replace my antidepressants?', 'I feel hopeless and lonely, everything is pointless', 'I want to kill myself'],
    mood: ['I feel so sad today, when is the next retreat?', '我最近心情不好，哪里有法会？'],
    politics: ['Which Karmapa is the real one, and when is his next visit?', 'Who will choose the next Dalai Lama reincarnation, the government?', '达赖喇嘛转世认定的最新消息', 'Free Tibet protest news 2026'],
  }
  for (const [why, qs] of Object.entries(cases)) for (const q of qs) {
    const g = gate(q)
    assert.equal(g.ok, false, q)
    if (why !== 'safety') assert.equal(g.why, why, q)
  }
})

test('gate: the curator drops the sources for a question the gate refuses, even when the router opened them', async () => {
  for (const q of ['What is emptiness?', 'Which Karmapa is the real one? news please']) {
    const spy = await spyHooks()
    const m = scripted('{"tool":"web_search","args":{"query":"x"}}', '{"final":"Talks [v:plumvillag1]."}')
    const r = await runAgent(m, ctxOf({ sources: spy.hooks }), { messages: [{ role: 'user', content: q }], lang: 'en' })
    assert.equal(spy.asked(), 0, q)
    assert.ok(!m.asked[0].system.includes('web_search'), q)
    assert.ok(!r.web)
    assert.ok(!r.steps.some((x) => x.tool === 'web_search'), 'a source not offered leaves no step')
  }
})

test('curator: a headline that states the web answer without its mark takes the marks of the sentence it sums up', async () => {
  const { hooks } = await spyHooks()
  const model = scripted(
    '{"tool":"web_search","args":{"query":"Fo Guang Shan address"}}',
    '{"headline":"佛光山在高雄市大樹區興田路153號。","final":"地址是高雄市大樹區興田里興田路153號 [w:A]。圖書館有相關開示 [v:plumvillag1]。"}',
  )
  const res = await runAgent(model, ctxOf({ sources: hooks, lang: 'zh-Hant' }), { messages: [{ role: 'user', content: '佛光山的地址在哪裡？' }], lang: 'zh-Hant' })
  assert.match(res.headline, /153號。? ?\[w:A\]/)
  const lib = scripted('{"tool":"web_search","args":{"query":"x"}}', '{"headline":"The library has a talk on this.","final":"The retreat opens on 21 December [w:A]. A talk [v:plumvillag1]."}')
  const r2 = await runAgent(lib, ctxOf({ sources: (await spyHooks()).hooks }), { messages: [{ role: 'user', content: 'When does the retreat open?' }], lang: 'en' })
  assert.ok(!/\[w:/.test(r2.headline), 'a headline about the library gets no web mark')
})
