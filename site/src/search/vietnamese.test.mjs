// Vietnamese typed without accents (finding F9 of the AI audit): the meaning search gets the glossary's accents back,
// and the keyword search matches đ for d. Run: node --test src/search/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { restoreVietnamese } = await import('../ai/glossary.ts')
const { ftsQuery } = await import('../lib/db.ts')

test('accents come back where a run of words is a glossary term of two syllables or more', () => {
  assert.equal(restoreVietnamese('thien hanh cho nguoi moi'), 'thiền hành cho nguoi moi')
  assert.equal(restoreVietnamese('Quan niem hoi tho'), 'quán niệm hơi thở')
  assert.equal(restoreVietnamese('phat a di da'), 'phật a di đà')
  assert.equal(restoreVietnamese('thien'), null, 'one syllable is too ambiguous (thiền, thiện)')
  assert.equal(restoreVietnamese('thiền hành'), null, 'typed with accents: left alone')
  assert.equal(restoreVietnamese('metta meditation'), null)
})

test('a word that starts with d also matches đ when the query has no accents; nothing else changes', () => {
  assert.equal(ftsQuery('dao phat'), '("dao" OR "đao") AND "phat"*')
  assert.equal(ftsQuery('phat dao'), '"phat" AND ("dao"* OR "đao"*)')
  assert.equal(ftsQuery('thien hanh cho nguoi moi'), '"thien" "hanh" "cho" "nguoi" "moi"*')
  assert.equal(ftsQuery('đạo phật'), '"đạo" "phật"*')
  assert.equal(ftsQuery('metta'), '"metta"*')
})
