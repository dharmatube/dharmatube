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
