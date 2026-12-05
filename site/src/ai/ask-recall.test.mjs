// The curator's recall (audit 2026-11-29, data/audit-1129-ask.md): answers were thin because every step cut, not
// because the library was. One block per fix:
//   1 the viewer's own language searched apart and placed first (rank.ts ownFirst, tools.ts search_videos / learning_path)
// Run: node --test src/ai/ask-recall.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import './test-setup.mjs'

const { ownFirst } = await import('./rank.ts')
const { TOOLS } = await import('./tools.ts')

const CARD = { title_zh: null, title_en: null, summary_zh: null, summary_en: null, evergreen: 2, quality: 2, band_rank: 0, level: 0, restricted: 0, essence: 2, description: '', sub_langs: null, ai_langs: null, live_status: 'none', scheduled_start: null, published_at: '2024-01-01T00:00:00Z', duration_sec: 1800, content_type: 'teaching', school: null, content: 'teaching', tradition: 'mahayana', orig_lang: 'en', channel_handle: '@c', series: null, series_part: null, series_id: null, rank_score: 200 }
export const vid = (id, o = {}) => ({ ...CARD, video_id: id, title: o.title ?? `Heart Sutra talk ${id}`, channel_id: o.channel_id ?? `UC${id}`, channel_name: o.channel_id ?? `Channel ${id}`, ...o })

/** A D1 stand-in for the queries the curator's search makes: hydrate by ids, entities, series by ids, counts. */
export function fakeDb(videos, o = {}) {
  const log = []
  const prepare = (sql) => {
    let binds = []
    const stmt = {
      bind: (...b) => ((binds = b), stmt),
      first: async () => (await stmt.all()).results[0] ?? null,
      run: async () => ({ success: true }),
      all: async () => {
        log.push(sql)
        if (/FROM json_each\(\?1\) j JOIN videos/.test(sql)) {
          const ids = JSON.parse(binds[0])
          return { results: videos.filter((v) => ids.includes(v.video_id)) }
        }
        if (/FROM series/.test(sql)) {
          const ids = JSON.parse(binds[0])
          return { results: (o.series ?? []).filter((s) => ids.includes(s.series_id)) }
        }
        if (/count\(\*\)/.test(sql)) return { results: [{ n: o.count ?? 0 }] }
        return { results: [] }
      },
    }
    return stmt
  }
  return { prepare, batch: async (stmts) => Promise.all(stmts.map((s) => s.all())), log }
}

/** An index that answers every search with the pool in order, filtered by spoken language when asked. */
export function fakeIndex(videos, o = {}) {
  return {
    kind: o.kind ?? 'fts',
    calls: [],
    async search(query, f, k, _usage, opts) {
      this.calls.push({ query, f, k, opts })
      const pool = videos.filter((v) => (!f.origLang || v.orig_lang === f.origLang) && (!f.noRestricted || !v.restricted))
      const own = opts?.own ? pool.filter((v) => v.orig_lang === opts.own).map((v) => v.video_id) : undefined
      return { ids: pool.map((v) => v.video_id), ...(own ? { own } : {}), ...(o.scores ? { scores: o.scores, floor: o.floor ?? 0.5 } : {}) }
    },
    async similar() {
      return []
    },
    async upsert() {},
  }
}
export const ctxOf = (videos, over = {}) => ({ db: fakeDb(videos, over.dbo), index: fakeIndex(videos, over.io), lang: 'en', profile: null, seen: new Map(), moments: new Set(), usage: { embedTokens: 0 }, now: Date.parse('2026-11-29T12:00:00Z'), ...over })

// ---------------------------------------------------------------- 1. the viewer's own language

test('ownFirst: three of every four places for the own list, either list fills when the other runs out', () => {
  const own = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']
  const all = ['b1', 'a2', 'b2', 'b3']
  assert.deepEqual(ownFirst(own, all, (x) => x).slice(0, 8), ['a1', 'a2', 'a3', 'b1', 'a4', 'a5', 'a6', 'b2'])
  assert.deepEqual(ownFirst([], all, (x) => x), ['b1', 'a2', 'b2', 'b3'])
  assert.deepEqual(ownFirst(['a1'], ['b1', 'b2'], (x) => x), ['a1', 'b1', 'b2'])
})

// a Japanese question on the Heart Sutra: the plain search ranks short foreign titles first (J1 in the audit: 0 of 8)
const MIXED = [
  ...Array.from({ length: 12 }, (_, i) => vid(`es${String(i).padStart(9, '0')}`, { orig_lang: i % 2 ? 'es' : 'pt', essence: 3 })),
  ...Array.from({ length: 10 }, (_, i) => vid(`ja${String(i).padStart(9, '0')}`, { orig_lang: 'ja', title: `般若心経 ${i}`, essence: 2 })),
]

test('search_videos: a second search in the viewer\'s language; at least 75% of what the model sees is theirs', async () => {
  const ctx = ctxOf(MIXED, { lang: 'ja' })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: '般若心経', k: 12 }), ctx)
  assert.equal(ctx.index.calls.length, 1, 'one search returns both lists')
  assert.deepEqual(ctx.index.calls[0].opts, { lang: 'ja', own: 'ja' })
  const ja = out.ids.filter((id) => id.startsWith('ja')).length
  assert.ok(ja / out.ids.length >= 0.75, `${ja}/${out.ids.length}`)
  // English UI, Japanese question: the question's language leads (agent.ts sets askLang)
  const ctx2 = ctxOf(MIXED, { lang: 'en', askLang: 'ja' })
  const out2 = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: '般若心経', k: 12 }), ctx2)
  assert.deepEqual(ctx2.index.calls[0].opts, { lang: 'ja', own: 'ja' })
  assert.ok(out2.ids.slice(0, 6).every((id) => id.startsWith('ja')), out2.ids.join(' '))
})

test('search_videos: no second search when the viewer asked for a language or a channel', async () => {
  const ctx = ctxOf(MIXED, { lang: 'ja' })
  await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'heart sutra', lang: 'es' }), ctx)
  assert.equal(ctx.index.calls.length, 1)
  assert.equal(ctx.index.calls[0].f.origLang, 'es')
  assert.deepEqual(ctx.index.calls[0].opts, { lang: 'ja' })
})

test('learning_path: the own-language search runs too, and leads', async () => {
  const ctx = ctxOf(MIXED, { lang: 'ja' })
  const out = await TOOLS.learning_path.run(TOOLS.learning_path.normalize({ topic: '般若心経' }), ctx)
  assert.ok(ctx.index.calls.some((c) => c.opts?.own === 'ja'))
  const ja = out.ids.filter((id) => id.startsWith('ja')).length
  assert.ok(ja / out.ids.length >= 0.75, out.text)
})

// ---------------------------------------------------------------- 2. bigger answers

const { runAgent, SEED_K, MORE_MAX } = await import('./agent.ts')
const { agentSystemPrompt } = await import('./prompts.ts')
const { searchAllQuery } = await import('./ask-terms.ts')

export const scripted = (...replies) => {
  const asked = []
  return {
    asked,
    name: 'mock',
    model: 'scripted',
    async complete(r) {
      asked.push(r)
      const next = replies.shift()
      return { text: typeof next === 'function' ? next(r) : (next ?? '{"final":"(no more replies)"}'), inTokens: 10, outTokens: 5 }
    },
  }
}

test('the seed search shows 14; the prompt allows 220 words and 8 talks; search_videos defaults to 12, at most 16', async () => {
  assert.equal(SEED_K, 14)
  assert.match(agentSystemPrompt({ lang: 'en', today: '2026-11-29', profileLine: null, maxTools: 3, form: 'answer' }), /at most 220 words/)
  assert.match(agentSystemPrompt({ lang: 'en', today: '2026-11-29', profileLine: null, maxTools: 3, form: 'watch' }), /at most 8,/)
  assert.equal(TOOLS.search_videos.normalize({ query: 'x' }).k, 12)
  assert.equal(TOOLS.search_videos.normalize({ query: 'x', k: 40 }).k, 16)
})

test('agent: uncited talks the search showed go under the answer ("more in the library"), with "see all N"', async () => {
  const ctx = ctxOf(MIXED, { lang: 'ja', dbo: { count: 5854 } })
  const ids = MIXED.filter((v) => v.orig_lang === 'ja').map((v) => v.video_id)
  const model = scripted(`{"headline":"般若心経の法話があります。","final":"1. 入門 [v:${ids[0]}]\\n2. 続き [v:${ids[1]}]"}`)
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: '般若心経をわかりやすく解説' }], lang: 'ja' })
  assert.equal(ctx.index.calls[0].k, SEED_K)
  assert.deepEqual(res.videos.map((v) => v.video_id), ids.slice(0, 2))
  assert.ok(res.more.length > 0 && res.more.length <= MORE_MAX)
  assert.ok(!res.more.some((v) => ids.slice(0, 2).includes(v.video_id)), 'never a cited one')
  assert.deepEqual(res.all, { q: '般若心経', n: 5854, href: `/search?q=${encodeURIComponent('般若心経')}` })
})

test('ai.js keeps "more" and "see all" with the stored answer (they were dropped on the way to the page)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../../public/ai.js', import.meta.url), 'utf8')
  assert.match(src, /\.\.\.\(Array\.isArray\(d\.more\) && d\.more\.length \? \{ more: d\.more\.slice\(0, 8\) \}/)
  assert.match(src, /\.\.\.\(d\.all && typeof d\.all === 'object' \? \{ all: d\.all \}/)
})

test('agent: in distress nothing goes under the answer', async () => {
  const ctx = ctxOf(MIXED, { lang: 'en', dbo: { count: 10 } })
  const model = scripted(`{"final":"These may help [v:${MIXED[0].video_id}]."}`)
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: 'What do teachers say about suicide?' }], lang: 'en' })
  assert.equal(res.safety, 'distress')
  assert.equal(res.more, undefined)
  assert.equal(res.all, undefined)
})

test('searchAllQuery: the subject in the asker\'s language, a teacher as named; else the question', () => {
  assert.deepEqual(searchAllQuery('心经逐句讲解', 'zh'), { q: '心经', compact: true })
  assert.deepEqual(searchAllQuery('Thich Nhat Hanh on anger', 'en'), { q: 'Thich Nhat Hanh', compact: true })
  assert.equal(searchAllQuery('宗喀巴 菩提道次第广论 讲解', 'zh').q, '宗喀巴 菩提道次第广论')
  assert.deepEqual(searchAllQuery('dealing with grief buddhism', 'en'), { q: 'dealing with grief buddhism', compact: false })
})

// ---------------------------------------------------------------- 3. a series as one card

// a 6-part Heart Sutra series: four of its parts match, and so do three single talks
const SERIES_VIDS = [
  ...[3, 1, 5, 2].map((p) => vid(`sr${p}aaaaaaaa`, { title: `心經講記 ${p}/6`, orig_lang: 'zh', channel_id: 'UCseries', series_id: 'ser6', series_part: p, essence: 3 })),
  ...[1, 2, 3].map((i) => vid(`one${i}aaaaaaa`, { title: `心經 單講 ${i}`, orig_lang: 'zh', essence: 2 })),
]
const SERIES = [{ series_id: 'ser6', title: '《心經》講記', n_videos: 6 }]

test('search_videos: the parts of a series are one line, marked for the model; their places go to other talks', async () => {
  const ctx = ctxOf(SERIES_VIDS, { lang: 'zh-Hant', dbo: { series: SERIES } })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: '心經', k: 4 }), ctx)
  assert.equal(out.ids.filter((id) => id.startsWith('sr')).length, 1, out.ids.join(' '))
  assert.equal(out.ids.length, 4, 'three single talks fill the places the other parts left')
  assert.match(out.text, /\[v:sr3aaaaaaaa\][^\n]*whole series "《心經》講記", 6 parts/)
  assert.ok(ctx.db.log.some((sql) => /FROM series s WHERE s\.series_id IN/.test(sql) && /NOT EXISTS \(SELECT 1 FROM videos v WHERE v\.series_id = s\.series_id AND v\.restricted = 1\)/.test(sql)), 'a series with a restricted part is never a card')
})

test('search_videos: a series the database does not return (too long, a restricted part) stays as single talks', async () => {
  const ctx = ctxOf(SERIES_VIDS, { lang: 'zh-Hant', dbo: { series: [] } })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: '心經', k: 4 }), ctx)
  assert.ok(!/whole series/.test(out.text))
  assert.equal(ctx.series, undefined)
})

test('agent: a cited series goes out as one card that opens the series page', async () => {
  const ctx = ctxOf(SERIES_VIDS, { lang: 'zh-Hant', dbo: { series: SERIES, count: 120 } })
  const model = scripted('{"headline":"有一套六講的《心經》講記。","final":"《心經》講記，全六講 [v:sr3aaaaaaaa]。"}')
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: '心經講解' }], lang: 'zh-Hant' })
  assert.deepEqual(res.videos[0].series, { id: 'ser6', title: '《心經》講記', n: 6, href: '/series/ser6' })
  assert.match(model.asked[0].system, /marked "whole series" stands for its whole series/)
})

// ---------------------------------------------------------------- 4. keywords and subjects

const { askKeywords, planSubjects, residualWords, subjectK, MAX_SUBJECTS } = await import('./ask-terms.ts')
const { ftsQuery } = await import('../lib/db.ts')

test('askKeywords: a term in the asker\'s, Chinese and English spellings only; long Chinese runs cut into words', () => {
  const z1 = askKeywords('心经逐句讲解', 'zh')
  assert.ok(z1.includes('心经') && z1.includes('心經') && z1.includes('Heart Sutra') && z1.includes('逐句'), z1.join(' '))
  for (const other of ['般若心経', '반야심경', 'Sutra del Corazón', 'Bát Nhã Tâm Kinh']) assert.ok(!z1.includes(other), `${other} stays out`)
  assert.ok(!z1.some((w) => /讲解|心经逐句/.test(w)), 'no phrase no title holds, no filler')
  const j1 = askKeywords('般若心経をわかりやすく解説', 'ja')
  assert.equal(j1[0], '般若心経')
  assert.ok(!j1.some((w) => /わか|りや|すく/.test(w)), 'hiragana pieces never become words')
  // the audit's Z8: "时候腿" and "杂念又多" were phrases; only Vietnamese "Ngồi Thiền" matched
  const z8 = askKeywords('打坐的时候腿很痛，杂念又多，坚持不下去怎么办', 'zh')
  assert.ok(z8.includes('打坐') && z8.includes('坚持'), z8.join(' '))
  assert.ok(!z8.includes('ngồi thiền'))
  assert.deepEqual(residualWords('如何修习慈心禅', []), ['修习', '慈心'])
  // a generic term alone is still searched
  assert.deepEqual(askKeywords('meditación para la ansiedad', 'es'), ['ansiedad'])
  assert.deepEqual(askKeywords('meditation', 'en'), ['meditation'])
})

test('ftsQuery: Korean is matched as words, like the index (the Hangul block was split per character)', () => {
  assert.equal(ftsQuery('금강경'), '"금강경"*')
  assert.equal(ftsQuery('心经'), '"心 经"')
})

test('planSubjects: two or more topics, one search each (with the teacher and generic words); else the question', () => {
  const e6 = planSubjects('what is the difference between zen and theravada meditation')
  assert.equal(e6.split, true)
  assert.deepEqual(e6.subjects.map((s) => s.slug), ['zen', 'theravada'])
  assert.ok(e6.subjects.every((s) => /meditation/.test(s.query)))
  const one = planSubjects('宗喀巴 菩提道次第广论 讲解')
  assert.deepEqual(one, { subjects: [{ query: '宗喀巴 菩提道次第广论 讲解', slug: 'lamrim-chenmo' }], split: false })
  assert.ok(planSubjects('Heart Sutra, Diamond Sutra, Lotus Sutra, Amitabha Sutra and the Platform Sutra').subjects.length <= MAX_SUBJECTS)
  assert.deepEqual([1, 2, 3, 4].map((n) => subjectK(n)), [14, 7, 5, 4])
})

test('agent: a question on two topics is searched once per topic before the model, as one lookup', async () => {
  const vids = [vid('zen0000000a', { title: 'Zen meditation' }), vid('thera00000a', { title: 'Theravada meditation' })]
  const ctx = ctxOf(vids, { lang: 'en' })
  const model = scripted('{"final":"Two talks [v:zen0000000a] [v:thera00000a]."}')
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: 'zen and theravada meditation' }], lang: 'en' })
  assert.deepEqual(ctx.index.calls.map((c) => c.query), ['Zen meditation', 'Theravāda meditation'])
  assert.deepEqual(ctx.index.calls.map((c) => c.k), [7, 7])
  assert.equal(res.steps.length, 2)
  assert.match(model.asked[0].messages.at(-1).content, /Lookups left: 2/)
})

// ---------------------------------------------------------------- 5. only what is on the question

const { anchorsOf, isRelevant, THIN_LIBRARY } = await import('./ask-terms.ts')

test('isRelevant: the subject named (any language, its titles, summaries or channel), or a meaning score over the floor', () => {
  const heart = anchorsOf('心经逐句讲解')
  assert.ok(isRelevant({ title: 'El Sutra del Corazón 3/6' }, heart), 'a Spanish talk on the Heart Sutra is on it')
  assert.ok(isRelevant({ title: '第十讲', summary_zh: '逐句讲解《心经》的空性。' }, heart))
  assert.ok(!isRelevant({ title: '金刚经讲记 第十八讲' }, heart))
  assert.ok(isRelevant({ title: '金刚经讲记 第十八讲' }, heart, 0.61, 0.52), 'the meaning search vouches for it')
  assert.ok(!isRelevant({ title: '金刚经讲记 第十八讲' }, heart, 0.4, 0.52))
  // no topic: a word of the question in a title, or two anywhere
  const grief = anchorsOf('dealing with grief buddhism')
  assert.deepEqual(grief, { phrases: [], words: ['grief'], teachers: [] })
  assert.ok(isRelevant({ title: 'Grief and hard times' }, grief))
  assert.ok(!isRelevant({ title: 'Walking meditation' }, grief))
  // Thich Nhat Hanh on anger: the topic word, or the teacher
  const anger = anchorsOf('Thich Nhat Hanh on anger')
  assert.ok(isRelevant({ title: 'Thich Nhat Hanh: embracing anger' }, anger))
  assert.ok(isRelevant({ title: 'Thich Nhat Hanh: walking meditation' }, anger), 'his talks count')
  assert.ok(!isRelevant({ title: 'Ajahn Brahm: walking meditation' }, anger))
  // a teacher and a topic: the teacher's talks count without the topic in their text
  const yg = anchorsOf('印光大师 念佛 开示')
  assert.ok(isRelevant({ title: '印光大師文鈔精華錄 42' }, yg))
  assert.ok(!isRelevant({ title: '六祖坛经 第三讲' }, yg))
  // Latin from a word start: "zen" is not in "citizen"
  const zen = anchorsOf('zen koans')
  assert.ok(isRelevant({ title: 'Zen and the koan' }, zen))
  assert.ok(!isRelevant({ title: 'Being a good citizen' }, { phrases: ['zen'], words: [] }))
  assert.equal(THIN_LIBRARY, 3)
})

const OFF = [
  vid('heart00000a', { title: 'Heart Sutra, line by line' }),
  vid('heart00000b', { title: 'The Heart Sutra explained' }),
  vid('diamond000a', { title: 'Diamond Sutra chapter 1' }),
  vid('apple00000a', { title: 'An apple and the view of self' }),
]

test('search_videos: off-topic talks are dropped, not padded; under three on topic, the model is told the library is thin', async () => {
  const ctx = ctxOf(OFF, { lang: 'en' })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'Heart Sutra' }), ctx)
  assert.deepEqual(out.ids, ['heart00000a', 'heart00000b'])
  assert.match(out.text, /the library is thin on exactly this: only 2 talks found on it/)
  assert.match(out.text, /do not fill the gap from your own knowledge/)
  // the meaning search vouches for the Diamond Sutra talk: it stays
  const ctx2 = ctxOf(OFF, { lang: 'en', io: { kind: 'vectorize', scores: { diamond000a: 0.7 }, floor: 0.52 } })
  const out2 = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'Heart Sutra' }), ctx2)
  assert.deepEqual(out2.ids, ['heart00000a', 'heart00000b', 'diamond000a'])
  assert.doesNotMatch(out2.text, /thin/)
})

test('search_videos: nothing on topic -> no videos and the thin note (the agent then answers from nothing found)', async () => {
  const ctx = ctxOf(OFF, { lang: 'en' })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'Lotus Sutra' }), ctx)
  assert.deepEqual(out.ids, [])
  assert.match(out.text, /^0 videos found\. Note: the library is thin on exactly this: no talk found on it/)
})

test('learning_path: only talks on the topic; too few, and the general beginners\' path says the library is thin', async () => {
  const ctx = ctxOf(OFF, { lang: 'en' })
  const out = await TOOLS.learning_path.run(TOOLS.learning_path.normalize({ topic: 'Heart Sutra' }), ctx)
  assert.ok(!out.ids.includes('apple00000a') || /thin on "Heart Sutra"/.test(out.text), out.text)
  assert.match(out.text, /The library is thin on "Heart Sutra"/)
})

test('in distress the check stands aside: the talks that help do not name what the viewer wrote', async () => {
  const ctx = ctxOf(OFF, { lang: 'en', exclude: () => false })
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'I feel hopeless' }), ctx)
  assert.equal(out.ids.length, 4)
})
