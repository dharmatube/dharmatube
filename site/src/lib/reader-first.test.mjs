// Reader first (lib/reader-first.ts): who can follow a talk, and the order of a ranked list for one reader; the search
// page's head (search/logic.ts searchHead) and related videos (lib/db.ts related()) with it. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { howUnderstood, readerFirst, spokenKey, trackKey, understands } = await import('./reader-first.ts')
const { isClip, searchHead } = await import('../search/logic.ts')
const { related } = await import('./db.ts')

/** A DharmaTube card: id, spoken language, channel; anything else as given. */
const card = (video_id, orig_lang, channel_id, more = {}) => ({ video_id, orig_lang, channel_id, sub_langs: null, title: video_id, duration_sec: 2400, live_status: 'none', ...more })
const ids = (list) => list.map((x) => x.video_id)
const forReader = (list, lang, o = {}) => readerFirst(list, { understood: (x) => understands(x, lang), key: (x) => x.channel_id, ...o })

// "初学者从哪里开始？" as it came back before: relevance order with Thai, Sinhala and Korean talks ahead of the Chinese ones.
const BEGINNERS = [
  card('th-ajahn-01', 'th', 'UCwatpahnanachat'),
  card('si-bhante-01', 'si', 'UCsrilanka'),
  card('ko-sunim-001', 'ko', 'UCjungto'),
  card('th-ajahn-02', 'th', 'UCluangpor'),
  card('zh-jingkong1', 'zh', 'UCamtb'),
  card('en-ajahn-br1', 'en', 'UCbswa'),
  card('zh-jingkong2', 'zh', 'UCamtb'),
  card('vi-thay-0001', 'vi', 'UClangmai'),
  card('zh-fgs-00001', 'zh', 'UCfgs'),
  card('ja-zen-00001', 'ja', 'UCsotozen'),
  card('zh-ddm-00001', 'zh-Hant', 'UCddm'),
  card('th-ajahn-03', 'th', 'UCwatpahnanachat'),
]

test('understands: spoken in the reader\'s language, or a subtitle track in it; English only for English readers', () => {
  assert.ok(understands({ orig_lang: 'zh' }, 'zh'))
  assert.ok(understands({ orig_lang: 'zh' }, 'zh-Hant'), 'spoken Chinese has no script')
  assert.ok(understands({ orig_lang: 'yue' }, 'zh-Hant'), 'Cantonese counts as Chinese, as on the home page')
  assert.ok(understands({ orig_lang: 'th' }, 'th'))
  assert.ok(understands({ orig_lang: 'en' }, 'en'))
  assert.ok(!understands({ orig_lang: 'en' }, 'zh'), 'strict: English is not understood by everyone')
  assert.ok(!understands({ orig_lang: 'en' }, 'th'))
  assert.ok(!understands({ orig_lang: 'pi' }, 'th'), 'Pali chanting is nobody\'s interface language')
  assert.ok(!understands({ orig_lang: null }, 'zh'), 'an unknown spoken language is not understood')
  assert.ok(!understands({ orig_lang: 'und' }, 'en'))
  // subtitle tracks, as public/watch.js tells them apart
  assert.equal(howUnderstood({ orig_lang: 'th', sub_langs: 'th,zh' }, 'zh'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'th', sub_langs: 'th,zh-Hans' }, 'zh'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'th', sub_langs: 'th,zh' }, 'zh-Hant'), null, 'a Simplified track does not serve a Traditional reader')
  assert.equal(howUnderstood({ orig_lang: 'th', sub_langs: 'th,zh-TW' }, 'zh-Hant'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'si', sub_langs: 'si,en' }, 'en'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'zh', sub_langs: 'zh,en' }, 'zh'), 'spoken')
  assert.equal(howUnderstood({ orig_lang: 'ko', sub_langs: '' }, 'zh'), null)
  assert.equal(spokenKey('zh-Hant'), 'zh')
  assert.equal(spokenKey('EN_us'), 'en')
  assert.equal(trackKey('zh-HK'), 'zh-hant')
  assert.equal(trackKey('zh-Hans-CN'), 'zh')
})

test('a zh reader: the best Chinese talks lead, the rest keep their relevance order, nothing dropped', () => {
  const out = forReader(BEGINNERS, 'zh')
  assert.deepEqual(ids(out).slice(0, 3), ['zh-jingkong1', 'zh-jingkong2', 'zh-fgs-00001'])
  assert.deepEqual(ids(out).slice(3), ['th-ajahn-01', 'si-bhante-01', 'ko-sunim-001', 'th-ajahn-02', 'en-ajahn-br1', 'vi-thay-0001', 'zh-ddm-00001', 'ja-zen-00001', 'th-ajahn-03'], 'relevance order; the fourth Chinese talk wins its tie with the Vietnamese one')
  assert.equal(out.length, BEGINNERS.length)
  assert.deepEqual(new Set(ids(out)), new Set(ids(BEGINNERS)))
  // a list cut to one per channel (explain_term, compare_traditions): the head takes other channels first
  assert.deepEqual(ids(forReader(BEGINNERS, 'zh', { perKey: 1 })).slice(0, 3), ['zh-jingkong1', 'zh-fgs-00001', 'zh-ddm-00001'])
  // zh-Hant reads the same spoken Chinese
  assert.deepEqual(ids(forReader(BEGINNERS, 'zh-Hant')).slice(0, 3), ['zh-jingkong1', 'zh-jingkong2', 'zh-fgs-00001'])
})

test('a th reader: the Thai talks lead; with only two of them, the third place goes back to relevance', () => {
  const out = forReader(BEGINNERS, 'th')
  assert.deepEqual(ids(out).slice(0, 3), ['th-ajahn-01', 'th-ajahn-02', 'th-ajahn-03'], 'a second talk of a channel when there are not enough channels')
  const two = forReader(BEGINNERS.slice(0, 11), 'th')
  assert.deepEqual(ids(two).slice(0, 3), ['th-ajahn-01', 'th-ajahn-02', 'si-bhante-01'])
  // ko, vi, ja, en readers each get their own talk first
  for (const [lang, first] of [['ko', 'ko-sunim-001'], ['vi', 'vi-thay-0001'], ['ja', 'ja-zen-00001'], ['en', 'en-ajahn-br1']]) assert.equal(ids(forReader(BEGINNERS, lang))[0], first, lang)
})

test('no understandable candidates: the relevance order stands', () => {
  assert.deepEqual(ids(forReader(BEGINNERS, 'es')), ids(BEGINNERS))
  assert.deepEqual(forReader([], 'zh'), [])
})

test('a talk that gains zh subtitles moves up for a zh reader by itself', () => {
  const before = forReader(BEGINNERS, 'zh')
  assert.ok(ids(before).indexOf('th-ajahn-02') > 3)
  const subtitled = BEGINNERS.map((v) => (v.video_id === 'th-ajahn-02' ? { ...v, sub_langs: 'th,zh' } : v))
  const after = forReader(subtitled, 'zh')
  assert.deepEqual(ids(after).slice(0, 3), ['th-ajahn-02', 'zh-jingkong1', 'zh-jingkong2'], 'in its relevance place among the talks the reader can follow')
  // and only for readers of that track: a Thai reader already heard it, a Korean reader still cannot follow it
  assert.deepEqual(ids(forReader(subtitled, 'ko')).slice(0, 2), ['ko-sunim-001', 'th-ajahn-01'])
})

test('reach and ties: a far-down talk does not lead; an understood talk passes one foreign talk, no more', () => {
  const list = [card('f1', 'th', 'A'), card('f2', 'th', 'B'), card('f3', 'si', 'C'), card('u4', 'zh', 'D'), card('f5', 'ko', 'E'), card('u6', 'zh', 'F')]
  assert.deepEqual(ids(forReader(list, 'zh', { reach: 4 })), ['u4', 'f1', 'f2', 'f3', 'u6', 'f5'], 'u6 is out of reach: it only wins its tie with f5')
  assert.deepEqual(ids(forReader(list, 'zh', { top: 0 })), ['f1', 'f2', 'u4', 'f3', 'u6', 'f5'], 'ties only: each passes the one ahead')
  assert.deepEqual(ids(forReader(list, 'zh', { top: 0, tie: 0 })), ids(list))
  // lift: which understood talks may lead (the search page keeps very short clips out of the head)
  const clip = [card('f1', 'th', 'A'), card('u-clip', 'zh', 'B', { duration_sec: 40 }), card('u3', 'zh', 'C')]
  assert.deepEqual(ids(readerFirst(clip, { understood: (x) => understands(x, 'zh'), lift: (x) => !isClip(x), top: 1 })), ['u3', 'u-clip', 'f1'], 'the clip does not lead, it only wins its tie')
})

test('search page 1: the reader\'s first three survive the page\'s head rules (≤ 2 per channel, none back to back, clips held)', () => {
  // the cached page as every reader gets it, composed by the page's rules (Thai channels lead, a Chinese clip early)
  const page = searchHead([
    card('th-a1', 'th', 'TA'),
    card('si-b1', 'si', 'SB'),
    card('th-a2', 'th', 'TA'),
    card('zh-c1', 'zh', 'ZC', { duration_sec: 45 }),
    card('ko-d1', 'ko', 'KD'),
    card('zh-e1', 'zh', 'ZE'),
    card('th-f1', 'th', 'TF'),
    card('zh-e2', 'zh', 'ZE'),
    card('zh-g1', 'zh', 'ZG'),
    card('si-b2', 'si', 'SB'),
    card('zh-h1', 'zh', 'ZH'),
    card('ko-d2', 'ko', 'KD'),
    card('th-a3', 'th', 'TA'),
    card('zh-i1', 'zh', 'ZI'),
  ], true)
  const zh = searchHead(readerFirst(page, { understood: (x) => understands(x, 'zh'), lift: (x) => !isClip(x), key: (x) => x.channel_id, apart: true }), true)
  assert.deepEqual(ids(zh).slice(0, 3), ['zh-e1', 'zh-g1', 'zh-e2'], 'the best three non-clips; two of one channel are kept apart')
  const first12 = zh.slice(0, 12)
  const per = {}
  for (const v of first12) per[v.channel_id] = (per[v.channel_id] ?? 0) + 1
  assert.ok(Math.max(...Object.values(per)) <= 2, JSON.stringify(per))
  for (let i = 1; i < first12.length; i++) assert.notEqual(first12[i].channel_id, first12[i - 1].channel_id, `back to back at ${i}`)
  assert.ok(ids(zh).indexOf('zh-c1') >= 6, 'the clip still waits for 6 substantial talks')
  assert.deepEqual(new Set(ids(zh)), new Set(ids(page)), 'nothing dropped')
  // two of one channel follow each other among the reader's talks: the next channel takes the third place, not the
  // foreign talk between them (เมตตา for a th reader, as the local copy has it)
  const metta = searchHead([card('th-a1', 'th', 'TA'), card('th-b1', 'th', 'TB'), card('en-x1', 'en', 'EX'), card('th-b2', 'th', 'TB'), card('th-c1', 'th', 'TC'), card('ko-k1', 'ko', 'KK')], true)
  const thRead = (list) => searchHead(readerFirst(list, { understood: (x) => understands(x, 'th'), lift: (x) => !isClip(x), key: (x) => x.channel_id, apart: true }), true)
  assert.deepEqual(ids(thRead(metta)), ['th-a1', 'th-b1', 'th-c1', 'th-b2', 'en-x1', 'ko-k1'], 'and th-b2 wins its tie with the English talk')
  // a page the reader can follow all of keeps its order
  const allThai = searchHead([card('t1', 'th', 'TA'), card('t2', 'th', 'TB'), card('t3', 'th', 'TA'), card('t4', 'th', 'TC'), card('t5', 'th', 'TB')], true)
  assert.deepEqual(ids(thRead(allThai)), ids(allThai))
  // a reader with nothing to follow gets the page as cached: the head rules leave a composed list alone
  assert.deepEqual(ids(searchHead(readerFirst(page, { understood: (x) => understands(x, 'es'), lift: (x) => !isClip(x), key: (x) => x.channel_id, apart: true }), true)), ids(page))
})

/** A D1 stand-in for related(): the entity lookup, then one batch (channel, entities, fill). */
function relatedDb({ channel, entity, fill }) {
  const prepare = (sql) => {
    const stmt = {
      bind: () => stmt,
      all: async () => {
        if (/FROM video_entities ve\s+JOIN entities/.test(sql)) return { results: [{ type: 'topic', slug: 'meditation' }] }
        if (/WHERE channel_id = \?1 AND video_id != \?2/.test(sql)) return { results: channel }
        if (/WHERE ve.type = \?1 AND ve.slug = \?2/.test(sql)) return { results: entity }
        if (/ORDER BY rank_trad DESC/.test(sql)) return { results: fill }
        if (/WHERE v.video_id IN/.test(sql)) return { results: [...channel, ...entity, ...fill].map((r) => ({ ...r, title: r.video_id })) }
        return { results: [] }
      },
    }
    return stmt
  }
  return { prepare, batch: async (stmts) => Promise.all(stmts.map((s) => s.all())) }
}

test('related videos on the watch page: the reader\'s first three, the rest in related order, the same 12 slots', async () => {
  const row = (video_id, orig_lang, channel_id, rank_score = 300, sub_langs = null) => ({ video_id, orig_lang, channel_id, rank_score, sub_langs })
  // a Thai forest talk: its channel, then the same topic from other channels (Chinese ones further down), then the school
  const channel = [row('th-own-0001', 'th', 'UCown', 400), row('th-own-0002', 'th', 'UCown', 390)]
  const entity = [
    ...Array.from({ length: 10 }, (_, i) => row(`th-topic-${String(i).padStart(3, '0')}`, 'th', `UCth${i}`, 380 - i)),
    row('zh-topic-001', 'zh', 'UCzh1', 300),
    row('zh-topic-002', 'zh', 'UCzh2', 290),
    row('en-topic-001', 'en', 'UCen1', 280),
  ]
  const fill = [row('zh-fill-0001', 'zh', 'UCzh3', 200)]
  const db = relatedDb({ channel, entity, fill })
  const near = { school: 'thai-forest', tradition: 'theravada' }
  const plain = await related(db, 'th-watching', 'UCown', 12, near)
  assert.equal(plain.length, 12)
  assert.ok(!ids(plain).includes('zh-topic-001'), 'without a reader: the related order as it was')
  const zh = await related(db, 'th-watching', 'UCown', 12, near, 'zh')
  assert.equal(zh.length, 12)
  assert.deepEqual(ids(zh).slice(0, 3), ['zh-topic-001', 'zh-topic-002', 'zh-fill-0001'])
  assert.deepEqual(ids(zh).slice(3), ids(plain).slice(0, 9), 'then the related order')
  const th = await related(db, 'th-watching', 'UCown', 12, near, 'th')
  assert.deepEqual(ids(th), ids(plain), 'a Thai reader can follow the Thai list as it is')
  const es = await related(db, 'th-watching', 'UCown', 12, near, 'es')
  assert.deepEqual(ids(es), ids(plain), 'nothing to follow: the related order')
  // a Thai talk with zh subtitles is one a zh reader can follow
  const subbed = relatedDb({ channel, entity: entity.map((r) => (r.video_id === 'th-topic-001' ? { ...r, sub_langs: 'th,zh' } : r)), fill })
  assert.deepEqual(ids(await related(subbed, 'th-watching', 'UCown', 12, near, 'zh')).slice(0, 3), ['th-topic-001', 'zh-topic-001', 'zh-topic-002'])
  // the site's own transcript (ai_langs) of a Thai talk: a Spanish reader cannot follow it yet, but it is translated on
  // open, so it leads their list; a zh reader still gets the Chinese talks first, then it
  const aiDb = relatedDb({ channel, entity: entity.map((r) => (r.video_id === 'th-topic-004' ? { ...r, ai_langs: 'subs:th' } : r)), fill })
  assert.equal(ids(await related(aiDb, 'th-watching', 'UCown', 12, near, 'es'))[0], 'th-topic-004')
  assert.deepEqual(ids(await related(aiDb, 'th-watching', 'UCown', 12, near, 'zh')).slice(0, 3), ['zh-topic-001', 'zh-topic-002', 'zh-fill-0001'])
  const zhTr = relatedDb({ channel, entity: entity.map((r) => (r.video_id === 'th-topic-004' ? { ...r, ai_langs: 'subs:th,tr:zh' } : r)), fill })
  assert.deepEqual(ids(await related(zhTr, 'th-watching', 'UCown', 12, near, 'zh')).slice(0, 3), ['th-topic-004', 'zh-topic-001', 'zh-topic-002'], 'a finished zh translation: followable')
})

test('related videos: a large entity\'s list kept in KV gives the same videos, and the next page reads no list of it', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readdirSync, readFileSync } = await import('node:fs')
  const { RELATED_KV_MIN } = await import('./db.ts')
  const sq = new DatabaseSync(':memory:')
  const dir = new URL('../../migrations/', import.meta.url)
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(new URL(f, dir), 'utf8'))
  const vIns = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, orig_lang, tradition, school, rank_score, rank_trad, restricted, live_status, published_at) VALUES (?, ?, ?, 'en', 'theravada', 'thai-forest', ?, ?, ?, 'none', '2025-01-01T00:00:00Z')`)
  const veIns = sq.prepare(`INSERT INTO video_entities (type, slug, video_id, rank_score) VALUES (?, ?, ?, ?)`)
  // a large topic (260 videos), a small text (30), both on the video watched; 40 channels, scores in ties
  const N = 260
  for (let i = 0; i < N; i++) {
    const id = `vid${String(i).padStart(8, '0')}`
    const score = 400 - (i % 37) * 5
    vIns.run(id, `UC${String(i % 40).padStart(22, '0')}`, `Talk ${i}`, score, score, i % 53 === 5 ? 1 : 0)
    veIns.run('topic', 'meditation', id, score)
    if (i % 9 === 0) veIns.run('text', 'metta-sutta', id, score)
  }
  sq.exec(`INSERT INTO channels (channel_id, name) SELECT DISTINCT channel_id, channel_id FROM videos`)
  sq.exec(`INSERT INTO entities (type, slug, name, count) VALUES ('topic', 'meditation', 'Meditation', ${N}), ('text', 'metta-sutta', 'Metta Sutta', 30)`)
  const log = []
  const d1 = {
    prepare: (sql) => {
      const s = (a = []) => ({ bind: (...b) => s(b), all: async () => (log.push(sql), { results: sq.prepare(sql).all(...a).map((r) => ({ ...r })) }) })
      return s()
    },
    batch: async (stmts) => Promise.all(stmts.map((x) => x.all())),
  }
  const kv = new Map()
  const puts = []
  const lists = { get: async (t, s) => kv.get(`${t}:${s}`) ?? null, put: (t, s, rows) => (puts.push(`${t}:${s}`), kv.set(`${t}:${s}`, rows)) }
  const watched = 'vid00000018' // carries both
  const near = { school: 'thai-forest', tradition: 'theravada' }
  const plain = ids(await related(d1, watched, 'UC0000000000000000000018', 12, near, 'en'))
  log.length = 0
  const first = ids(await related(d1, watched, 'UC0000000000000000000018', 12, near, 'en', lists))
  assert.deepEqual(first, plain)
  assert.deepEqual(puts, ['topic:meditation'], `only the entity over ${RELATED_KV_MIN} videos is kept`)
  assert.equal(kv.get('topic:meditation').length, 201, 'its best 201, the watched video among them')
  assert.ok(kv.get('topic:meditation').some((r) => r.video_id === watched))
  assert.ok(!first.includes(watched))
  log.length = 0
  // another video of the same topic: its list from KV, nothing read for it
  const other = 'vid00000027'
  const want = ids(await related(d1, other, 'UC0000000000000000000027', 12, near, 'en'))
  log.length = 0
  assert.deepEqual(ids(await related(d1, other, 'UC0000000000000000000027', 12, near, 'en', lists)), want)
  assert.ok(!log.some((sql) => /ve\.slug = \?2 AND v\.restricted = 0 ORDER BY ve\.rank_score DESC LIMIT 201/.test(sql)), 'the kept list is not read again')
  assert.equal(puts.length, 1)
  // a list that cannot be read from KV is read from D1, as without one
  const broken = { get: async () => { throw new Error('kv down') }, put: () => {} }
  assert.deepEqual(ids(await related(d1, other, 'UC0000000000000000000027', 12, near, 'en', broken)), want)
})

// ---------------------------------------------------------------- ai_langs (migration 0011): what the site stored itself

test('ai_langs: a transcript or finished translation in the reader\'s language is followable; a stored transcript in any language is the weaker signal', async () => {
  const { aiLangs, hasTranscript, transcriptKeys } = await import('./reader-first.ts')
  assert.deepEqual(aiLangs('subs:th,tr:zh,tr:en,tr:zh,junk,tr:,subs:zh-Hant'), { subs: ['th', 'zh-Hant'], tr: ['zh', 'en'] })
  assert.deepEqual(aiLangs(null), { subs: [], tr: [] })
  assert.equal(howUnderstood({ orig_lang: 'th', ai_langs: 'subs:th,tr:zh' }, 'zh'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'th', ai_langs: 'subs:th,tr:zh' }, 'zh-Hant'), null, 'a Simplified translation does not serve a Traditional reader')
  assert.equal(howUnderstood({ orig_lang: 'bo', ai_langs: 'subs:zh-Hant' }, 'zh-Hant'), 'subtitles')
  assert.equal(howUnderstood({ orig_lang: 'th', ai_langs: 'subs:th' }, 'en'), null, 'a Thai transcript alone: not followable in English…')
  assert.ok(hasTranscript({ ai_langs: 'subs:th' }), '…but translated on open, for every reader')
  assert.ok(hasTranscript({ sub_langs: 'en' }))
  assert.ok(!hasTranscript({ ai_langs: 'tr:zh' }), 'a translation without its transcript is not a transcript')
  assert.ok(!hasTranscript({ sub_langs: '', ai_langs: '' }))
  assert.deepEqual(transcriptKeys({ sub_langs: 'en,th', ai_langs: 'subs:th,tr:zh' }), ['th', 'en'], 'the site\'s own transcript first, then the export\'s tracks, once each')
})

test('readerFirst: the talks the reader follows lead, then the translatable ones; nothing changes without the option', async () => {
  const { hasTranscript } = await import('./reader-first.ts')
  const T = { ai_langs: 'subs:th' }
  const list = [card('f1', 'si', 'A'), card('t2', 'th', 'B', T), card('f3', 'ko', 'C'), card('u4', 'zh', 'D'), card('t5', 'th', 'E', T), card('f6', 'my', 'F')]
  const zh = (l, o = {}) => readerFirst(l, { understood: (x) => understands(x, 'zh'), translatable: hasTranscript, key: (x) => x.channel_id, ...o })
  assert.deepEqual(ids(zh(list)), ['u4', 't2', 't5', 'f1', 'f3', 'f6'], 'own language first, then the two translated on open, the rest in rank order')
  assert.deepEqual(ids(forReader(list, 'zh')), ['u4', 'f1', 't2', 'f3', 't5', 'f6'], 'as before without the option')
  // a head full of understood talks: the translatable ones pass nothing in the rest
  const many = [card('f1', 'si', 'A'), card('t2', 'th', 'B', T), card('u3', 'zh', 'C'), card('u4', 'zh', 'D'), card('u5', 'zh', 'E'), card('f6', 'my', 'F'), card('t7', 'th', 'G', T)]
  assert.deepEqual(ids(zh(many)), ['u3', 'u4', 'u5', 'f1', 't2', 'f6', 't7'])
  // apart (the search page): the order they were picked in, understood first
  assert.deepEqual(ids(zh(list, { apart: true })).slice(0, 3), ['u4', 't2', 't5'])
  // a Thai reader follows the Thai talks themselves (spoken), whatever is stored
  assert.deepEqual(ids(readerFirst(list, { understood: (x) => understands(x, 'th'), translatable: hasTranscript, key: (x) => x.channel_id })).slice(0, 2), ['t2', 't5'])
})
