// zh-Hant readers get the Chinese label in Traditional characters (lib/zh-hant.ts, finding F2). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { toHant } = await import('./zh-hant.ts')
const { localized } = await import('./db.ts')

test('Simplified to Traditional: phrases first (云何, 舍利, 头发), Taiwan forms, nothing else touched', () => {
  assert.equal(toHant('正念禅修入门课程第一周'), '正念禪修入門課程第一週')
  assert.equal(toHant('云何应住，云何降伏其心'), '云何應住，云何降伏其心')
  assert.equal(toHant('舍利弗问佛'), '舍利弗問佛')
  assert.equal(toHant('头发与皇后'), '頭髮與皇后')
  assert.equal(toHant('里面的干净衣服'), '裡面的乾淨衣服')
  assert.equal(toHant('般若波罗蜜多心经讲记'), '般若波羅蜜多心經講記')
  assert.equal(toHant('Heart Sutra 心经 2020'), 'Heart Sutra 心經 2020')
  assert.equal(toHant(''), '')
})

test('a zh-Hant card with no stored Traditional title shows the Chinese label converted, as its own (no stand-in)', () => {
  const v = { video_id: 'aaaaaaaaaaa', title: 'Introduction to Mindfulness', title_zh: '正念禅修入门', title_en: 'Introduction to Mindfulness', summary_zh: null, summary_en: null, orig_lang: 'en' }
  assert.deepEqual(localized(v, 'zh-Hant'), { title: '正念禪修入門', summary: null })
  // a stored Traditional title still wins; Simplified readers keep the label as it is
  assert.equal(localized(v, 'zh-Hant', new Map([['aaaaaaaaaaa', { video_id: 'aaaaaaaaaaa', lang: 'zh-Hant', title: '正念入門', summary: null }]])).title, '正念入門')
  assert.equal(localized(v, 'zh').title, '正念禅修入门')
})
