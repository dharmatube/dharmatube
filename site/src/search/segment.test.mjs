// Long Chinese, Japanese and Thai sentences (walkthrough 11-28: a whole question found nothing): cut into words with
// Intl.Segmenter, and searched by the rarest few words that occur together when all of them never do (lib/db.ts
// ftsWords, keywordQuery). Short queries are searched exactly as before. Run: node --test src/search/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { ftsQuery, ftsWords, keywordQuery, pickRelaxed, relaxCandidates, segmentTerm, SEGMENT_MAX_TERMS, RELAX_ENOUGH } = await import('../lib/db.ts')

const ZH = '我每天晚上都睡不着觉心里很焦虑有没有法师讲过怎么用正念来面对这种焦虑'
const TH = 'ทำอย่างไรจึงจะหายโกรธเวลาที่มีคนพูดไม่ดีกับเรา'

test('a long sentence without word spaces is cut into words; single characters and filler dropped', () => {
  const zh = ftsWords(ZH)
  assert.equal(zh.segmented, true)
  for (const w of ['焦虑', '正念', '法师', '面对']) assert.ok(zh.words.includes(w), w)
  for (const w of ['我', '都', '很', '有没有', '怎么', '这种']) assert.ok(!zh.words.includes(w), `${w} dropped`)
  assert.ok(zh.words.length <= SEGMENT_MAX_TERMS)
  assert.equal(new Set(zh.words).size, zh.words.length, 'each word once (焦虑 twice in the sentence)')
  const th = ftsWords(TH)
  assert.equal(th.segmented, true)
  assert.ok(th.words.includes('โกรธ') && th.words.includes('พูด'))
  assert.ok(!th.words.includes('ที่') && !th.words.includes('อย่างไร'))
  // every word is still split per character inside its own phrase, as the index is
  assert.match(ftsQuery(ZH), /"焦 虑"/)
  assert.match(ftsQuery(ZH), /"正 念"/)
  assert.doesNotMatch(ftsQuery(ZH), /"我 每 天/, 'not one long phrase any more')
})

test('short queries and spaced languages are searched exactly as before', () => {
  for (const q of ['慈悲', '心經', '阿姜查尊者开示', 'ภาวนา', '如何修习正念']) {
    assert.deepEqual(segmentTerm(q), [q], q)
    assert.equal(ftsWords(q).segmented, false, q)
  }
  assert.equal(ftsQuery('慈悲'), '"慈 悲"')
  assert.equal(ftsQuery('heart sutra'), '"heart" "sutra"*')
  assert.equal(ftsQuery('How can I practice loving-kindness meditation when I feel angry'), '"How" "can" "I" "practice" "loving-kindness" "meditation" "when" "I"')
  assert.equal(ftsWords('thiền định').segmented, false)
})

test('the last word is a prefix from three letters: two letters merge most of a language\'s word lists first', () => {
  assert.equal(ftsQuery('th'), '"th"')
  assert.equal(ftsQuery('om'), '"om"')
  assert.equal(ftsQuery('tea ceremony'), '"tea" "ceremony"*')
  assert.equal(ftsQuery('zen'), '"zen"*')
  assert.equal(ftsQuery('thich nhat han'), '"thich" "nhat" "han"*') // still finds Hạnh (eval-search r08)
  assert.equal(ftsQuery('karma a'), '"karma" "a"')
  assert.equal(ftsQuery('da'), '("da" OR "đa")') // the đ twin, without the prefix too
})

test('relaxed words: the rarest combination with a page of matches, else the one with most, else the rarest word', () => {
  assert.deepEqual(relaxCandidates(5).slice(0, 4), [[0, 1, 2], [0, 1], [0, 2], [1, 2]])
  assert.deepEqual(relaxCandidates(2), [[0, 1]])
  assert.deepEqual(relaxCandidates(1), [])
  const words = ['每天', '不着', '焦虑', '正念', '面对']
  const counts = [5000, 142, 890, 5000, 4117] // ranked by count: 不着, 焦虑, 面对, 每天, 正念 (rarest first)
  // only 焦虑 + 面对 (ranked 1 and 2) reach a page
  const together = (c) => (c.join() === '1,2' ? RELAX_ENOUGH : c.join() === '0,1' ? 3 : 0)
  assert.deepEqual(pickRelaxed(words, counts, together), ['焦虑', '面对'])
  assert.deepEqual(pickRelaxed(words, counts, (c) => (c.join() === '0,1' ? 3 : c.join() === '0,2' ? 5 : 0)), ['不着', '面对'], 'none reaches a page: the most matches')
  assert.deepEqual(pickRelaxed(words, counts, () => 0), ['不着'], 'nothing together: the rarest word')
  assert.equal(pickRelaxed(words, [0, 0, 0, 0, 0], () => 0), null, 'no word occurs anywhere')
})

/** A D1 that answers the relaxation's two statements from per-phrase counts, and records every SQL it is sent. */
function fakeD1(counts, together = {}) {
  const log = []
  const countOf = (m) => (m in together ? together[m] : counts[m] ?? 0)
  return {
    log,
    prepare(sql) {
      return {
        bind(...b) {
          return {
            async first() {
              log.push(sql)
              const row = {}
              const cols = [...sql.matchAll(/AS (\w+)/g)].map((x) => x[1])
              cols.forEach((col, i) => {
                const m = b[i]
                row[col] = col === 'whole' ? (countOf(m) > 0 ? 1 : 0) : countOf(m)
              })
              return row
            },
          }
        },
      }
    },
  }
}

test('keywordQuery: a long question whose words never all meet is searched by its rarest words that do', async () => {
  const counts = { '"焦 虑"': 890, '"正 念"': 5000, '"面 对"': 4117, '"不 着"': 142, '"心 里"': 454, '"法 师"': 5000, '"每 天"': 5000, '"晚 上"': 5000 }
  const db = fakeD1(counts, { '"焦 虑" "面 对"': 36 })
  const got = await keywordQuery(db, ZH)
  assert.equal(got, '焦虑 面对')
  assert.ok(ftsQuery(got) === '"焦 虑" "面 对"')
  assert.equal(db.log.length, 2, 'two statements')
  for (const sql of db.log) assert.doesNotMatch(sql, /LIKE|GLOB/, 'a visitor\'s sentence never goes into a LIKE (D1 50-byte limit)')
  // the whole question matches: searched as it is
  const whole = fakeD1(counts, { [ftsQuery(ZH)]: 3 })
  assert.equal(await keywordQuery(whole, ZH), ZH)
  assert.equal(whole.log.length, 1)
  // short or spaced queries: no statement at all
  const none = fakeD1(counts)
  assert.equal(await keywordQuery(none, '慈悲'), '慈悲')
  assert.equal(await keywordQuery(none, 'loving kindness meditation for anger'), 'loving kindness meditation for anger')
  assert.equal(none.log.length, 0)
  // a failed read keeps the query
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1_ERROR: overloaded') } }) }) }
  assert.equal(await keywordQuery(broken, ZH), ZH)
})

// ---------------------------------------------------------------- Thai, Lao, Burmese, Khmer: a share of the index

test('ftsSample: a phrase of two or more Thai, Lao, Burmese or Khmer letters reads a share of the index', async () => {
  const { ftsSample, ftsRange } = await import('../lib/db.ts')
  assert.equal(ftsSample(ftsQuery('meditation')), 1)
  assert.equal(ftsSample(ftsQuery('心经')), 1) // Han: thousands of characters, each in fewer videos
  assert.equal(ftsSample(ftsQuery('ธ')), 1) // one letter: its list alone, no positions to compare
  assert.equal(ftsSample(null), 1)
  assert.equal(ftsSample(ftsQuery('สติ')), 8) // 3 letters: twice as many, rounded up to a power of two
  assert.equal(ftsSample(ftsQuery('ธรรม')), 8)
  assert.equal(ftsSample(ftsQuery('สมาธิ')), 16)
  assert.equal(ftsSample(ftsQuery('อานาปานสติ')), 32)
  assert.equal(ftsSample(ftsQuery('ဗုဒ္ဓ')), 16) // Burmese
  const th = ftsSample(ftsQuery(TH)) // a cut sentence: all its words' letters (as Intl.Segmenter cuts it), at most 1/64
  assert.ok(th >= 16 && th <= 64, String(th))
  assert.equal(ftsSample(ftsQuery('ธรรม ธรรม ธรรม ธรรม ธรรม ธรรม ธรรม ธรรม ธรรม')), 64)
  assert.equal(ftsSample(ftsQuery('ธรรม meditation')), 8) // the share applies to the whole statement
  assert.equal(ftsRange(1), '')
  assert.equal(ftsRange(8), ' AND rowid >= 8070450532247928832') // the top eighth: 2^63 - 2^63 / 8
})

test('keywordQuery on a Thai sentence: every statement inside the share, the counts scaled', async () => {
  const { ftsSample } = await import('../lib/db.ts')
  const words = ftsWords(TH).words
  const counts = Object.fromEntries(words.map((w, i) => [ftsQuery(w), 10 + i]))
  const db = fakeD1(counts)
  await keywordQuery(db, TH)
  assert.equal(db.log.length, 2)
  const n = BigInt(ftsSample(ftsQuery(TH)))
  const share = String(2n ** 63n - 2n ** 63n / n)
  for (const sql of db.log) for (const m of sql.matchAll(/MATCH \?\d+([^)]*)/g)) assert.ok(m[1].includes(`rowid >= ${share}`), m[0])
})

test('a sampled phrase: only its share of the index, title matches first, no bm25 and nothing past the share', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { readdirSync, readFileSync } = await import('node:fs')
  const db = await import('../lib/db.ts')
  const sq = new DatabaseSync(':memory:')
  const dir = new URL('../../migrations/', import.meta.url)
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(new URL(f, dir), 'utf8'))
  sq.exec(`INSERT INTO channels (channel_id, handle, name, band_rank, score) VALUES ('UCa', '@a', 'A', 0, 1)`)
  const span = 2n ** 63n
  const vIns = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, rank_score, fts_rowid) VALUES (?, 'UCa', ?, ?, ?)`)
  const fIns = sq.prepare(`INSERT INTO video_fts (rowid, title, description, summary_en, summary_zh, title_zh, title_en, entities) VALUES (?, ?, ?, '', '', '', '', '')`)
  // 64 videos spread over the rowid space; every one says ธรรม, the even ones in their titles
  const split = (s) => s.replace(/([฀-๿])/g, ' $1 ').replace(/\s+/g, ' ').trim() // Thai one letter a token, as the exporter
  for (let i = 0; i < 64; i++) {
    const rid = (span / 64n) * BigInt(i) + 12345n
    const title = i % 2 ? `talk ${i}` : `ธรรม ${i}`
    vIns.run(`v${String(i).padStart(10, '0')}`, title, 100 + i, rid)
    fIns.run(rid, split(title), split(`ธรรม talk ${i}`))
  }
  const log = []
  const d1 = {
    prepare: (sql) => ({
      bind: (...a) => ({
        all: async () => (log.push(sql), { results: sq.prepare(sql).all(...a) }),
        first: async () => (log.push(sql), sq.prepare(sql).get(...a) ?? null),
      }),
    }),
  }
  const rows = await db.searchVideos(d1, 'ธรรม', { limit: 24, offset: 0 })
  // 1/8 of the space (its top eighth): the last 8 of the 64 videos; the titles that say it first, each group by rank_score
  assert.deepEqual(rows.map((v) => Number(v.video_id.slice(1))), [62, 60, 58, 56, 63, 61, 59, 57])
  for (const sql of log) assert.doesNotMatch(sql, /bm25/)
  // a filtered search on it stops at its share too: no count of every match, no pass over every match
  log.length = 0
  const filtered = await db.searchVideos(d1, 'ธรรม', { tradition: 'theravada', sizes: { tradition: 10 }, limit: 24, offset: 0 })
  assert.equal(filtered.length, 0)
  assert.equal(log.length, 2)
  assert.ok(log.every((sql) => /rowid >= 8070450532247928832/.test(sql)), 'every statement stays in the share')
  // an English word is searched as before: bm25 over its matches
  log.length = 0
  assert.equal((await db.searchVideos(d1, 'talk', { limit: 24, offset: 0 })).length, 24)
  assert.match(log[0], /bm25/)
  assert.doesNotMatch(log[0], /rowid >= /)
})
