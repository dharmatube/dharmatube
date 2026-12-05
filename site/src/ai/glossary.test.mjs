// Checks for the glossary matcher, no framework. Run: node src/ai/glossary.test.mjs
// Most cases use the real generated data; the ones about what the data must not do use small rows of their own.
import assert from 'node:assert/strict'
import './test-setup.mjs'

const { createMatcher, findTerms, fold, glossaryBlock, guessLang, lookupEntry, queryVariants, renderingOf, spellingsOf, GLOSSARY_VERSION } = await import('./glossary.ts')

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}
const slugs = (hits) => hits.map((h) => h.slug)
const hit = (hits, slug) => hits.find((h) => h.slug === slug)

// slug, kind, zh|zh-Hant|en|ja|ko|vi|th|es, skt, pali, nomatch, extra, gloss_en, gloss_zh
const row = (slug, kind, r, skt = '', pali = '', nomatch = '', extra = '') => [slug, kind, r.join('|'), skt, pali, nomatch, extra, '', ''].join('\t')

test('version is stamped', () => assert.match(GLOSSARY_VERSION, /^[0-9a-f]{10}|empty$/))

// ---------------------------------------------------------------- Latin

test('Latin: diacritic-insensitive and case-insensitive both ways', () => {
  assert.ok(hit(findTerms(['Prajna is the sixth one.'], 'zh'), 'prajna'), 'Prajna finds prajñā')
  assert.ok(hit(findTerms(['the sixth is prajñā'], 'zh'), 'prajna'))
  assert.ok(hit(findTerms(['PRAJÑĀ'], 'zh'), 'prajna'))
  assert.equal(hit(findTerms(['Prajna'], 'zh'), 'prajna').rendering, '般若')
  assert.equal(fold('Thích Nhất Hạnh'), 'thich nhat hanh')
  assert.ok(hit(findTerms(['a talk by Thich Nhat Hanh'], 'ja'), 'thich-nhat-hanh'))
})

test('Latin: word boundaries; a plural ends a key', () => {
  assert.ok(hit(findTerms(['the law of karma and rebirth'], 'zh'), 'karma'))
  assert.equal(hit(findTerms(['the karmapa spoke'], 'zh'), 'karma'), undefined, 'karma is not inside karmapa')
  assert.ok(hit(findTerms(['the karmapa spoke'], 'zh'), 'karmapa'))
  assert.equal(hit(findTerms(['the commander spoke'], 'zh'), 'karma'), undefined, 'comma is not inside commander')
  assert.ok(hit(findTerms(['many bodhisattvas came'], 'zh'), 'bodhisattva'))
  assert.equal(hit(findTerms(['satisfied'], 'zh'), 'sati'), undefined)
})

test('Latin: comma is karma only where the glossary says so, flagged as a variant', () => {
  const real = hit(findTerms(['you reap the comma you sow'], 'zh'), 'karma')
  assert.ok(real, 'the glossary lists comma as an alias of karma')
  assert.equal(real.variant, true)
  assert.equal(real.caution, true)
  assert.equal(hit(findTerms(['the law of karma'], 'zh'), 'karma').variant, false)
  // the same sentence against a glossary that does not list it: no fuzzy matching, nothing found
  const m = createMatcher([row('karma', 't', ['业', '業', 'karma', '業', '업', 'nghiệp', 'กรรม', 'karma'], 'karma', 'kamma')])
  assert.deepEqual(m.find(['you reap the comma you sow, put a comma here'], 'zh'), [])
  assert.equal(m.find(['karma'], 'zh')[0].rendering, '业')
})

test('Latin: ordinary words are found, marked, and rank last', () => {
  const shine = hit(findTerms(['the sun will shine'], 'zh'), 'shamatha')
  if (shine) assert.equal(shine.weak, true)
  const m = createMatcher([row('prajna', 't', ['般若', '般若', 'wisdom', '般若', '반야', 'bát nhã', 'ปัญญา', 'sabiduría'], 'prajñā'), row('bodhi', 't', ['菩提', '菩提', 'bodhi', '菩提', '보리', '', '', ''])], 'wisdom')
  const hits = m.find(['wisdom and bodhi'], 'zh', 1)
  assert.deepEqual(slugs(hits), ['bodhi'], 'a capped list keeps the real term')
  assert.equal(m.find(['wisdom'], 'zh')[0].weak, true)
})

test('Latin: too short to mean anything is not a key', () => {
  assert.deepEqual(slugs(findTerms(['but then the man and his son went to a tin shop'], 'en')).filter((s) => ['upadana', 'conceit'].includes(s)), [])
  const m = createMatcher([row('x', 't', ['', '', 'as', '', '', '', '', ''], 'ani')])
  assert.deepEqual(m.find(['as ani said'], 'en'), [])
})

// ---------------------------------------------------------------- Vietnamese: marks count

test('Vietnamese: compared with marks, only in Vietnamese lines, no bare syllables', () => {
  const m = createMatcher([
    row('buddha', 't', ['佛', '佛', 'Buddha', '仏', '부처', 'Phật', 'พระพุทธเจ้า', 'Buda'], 'buddha'),
    row('citta', 't', ['心', '心', 'mind', '心', '마음', 'tâm', 'จิต', 'mente'], 'citta'),
    row('emptiness', 't', ['空性', '空性', 'emptiness', '空', '공', 'tánh Không', 'สุญญตา', 'vacuidad'], 'śūnyatā'),
  ])
  assert.equal(m.find(['Đức Phật dạy rằng'], 'zh')[0]?.slug, 'buddha')
  assert.deepEqual(m.find(['đã phát hành rồi'], 'zh'), [], 'phát is not Phật')
  assert.deepEqual(m.find(['quan tâm đến trung tâm'], 'zh'), [], 'bare tâm is everywhere in Vietnamese')
  assert.equal(m.find(['nói về tánh Không hôm nay'], 'zh')[0]?.slug, 'emptiness')
  assert.deepEqual(m.find(['không biết gì cả'], 'zh'), [], 'không alone means "not"')
  assert.deepEqual(m.find(['Tanh khong is printed here'], 'zh', 24, { sourceLang: 'en' }), [], 'no Vietnamese key in an English line')
})

test('Spanish keys stay in Spanish lines, unless the word is shared', () => {
  const m = createMatcher([row('faith', 't', ['信', '信', 'faith', '信', '믿음', 'tín', 'ศรัทธา', 'fe']), row('karma', 't', ['业', '業', 'karma', '業', '업', 'nghiệp', 'กรรม', 'karma'], 'karma')])
  assert.deepEqual(slugs(m.find(['La fe del discípulo'], 'zh')), ['faith'])
  assert.deepEqual(m.find(['Fe is the symbol for iron'], 'zh'), [])
  assert.deepEqual(slugs(m.find(['el karma'], 'en', 24, { sourceLang: 'es' })), ['karma'])
  assert.deepEqual(slugs(m.find(['karma again'], 'zh', 24, { sourceLang: 'en' })), ['karma'], 'a key shared with English has no gate')
})

// ---------------------------------------------------------------- Han and kana

test('Han: longest match first, no boundaries, no single characters', () => {
  const hits = findTerms(['今天讲般若波羅蜜多心经的意思'], 'en')
  assert.ok(hit(hits, 'prajnaparamita') || hit(hits, 'heart-sutra'), slugs(hits).join())
  assert.equal(hit(hits, 'prajna'), undefined, '般若 inside 般若波羅蜜多 is not a separate hit')
  assert.ok(hit(findTerms(['般若的意思'], 'en'), 'prajna'))
  assert.deepEqual(findTerms(['空'], 'en'), [], '空 alone means too many things')
  assert.deepEqual(findTerms(['法'], 'en'), [])
  const m = createMatcher([row('prajna', 't', ['般若', '般若', 'wisdom', '般若', '', '', '', '']), row('pp', 't', ['般若波罗蜜多', '般若波羅蜜多', 'perfection of wisdom', '', '', '', '', ''])])
  assert.deepEqual(slugs(m.find(['般若波羅蜜多，然后是般若'], 'en')), ['pp', 'prajna'])
  assert.equal(m.find(['般若波羅蜜多'], 'en')[0].count, 1)
})

test('老师 in a Chinese line is a teacher, not roshi; 老師 in a Japanese line is roshi', () => {
  assert.equal(hit(findTerms(['老师今天讲课，同学们'], 'en'), 'roshi'), undefined)
  assert.equal(hit(findTerms(['這位老師講得很好'], 'en', 24, { sourceLang: 'zh-Hant' }), 'roshi'), undefined)
  assert.ok(hit(findTerms(['鈴木老師の話を聞きました'], 'en'), 'roshi'))
  assert.equal(hit(findTerms(['鈴木老師の話を聞きました'], 'en'), 'roshi').rendering, 'roshi')
})

test('Kana: katakana needs katakana boundaries; short hiragana is not a key', () => {
  assert.equal(hit(findTerms(['新しいグループを作りました'], 'en'), 'guru'), undefined, 'グル in グループ')
  assert.ok(hit(findTerms(['私のグルは言いました'], 'en'), 'guru'))
  assert.deepEqual(findTerms(['ぜんぜん大丈夫'], 'en').filter((h) => h.slug === 'zen'), [])
  assert.ok(hit(findTerms(['カルマについて'], 'en'), 'karma'))
})

// ---------------------------------------------------------------- Hangul, Thai, Burmese, Tibetan

test('Hangul: particles attach, single syllables never match, two need a word start and a known tail', () => {
  assert.ok(hit(findTerms(['반야를 설명합니다'], 'en'), 'prajna'), 'particle after the term')
  assert.ok(hit(findTerms(['반야심경은 짧습니다'], 'en'), 'heart-sutra') ?? hit(findTerms(['반야심경은 짧습니다'], 'en'), 'prajna'))
  assert.deepEqual(findTerms(['공을 던졌어요'], 'en').filter((h) => h.slug === 'emptiness'), [], '공 alone is also a ball')
  assert.equal(hit(findTerms(['이 사진을 보시면 알 수 있습니다'], 'en'), 'dana'), undefined, '보시면 is "if you look"')
  assert.ok(hit(findTerms(['보시를 실천합니다'], 'en'), 'dana'))
})

test('Thai: whole words only for short keys', () => {
  assert.ok(hit(findTerms(['ผลของกรรมคือสิ่งที่เราทำ'], 'en'), 'karma'))
  assert.equal(hit(findTerms(['กิจกรรมของเรา'], 'en'), 'karma'), undefined, 'activity')
  assert.equal(hit(findTerms(['กรรมการบริษัท'], 'en'), 'karma'), undefined, 'committee')
  assert.equal(hit(findTerms(['ธรรมชาติสวยงาม'], 'en'), 'dharma'), undefined, 'nature')
  assert.ok(hit(findTerms(['ฝึกสมาธิและสติทุกวัน'], 'en'), 'samadhi'))
  assert.ok(hit(findTerms(['นิพพานคือความสงบ'], 'en'), 'nirvana'))
  assert.equal(guessLang('ธรรม'), 'th')
})

test('Burmese: found inside a line, ends on a syllable', () => {
  const hits = findTerms(['မဟာစည်ဆရာတော် ဟောကြားသည်'], 'en')
  assert.ok(hit(hits, 'mahasi-sayadaw') ?? hits.length, slugs(hits).join())
  const m = createMatcher([row('kamma', 't', ['业', '業', 'karma', '', '', '', '', ''], '', '', '', 'ကံ|ဟော')])
  assert.deepEqual(slugs(m.find(['ကံကြီးသည်'], 'en')), ['kamma'])
  assert.deepEqual(m.find(['ကံ့သည်'], 'en'), [], 'a mark follows: another syllable')
  assert.deepEqual(slugs(m.find(['ဟောကြားသည်'], 'en')), ['kamma'])
  assert.deepEqual(m.find(['ဟောင်းသည်'], 'en'), [], 'င with its asat closes the syllable, so the key stopped mid-syllable')
})

test('Tibetan: whole syllables, at least two', () => {
  assert.ok(hit(findTerms(['སྟོང་པ་ཉིད་ཀྱི་དོན'], 'en'), 'emptiness'))
  assert.equal(hit(findTerms(['ཁོང་ལས་ཐོན་པ'], 'en'), 'karma'), undefined, 'ལས also means "from"')
  const m = createMatcher([row('emptiness', 't', ['空性', '', 'emptiness', '', '', '', '', ''], '', '', '', 'སྟོང་པ་ཉིད')])
  assert.deepEqual(m.find(['ཀསྟོང་པ་ཉིད'], 'en'), [], 'not the end of another syllable')
  assert.deepEqual(slugs(m.find(['སྟོང་པ་ཉིད།'], 'en')), ['emptiness'])
})

// ---------------------------------------------------------------- targets

test('zh and zh-Hant are separate columns; a missing term stays out, a missing teacher keeps a name', () => {
  assert.equal(hit(findTerms(['karma'], 'zh'), 'karma').rendering, '业')
  assert.equal(hit(findTerms(['karma'], 'zh-Hant'), 'karma').rendering, '業')
  assert.equal(hit(findTerms(['the ajahn said'], 'es'), 'ajahn').rendering, 'Ajahn')
  assert.deepEqual(findTerms(['karma'], 'zh-TW'), [], 'unknown code: nothing, and no splitting on the hyphen')
  assert.deepEqual(findTerms(['karma'], 'fr'), [])
  const m = createMatcher([
    row('only-zh', 't', ['只简', '', 'simple term', '', '', '', '', '']),
    row('teacher', 'p', ['某法师', '', 'Some Teacher', '', '', '', '', '']),
  ])
  assert.equal(m.find(['simple term'], 'zh')[0].rendering, '只简')
  assert.deepEqual(m.find(['simple term'], 'zh-Hant'), [], 'no fallback to Simplified')
  assert.equal(m.find(['Some Teacher'], 'zh-Hant')[0].rendering, 'Some Teacher', 'a name in Latin beats Simplified in a Traditional subtitle')
})

test('max caps the list; hits come back in order of appearance', () => {
  const hits = findTerms(['nirvana then samsara then bodhicitta then karma then sangha'], 'zh', 3)
  assert.equal(hits.length, 3)
  const all = findTerms(['nirvana then samsara'], 'zh')
  assert.deepEqual(slugs(all), ['nirvana', 'samsara'])
  assert.deepEqual(findTerms([], 'zh'), [])
  assert.deepEqual(findTerms([''], 'zh'), [])
})

test('tolerates odd rows', () => {
  const m = createMatcher(['', 'no-tabs-here', 'x\tt', row('ok', 't', ['正常', '', '', '', '', '', '', ''])])
  assert.equal(m.find(['这很正常'], 'zh')[0].slug, 'ok')
  assert.deepEqual(createMatcher([]).find(['karma'], 'zh'), [])
})

// ---------------------------------------------------------------- lookups and prompt text

test('lookup: slug, any spelling, or a term inside a question', () => {
  assert.equal(lookupEntry('karma').slug, 'karma')
  assert.equal(lookupEntry('業').slug, 'karma', 'exact lookup takes single characters: someone typed exactly that')
  assert.equal(lookupEntry('heart-sutra')?.slug ?? lookupEntry('Heart Sutra')?.slug, lookupEntry('心经')?.slug)
  assert.equal(lookupEntry('how do traditions teach prajñā?').slug, 'prajna')
  assert.equal(lookupEntry('zzzz'), null)
  const e = lookupEntry('karma')
  assert.equal(renderingOf(e, 'zh-Hant'), '業')
  assert.ok(spellingsOf(e).includes('karma'))
  assert.ok(e.gloss_en.length > 10)
})

test('query variants cross languages', () => {
  const v = queryVariants('ปัญญาคืออะไร')
  assert.ok(v.includes('般若'), v.join())
  assert.ok(v.includes('wisdom'))
  assert.deepEqual(queryVariants('zzzz'), [])
})

test('prompt block marks what needs care', () => {
  assert.equal(glossaryBlock([], 'Thai'), '')
  const b = glossaryBlock(findTerms(['prajna and comma'], 'zh'), 'Simplified Chinese')
  assert.match(b, /prajñā → 般若/)
  assert.match(b, /comma.*→ 业.*mishearing/)
})

test('fast enough for a Worker: index + a 40-line chunk', () => {
  const big = Array.from({ length: 40 }, (_, i) => `line ${i} about karma, emptiness and 般若波羅蜜多 and the teacher Ajahn Chah, ปัญญา 반야를`)
  const t0 = performance.now()
  for (let i = 0; i < 20; i++) findTerms(big, 'zh')
  const ms = (performance.now() - t0) / 20
  console.log(`   ${ms.toFixed(2)} ms per chunk`)
  assert.ok(ms < 25, `${ms} ms`)
})

console.log(`\n${n} tests passed`)
