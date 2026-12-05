// Unit-style checks for src/ai/text.ts (no framework). Run: node src/ai/text.test.mjs  (Node 22.6+ strips types)
import assert from 'node:assert/strict'
import {
  canonLang, chapterMoments, chunk, cleanLines, estTokens, extractKeywords, findMoments, fmtTs, guardQuotes, numberLines, parseCitations, parseNumbered, parseTs,
  parseVideoCites, plainText, transcriptForPrompt,
} from './text.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const lines = Array.from({ length: 300 }, (_, i) => ({ s: i * 4000 + (i % 3) * 250, d: 3500, t: `line ${i + 1} about the four noble truths` }))

test('timestamps', () => {
  assert.equal(fmtTs(754000), '12:34')
  assert.equal(fmtTs(3723000), '1:02:03')
  assert.equal(fmtTs(5000), '0:05')
  assert.equal(parseTs('12:34'), 754000)
  assert.equal(parseTs('1:02:03'), 3723000)
  assert.equal(parseTs('75:10'), 4510000)
  assert.equal(parseTs('1:75'), null)
  assert.equal(parseTs('abc'), null)
})

test('cleanLines keeps watch.js indexes', () => {
  const raw = [{ s: 0, t: 'a' }, null, { s: 'x', t: 'b' }, { s: 10, t: 5 }, { s: 20 }]
  assert.deepEqual(cleanLines(raw).map((l) => l.t), ['a', '5', ''])
})

test('chunk + numberLines', () => {
  const ch = chunk(lines, 40)
  assert.equal(ch.length, 8)
  assert.equal(ch[7].length, 20)
  assert.equal(numberLines(['a\nb', 'c']), '[1] a b\n[2] c')
})

test('parseNumbered: exact, shuffled, wrapped, missing, junk', () => {
  assert.deepEqual(parseNumbered('[1] uno\n[2] dos\n[3] tres', 3), ['uno', 'dos', 'tres'])
  assert.deepEqual(parseNumbered('[2] dos\n[1] uno', 2), ['uno', 'dos'])
  assert.deepEqual(parseNumbered('Here you go:\n[1] uno\n  continues\n[3] tres', 3), ['uno continues', null, 'tres'])
  assert.deepEqual(parseNumbered('1. uno\n2) dos\n3: tres', 3), ['uno', 'dos', 'tres'])
  assert.deepEqual(parseNumbered('```\n[1] 一\n[2] 二\n```', 2), ['一', '二'])
  assert.deepEqual(parseNumbered('[1] a\n[1] dup\n[9] out of range', 2), ['a', null])
  assert.deepEqual(parseNumbered('[1]\n[2] b', 2), ['', 'b'])
})

test('transcriptForPrompt: under budget = everything', () => {
  const r = transcriptForPrompt(lines.slice(0, 20), 6000)
  assert.equal(r.sampled, false)
  assert.equal(r.text.split('\n').length, 20)
  assert.match(r.text, /^\[0:00\] line 1/)
})

test('transcriptForPrompt: over budget = head + evenly sampled blocks, in order', () => {
  const long = Array.from({ length: 3000 }, (_, i) => ({ s: i * 3000, t: `sentence number ${i} with some words about mindfulness and the breath` }))
  const r = transcriptForPrompt(long, 6000)
  assert.equal(r.sampled, true)
  assert.ok(r.tokens <= 6000, `tokens ${r.tokens}`)
  const rows = r.text.split('\n')
  assert.match(rows[0], /^\[0:00\] sentence number 0 /)
  const idx = rows.filter((x) => x !== '…').map((x) => Number(/number (\d+)/.exec(x)[1]))
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i] > idx[i - 1], 'chronological')
  assert.ok(idx.at(-1) > 2700, `reaches the end (last ${idx.at(-1)})`)
  assert.ok(rows.includes('…'))
  const headLen = idx.findIndex((v, i) => v !== i)
  assert.ok(headLen > 50, `head ${headLen}`)
})

test('parseCitations: snap, ranges, dedupe, out of range', () => {
  const ans = 'First [0:04] then [0:08–0:12] and again [0:04]. Hour mark [1:00:00]. Also [9:59:59].'
  const c = parseCitations(ans, lines)
  assert.equal(c.length, 2) // duplicate [0:04] and the two past-the-end stamps are dropped
  assert.deepEqual(c.map((x) => x.i), [1, 2])
  assert.equal(c[0].t_ms, 4250)
  assert.equal(c[0].label, '0:04')
  assert.equal(c[0].ref, '0:04')
  assert.equal(c[1].ref, '0:08')
  assert.equal(parseCitations('no stamps', lines).length, 0)
  assert.equal(parseCitations('[0:01]', []).length, 0)
})

test('parseVideoCites: groups, unknown ids, order', () => {
  const allowed = new Set(['AAAAAAAAAAA', 'BBBBBBBBBBB'])
  const r = parseVideoCites('See [v:BBBBBBBBBBB] and [v:AAAAAAAAAAA, v:ZZZZZZZZZZZ] or [v:ZZZZZZZZZZZ] .', allowed)
  assert.deepEqual(r.ids, ['BBBBBBBBBBB', 'AAAAAAAAAAA'])
  assert.equal(r.answer, 'See [v:BBBBBBBBBBB] and [v:AAAAAAAAAAA] or.')
})

test('extractKeywords: en / zh / ja / ko / fr / vi / th', () => {
  assert.deepEqual(extractKeywords('How did Ajahn Chah’s teaching change Western monks in the 1970s?'), ['ajahn', 'chah', 'western', '1970s'])
  assert.deepEqual(extractKeywords('虚云的禅七是怎么来的'), ['虚云', '禅七'])
  assert.deepEqual(extractKeywords('Nagarjuna的空性有哪些传承'), ['nagarjuna', '空性'])
  assert.deepEqual(extractKeywords('般若心経の意味について教えて'), ['般若心経', '意味'])
  assert.deepEqual(extractKeywords('반야심경의 역사를 알려줘'), ['반야심경', '역사'])
  assert.deepEqual(extractKeywords("Qu'est-ce que le vide chez Nagarjuna ?"), ['vide', 'chez', 'nagarjuna'])
  assert.deepEqual(extractKeywords('vô thường là gì'), ['vô', 'thường'])
  assert.deepEqual(extractKeywords('what is it?'), [])
  assert.ok(extractKeywords('a b c d e f g h Bodhidharma Nagarjuna Vasubandhu Santideva Tsongkhapa').length <= 4)
})

test('extractKeywords: Thai and Burmese words survive their combining marks and have no spaces to split on', () => {
  const th = extractKeywords('ปัญญาคืออะไร')
  assert.ok(th.includes('ปัญญา'), th.join('|'))
  assert.ok(!th.includes('คือ'))
  const my = extractKeywords('မဟာစည်ဆရာတော် ဟောကြားသည်')
  assert.ok(my.some((k) => k.includes('ဆရာတော်')), my.join('|'))
})

test('canonLang: zh and zh-Hant stay different; nothing merges on the hyphen', () => {
  assert.equal(canonLang('zh'), 'zh')
  assert.equal(canonLang('zh-Hant'), 'zh-Hant')
  assert.equal(canonLang('zh-hant-TW'), 'zh-Hant')
  assert.equal(canonLang('zh-TW'), 'zh-Hant')
  assert.equal(canonLang('zh_HK'), 'zh-Hant')
  assert.equal(canonLang('zh-CN'), 'zh')
  assert.equal(canonLang('zh-Hans'), 'zh')
  assert.equal(canonLang('zh-Hans-SG'), 'zh')
  assert.equal(canonLang('en-US'), 'en')
  assert.equal(canonLang('pt-BR'), 'pt')
  assert.equal(canonLang(''), '')
  assert.equal(canonLang(null), '')
})

// a real model writing these languages numbers its lines every way there is
test('alignment holds on Thai and Burmese lines', () => {
  const thai = ['ความทุกข์เกิดจากตัณหา', 'เมื่อเห็นตามความเป็นจริง', 'จิตก็ปล่อยวาง']
  const burmese = ['ဒုက္ခကို သိရမယ်', 'သမုဒယကို ပယ်ရမယ်', 'နိရောဓကို မျက်မှောက်ပြုရမယ်']
  for (const set of [thai, burmese]) {
    assert.equal(numberLines(set), set.map((t, i) => `[${i + 1}] ${t}`).join('\n'))
    assert.deepEqual(parseNumbered(numberLines(set), 3), set, 'round trip keeps the marks')
    const reversed = [...set].map((t, i) => `[${i + 1}] ${t}`).reverse().join('\n')
    assert.deepEqual(parseNumbered(reversed, 3), set, 'shuffled lines go back in order')
  }
  assert.deepEqual(parseNumbered('[๑] หนึ่ง\n[๒] สอง\n[๓] สาม', 3), ['หนึ่ง', 'สอง', 'สาม'], 'Thai digits')
  assert.deepEqual(parseNumbered('[၁] တစ်\n[၂] နှစ်\n[၃] သုံး', 3), ['တစ်', 'နှစ်', 'သုံး'], 'Burmese digits')
  assert.deepEqual(parseNumbered('๑. หนึ่ง\n๒) สอง', 2), ['หนึ่ง', 'สอง'])
  assert.deepEqual(parseNumbered('【1】一\n［２］二\n（3）三', 3), ['一', '二', '三'], 'full-width brackets and digits')
  assert.deepEqual(parseNumbered('[1] ทุกข์\nต่อบรรทัด\n[3] สาม', 3), ['ทุกข์ ต่อบรรทัด', null, 'สาม'], 'a wrapped line joins its number; a missing one stays missing')
  assert.deepEqual(parseNumbered('[1] ဒုက္ခ။\n[2] သမုဒယ။', 2), ['ဒုက္ခ။', 'သမုဒယ။'], 'Burmese full stop is text')
})

test('video cites with timestamps: only moments a tool showed', () => {
  const allowed = new Set(['AAAAAAAAAAA', 'BBBBBBBBBBB'])
  const moments = new Set(['AAAAAAAAAAA@12:34'])
  const r = parseVideoCites('See [v:AAAAAAAAAAA@12:34], [v:AAAAAAAAAAA@59:59] and [v:BBBBBBBBBBB@1:00:00] or [v:ZZZZZZZZZZZ@1:00].', allowed, moments)
  assert.deepEqual(r.ids, ['AAAAAAAAAAA', 'BBBBBBBBBBB'])
  assert.equal(r.answer, 'See [v:AAAAAAAAAAA@12:34], [v:AAAAAAAAAAA] and [v:BBBBBBBBBBB] or.', 'an invented time goes, the video stays')
  assert.equal(parseVideoCites('[v:AAAAAAAAAAA@1:02:03, v:BBBBBBBBBBB]', allowed).answer, '[v:AAAAAAAAAAA@1:02:03][v:BBBBBBBBBBB]', 'no moments set: no check')
})

test('guardQuotes: an invented teacher quote goes, the rest stays', () => {
  const evidence = 'The Heart Sutra — Thich Nhat Hanh. Form is emptiness and emptiness is form, he recites.'
  const fake = guardQuotes('Start with [v:AAAAAAAAAAA]. Thich Nhat Hanh said: "Let go of everything and you will be at peace forever." Then see [v:BBBBBBBBBBB].', evidence)
  assert.equal(fake.removed, 1)
  assert.ok(!/peace forever/.test(fake.answer))
  assert.match(fake.answer, /Start with \[v:AAAAAAAAAAA\]/)
  assert.match(fake.answer, /Then see \[v:BBBBBBBBBBB\]/)
  assert.equal(guardQuotes('He recites "form is emptiness and emptiness is form" at the start.', evidence).removed, 0, 'words the tools showed may stay')
  assert.equal(guardQuotes('The word “emptiness” comes up, and 「空性」 too.', evidence).removed, 0, 'a term in quotes is not a quotation')
  const zh = guardQuotes('先看这条。一行禅师说过：「放下一切，你就永远自在了。」再看另一条。', evidence)
  assert.equal(zh.removed, 1)
  assert.ok(!zh.answer.includes('放下一切'))
  assert.ok(zh.answer.includes('再看另一条'))
  assert.equal(guardQuotes('', evidence).answer, '')
  assert.equal(guardQuotes('He wrote “Is there any self at all in this?”, and then went on [v:AAAAAAAAAAA].', evidence).answer, '', 'a sentence carries on after the quote, and goes as a whole')
  assert.equal(guardQuotes('A plain answer with no quotes.', '').removed, 0)
})

test('moments: transcript lines and chapter lines that contain the subject', () => {
  const tl = [
    { s: 0, t: 'welcome everyone' },
    { s: 60_000, t: 'today the Heart Sutra' },
    { s: 65_000, t: 'the heart sutra again, too soon' },
    { s: 200_000, t: '般若 comes next' },
    { s: 900_000, t: 'heart sutra once more' },
  ]
  assert.deepEqual(findMoments(tl, ['heart sutra', '般若']).map((m) => m.label), ['1:00', '3:20'])
  assert.deepEqual(findMoments(tl, ['heart sutra'], 3).map((m) => m.label), ['1:00', '15:00'], 'at least 30 s apart')
  assert.deepEqual(findMoments(tl, ['zzz']), [])
  assert.deepEqual(findMoments(tl, ['a']), [], 'one letter is no needle')
  const ch = chapterMoments('Intro text\n0:00 Opening\n12:34 Emptiness in the Heart Sutra\n1:02:03 Questions', ['emptiness'])
  assert.deepEqual(ch.map((m) => [m.label, m.ms]), [['12:34', 754000]])
  assert.deepEqual(chapterMoments(null, ['x']), [])
})

test('estTokens + plainText', () => {
  assert.equal(estTokens('abcd'), 1)
  assert.equal(estTokens('法师'), 3)
  assert.equal(estTokens('ปัญญา'), 3, 'Thai costs more than the Latin rate')
  assert.equal(plainText('## Title\n**bold** text\n\n\n\nmore'), 'Title\nbold text\n\nmore')
})

console.log(`\n${n} tests passed`)
