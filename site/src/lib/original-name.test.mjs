// The one name under an entity's name on hero, index and /texts pages (views/components.tsx originalName): the name in
// the original language, never a row of scripts. Bundled with esbuild (a .tsx module). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const out = await build({
  stdin: { contents: "export { originalName } from '../views/components.tsx'", resolveDir: dirname(fileURLToPath(import.meta.url)), loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  logLevel: 'silent',
})
const { originalName } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

const e = (type, tradition, names, school = null) => ({ type, name: names.en ?? Object.values(names)[0], names: JSON.stringify(names), tradition, school })
const heart = e('text', 'mahayana', { en: 'Heart Sutra', zh: '心经', 'zh-Hant': '心經', ja: '般若心経', ko: '반야심경', skt: 'Prajñāpāramitāhṛdaya', bo: 'ཤེས་རབ་སྙིང་པོ' })

test('a text: its source language by tradition, one name only', () => {
  assert.deepEqual(originalName(heart, 'en'), { key: 'skt', text: 'Prajñāpāramitāhṛdaya', lang: 'sa-Latn' })
  assert.equal(originalName(heart, 'zh').text, 'Prajñāpāramitāhṛdaya')
  const dhammapada = e('text', 'theravada', { en: 'Dhammapada', zh: '法句经', skt: 'Dharmapada', pali: 'Dhammapada' })
  // the Pali name is the English one: the Sanskrit is the other original
  assert.equal(originalName(dhammapada, 'en').text, 'Dharmapada')
  assert.equal(originalName(dhammapada, 'zh').text, 'Dhammapada')
  const lamrim = e('text', 'vajrayana', { en: 'Great Treatise', zh: '菩提道次第广论', bo: 'བྱང་ཆུབ་ལམ་རིམ་ཆེན་མོ' })
  assert.equal(originalName(lamrim, 'en').key, 'bo')
  // a text first written in Chinese: its Chinese name, except for a reader who already sees it
  const platform = e('text', 'mahayana', { en: 'Platform Sutra', zh: '六祖坛经', 'zh-Hant': '六祖壇經', ja: '六祖壇経' })
  assert.equal(originalName(platform, 'en').text, '六祖坛经')
  assert.equal(originalName(platform, 'zh'), null)
  assert.equal(originalName(platform, 'zh-Hant'), null)
})

test("a teacher: the name in their own script by school; none when it is the reader's or unknown", () => {
  const thanissaro = e('teacher', 'theravada', { en: 'Thanissaro Bhikkhu', zh: '坦尼沙罗尊者', th: 'ฐานิสสโรภิกขุ' }, 'thai-forest')
  assert.equal(originalName(thanissaro, 'en').text, 'ฐานิสสโรภิกขุ')
  assert.equal(originalName(thanissaro, 'th'), null)
  const shengYen = e('teacher', 'mahayana', { en: 'Sheng Yen', zh: '圣严法师', 'zh-Hant': '聖嚴法師', ja: '聖厳法師' }, 'chan')
  assert.equal(originalName(shengYen, 'en').text, '圣严法师')
  assert.equal(originalName(shengYen, 'zh-Hant'), null)
  const sodargye = e('teacher', 'vajrayana', { en: 'Khenpo Sodargye', zh: '索达吉堪布', bo: 'མཁན་པོ་བསོད་དར་རྒྱས' })
  assert.equal(originalName(sodargye, 'zh').key, 'bo')
  assert.equal(originalName(e('teacher', null, { en: 'Someone', zh: '某人' }), 'en'), null)
})
