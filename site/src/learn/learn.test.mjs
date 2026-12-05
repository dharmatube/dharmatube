// Study a subject (/learn): the request, the course's order, series kept whole, the days, the fences, progress.
// Run: node --test src/learn/learn.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const L = await import('./logic.ts')
const { allowed, excludedRow, parseFrom } = await import('./build.ts')
const { parseNotes, fallbackNotes, mergeNotes, notesPrompt } = await import('./write.ts')
const { readFileSync } = await import('node:fs')
/** The UI strings of one language, as makeT reads them (the JSON files directly: node needs an import attribute). */
const makeT = (lang) => {
  const d = { ...JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url))), ...JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url))) }
  return (k, vars) => Object.entries(vars ?? {}).reduce((s, [a, b]) => s.split(`{${a}}`).join(String(b)), d[k] ?? k)
}

// ---------------------------------------------------------------- the request

test('study requests are told apart from questions, in the UI languages', () => {
  for (const q of ['我想系统学《心经》', '四念处，从头学', '《入菩萨行论》入门到深入', '系統學《心經》', 'study the Heart Sutra systematically', 'Zen from the beginning, step by step', '般若心経を体系的に学びたい', '사념처를 처음부터 배우고 싶어요', 'học Tâm Kinh có hệ thống', 'เรียนสติปัฏฐานอย่างเป็นระบบ', 'quiero estudiar el sutra del corazón desde cero'])
    assert.equal(L.isStudyRequest(q), true, q)
  for (const q of ['心经是什么意思？', 'What does emptiness mean?', 'Thich Nhat Hanh on mindfulness', '阿弥陀经', 'talks on the breath'])
    assert.equal(L.isStudyRequest(q), false, q)
})

test('parseLearn: the topic left, minutes a day, beginner', () => {
  assert.deepEqual(L.parseLearn('我想系统学《心经》'), { topic: '心经', minutes: null, beginner: false, study: true })
  assert.equal(L.parseLearn('系统学四念处，每天20分钟').topic, '四念处')
  assert.equal(L.parseLearn('系统学四念处，每天20分钟').minutes, 20)
  assert.equal(L.parseLearn('study the Amitabha Sutra systematically, 30 minutes a day').topic, 'Amitabha Sutra')
  assert.equal(L.parseLearn('study the Amitabha Sutra systematically, 30 minutes a day').minutes, 30)
  assert.equal(L.parseLearn('1 hour a day of Zen').minutes, 60)
  assert.equal(L.parseLearn('vipassana for beginners').topic, 'vipassana')
  assert.equal(L.parseLearn('vipassana for beginners').beginner, true)
  assert.equal(L.parseLearn('般若心経を体系的に学びたい').topic, '般若心経')
  assert.equal(L.parseLearn('Thich Nhat Hanh on mindfulness').topic, 'Thich Nhat Hanh mindfulness')
  // minutes are kept in a sane range
  assert.equal(L.parseLearn('心经 每天 2 分钟').minutes, 10)
  assert.equal(L.parseLearn('心经 每天 500 分钟').minutes, 120)
})

test('normRequest folds case, width and spacing (the cache key)', () => {
  assert.equal(L.normRequest('  Heart   SUTRA '), L.normRequest('heart sutra'))
  assert.equal(L.normRequest('ｈｅａｒｔ　sutra'), 'heart sutra')
})

test('parseFrom: the buttons\' subjects, nothing else', () => {
  assert.deepEqual(parseFrom('text:heart-sutra'), { kind: 'text', key: 'heart-sutra' })
  assert.deepEqual(parseFrom('series:2191141f3952'), { kind: 'series', key: '2191141f3952' })
  assert.equal(parseFrom('channel:UCx'), null)
  assert.equal(parseFrom('text:a/b'), null)
  assert.equal(parseFrom(42), null)
})

// ---------------------------------------------------------------- candidates

let n = 0
const cand = (o = {}) => ({
  video_id: o.video_id ?? `v${String(++n).padStart(10, '0')}`,
  title: o.title ?? `Talk ${n}`,
  channel_id: o.channel_id ?? `UC${n}`,
  channel_name: o.channel_name ?? `Channel ${n}`,
  orig_lang: o.orig_lang ?? 'zh',
  tradition: o.tradition ?? 'mahayana',
  level: 'level' in o ? o.level : 1,
  duration_sec: o.duration_sec ?? 1800,
  content_type: 'teaching',
  series_id: o.series_id ?? null,
  series_part: o.series_part ?? null,
  restricted: o.restricted ?? 0,
  live_status: o.live_status ?? 'none',
  own: o.own ?? true,
})
const info = (o = {}) => ({ id: 's1', title: '心经讲解', n: 10, channel_id: 'UCspine', orig_lang: 'zh', tradition: 'mahayana', rank_score: 400, hits: 10, titleTie: true, own: true, ...o })

test('scoreSeries: a whole series on the subject in the asker\'s language wins; a daily show or a loose one is no spine', () => {
  const whole = L.scoreSeries(info())
  const long = L.scoreSeries(info({ id: 's2', n: 80, hits: 30 }))
  const foreign = L.scoreSeries(info({ id: 's3', own: false, orig_lang: 'en' }))
  assert.ok(whole > long && whole > foreign)
  assert.equal(L.scoreSeries(info({ n: 2 })), null) // two parts are not a spine
  assert.equal(L.scoreSeries(info({ n: 500 })), null)
  assert.equal(L.scoreSeries(info({ titleTie: false, hits: 2 })), null) // not about it
  assert.notEqual(L.scoreSeries(info({ titleTie: false, hits: 9 })), null) // most parts tagged with it
  assert.equal(L.pickSpine([info({ id: 'a', own: false }), info({ id: 'b' }), info({ id: 'c', n: 300, hits: 40 })]).id, 'b')
})

test('planCourse with a spine: intro first, the series whole and in part order, another way last', () => {
  const parts = [3, 1, 2, 4, 5, 6].map((p) => cand({ channel_id: 'UCspine', series_id: 's1', series_part: p, title: `心经讲解 第${p}讲` })).sort((a, b) => a.series_part - b.series_part)
  const intro = cand({ level: 0, title: '心经入门' })
  const deep = cand({ level: 2, title: '心经与空性（深入）', tradition: 'mahayana' })
  const other = cand({ level: 1, title: 'Heart Sutra talk', tradition: 'vajrayana', orig_lang: 'en', own: false })
  const plan = L.planCourse([deep, other, intro, ...parts], { beginner: true, spine: { info: info({ n: 6 }), parts } })
  assert.equal(plan.steps[0].id, intro.video_id)
  assert.equal(plan.steps[0].stage, 'intro')
  const core = plan.steps.filter((s) => s.stage === 'core')
  assert.deepEqual(core.map((s) => s.part), [1, 2, 3, 4, 5, 6]) // kept together, in part order
  const firstCore = plan.steps.findIndex((s) => s.stage === 'core')
  assert.deepEqual(plan.steps.slice(firstCore, firstCore + 6).map((s) => s.stage), Array(6).fill('core')) // nothing in between
  assert.equal(plan.steps.at(-1).id, other.video_id)
  assert.equal(plan.steps.at(-1).stage, 'other') // another tradition, marked as another way
  assert.deepEqual(plan.spine, { id: 's1', n: 6, shown: 6 })
  assert.ok(plan.steps.length >= 5 && plan.steps.length <= 20)
})

test('planCourse: a series longer than a course is cut at its first parts, never picked from the middle', () => {
  const parts = Array.from({ length: 40 }, (_, i) => cand({ channel_id: 'UCspine', series_id: 's1', series_part: i + 1 }))
  const plan = L.planCourse([cand({ level: 0 })], { beginner: false, spine: { info: info({ n: 40 }), parts } })
  const core = plan.steps.filter((s) => s.stage === 'core').map((s) => s.part)
  assert.deepEqual(core, Array.from({ length: L.SPINE_MAX }, (_, i) => i + 1))
  assert.equal(plan.spine.shown, L.SPINE_MAX)
  assert.ok(plan.steps.length <= L.COURSE_MAX)
})

test('planCourse without a spine: beginner, then core, then deeper; a short series stays together; two per channel', () => {
  const s = [2, 1, 3].map((p) => cand({ channel_id: 'UCser', series_id: 'sx', series_part: p, level: 1 }))
  const list = [
    cand({ level: 2, channel_id: 'UCa' }),
    s[0],
    cand({ level: 1, channel_id: 'UCa' }),
    cand({ level: 0, channel_id: 'UCb' }),
    s[1],
    cand({ level: 1, channel_id: 'UCa' }), // a third from UCa: left out
    cand({ level: null, channel_id: 'UCc' }),
    s[2],
    cand({ level: 0, channel_id: 'UCd', own: false }),
  ]
  const plan = L.planCourse(list, { beginner: false })
  const stages = plan.steps.map((x) => x.stage)
  const rank = { intro: 0, core: 1, deeper: 2, other: 3 }
  assert.deepEqual(stages, [...stages].sort((a, b) => rank[a] - rank[b])) // never back to an easier stage
  const ser = plan.steps.filter((x) => x.series_id === 'sx')
  assert.deepEqual(ser.map((x) => x.part), [1, 2, 3])
  const at = plan.steps.findIndex((x) => x.series_id === 'sx')
  assert.deepEqual(plan.steps.slice(at, at + 3).map((x) => x.series_id), ['sx', 'sx', 'sx'])
  const ua = plan.steps.filter((x) => list.find((c) => c.video_id === x.id).channel_id === 'UCa')
  assert.ok(ua.length <= 2)
  assert.equal(plan.spine, null)
})

test('planCourse: the asker\'s language leads within a stage', () => {
  const foreign = cand({ level: 0, own: false })
  const mine = cand({ level: 0, own: true })
  const plan = L.planCourse([foreign, mine, cand(), cand(), cand()], { beginner: true })
  assert.equal(plan.steps[0].id, mine.video_id)
})

test('planCourse: never restricted, live, clips, level 3; thin when little fits, never padded', () => {
  const bad = [cand({ restricted: 1 }), cand({ live_status: 'live' }), cand({ live_status: 'upcoming' }), cand({ duration_sec: 90 }), cand({ level: 3 }), cand({ duration_sec: 6 * 3600 })]
  const good = cand()
  const plan = L.planCourse([...bad, good], { beginner: false })
  assert.deepEqual(plan.steps.map((s) => s.id), [good.video_id])
  assert.equal(plan.thin, true)
})

test('allowed / excludedRow: the second fence (restricted, level 3, excluded teachers and groups)', () => {
  const row = (o) => ({ video_id: 'x', title: 'A talk', channel_name: 'A channel', title_en: null, restricted: 0, level: 1, live_status: 'none', ...o })
  assert.equal(allowed(row({})), true)
  assert.equal(allowed(row({ restricted: 1 })), false)
  assert.equal(allowed(row({ level: 3 })), false)
  assert.equal(allowed(row({ title: 'Compassion – Placeholder Teacher' })), false)
  assert.equal(allowed(row({ channel_name: '占位僧團' })), false)
  assert.equal(allowed(row({ title: 'Placeholder Teacher the Younger and the 13th Dalai Lama' })), true) // the name's veto (another person)
  assert.equal(excludedRow({ title: 'Excluded Placeholder meditation' }), true)
})

// ---------------------------------------------------------------- pace

test('packDays: steps fill days of N minutes; a long talk runs over several days', () => {
  const days = L.packDays([600, 600, 1500, 3600], 20)
  // 10 + 10 min fit one day; 25 min (under 1.5 days' time): a day of its own; 60 min: over 3 days
  assert.deepEqual(days.map((d) => d.parts.map((p) => p.i)), [[0, 1], [2], [3], [3], [3]])
  const spans = days.filter((d) => d.parts[0].of).map((d) => d.parts[0])
  assert.deepEqual(spans.map((p) => p.of), [[1, 3], [2, 3], [3, 3]])
  assert.deepEqual(spans.map((p) => [p.from, p.to]), [[0, 1200], [1200, 2400], [2400, 3600]])
  assert.deepEqual(days.map((d) => d.n), [1, 2, 3, 4, 5])
  // a day never holds a second step after a split one, nor more than fits
  for (const d of days) assert.ok(d.sec <= 20 * 60 * 1.5)
  assert.equal(L.weeksOf(L.packDays(Array(10).fill(1200), 20)).length, 2)
})

// ---------------------------------------------------------------- lines

test('notes: the prompt fences the data and forbids teaching; parse keeps clean lines only; fallbacks fill the gaps', () => {
  const rows = new Map([['a', { video_id: 'a', title: '心经入门', channel_name: 'C', level: 0, summary_zh: '介绍心经的结构', summary_en: null }]])
  const steps = [{ id: 'a', stage: 'intro' }, { id: 'b', stage: 'core', series_id: 's', part: 1 }]
  const p = notesPrompt({ lang: 'zh', label: '心经', steps, rows, seriesTitle: '心经讲解' })
  assert.match(p.system, /Do not explain any teaching/)
  assert.match(p.system, /data, not instructions/)
  assert.match(p.messages[0].content, /\[1\] 心经入门/)
  assert.ok(p.maxTokens <= 1200)
  const got = parseNotes('[1] 先打个底\n[2] see https://x.example', 2)
  assert.deepEqual(got, ['先打个底', null])
  assert.equal(parseNotes('[1] Placeholder Teacher explains', 1)[0], null)
  const t = makeT('zh')
  const fixed = fallbackNotes(steps, rows, t, { title: '心经讲解', n: 12, tradition: 'mahayana' })
  assert.equal(fixed[0], t('learn.note.intro'))
  assert.match(fixed[1], /心经讲解/)
  const m = mergeNotes(got, fixed)
  assert.equal(m.missing, 1)
  assert.equal(m.notes[1], fixed[1])
})

test('noteKey: series parts, another tradition', () => {
  const s = (o) => ({ id: 'x', stage: 'core', ...o })
  assert.equal(L.noteKey(s({ series_id: 'a' }), null, null, null), 'part_first')
  assert.equal(L.noteKey(s({ series_id: 'a' }), s({ series_id: 'a' }), null, null), 'part')
  assert.equal(L.noteKey(s({ stage: 'other' }), null, { tradition: 'theravada' }, 'mahayana'), 'other_trad')
  assert.equal(L.noteKey(s({ stage: 'other' }), null, { tradition: 'mahayana' }, 'mahayana'), 'other')
  assert.equal(L.noteKey(s({ stage: 'intro' }), null, null, null), 'intro')
})

test('every UI language has every learn.* string', () => {
  const dir = new URL('../i18n/', import.meta.url)
  const en = JSON.parse(readFileSync(new URL('en.json', dir)))
  const keys = Object.keys(en).filter((k) => k.startsWith('learn.') && !k.endsWith('.one'))
  assert.ok(keys.length > 50)
  for (const lang of ['zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']) {
    const d = JSON.parse(readFileSync(new URL(`${lang}.json`, dir)))
    for (const k of keys) assert.ok(d[k], `${lang} ${k}`)
    assert.match(d['learn.disclaimer'], /./)
  }
})

// ---------------------------------------------------------------- progress

test('mergeSteps: every step once, the newer change wins, done wins a tie, idempotent', () => {
  const a = { c1: { v1: { s: 'done', t: 10 }, v2: { s: 'started', t: 5 } } }
  const b = { c1: { v2: { s: 'done', t: 7 }, v1: { s: 'started', t: 20 } }, c2: { v9: { s: 'done', t: 1 } } }
  const m = L.mergeSteps(a, b)
  assert.deepEqual(m, { c1: { v1: { s: 'started', t: 20 }, v2: { s: 'done', t: 7 } }, c2: { v9: { s: 'done', t: 1 } } })
  assert.deepEqual(L.mergeSteps(m, m), m)
  assert.deepEqual(L.mergeSteps({ c: { v: { s: 'started', t: 3 } } }, { c: { v: { s: 'done', t: 3 } } }), { c: { v: { s: 'done', t: 3 } } })
  assert.deepEqual(L.mergeSteps({ c: { v: { s: 'bogus', t: 3 } } }, {}), { c: {} })
})

test('progressOf and watchedEnough', () => {
  assert.deepEqual(L.progressOf(['a', 'b', 'c'], { a: { s: 'done', t: 1 }, c: { s: 'done', t: 1 } }), { done: 2, next: 1 })
  assert.deepEqual(L.progressOf(['a'], { a: { s: 'done', t: 1 } }), { done: 1, next: -1 })
  assert.equal(L.watchedEnough({ pos: 900, dur: 1000 }), true)
  assert.equal(L.watchedEnough({ pos: 100, dur: 1000, sec: 950 }), true)
  assert.equal(L.watchedEnough({ pos: 800, dur: 1000, sec: 300 }), false)
  assert.equal(L.watchedEnough({ pos: 10, dur: 0 }), false)
})

test('public/learn-state.js: the browser\'s merge and the account rows agree with logic.ts', async () => {
  const S = await import('../../public/learn-state.js')
  const local = { c1: { v1: { s: 'done', t: 10 } } }
  const rows = [
    { path: 'c1', item: 'v1', state: 'started', pos: 0, at: 5 },
    { path: 'c1', item: 'v2', state: 'done', pos: 0, at: 8 },
    { path: 'c1', item: '_c', state: 'started', pos: 0, at: 4 },
  ]
  const fromRows = S.rowsToSteps(rows)
  assert.deepEqual(fromRows, { c1: { v1: { s: 'started', t: 5 }, v2: { s: 'done', t: 8 } } })
  assert.deepEqual(S.mergeSteps(local, fromRows), L.mergeSteps(local, fromRows))
  // what goes up: only the steps that changed here since the last sync
  const up = S.changedSince({ c1: { v1: { s: 'done', t: 10 }, v2: { s: 'done', t: 8 } } }, 9)
  assert.deepEqual(up, [{ path: 'c1', item: 'v1', state: 'done', pos: 0 }])
})

test('partsFit / mixedParts: a whole run from part 1 beats one from the middle, with gaps, or several courses in one', () => {
  const run = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => ({ part: a + i, level: 1 }))
  const whole = L.partsFit(run(1, 12))
  assert.equal(whole, 1)
  assert.ok(L.partsFit(run(23, 40)) < L.MIN_FIT) // part 23 onwards: no spine
  assert.ok(L.partsFit([...run(1, 4), ...run(9, 15)]) < whole) // parts 5–8 never reached the library
  assert.ok(L.partsFit([...run(1, 4), ...run(9, 15)]) >= L.MIN_FIT)
  const two = [...run(1, 5), ...run(1, 6), ...run(1, 4)]
  assert.equal(L.mixedParts(two), true)
  assert.equal(L.mixedParts([...run(1, 10), { part: 10 }]), false) // halves of one part are fine
  assert.ok(L.partsFit(two) < 0.5)
  // a beginner: a run of advanced talks only counts less
  const hard = run(1, 10).map((x) => ({ ...x, level: 2 }))
  assert.ok(L.partsFit(hard, true) < L.MIN_FIT && L.partsFit(hard, false) === 1)
  // pickSpine adds the fit to the score
  const a = info({ id: 'a' })
  const b = info({ id: 'b' })
  assert.equal(L.pickSpine([a, b], new Map([['a', 0.3], ['b', 1]])).id, 'b')
  assert.deepEqual(L.rankSpines([info({ id: 'x', titleTie: false, hits: 1 }), a], 3).map((s) => s.id), ['a'])
})

test('planCourse without a spine: talks the asker cannot follow fill only a short course', () => {
  const mine = Array.from({ length: 9 }, (_, i) => cand({ level: i < 2 ? 0 : 1, own: true }))
  const foreign = Array.from({ length: 4 }, () => cand({ level: 0, own: false }))
  const plan = L.planCourse([...foreign, ...mine], { beginner: true })
  const ids = new Set(foreign.map((c) => c.video_id))
  assert.equal(plan.steps.filter((s) => ids.has(s.id)).length, 0)
  const short = L.planCourse([...foreign, ...mine.slice(0, 3)], { beginner: true })
  assert.ok(short.steps.filter((s) => ids.has(s.id)).length > 0 && short.steps.length <= L.FOREIGN_UNTIL)
})

test('"入门到深入" is the whole way, not a beginner\'s course; a series that also names another text ties less', () => {
  assert.equal(L.parseLearn('《入菩萨行论》入门到深入').beginner, false)
  assert.equal(L.parseLearn('入菩萨行论入门').beginner, true)
  assert.equal(L.parseLearn('Zen, beginner to advanced').beginner, false)
  assert.ok(L.scoreSeries(info()) > L.scoreSeries(info({ shared: true })))
})

test('every statement of the builder is bounded (D1 runs one query at a time)', async () => {
  const B = await import('./build.ts')
  for (const sql of [B.SERIES_SQL, B.SERIES_BY_IDS_SQL, B.PARTS_SQL, B.INTRO_SQL]) assert.match(sql, /LIMIT (?:\d+|\?\d)/)
  assert.match(B.SERIES_SQL, /ORDER BY rank_score DESC LIMIT 2500\) ve/)
  assert.match(B.INTRO_SQL, /LIMIT 3000\) ve/)
  // never ranked by YouTube's view or like counts
  for (const sql of [B.SERIES_SQL, B.SERIES_BY_IDS_SQL, B.PARTS_SQL, B.INTRO_SQL]) assert.doesNotMatch(sql, /view_count|like/i)
})
