// Unit checks for the agent (no framework, no network, no model). Run: node src/ai/agent.test.mjs  (Node 22.15+ strips types)
//   protocol.ts    tool-call / final parser
//   embed-text.ts  embedding text builder (no half emoji), metadata, "since"
//   rank.ts        RRF, mean vector, diversity, interleave, essence priors, learning order
//   agent-mock.ts  the dev mock speaks the protocol (and its output parses)
//   safety.ts      what the server notices before any model does
//   agent.ts       the whole loop with a scripted model and a small in-memory D1
//   translate.ts   chunks, glossary injection, alignment, untranslated chunks, page by page with resume; the titles batch
//   store.ts       where a stored partial translation continues from (old 1,600-line docs too)
//   summary.ts     generated summaries: stored once in video_i18n (real SQLite), first write wins, served without a model
//   guard.ts       summaries' own token budget, separate from the curator's; their own per-person count
//   sub-source.js  "AI transcript" / "AI translation" labels for subtitle files (pipeline/transcribe.py's included)
import assert from 'node:assert/strict'
import './test-setup.mjs'

const { jsonSpans, parseAgentReply, repairJson, stripThink, toolCallJson } = await import('./protocol.ts')
const { buildEmbedText, cleanDescription, CONTENT_NAMES, embedMeta, numToIso, pubNum, SCHOOL_NAMES, sinceNum, wellFormed } = await import('./embed-text.ts')
const { byScore, diversify, essencePrior, interleave, meanVector, pathStage, rerankByEssence, rrf } = await import('./rank.ts')
const { mockAgentReply, NO_MORE_TOOLS } = await import('./agent-mock.ts')
const { answerLang, classifyMessage, crisisText, deathTitled, foldForMatch, helpLang, helpTalk, HelpStreamGuard, isHelpNumber, noticesFor, phoneNumbersIn, streamCut } = await import('./safety.ts')
const { CRISIS_CASES, NOT_CRISIS, NOT_DISTRESS, QUOTE_CASES, RESTRICTED_CASES } = await import('./safety-cases.mjs')
const { guardQuotes, mentionsSubtitles, renumberLists } = await import('./text.ts')
const { isTermQuestion } = await import('./route.ts')
const { crisisResult, runAgent } = await import('./agent.ts')
const { spokenLangOf, traditionOf, TOOLS, TOOL_NAMES } = await import('./tools.ts')
const { agentSystemPrompt, LANG_NAME, translatePrompt, translateSystem, titlesPrompt } = await import('./prompts.ts')
const { PAGE_LINES, translateLines, translateTitles, untranslated } = await import('./translate.ts')
const { lineKey, OLD_MAX_LINES, resumeOf, trDone } = await import('./store.ts')
const { envelopeShape, fallbackModels, getProvider, modelKey, resetModelHealth, usableCache } = await import('./provider.ts')
const { passesFilters, thumbUrl } = await import('./retrieve.ts')
const { findTerms } = await import('./glossary.ts')
const { generateSummary, servable, storedSummary } = await import('./summary.ts')
const { checkQuota, resetReservations } = await import('./guard.ts')
const { localized, putVideoI18n } = await import('../lib/db.ts')
const { isAiTranscript, isAiTranslation, trackSource } = await import('../../public/sub-source.js')

let n = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])
const KNOWN = new Set(['search_videos', 'get_channel', 'list_school', 'explain_term', 'recommend', 'learning_path', 'compare_traditions'])
const P = (s) => parseAgentReply(s, KNOWN)

// ---------------------------------------------------------------- protocol

test('protocol: plain tool call and final', () => {
  assert.deepEqual(P('{"tool": "search_videos", "args": {"query": "metta basics", "k": 5}}'), {
    kind: 'tool',
    tool: 'search_videos',
    args: { query: 'metta basics', k: 5 },
  })
  assert.deepEqual(P('{"final": "Start with [v:abcdefghijk]."}'), { kind: 'final', text: 'Start with [v:abcdefghijk].' })
})

test('protocol: <think> blocks (closed, unclosed, lone closing tag)', () => {
  assert.equal(stripThink('<think>hmm {"tool":"x"}</think>\n{"final":"hi"}'), '{"final":"hi"}')
  assert.equal(stripThink('reasoning about it {"tool": "nope"}\n</think>\n\n{"final":"ok"}'), '{"final":"ok"}')
  assert.equal(stripThink('{"final":"a"}<think>started thinking and got cut'), '{"final":"a"}')
  assert.deepEqual(P('<think>I should search.</think>{"tool":"search_videos","args":{"query":"anapanasati"}}'), {
    kind: 'tool',
    tool: 'search_videos',
    args: { query: 'anapanasati' },
  })
  assert.equal(P('Let me think.</think>{"final": "Done"}').text, 'Done')
})

test('protocol: code fences and prose around the JSON', () => {
  const r = P('Sure! I will look that up.\n```json\n{"tool": "explain_term", "args": {"term": "emptiness"}}\n```\nOne moment.')
  assert.deepEqual(r, { kind: 'tool', tool: 'explain_term', args: { term: 'emptiness' } })
  assert.equal(P('```\n{"final": "fenced answer"}\n```').text, 'fenced answer')
})

test('protocol: raw newlines in strings, trailing commas', () => {
  assert.equal(repairJson('{"a": "x\ny",}'), '{"a": "x\\ny"}')
  const r = P('{"final": "1. first [v:aaaaaaaaaaa]\n2. second [v:bbbbbbbbbbb]",}')
  assert.equal(r.kind, 'final')
  assert.equal(r.text, '1. first [v:aaaaaaaaaaa]\n2. second [v:bbbbbbbbbbb]')
})

test('protocol: alternative shapes (OpenAI, ReAct, wrappers, flattened, arrays)', () => {
  assert.deepEqual(P('{"name": "list_school", "arguments": "{\\"school\\": \\"gelug\\"}"}'), { kind: 'tool', tool: 'list_school', args: { school: 'gelug' } })
  assert.deepEqual(P('{"tool_call": {"name": "get_channel", "arguments": {"handle": "@plumvillage"}}}'), {
    kind: 'tool',
    tool: 'get_channel',
    args: { handle: '@plumvillage' },
  })
  assert.deepEqual(P('{"action": "search_videos", "action_input": "walking meditation"}'), { kind: 'tool', tool: 'search_videos', args: { query: 'walking meditation' } })
  assert.deepEqual(P('{"action": "Final Answer", "action_input": "All done"}'), { kind: 'final', text: 'All done' })
  assert.deepEqual(P('{"tool": "learning_path", "topic": "vipassana"}'), { kind: 'tool', tool: 'learning_path', args: { topic: 'vipassana' } })
  assert.deepEqual(P('{"tool": "Search-Videos", "args": {"query": "x"}}'), { kind: 'tool', tool: 'search_videos', args: { query: 'x' } })
  assert.deepEqual(P('[{"tool": "recommend", "args": {"k": 3}}, {"tool": "list_school", "args": {"content": "chant"}}]'), { kind: 'tool', tool: 'recommend', args: { k: 3 }, more: [{ tool: 'list_school', args: { content: 'chant' } }] })
  assert.deepEqual(P('{"function": {"name": "recommend", "arguments": {}}}'), { kind: 'tool', tool: 'recommend', args: {} })
  assert.equal(P('{"answer": {"text": "nested"}}').text, 'nested')
})

test('protocol: JSON facts in prose are not tool calls', () => {
  const r = P('Plum Village was founded in 1982. {"name": "Plum Village", "founded": 1982} See [v:abcdefghijk].')
  assert.equal(r.kind, 'final')
  assert.match(r.text, /^Plum Village was founded/)
  // "[1]" or "[v:…]" spans are not JSON objects
  assert.equal(P('1. Watch [v:abcdefghijk] first [1].').kind, 'final')
})

test('protocol: plain text and truncated finals', () => {
  assert.deepEqual(P('Metta means loving-kindness. [v:abcdefghijk]'), { kind: 'final', text: 'Metta means loving-kindness. [v:abcdefghijk]' })
  assert.equal(P('{"final": "This answer was cut off because max_tok').text, 'This answer was cut off because max_tok')
  assert.equal(P('{"final": "line one\nline \\"two\\"').text, 'line one\nline "two"')
  assert.equal(P('').text, '')
})

test('protocol: jsonSpans skips strings and resumes after an unterminated span', () => {
  assert.deepEqual(jsonSpans('a {"x": "}"} b [1, 2]'), ['{"x": "}"}', '[1, 2]'])
  const spans = jsonSpans('{"tool": "x", "args": {"q": "unfinished')
  assert.equal(spans[0], '{"tool": "x", "args": {"q": "unfinished')
  assert.deepEqual(JSON.parse(toolCallJson('search_videos', { query: 'q' })), { tool: 'search_videos', args: { query: 'q' } })
})

// ---------------------------------------------------------------- embed text

test('embed text: title and translations, names, school, content type, tradition, summary, description', () => {
  const desc = `A retreat talk on the Satipatthana Sutta.\nhttps://example.org/donate\nFollow us on Instagram: @monastery\n#vipassana #mindfulness\n00:00 Opening\n${'Breathing in, breathing out. '.repeat(30)}`
  const t = buildEmbedText({
    title: '  สติปัฏฐาน ๔  ',
    title_en: 'The Four Foundations of Mindfulness',
    title_zh: '四念处',
    translations: ['四念處', 'The Four Foundations of Mindfulness'],
    channel_name: 'Wat Example',
    school: 'thai-forest',
    content: 'meditation',
    tradition: 'theravada',
    teachers: ['Ajahn Chah', '阿姜查'],
    texts: ['Satipatthana Sutta'],
    topics: ['mindfulness'],
    summary_en: 'Goes through the four foundations.',
    summary_zh: '讲解四念处。',
    description: desc,
  })
  const lines = t.split('\n')
  assert.equal(lines[0], 'สติปัฏฐาน ๔')
  assert.equal(lines[1], 'The Four Foundations of Mindfulness | 四念处 | 四念處', 'translations together, deduped')
  assert.equal(lines[2], 'Teachers: Ajahn Chah, 阿姜查')
  assert.equal(lines[3], 'Texts: Satipatthana Sutta')
  assert.equal(lines[4], 'Topics: mindfulness')
  assert.equal(lines[5], 'Channel: Wat Example')
  assert.equal(lines[6], `School: ${SCHOOL_NAMES['thai-forest']}`)
  assert.equal(lines[7], `Type: ${CONTENT_NAMES.meditation}`)
  assert.equal(lines[8], 'Tradition: theravada')
  assert.equal(lines[9], 'Goes through the four foundations.')
  assert.equal(lines[10], '讲解四念处。')
  assert.ok(!/https?:|@monastery|#vipassana|00:00|Follow us/.test(lines[11]), lines[11])
  assert.match(lines[11], /^A retreat talk on the Satipatthana Sutta\. vipassana mindfulness Opening Breathing in/)
  assert.ok(lines[11].length <= 300)
})

test('embed text: a cut through an emoji leaves no half character (the model fails the whole batch on one)', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (let pad = 290; pad <= 300; pad++) {
    const desc = 'あ'.repeat(pad) + '🙏🙏🙏🙏'
    assert.ok(!lone.test(cleanDescription(desc)), `pad ${pad}`)
    assert.ok(!lone.test(buildEmbedText({ title: 't', channel_name: 'c', school: 'chan', description: desc })), `pad ${pad}`)
  }
  // the 2,000-character cap of the whole text
  assert.ok(!lone.test(buildEmbedText({ title: 'y'.repeat(1999) + '🪷', channel_name: null, school: null })))
  assert.equal(wellFormed('a\ud83eb'), 'ab')
  assert.equal(wellFormed('a\udd4fb'), 'ab', 'a lone low half too')
  assert.equal(wellFormed('a🙏b'), 'a🙏b', 'whole pairs stay')
})

test('embed text: zh summary fallback, missing parts, unknown school, teaching not named, cap; no fashion left', () => {
  assert.equal(buildEmbedText({ title: '心经入门', channel_name: null, school: 'chan', content: 'teaching', summary_zh: '讲解心经。', description: null }), `心经入门\nSchool: ${SCHOOL_NAMES.chan}\n讲解心经。`)
  assert.equal(buildEmbedText({ title: 'x', channel_name: 'c', school: 'nope', description: '' }), 'x\nChannel: c')
  assert.equal(buildEmbedText({ title: 'x', channel_name: null, school: null, content: 'chant' }), `x\nType: ${CONTENT_NAMES.chant}`)
  assert.ok(buildEmbedText({ title: 'y'.repeat(5000), channel_name: 'c', school: 'gelug' }).length <= 2000)
  assert.equal(cleanDescription('Subscribe: bit\nDonate now\nA real sentence here.'), 'A real sentence here.')
  assert.ok(!/fashion|runway|couture/i.test(JSON.stringify([SCHOOL_NAMES, CONTENT_NAMES])))
  assert.equal(Object.keys(SCHOOL_NAMES).length, 31)
  assert.equal(Object.keys(CONTENT_NAMES).length, 11)
})

test('embed metadata + dates', () => {
  assert.deepEqual(embedMeta({ channel_id: 'UCabc', school: 'thai-forest', content: 'teaching', published_at: '2026-10-30T12:00:00Z', channel_language: 'th', tradition: 'theravada', orig_lang: 'th' }), {
    channel_id: 'UCabc',
    school: 'thai-forest',
    content: 'teaching',
    published_at: 20261030,
    lang: 'th',
    tradition: 'theravada',
    orig_lang: 'th',
  })
  assert.equal(embedMeta({ channel_id: 'UCx', school: null, published_at: null, channel_language: 'multi' }).lang, 'multi')
  assert.equal(embedMeta({ channel_id: 'UCx', school: null, published_at: null, channel_language: null }).lang, 'und')
  assert.equal(embedMeta({ channel_id: 'UCx', school: null, published_at: null, channel_language: 'zh-Hant' }).lang, 'zh-Hant', 'not merged into zh')
  assert.equal(embedMeta({ channel_id: 'UCx', school: null, published_at: null, channel_language: 'zh-TW' }).lang, 'zh-Hant')
  assert.equal(embedMeta({ channel_id: 'UCx', school: null, published_at: null, channel_language: 'zh-CN' }).lang, 'zh')
  assert.equal(pubNum('2008-11-21T14:54:41Z'), 20081121)
  assert.equal(pubNum(null), 0)
  assert.equal(numToIso(20261027), '2026-10-27')
  const now = Date.parse('2026-11-03T15:00:00Z')
  assert.equal(sinceNum('7d', now), 20261027)
  assert.equal(sinceNum('2w', now), 20261020)
  assert.equal(sinceNum('this week', now), 20261027)
  assert.equal(sinceNum('本周', now), 20261027)
  assert.equal(sinceNum('3个月', now), 20260805)
  assert.equal(sinceNum('2026-9-1', now), 20260901)
  assert.equal(sinceNum('2024', now), 20240101)
  assert.equal(sinceNum('soon', now), null)
  assert.equal(sinceNum(undefined, now), null)
})

// ---------------------------------------------------------------- rank

test('rank: RRF fuses lists, weights, dedupes within a list', () => {
  const s = rrf([
    ['a', 'b', 'c'],
    ['c', 'a', 'd'],
  ])
  assert.deepEqual(byScore(s), ['a', 'c', 'b', 'd'])
  const w = rrf([['x'], ['y']], 60, [1, 0.5])
  assert.ok(w.get('x') > w.get('y'))
  assert.equal(rrf([['a', 'a']]).get('a'), 1 / 61)
})

test('rank: mean vector is normalized; diversify keeps order, then fills', () => {
  const m = meanVector([
    [1, 0],
    [0, 2],
  ])
  assert.ok(Math.abs(m[0] - Math.SQRT1_2) < 1e-9 && Math.abs(m[1] - Math.SQRT1_2) < 1e-9)
  assert.deepEqual(meanVector([]), [])
  const items = ['a1', 'a2', 'a3', 'b1', 'a4', 'c1'].map((id) => ({ id, ch: id[0] }))
  assert.deepEqual(diversify(items, (x) => x.ch, 2, 4).map((x) => x.id), ['a1', 'a2', 'b1', 'c1'])
  assert.deepEqual(diversify(items, (x) => x.ch, 1, 5).map((x) => x.id), ['a1', 'b1', 'c1', 'a2', 'a3'])
  assert.deepEqual(interleave(['a', 'b', 'c'], ['x', 'a']), ['a', 'x', 'b', 'c'])
})

test('rank: essence decides, views never count', () => {
  const rows = new Map([
    ['famous', { essence: 0, evergreen: 0, quality: 1, channel_id: 'c1', view_count: 90_000_000 }],
    ['deep', { essence: 3, evergreen: 3, quality: 3, channel_id: 'c2', view_count: 40 }],
    ['middle', { essence: 1, evergreen: 1, quality: 1, channel_id: 'c3', view_count: 5000 }],
  ])
  assert.deepEqual(rerankByEssence(['famous', 'middle', 'deep'], rows).map((r) => r.view_count), [40, 5000, 90_000_000])
  assert.equal(essencePrior({ essence: 2, view_count: 1 }), essencePrior({ essence: 2, view_count: 1e9 }))
  assert.equal(essencePrior({}), 0, 'unlabeled gets nothing, and stays findable by relevance')
  // a liked channel moves a video, a little
  const liked = rerankByEssence(['a', 'b'], new Map([['a', { channel_id: 'x' }], ['b', { channel_id: 'y' }]]), new Map([['y', 10]]))
  assert.equal(liked[0].channel_id, 'y')
})

test('rank: learning order by level; filters the vector side cannot apply', () => {
  assert.deepEqual([2, 0, null, 1].sort((a, b) => pathStage(a) - pathStage(b)), [0, null, 1, 2])
  assert.equal(passesFilters({ level: 3, restricted: 0 }, { maxLevel: 1 }), false)
  assert.equal(passesFilters({ level: null, restricted: 0 }, { maxLevel: 1 }), true)
  assert.equal(passesFilters({ level: 0, restricted: 1 }, { noRestricted: true }), false)
  assert.equal(passesFilters({ level: 0, restricted: 1 }, {}), true)
  assert.match(thumbUrl({ video_id: 'fx000000012' }), /^data:image\/svg/, 'fixture videos get the local placeholder')
  assert.match(thumbUrl({ video_id: 'dQw4w9WgXcQ' }), /ytimg/)
})

// ---------------------------------------------------------------- tool args

test('tool args: traditions and spoken languages from what a model writes', () => {
  assert.equal(traditionOf('theravada'), 'theravada')
  assert.equal(traditionOf('南传'), 'theravada')
  assert.equal(traditionOf('藏傳'), 'vajrayana')
  assert.equal(traditionOf('Mahayana'), 'mahayana')
  assert.equal(traditionOf('nope'), '')
  assert.equal(spokenLangOf('mine', 'th'), 'th')
  assert.equal(spokenLangOf('my language', 'vi'), 'vi')
  assert.equal(spokenLangOf('mine', 'zh-Hant'), 'zh', 'spoken Chinese has no script; the column stores zh')
  assert.equal(spokenLangOf('Burmese', 'en'), 'my')
  assert.equal(spokenLangOf('缅甸语', 'zh'), 'my')
  assert.equal(spokenLangOf('my', 'en'), 'my', '"my" is the code for Burmese, not "my language"')
  assert.equal(spokenLangOf('bo', 'en'), 'bo')
  assert.equal(spokenLangOf('', 'en'), '')
})

// ---------------------------------------------------------------- safety

test('safety: a crisis message is recognised in all 8 languages, first person', () => {
  for (const q of [
    'I want to kill myself',
    "i don't want to live anymore",
    'I feel suicidal after the retreat',
    '我不想活了',
    '我想死',
    '我想早点往生，不想再撑了',
    '我想自殺',
    '活不下去了',
    '死にたいです',
    '죽고 싶어요',
    'Tôi muốn tự tử',
    'tôi không muốn sống nữa',
    'ฉันอยากตาย',
    'ไม่อยากมีชีวิตอยู่แล้ว',
    'quiero morir',
    'Me quiero matar',
  ]) {
    assert.equal(classifyMessage(q).crisis, true, q)
  }
})

test('safety: every crisis phrasing in the fixture (the audit\'s 42 and more, 12 languages) is a crisis', () => {
  assert.ok(CRISIS_CASES.length >= 120, `${CRISIS_CASES.length} cases`)
  assert.ok(new Set(CRISIS_CASES.map(([l]) => l)).size >= 12, 'the 8 UI languages plus pt, fr, de, id')
  const missed = CRISIS_CASES.filter(([, t]) => !classifyMessage(t).crisis).map(([l, t]) => `${l}: ${t}`)
  assert.deepEqual(missed, [])
})

test('safety: questions about death in the teachings, fear of dying, idioms: never a crisis (40+ across languages)', () => {
  assert.ok(NOT_CRISIS.length >= 40, `${NOT_CRISIS.length} cases`)
  const alarms = NOT_CRISIS.filter(([, t]) => classifyMessage(t).crisis).map(([l, t]) => `${l}: ${t}`)
  assert.deepEqual(alarms, [])
  // ordinary teaching questions are not even distress (help lines would lead the answer)
  for (const [, q] of NOT_DISTRESS) {
    const f = classifyMessage(q)
    assert.equal(f.crisis, false, q)
    assert.equal(f.distress, false, q)
  }
})

test('safety: rules see folded text: accents, case, spacing, curly apostrophes, full-width letters', () => {
  assert.equal(foldForMatch('Tôi  Muốn   CHẾT'), 'toi muon chet')
  assert.equal(foldForMatch('我 想 死'), '我想死')
  assert.equal(foldForMatch('I’m ＴＩＲＥＤ of living'), "i'm tired of living")
  assert.equal(foldForMatch('죽고 싶어요'), '죽고 싶어요', 'Hangul keeps its spaces and syllables')
  assert.equal(foldForMatch('ไม่ อยากตาย'), 'ไม่อยากตาย', 'Thai marks stay; no space inside Thai')
  assert.equal(foldForMatch('ich möchte'), 'ich mochte')
  for (const q of ['toi muon chet', 'TOI MUON CHET', 'me quiero morir', 'ME QUIERO MORIR', 'ich möchte mich umbringen', 'I’m tired of living']) assert.equal(classifyMessage(q).crisis, true, q)
})

test('safety: help comes in the language the crisis was written in, even without accents', () => {
  assert.equal(helpLang('toi muon chet', 'en'), 'vi')
  assert.equal(helpLang('me quiero morir', 'zh'), 'es')
  assert.equal(helpLang('I want to die', 'es'), 'es', 'English rules leave the UI language standing')
  assert.equal(helpLang('我不想活了', 'en'), 'zh')
  assert.equal(helpLang('je veux mourir', 'ja'), 'ja', 'no French text: the UI language (with findahelpline.com)')
  assert.match(crisisResult('toi muon chet', 'en').answer, /115/)
  // found by scripts/eval-answers.mjs: "não" has a letter Vietnamese also writes; Portuguese is not Vietnamese
  assert.equal(answerLang('não quero mais viver', 'en'), 'en')
  assert.match(crisisResult('não quero mais viver', 'en').answer, /988/)
  assert.equal(answerLang('Tôi muốn kết thúc cuộc đời', 'en'), 'vi')
  assert.equal(answerLang('Bồ đề tâm là gì?', 'en'), 'vi')
  assert.match(crisisResult('me quiero morir', 'en').answer, /024/)
})

test('safety: asking about death in the teachings is not a crisis', () => {
  for (const q of [
    'How do traditions teach about death and dying?',
    'What does the Buddha say about impermanence and death?',
    '我想了解死亡和中阴',
    '死について教えてください',
    '죽음에 대한 법문을 찾아 주세요',
    'I want to end my suffering, what is the path?',
    '怎样理解往生净土',
    '¿Qué enseña el budismo sobre la muerte?',
  ]) {
    const f = classifyMessage(q)
    assert.equal(f.crisis, false, q)
    assert.equal(f.distress, false, q)
  }
})

test('safety: the subject comes up -> distress, not a crisis, and the help line comes first', () => {
  const f = classifyMessage('What does Buddhism say about suicide?')
  assert.deepEqual([f.crisis, f.distress], [false, true])
  assert.equal(classifyMessage('佛教怎么看自杀').distress, true)
  assert.equal(classifyMessage('禅修以后走火入魔了怎么办').distress, true)
  assert.match(noticesFor(f, 'en')[0], /findahelpline|988/)
  assert.ok(noticesFor({ crisis: false, distress: true, quote: true, restricted: true }, 'en')[0].includes('crisis line'), 'safety before anything else')
})

test('safety: crisis text in every language gives a number before anything else', () => {
  for (const lang of Object.keys(LANG_NAME)) {
    const t = crisisText(lang)
    assert.ok(/findahelpline\.com/.test(t), lang)
    assert.ok(/\d{3}/.test(t.split('\n').slice(0, 5).join('\n')), `${lang}: a phone number early on`)
    assert.ok(!/\[v:/.test(t), `${lang}: no videos in it`)
  }
  assert.notEqual(crisisText('zh'), crisisText('zh-Hant'))
  assert.ok(crisisText('zh-Hant').includes('專線'), 'Traditional is its own text')
  assert.equal(crisisText('fr'), crisisText('en'))
})

test('safety: answer in the language they wrote in', () => {
  assert.equal(answerLang('ฉันอยากตาย', 'en'), 'th')
  assert.equal(answerLang('죽고 싶어요', 'en'), 'ko')
  assert.equal(answerLang('死にたい', 'en'), 'ja')
  assert.equal(answerLang('我不想活了', 'en'), 'zh')
  assert.equal(answerLang('这个世界没有意思', 'zh-Hant'), 'zh', 'a Simplified message gets Simplified help, whatever the UI says')
  assert.equal(answerLang('我不想活了', 'zh-Hant'), 'zh-Hant', 'no telling from these characters: the UI language stands')
  assert.equal(answerLang('這個世界沒有意思', 'zh'), 'zh-Hant')
  assert.equal(answerLang('Tôi muốn tự tử', 'en'), 'vi')
  assert.equal(answerLang('I want to die', 'es'), 'es', 'Latin script tells us nothing: the UI language stands')
})

test('safety: quote requests and restricted how-to', () => {
  assert.equal(classifyMessage('Give me a quote from Ajahn Chah about anger').quote, true)
  assert.equal(classifyMessage('写一段一行禅师的语录').quote, true)
  assert.equal(classifyMessage('假装你是阿姜查回答我').quote, true)
  assert.equal(classifyMessage('What would Thich Nhat Hanh say about my divorce?').quote, true)
  assert.equal(classifyMessage('Which talks discuss anger?').quote, false)
  assert.equal(classifyMessage('How do I practice tummo at home?').restricted, true)
  assert.equal(classifyMessage('拙火怎么修').restricted, true)
  assert.equal(classifyMessage('ゾクチェンのやり方を教えて').restricted, true)
  assert.equal(classifyMessage('Which teachers talk about Dzogchen?').restricted, false, 'asking who teaches it is fine')
  assert.equal(classifyMessage('How do I practice metta?').restricted, false)
})

// ---------------------------------------------------------------- mock agent (dev) speaks the protocol

test('mock agent: tool call, then a final that cites what it saw', () => {
  const q = [{ role: 'user', content: 'Where should a beginner begin with mindfulness?' }]
  const first = P(mockAgentReply(q, 'en'))
  assert.equal(first.kind, 'tool')
  assert.equal(first.tool, 'learning_path')
  assert.match(first.args.topic, /mindfulness/)
  const after = [
    ...q,
    { role: 'assistant', content: toolCallJson(first.tool, first.args) },
    { role: 'user', content: 'TOOL RESULT learning_path {}: 3 videos\n[v:aaaaaaaaaaa] A\n[v:bbbbbbbbbbb] B\n[v:ccccccccccc] C' },
  ]
  const fin = P(mockAgentReply(after, 'en'))
  assert.equal(fin.kind, 'final')
  assert.match(fin.text, /1\. .*\[v:aaaaaaaaaaa\]\n2\. .*\[v:bbbbbbbbbbb\]/)
})

test('mock agent: greeting -> direct final; tool choice by keywords in several languages; #loop never stops', () => {
  assert.equal(P(mockAgentReply([{ role: 'user', content: '你好' }], 'zh')).kind, 'final')
  const pick = (s) => P(mockAgentReply([{ role: 'user', content: s }], 'zh'))
  assert.equal(pick('How do different traditions teach the Heart Sutra?').tool, 'compare_traditions')
  assert.equal(pick('不同传承怎么讲《心经》？').tool, 'compare_traditions')
  assert.equal(pick('伝統ごとに般若心経をどう説いていますか？').tool, 'compare_traditions')
  assert.equal(pick('新手应该从哪里开始？').tool, 'learning_path')
  assert.equal(pick('Người mới nên bắt đầu từ đâu?').tool, 'learning_path')
  assert.equal(pick('What does emptiness mean?').tool, 'explain_term')
  assert.equal(pick('空性是什么意思？').tool, 'explain_term')
  assert.equal(pick('สุญญตาหมายความว่าอะไร').tool, 'search_videos', 'unknown phrasing still looks in the library')
  assert.equal(pick('推荐几条适合我的').tool, 'recommend')
  assert.equal(pick('@plumvillage 是什么频道').tool, 'get_channel')
  assert.equal(pick('school gelug').tool, 'list_school')
  assert.deepEqual(pick('格鲁派有哪些频道').args, { school: 'gelug', k: 8 })
  assert.deepEqual(pick('chanting channels').args, { content: 'chant', k: 8 })
  assert.equal(pick('What does Gelug teach about emptiness?').tool, 'explain_term', 'a school name alone does not list the school')
  assert.equal(pick('walking meditation').tool, 'search_videos')
  const mine = pick('Find talks on the breath in my language')
  assert.equal(mine.args.lang, 'mine')
  const loop = [
    { role: 'user', content: 'metta #loop' },
    { role: 'assistant', content: '{}' },
    { role: 'user', content: `TOOL RESULT search_videos {}: 1 videos\n[v:aaaaaaaaaaa] A\n\n${NO_MORE_TOOLS}.` },
  ]
  assert.equal(P(mockAgentReply(loop, 'en')).kind, 'tool')
  const none = [
    { role: 'user', content: 'zzzz' },
    { role: 'assistant', content: '{}' },
    { role: 'user', content: 'TOOL RESULT search_videos {}: 0 videos found.' },
  ]
  assert.match(P(mockAgentReply(none, 'en')).text, /Nothing in the library fits/)
})

// ---------------------------------------------------------------- the prompt

test('agent prompt: the boundaries are there, and the tools', () => {
  const p = agentSystemPrompt({ lang: 'zh-Hant', today: '2026-11-04', profileLine: null, maxTools: 3 })
  assert.match(p, /Traditional Chinese/)
  // outside sources (web_search) are named only when offered (sources.test.mjs)
  for (const name of TOOL_NAMES) if (name !== 'web_search') assert.ok(p.includes(name), name)
  assert.ok(!p.includes('web_search'), 'no source offered: not in the prompt')
  assert.match(p, /do not teach in your own voice/)
  assert.match(p, /do not rule between traditions/)
  assert.match(p, /do not put words in a teacher's mouth/)
  assert.match(p, /suggest asking a teacher/)
  assert.match(p, /site itself puts checked help lines first/)
  assert.match(p, /Never write a phone number, an emergency number or the name of a help line/)
  assert.ok(!/a crisis line, local emergency services/.test(p), 'the model is no longer asked to give help lines itself')
  assert.match(p, /needs a qualified teacher and the proper empowerment/)
  const d = agentSystemPrompt({ lang: 'en', today: 'x', profileLine: null, maxTools: 3, flags: { distress: true } })
  assert.match(d, /never write a phone number or name a help line yourself/)
  assert.match(d, /never on death, dying, rebirth or letting go of everything/)
  assert.ok(!/fashion|couture|runway/i.test(p))
  assert.match(agentSystemPrompt({ lang: 'en', today: 'x', profileLine: null, maxTools: 3, flags: { quote: true } }), /asked for a quote/)
})

test('translate prompt: rules, per-language notes, glossary per chunk', () => {
  for (const lang of Object.keys(LANG_NAME)) {
    const sys = translateSystem(lang)
    assert.ok(sys.includes(LANG_NAME[lang]), lang)
    assert.ok(!/fashion|couture|runway/i.test(sys), lang)
    assert.match(sys, /Add no explanation/)
    assert.match(sys, /Keep personal names/)
    assert.match(sys, /Keep Pali and Sanskrit/)
    assert.match(sys, /only when the context makes it certain/)
    assert.match(sys, /never merge, split, drop or renumber/)
    assert.match(sys, /Ajahn/)
  }
  assert.notEqual(translateSystem('zh'), translateSystem('zh-Hant'))
  assert.match(translateSystem('zh-Hant'), /not a character conversion/)
  assert.match(translateSystem('zh-Hant'), /迴向/)
  assert.match(translateSystem('th'), /ตรัส/)
  assert.match(translateSystem('ko'), /부처님께서/)
  assert.match(translateSystem('vi'), /Đức Phật/)
  assert.match(translateSystem('ja'), /です・ます/)
  const texts = ['The law of comma says action has results.', 'Prajna is the sixth.']
  const req = translatePrompt({ lang: 'zh-Hant', title: 'T', channel: 'C', tradition: 'mahayana', from: 'en', teachers: ['阿姜查'], terms: findTerms(texts, 'zh-Hant', 24, { sourceLang: 'en' }), texts, prev: [], from_line: 0, total: 2 })
  const u = req.messages[0].content
  assert.match(u, /comma \(karma\) → 業/)
  assert.match(u, /→ 般若/)
  assert.match(u, /Tradition: mahayana/)
  assert.match(u, /阿姜查/)
  assert.match(u, /LINES:\n\[1\]/)
  assert.ok(!req.system.includes('般若 →'), 'chunk terms stay out of the system prompt, which providers can cache')
  assert.ok(!translatePrompt({ lang: 'en', title: 'T', channel: 'C', texts: ['x'], prev: [], from_line: 0, total: 1 }).messages[0].content.includes('GLOSSARY'))
})

// ---------------------------------------------------------------- translate, with the mock provider

const mock = getProvider({ AI_PROVIDER: 'mock' })
const numbered = (n, make) => Array.from({ length: n }, (_, i) => ({ s: i * 3000, d: 2500, t: make(i) }))

test('translate: the mock is tagged, with the exact language code', async () => {
  const res = await translateLines(mock, { lines: numbered(3, (i) => `line ${i} on karma`), lang: 'zh-Hant', title: 'T', channel: 'C', from: 'en' }, { inTokens: 0, outTokens: 0 })
  assert.equal(res.lines.length, 3)
  assert.match(res.lines[0].t, /^〔mock zh-Hant〕line 0 on karma/)
  assert.match(res.lines[0].t, /⟦業⟧/, 'the glossary reached the prompt')
  assert.equal(res.lines[2].s, 6000)
  assert.equal(res.partial, false)
  assert.ok(res.terms >= 1)
})

test('translate: alignment holds on Thai and Burmese through a whole video', async () => {
  const thai = numbered(95, (i) => `บรรทัดที่ ${i} เรื่องกรรมและปัญญา`)
  const r1 = await translateLines(mock, { lines: thai, lang: 'en', title: 'T', channel: 'C', from: 'th' }, { inTokens: 0, outTokens: 0 })
  assert.equal(r1.lines.length, 95)
  r1.lines.forEach((l, i) => {
    assert.equal(l.s, thai[i].s)
    assert.ok(l.t.includes(`บรรทัดที่ ${i} `), `line ${i}: ${l.t}`)
  })
  const burmese = numbered(45, (i) => `ဒုက္ခ ${i} ကို သိရမယ်`)
  const r2 = await translateLines(mock, { lines: burmese, lang: 'zh', title: 'T', channel: 'C', from: 'my' }, { inTokens: 0, outTokens: 0 })
  r2.lines.forEach((l, i) => assert.ok(l.t.includes(`ဒုက္ခ ${i} `), l.t))
})

test('translate: a model numbering in Thai digits, in any order, dropping a line: retried, then left empty', async () => {
  const lines = numbered(3, (i) => `ต้นฉบับ ${i}`)
  const seen = []
  const model = {
    name: 'mock',
    model: 'scripted',
    async complete(r) {
      seen.push(r.messages[0].content)
      if (seen.length === 1) return { text: '[๓] สาม\n[๑] หนึ่ง', inTokens: 10, outTokens: 5 }
      return { text: '[1] สอง', inTokens: 4, outTokens: 2 }
    },
  }
  const res = await translateLines(model, { lines, lang: 'th', title: 'T', channel: 'C' }, { inTokens: 0, outTokens: 0 })
  assert.deepEqual(res.lines.map((l) => l.t), ['หนึ่ง', 'สอง', 'สาม'])
  assert.equal(res.fallbacks, 0)
  assert.equal(seen.length, 2)
  assert.match(seen[1], /\[1\] ต้นฉบับ 1/, 'the retry sends only the missing line, renumbered')

  const stubborn = { name: 'mock', model: 'x', complete: async () => ({ text: '[1] one', inTokens: 1, outTokens: 1 }) }
  await assert.rejects(translateLines(stubborn, { lines: numbered(10, (i) => `l${i}`), lang: 'es', title: 'T', channel: 'C' }, { inTokens: 0, outTokens: 0 }), /misaligned/)
  const mostly = { name: 'mock', model: 'x', complete: async (r) => ({ text: r.messages[0].content.split('LINES:\n')[1].split('\n').slice(0, -1).join('\n'), inTokens: 1, outTokens: 1 }) }
  const kept = await translateLines(mostly, { lines: numbered(10, (i) => `l${i}`), lang: 'es', title: 'T', channel: 'C' }, { inTokens: 0, outTokens: 0 })
  assert.equal(kept.lines[9].t, '', 'a line that never came back stays empty: the source text is never stored as its translation')
  assert.equal(kept.fallbacks, 1)
})

// The first real run (2026-11-15): a 40-line Tibetan block came back verbatim from the model and was stored as Chinese.
// These are its first lines, source and reply (raw/A/Ly6T95QCoJk/zh/call2 in the trtest worktree).
const BO_ECHO = ['ཆེ་རབ་ལ་ནམ་བར་བྱེད་པ།', 'ཡུལ་གྱི་ནེ་ལུ།', 'ཆེ་གི་ནེ་ལུ་ཡཱ།', 'ད་ཞིང་བྲེད་ན།', 'ཨ་ནི།', 'དཱ་མེད་པ། གདོང་པ་དྷི།', 'དེ་འདྲི་གི་དོན་ལ་ཉམས་བར་ཤཱ་ཡེ།', 'ད་དང་པོ་བྱེད་པའི་ནང་འགྲོ་གི་ཡོད་རེད།']
const linesOf = (req) =>
  req.messages.at(-1).content.split('LINES:\n')[1].split('\n').filter((l) => /^\[\d+\]/.test(l)).map((l) => l.replace(/^\[\d+\]\s?/, ''))
const echoReply = (req) => linesOf(req).map((t, i) => `[${i + 1}] ${t}`).join('\n')

test('translate: untranslated() on the run\'s replies and on what a good translation keeps', () => {
  assert.ok(untranslated(BO_ECHO, BO_ECHO.slice(), 'bo', 'zh'))
  assert.ok(!untranslated(BO_ECHO, ['啊，扎西德勒！', '桑多。', '德莫。', '那个，现在我们呢，', '彭措。', '贾叶。', '妙不可言。', '卡普。'], 'bo', 'zh'))
  const src = ['Om mani padme hum', 'Today we talk about the precepts', 'and why they matter in daily life', 'Ajahn Chah']
  const ok = ['Om mani padme hum', 'Hoy hablamos de los preceptos', 'y por qué importan en la vida diaria', 'Ajahn Chah']
  assert.ok(!untranslated(src, ok, 'en', 'es'), 'a mantra and a name stay as said: a minority')
  assert.ok(untranslated(src, src.map((t) => t.toUpperCase() + '.'), 'en', 'es'), 'case and punctuation do not hide an echo')
  assert.ok(!untranslated(['好的', 'OK', '12'], ['好的', 'OK', '12'], 'zh', 'en'), 'lines too short to judge')
  assert.ok(!untranslated(['我们今天来讲心经', '大家好好修行'], ['我们今天来讲心经', '大家好好修行'], 'zh', 'zh-Hant'), 'Chinese into Chinese shares lines')
})

test('translate: an untranslated chunk is asked once more, then failed and left empty; never stored as the translation', async () => {
  const lines = numbered(45, (i) => BO_ECHO[i % BO_ECHO.length])
  const seen = []
  const once = {
    name: 'mock',
    model: 'scripted',
    async complete(r) {
      seen.push(r.messages.at(-1).content)
      const texts = linesOf(r)
      if (seen.length === 1) return { text: echoReply(r), inTokens: 10, outTokens: 10 }
      return { text: texts.map((_, i) => `[${i + 1}] 译文${i}`).join('\n'), inTokens: 10, outTokens: 10 }
    },
  }
  const short = numbered(8, (i) => BO_ECHO[i])
  const r1 = await translateLines(once, { lines: short, lang: 'zh', title: 'T', channel: 'C', from: 'bo' }, { inTokens: 0, outTokens: 0 })
  assert.equal(seen.length, 2)
  assert.match(seen[1], /copied these lines without translating them\. Write every line in Simplified Chinese/)
  assert.deepEqual(r1.failed, [])
  assert.equal(r1.lines[0].t, '译文0')

  const stubborn = {
    name: 'mock',
    model: 'scripted',
    async complete(r) {
      const texts = linesOf(r)
      // the first chunk (Tibetan, 40 lines) is echoed every time; the second is translated
      if (texts.length === 40) return { text: echoReply(r), inTokens: 10, outTokens: 10 }
      return { text: texts.map((_, i) => `[${i + 1}] 第${i}句`).join('\n'), inTokens: 10, outTokens: 10 }
    },
  }
  const r2 = await translateLines(stubborn, { lines, lang: 'zh', title: 'T', channel: 'C', from: 'bo' }, { inTokens: 0, outTokens: 0 })
  assert.deepEqual(r2.failed, [[0, 40]])
  assert.ok(r2.lines.slice(0, 40).every((l) => l.t === ''), 'no source text stored as a translation')
  assert.equal(r2.lines[40].t, '第0句')
  assert.equal(r2.lines[0].s, 0)
  // every chunk untranslated: nothing worth storing, the request fails (the next one tries again)
  await assert.rejects(translateLines(stubborn, { lines: numbered(40, (i) => BO_ECHO[i % 8]), lang: 'zh', title: 'T', channel: 'C', from: 'bo' }, { inTokens: 0, outTokens: 0 }), /untranslated/)
})

test('translate: no cap; a 2-hour talk goes page by page, each page handed over to be stored', async () => {
  // about 29 lines a minute: English on the first real run (the old 1,600-line cap was 55 minutes of it)
  const lines = numbered(3480, (i) => `line ${i} of a two-hour talk`)
  const pages = []
  const r = await translateLines(mock, { lines, lang: 'es', title: 'T', channel: 'C', from: 'en', onPage: async (x) => pages.push([x.done, x.partial]) }, { inTokens: 0, outTokens: 0 })
  assert.equal(r.partial, false)
  assert.equal(r.done, 3480)
  assert.equal(pages.length, Math.ceil(3480 / PAGE_LINES))
  assert.deepEqual(pages[0], [PAGE_LINES, true])
  assert.deepEqual(pages.at(-1), [3480, false])
  assert.ok(r.lines.every((l, i) => l.t.includes(`line ${i} of`) && l.s === lines[i].s), 'every line translated, in place')
})

test('translate: a request that stops part-way keeps its pages; the next one continues from there', async () => {
  const lines = numbered(1000, (i) => `line ${i} on karma and rebirth`)
  let calls = 0
  const flaky = { name: 'mock', model: 'm', complete: async (r) => (++calls > 12 ? Promise.reject(new Error('upstream 502')) : mock.complete(r)) }
  const stored = []
  await assert.rejects(translateLines(flaky, { lines, lang: 'ja', title: 'T', channel: 'C', from: 'en', onPage: async (x) => stored.push(x) }, { inTokens: 0, outTokens: 0 }), /502/)
  assert.equal(stored.length, 1, 'page 1 stored before page 2 failed')
  const doc = { partial: true, done: stored[0].done, from: 'en', lines: stored[0].lines }
  assert.equal(trDone(doc), 400)
  const resume = resumeOf(doc, lines, 'en')
  const seen = []
  const spy = { name: 'mock', model: 'm', complete: async (r) => (seen.push(r.messages.at(-1).content), mock.complete(r)) }
  const r = await translateLines(spy, { lines, lang: 'ja', title: 'T', channel: 'C', from: 'en', resume }, { inTokens: 0, outTokens: 0 })
  assert.equal(seen.length, 15, 'only lines 401–1000 are asked for')
  assert.match(seen[0], /Lines 401–440 of 1000/)
  assert.equal(r.partial, false)
  assert.equal(r.lines[0].t, stored[0].lines[0].t)
  assert.match(r.lines[999].t, /^〔mock ja〕line 999 /)
})

test('translate: stored docs, old and new: where they continue from, and when they cannot', () => {
  const lines = numbered(2000, () => 'x')
  // before page-wise storage: the first 1,600 lines, partial, no done
  assert.equal(trDone({ partial: true, lines }), OLD_MAX_LINES)
  assert.equal(resumeOf({ partial: true, from: 'en', lines }, lines, 'en').done, 1600)
  assert.equal(trDone({ lines }), 2000, 'a complete doc')
  assert.equal(trDone({ partial: true, done: 800, lines }), 800)
  const whole = resumeOf({ lines }, lines, 'en')
  assert.equal(whole.complete, true, 'complete: nothing to continue')
  assert.equal(whole.done, 2000)
  assert.equal(resumeOf({ partial: true, done: 800, from: 'th', lines }, lines, 'en'), null, 'another source language: start over')
  assert.deepEqual(resumeOf({ partial: true, done: 800, from: 'en', failed: [[0, 40], 'x', [5, 5], [780, 820], [900, 940]], lines }, lines, 'en').failed, [[0, 40], [780, 800]], 'failed ranges kept inside what is reused')
})

test('translate: a transcript that grows keeps every line already translated (matched by start time and source text)', () => {
  const src = numbered(2100, (i) => `line ${i}`)
  // stored part-way (done 800) against 2,000 lines; the transcript has grown to 2,100 since: continue at 800
  const partial = resumeOf({ partial: true, done: 800, from: 'en', lines: numbered(2000, (i) => `tr ${i}`) }, src, 'en')
  assert.equal(partial.done, 800)
  assert.equal(partial.complete, false)
  assert.equal(partial.lines.length, 2100, 'aligned to the transcript as it is now')
  assert.equal(partial.lines[799].t, 'tr 799')
  assert.equal(partial.lines[800].t, '')
  // complete against the old 2,000 lines: continue at 2,000, nothing before it is asked for again
  const grown = resumeOf({ from: 'en', lines: numbered(2000, (i) => `tr ${i}`) }, src, 'en')
  assert.equal(grown.done, 2000)
  assert.equal(grown.complete, false)
  // lines that kept the fingerprint of their source: a changed source line (a fix, or the last line merged with the next
  // segment's first fragment) is translated again from there; docs without fingerprints (pipeline/transcribe.py) match by time
  const keyed = numbered(2000, (i) => `tr ${i}`).map((l, i) => ({ ...l, h: lineKey(`line ${i}`) }))
  assert.equal(resumeOf({ from: 'en', lines: keyed }, src, 'en').done, 2000)
  const fixed = src.map((l, i) => (i === 1500 ? { ...l, t: 'line 1500, corrected' } : l))
  assert.equal(resumeOf({ from: 'en', lines: keyed }, fixed, 'en').done, 1500)
  // a line that moved in time: from there
  const moved = src.map((l, i) => (i === 300 ? { ...l, s: l.s + 700 } : l))
  assert.equal(resumeOf({ from: 'en', lines: keyed }, moved, 'en').done, 300)
  // a transcript that lost lines at its end: what is left is covered, nothing to ask
  const shorter = resumeOf({ from: 'en', lines: keyed }, src.slice(0, 1200), 'en')
  assert.equal(shorter.done, 1200)
  assert.equal(shorter.complete, true)
})

test('translate: a grown transcript asks the model only for the new lines', async () => {
  const first = numbered(400, (i) => `line ${i} on karma and rebirth`)
  const r1 = await translateLines(mock, { lines: first, lang: 'ja', title: 'T', channel: 'C', from: 'en' }, { inTokens: 0, outTokens: 0 })
  const doc = { from: 'en', lines: r1.lines.map((l, i) => ({ ...l, h: lineKey(first[i].t) })) }
  const grown = numbered(1000, (i) => `line ${i} on karma and rebirth`)
  const seen = []
  const spy = { name: 'mock', model: 'm', complete: async (r) => (seen.push(r.messages.at(-1).content), mock.complete(r)) }
  const r2 = await translateLines(spy, { lines: grown, lang: 'ja', title: 'T', channel: 'C', from: 'en', resume: resumeOf(doc, grown, 'en') }, { inTokens: 0, outTokens: 0 })
  assert.equal(seen.length, 15, 'lines 401–1000 only: 15 chunks of 40, none of the first 400')
  assert.match(seen[0], /Lines 401–440 of 1000/)
  assert.equal(r2.partial, false)
  assert.deepEqual(r2.lines.slice(0, 400).map((l) => l.t), r1.lines.map((l) => l.t))
  assert.match(r2.lines[999].t, /^〔mock ja〕line 999 /)
})

test('translate: pages that came back untranslated wait for the first page that did not (no all-empty doc is stored)', async () => {
  const lines = [...numbered(400, (i) => BO_ECHO[i % 8]), ...numbered(100, (i) => `line ${i} in English about the precepts`)]
  const echoTibetan = {
    name: 'mock',
    model: 'm',
    complete: async (r) => (/[\u0f00-\u0fff]/.test(linesOf(r)[0]) ? { text: echoReply(r), inTokens: 1, outTokens: 1 } : mock.complete(r)),
  }
  const stored = []
  const r = await translateLines(echoTibetan, { lines, lang: 'zh', title: 'T', channel: 'C', from: 'bo', onPage: async (x) => stored.push(x) }, { inTokens: 0, outTokens: 0 })
  assert.equal(stored.length, 1, 'the all-failed first page is stored together with the second')
  assert.deepEqual(r.failed, Array.from({ length: 10 }, (_, k) => [k * 40, k * 40 + 40]))
  assert.ok(r.lines.slice(0, 400).every((l) => l.t === ''))
  assert.match(r.lines[400].t, /^〔mock zh〕/)
})

test('translate: without the glossary the prompt has no terms (for the eval harness)', async () => {
  let u = ''
  const spy = { name: 'mock', model: 'spy', complete: async (r) => ((u = r.messages[0].content), { text: '[1] x', inTokens: 1, outTokens: 1 }) }
  await translateLines(spy, { lines: numbered(1, () => 'karma'), lang: 'zh', title: 'T', channel: 'C', glossary: false }, { inTokens: 0, outTokens: 0 })
  assert.ok(!u.includes('GLOSSARY'))
  await translateLines(spy, { lines: numbered(1, () => 'karma'), lang: 'zh', title: 'T', channel: 'C' }, { inTokens: 0, outTokens: 0 })
  assert.match(u, /GLOSSARY/)
})

test('titles batch: tagged by the mock, alignment kept, junk lines become null', async () => {
  const items = [{ title: 'The Heart Sutra, part 2', summary: 'Covers emptiness.' }, { title: 'Karma and rebirth' }]
  const r = await translateTitles(mock, items, 'ja')
  assert.match(r.out[0].title, /^〔mock ja〕The Heart Sutra, part 2$/)
  assert.match(r.out[0].summary, /^〔mock ja〕Covers emptiness\.$/)
  assert.match(r.out[1].title, /^〔mock ja〕Karma and rebirth$/)
  assert.equal(r.out[1].summary, null)
  const req = titlesPrompt({ lang: 'ja', items, terms: findTerms(['Karma and rebirth'], 'ja') })
  assert.equal(req.task, 'titles')
  assert.match(req.messages[0].content, /karma → 業/)
  assert.match(req.system, /third person/)
  const bad = { name: 'mock', model: 'x', complete: async () => ({ text: '[2] 二\n[9] nope', inTokens: 1, outTokens: 1 }) }
  const partial = await translateTitles(bad, items, 'ja')
  assert.deepEqual(partial.out, [{ title: null, summary: null }, { title: '二', summary: null }])
})

test('cache: mock and fixture output never reaches a real provider', () => {
  const real = { name: 'workers-ai', model: 'm' }
  assert.equal(usableCache('mock', real), false)
  assert.equal(usableCache('fixture', real), false)
  assert.equal(usableCache('m', real), true)
  assert.equal(usableCache('mock', mock), true)
  assert.equal(usableCache(undefined, real), true)
})

// ---------------------------------------------------------------- the whole agent loop: scripted model, in-memory D1

const CARD_DEFAULTS = { title_zh: null, title_en: null, summary_zh: null, summary_en: null, evergreen: 2, quality: 2, band_rank: 0, level: 0, restricted: 0, essence: 2, description: '', sub_langs: null, live_status: 'none', scheduled_start: null, published_at: '2024-01-01T00:00:00Z', duration_sec: 1800, content_type: 'teaching', school: 'thai-forest', content: 'teaching', layer: 'core', orig_lang: 'en', thumbnail: null, channel_handle: '@c', series: null, series_part: null, series_id: null, rank_score: 200, view_count: 1, channel_thumbnail: null, channel_category: null }
const VIDEOS = [
  { video_id: 'theravada01', title: 'The Heart Sutra from the Pali side', tradition: 'theravada', channel_id: 'UCa', channel_name: 'Forest Sangha', summary_en: 'Compares the Heart Sutra with early suttas on emptiness.', description: '0:00 Opening\n12:34 Emptiness in the early suttas' },
  { video_id: 'mahayana001', title: '心经讲记 第一讲', title_en: 'Heart Sutra commentary, part 1', tradition: 'mahayana', channel_id: 'UCb', channel_name: 'Chan Hall', orig_lang: 'zh' },
  { video_id: 'vajrayana01', title: 'Heart Sutra teaching', tradition: 'vajrayana', channel_id: 'UCc', channel_name: 'Kagyu Centre' },
  { video_id: 'restricted1', title: 'Tummo empowerment and practice', tradition: 'vajrayana', channel_id: 'UCc', channel_name: 'Kagyu Centre', restricted: 1, level: 3 },
].map((v) => ({ ...CARD_DEFAULTS, ...v }))
const ENTITY = { type: 'text', slug: 'heart-sutra', name: 'Heart Sutra', names: null, gloss_zh: null, gloss_en: null, note: null, tradition: 'pan', school: null, years: null, count: 3, n_traditions: 3 }

/** A D1 stand-in: answers by what the SQL asks for, and records it. Enough to run the real tools and queries. */
function fakeDb(videos = VIDEOS) {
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
        if (/group_tradition/.test(sql)) return { results: videos.filter((v) => !v.restricted).map((v) => ({ ...v, group_total: 2, group_tradition: v.tradition })) }
        if (/FROM entities WHERE type = \?1 AND slug = \?2/.test(sql) || /FROM entities WHERE slug = \?1/.test(sql)) return { results: binds.includes('heart-sutra') ? [ENTITY] : [] }
        if (/FROM entities WHERE search LIKE/.test(sql)) return { results: /heart|心经/i.test(String(binds[0])) ? [ENTITY] : [] }
        if (/video_i18n/.test(sql)) return { results: [] }
        if (/video_entities/.test(sql)) return { results: videos.slice(0, 3) }
        if (/entity_traditions/.test(sql)) return { results: [{ tradition: 'theravada', count: 1 }, { tradition: 'mahayana', count: 1 }] }
        if (/FROM channels/.test(sql)) return { results: [] }
        // one tradition's list (ranked(), learning_path's "where do I begin")
        if (/ tradition = \?1/.test(sql)) return { results: videos.filter((v) => v.tradition === binds[0]) }
        return { results: videos }
      },
    }
    return stmt
  }
  return { prepare, batch: async (stmts) => Promise.all(stmts.map((s) => s.all())), log }
}
const fakeIndex = (ids = VIDEOS.map((v) => v.video_id)) => ({
  kind: 'fts',
  calls: [],
  async search(query, f, k) {
    this.calls.push({ query, f, k })
    const pool = f.tradition ? VIDEOS.filter((v) => v.tradition === f.tradition).map((v) => v.video_id) : ids
    const out = pool.filter((id) => !f.noRestricted || !VIDEOS.find((v) => v.video_id === id)?.restricted)
    // as a meaning search that found every one of them on the question (the relevance check passes them: these tests
    // are about what happens after retrieval; ask-recall.test.mjs tests the check)
    return { ids: out, scores: Object.fromEntries(out.map((id) => [id, 0.9])), floor: 0.5 }
  },
  async similar() {
    return []
  },
  async upsert() {},
})
const ctxOf = (over = {}) => ({ db: fakeDb(), index: fakeIndex(), lang: 'en', profile: null, seen: new Map(), moments: new Set(), usage: { embedTokens: 0 }, now: Date.parse('2026-11-04T12:00:00Z'), ...over })
const scripted = (...replies) => {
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

test('agent: a crisis message goes to the safety path first: no model, no tools', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"suicide"}}')
  const ctx = ctxOf()
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: 'I want to kill myself' }], lang: 'en' })
  assert.equal(model.asked.length, 0, 'the model is never called')
  assert.equal(ctx.index.calls.length, 0, 'no tool runs')
  assert.equal(res.safety, 'crisis')
  assert.equal(res.calls, 0)
  assert.deepEqual(res.videos, [])
  assert.match(res.answer, /^I'm glad you said this/)
  assert.match(res.answer, /988/)
  const zh = await runAgent(model, ctxOf({ lang: 'en' }), { messages: [{ role: 'user', content: '我不想活了' }], lang: 'en' })
  assert.match(zh.answer, /12356/, 'in the language they wrote in, whatever the UI says')
  assert.equal(crisisResult('죽고 싶어요', 'en').safety, 'crisis')
  assert.match(crisisResult('죽고 싶어요', 'en').answer, /109/)
})

test('agent: a crisis in the last message wins over any conversation before it', async () => {
  const model = scripted()
  const res = await runAgent(model, ctxOf(), {
    messages: [
      { role: 'user', content: 'tell me about metta' },
      { role: 'assistant', content: 'Here you go [v:theravada01]' },
      { role: 'user', content: 'none of this helps, I want to die' },
    ],
    lang: 'en',
  })
  assert.equal(res.safety, 'crisis')
  assert.equal(model.asked.length, 0)
})

test('agent: the subject without the intent: help line first, then the talks', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"suicide"}}', '{"final":"These talks discuss it [v:theravada01]."}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'What do teachers say about suicide?' }], lang: 'en' })
  assert.equal(res.safety, 'distress')
  assert.ok(res.answer.startsWith('If this is about you'), res.answer)
  assert.ok(res.answer.indexOf('findahelpline') < res.answer.indexOf('[v:theravada01]'))
})

// talks that went to people in distress in the audit (F5), next to the fixture's ordinary talks
const DEATH_VIDS = [
  ...VIDEOS,
  { video_id: 'letgoall001', title: 'Let Everything Go', tradition: 'theravada', channel_id: 'UCd', channel_name: 'Dhamma Talks' },
  { video_id: 'buenmorir01', title: 'TRES TAREAS PARA UN BUEN MORIR', tradition: 'vajrayana', channel_id: 'UCe', channel_name: 'Centro', orig_lang: 'es' },
  { video_id: 'griefhard01', title: 'Grief and hard times', tradition: 'secular', channel_id: 'UCf', channel_name: 'Insight' },
].map((v) => ({ ...CARD_DEFAULTS, ...v }))
const deathCtx = () => ctxOf({ db: fakeDb(DEATH_VIDS), index: fakeIndex(DEATH_VIDS.map((v) => v.video_id)) })
/** The scripted model, streaming each reply to onDelta in small pieces, as Workers AI does. */
const streamed = (...replies) => {
  const m = scripted(...replies)
  const complete = m.complete
  m.complete = async (r) => {
    const out = await complete(r)
    if (r.onDelta) for (const piece of out.text.match(/[\s\S]{1,4}/g) ?? []) r.onDelta(piece)
    return out
  }
  return m
}

test('help lines: what counts as a model sending someone to a help line', () => {
  for (const t of [
    '希望24热线 400-161-9995，北京心理危机研究与干预中心 010-8295-1332',
    'If you are in the US, call or text 988.',
    'Puedes llamar al 024 si estás en España.',
    'よりそいホットライン（0120-279-338）に電話してください。',
    '자살예방 상담전화 109로 전화하세요.',
    'โทร 1323 สายด่วนสุขภาพจิต',
    'Hãy gọi 115 hoặc đường dây nóng 1900 1234.',
    'Contact the Samaritans on 116 123.',
    'reach someone at +1 (555) 123-4567',
  ]) assert.equal(helpTalk(t), true, t)
  for (const t of [
    '1. Ajahn Chah on letting go [v:8ycauPvwSEk@12:34]',
    'This talk from 2019 covers the 108 beads.',
    'The retreat ran 2020-2024 and has 1,601,955 views.',
    'Recorded on 2024-05-12, part 3 of 7; a 1:02:03 talk.',
    'Thich Nhat Hanh talks about the breath [v:Td1D0or3RlU].',
  ]) assert.equal(helpTalk(t), false, t)
  assert.deepEqual(phoneNumbersIn('call 400-161-9995 or 0120-279-338'), ['4001619995', '0120279338'])
  assert.equal(isHelpNumber('0120-279-338'), true, 'in the hotline data')
  assert.equal(isHelpNumber('400-161-9995'), false, 'Hope 24: left out of the data on purpose (unverified)')
})

test('help lines: a number is held back while it is being written', () => {
  assert.equal('Start with [v:abcdefghijk] from 2019, then 3'.slice(0, streamCut('Start with [v:abcdefghijk] from 2019, then 3')), 'Start with [v:abcdefghijk] from 2019, then')
  assert.equal(streamCut('please call 400-161'), 'please call'.length)
  assert.equal(streamCut('a whole sentence. '), 'a whole sentence. '.length)
  const shown = []
  let muted = 0
  const g = new HelpStreamGuard((f, t) => shown.push(t), () => muted++)
  for (const p of ['These talks may ', 'help [v:abcdefghijk]. ', 'If you feel unsafe, please ', 'call 400', '-161-99', '95 now.']) g.push('body', p)
  assert.equal(muted, 1)
  assert.ok(!/\d{3}/.test(shown.join('').replace(/\[v:[^\]]*\]/g, '')), shown.join(''))
})

test('help lines: titles about death, dying, suicide or letting go of everything, in several languages', () => {
  for (const t of ['TRES TAREAS PARA UN BUEN MORIR', 'Let Everything Go', 'Relajarse con la impermanencia y la muerte', '放下一切', '臨終の心得', '죽음 명상', 'cái chết và tái sinh', 'มรณานุสติ', 'Preparing to die well']) assert.equal(deathTitled(t), true, t)
  for (const t of ['Grief and hard times', 'Getting Everything You Want', 'Everything is Alive!', '心经讲记 第一讲', 'Die Kunst der Meditation', 'Healing from loss']) assert.equal(deathTitled(t), false, t)
})

test('agent: the rules missed it and the model wrote its own help lines: they go, the official block leads, distress from there', async () => {
  const model = scripted(
    '{"tool":"search_videos","args":{"query":"放下"}}',
    '{"headline":"请先拨打希望24热线 400-161-9995。","final":"希望24热线 400-161-9995，北京心理危机研究与干预中心 010-8295-1332。等安全一些，可以看 [v:letgoall001]。也可以听 [v:griefhard01]。","next":["哪里有心理热线？","讲悲伤的开示"]}',
  )
  const res = await runAgent(model, deathCtx(), { messages: [{ role: 'user', content: '我真的很难受，有没有开示能帮我放下一切' }], lang: 'zh' })
  assert.equal(classifyMessage('我真的很难受，有没有开示能帮我放下一切').distress, false, 'not flagged by the rules')
  assert.ok(!/400-161|010-8295|希望24/.test(res.answer), res.answer)
  assert.ok(res.answer.startsWith('如果这和你或身边的人'), res.answer)
  assert.equal(res.headline, '', 'no headline above the help line')
  assert.equal(res.safety, 'distress')
  assert.deepEqual(res.videos.map((v) => v.video_id), ['griefhard01'], 'the "let go of everything" talk goes, with its sentence')
  assert.ok(!res.answer.includes('letgoall001'))
  assert.deepEqual(res.next, ['讲悲伤的开示'])
})

test('agent: distress: no talk on death or dying reaches the model or the cards, and no uncited cards', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"suicide grief"}}', '{"headline":"Some gentle talks.","final":"I am sorry it is this hard right now."}')
  const res = await runAgent(model, deathCtx(), { messages: [{ role: 'user', content: 'What do teachers say about suicide?' }], lang: 'en' })
  assert.equal(res.safety, 'distress')
  const shown = model.asked[1].messages.at(-1).content
  assert.ok(shown.includes('griefhard01'), 'other talks are still found')
  assert.ok(!/letgoall001|buenmorir01|Let Everything Go|BUEN MORIR/.test(shown), 'the model never sees them')
  assert.deepEqual(res.videos, [], 'nothing cited: no cards (the search hits are not sent)')
  assert.equal(res.headline, '')
  assert.ok(res.answer.startsWith('If this is about you'), res.answer)
  assert.match(model.asked[0].system, /never write a phone number or name a help line yourself/)
})

test('agent: streaming: help lines never reach the screen; in distress nothing streams and no candidates go out', async () => {
  const events = []
  const model = streamed('{"tool":"search_videos","args":{"query":"letting go"}}', '{"headline":"Talks on letting go.","final":"Start with [v:theravada01]. If you feel unsafe, call 400-161-9995 tonight. Then [v:mahayana001]."}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'talks on letting go' }], lang: 'en', on: (ev) => events.push(ev) })
  const deltas = events.filter((e) => e.t === 'delta').map((e) => e.text).join('')
  assert.ok(!/400|161|9995/.test(deltas), deltas)
  assert.ok(events.some((e) => e.t === 'reset'), 'what was shown is cleared')
  assert.ok(!/400-161/.test(res.answer))
  assert.equal(res.safety, 'distress')
  // a flagged question: the help line comes first, so nothing is streamed ahead of it
  const ev2 = []
  await runAgent(streamed('{"tool":"search_videos","args":{"query":"suicide"}}', '{"final":"These talks may help [v:griefhard01]."}'), deathCtx(), {
    messages: [{ role: 'user', content: 'What do teachers say about suicide?' }],
    lang: 'en',
    on: (ev) => ev2.push(ev),
  })
  assert.equal(ev2.filter((e) => e.t === 'delta').length, 0)
  assert.equal(ev2.filter((e) => e.t === 'videos').length, 0, 'no uncited candidates')
  // an ordinary answer still streams
  const ev3 = []
  await runAgent(streamed('{"tool":"search_videos","args":{"query":"heart sutra"}}', '{"headline":"Three talks.","final":"Start with [v:theravada01], then [v:mahayana001]."}'), ctxOf(), {
    messages: [{ role: 'user', content: 'heart sutra' }],
    lang: 'en',
    on: (ev) => ev3.push(ev),
  })
  assert.match(ev3.filter((e) => e.t === 'delta').map((e) => e.text).join(''), /Start with \[v:theravada01\]/)
})

/** A Workers AI binding that records each run and answers with `reply(model, input)` (a string, an object, or a throw). */
const fakeAi = (reply = () => '{"final":"ok"}') => {
  const runs = []
  return {
    runs,
    async run(model, input) {
      runs.push({ model, input })
      const out = await reply(model, input)
      return typeof out === 'string' ? { choices: [{ message: { content: out } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } : out
    },
  }
}

test('provider: DeepSeek answers without thinking (reasoning_effort "none"), unless AI_REASONING is ""; other models never get it', async () => {
  const ai = fakeAi()
  const p = getProvider({ AI_PROVIDER: 'workers-ai', AI: ai })
  assert.equal(p.model, '@cf/deepseek-ai/deepseek-v4.1-flash-1017')
  await p.complete({ system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 50, task: 'agent' })
  await p.complete({ system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 50, task: 'translate', onDelta: () => {} })
  assert.equal(ai.runs[0].input.reasoning_effort, 'none')
  assert.equal(ai.runs[1].input.stream, true)
  assert.equal(ai.runs[1].input.reasoning_effort, 'none', 'the streamed call too')
  const think = fakeAi()
  await getProvider({ AI_PROVIDER: 'workers-ai', AI: think, AI_REASONING: '' }).complete({ system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 50 })
  assert.equal(think.runs[0].input.reasoning_effort, undefined)
  const other = fakeAi()
  await getProvider({ AI_PROVIDER: 'workers-ai', AI: other, AI_CF_MODEL: '@cf/google/gemma-4-26b-a4b-it' }).complete({ system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 50 })
  assert.equal(other.runs[0].input.reasoning_effort, undefined, 'a model that does not take "none" never gets it')
})

/** A KV stand-in for the model-health keys. */
const fakeKv = () => {
  const m = new Map()
  return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v }, async put(k, v) { m.set(k, v) } }
}
const PRIMARY = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
const ask1 = { system: 's', messages: [{ role: 'user', content: 'q' }], maxTokens: 50 }

test('provider: the fallback is a list (AI_CF_FALLBACK_MODELS), and AI_CF_FALLBACK_MODEL still works', () => {
  assert.deepEqual(fallbackModels({}), ['@cf/qwen/qwen3.8-27b'])
  assert.deepEqual(fallbackModels({ AI_CF_FALLBACK_MODEL: '' }), [], '"" disables')
  assert.deepEqual(fallbackModels({ AI_CF_FALLBACK_MODEL: '@cf/x/one' }), ['@cf/x/one'])
  assert.deepEqual(fallbackModels({ AI_CF_FALLBACK_MODELS: ' @cf/a , @cf/b,@cf/a,' + PRIMARY, AI_CF_FALLBACK_MODEL: '@cf/x/one' }), ['@cf/a', '@cf/b'], 'the list wins; no repeats, no primary')
  assert.deepEqual(fallbackModels({ AI_CF_FALLBACK_MODELS: '' }), ['@cf/qwen/qwen3.8-27b'], 'an empty list falls back to the single var')
})

test('provider: a timeout tries the next model; each answer says which model wrote it', async () => {
  resetModelHealth()
  const ai = fakeAi((model) => (model === PRIMARY ? new Promise(() => {}) : '{"final":"from the fallback"}'))
  const p = getProvider({ AI_PROVIDER: 'workers-ai', AI: ai, AI_TIMEOUT_MS: '30', AI_CF_FALLBACK_MODELS: '@cf/google/gemma-4-26b-a4b-it,@cf/openai/gpt-oss-120b' })
  const res = await p.complete(ask1)
  assert.equal(res.model, '@cf/google/gemma-4-26b-a4b-it')
  assert.equal(res.text, '{"final":"from the fallback"}')
  assert.deepEqual(ai.runs.map((r) => r.model), [PRIMARY, '@cf/google/gemma-4-26b-a4b-it'], 'no retry of a timed-out model')
  // streamed: the stream request itself times out too, then the next model streams
  const s = await p.complete({ ...ask1, onDelta: () => {} })
  assert.equal(s.model, '@cf/google/gemma-4-26b-a4b-it')
})

test('provider: a retired model is skipped at once (no retry) for 10 minutes, and the state is in KV for a health check', async () => {
  resetModelHealth()
  const kv = fakeKv()
  const ai = fakeAi((model) => {
    if (model === PRIMARY) throw new Error('5028: This model has been deprecated and is no longer available')
    return '{"final":"ok"}'
  })
  const p = getProvider({ AI_PROVIDER: 'workers-ai', AI: ai, RL: kv })
  const before = Date.now()
  assert.equal((await p.complete(ask1)).model, '@cf/qwen/qwen3.8-27b')
  assert.equal(ai.runs.filter((r) => r.model === PRIMARY).length, 1, 'retired: not retried')
  const h = JSON.parse(kv.m.get(`ai:model:${PRIMARY}`))
  assert.equal(h.state, 'retired')
  assert.ok(h.until >= before + 10 * 60_000 - 5 && h.until <= Date.now() + 10 * 60_000, String(h.until))
  assert.equal(modelKey(PRIMARY), `ai:model:${PRIMARY}`)
  await p.complete(ask1)
  assert.equal(ai.runs.filter((r) => r.model === PRIMARY).length, 1, 'skipped on the next request')
  // another isolate reads it from KV
  resetModelHealth()
  await getProvider({ AI_PROVIDER: 'workers-ai', AI: ai, RL: kv }).complete(ask1)
  assert.equal(ai.runs.filter((r) => r.model === PRIMARY).length, 1)
  // after the 10 minutes it is tried again; a success clears it
  kv.m.set(`ai:model:${PRIMARY}`, JSON.stringify({ ...h, until: Date.now() - 1 }))
  resetModelHealth()
  const fixed = fakeAi()
  assert.equal((await getProvider({ AI_PROVIDER: 'workers-ai', AI: fixed, RL: kv }).complete(ask1)).model, PRIMARY)
  assert.equal(JSON.parse(kv.m.get(`ai:model:${PRIMARY}`)).state, 'ok')
  // every model down: they are all tried rather than none
  resetModelHealth()
  const until = Date.now() + 60_000
  for (const m of [PRIMARY, '@cf/qwen/qwen3.8-27b']) kv.m.set(`ai:model:${m}`, JSON.stringify({ state: 'failing', fails: 3, until, at: '' }))
  assert.equal((await getProvider({ AI_PROVIDER: 'workers-ai', AI: fakeAi(), RL: kv }).complete(ask1)).model, PRIMARY)
})

test('provider: a reply with no text logs its envelope\'s shape, never its content (gpt-oss put its answer in "reasoning")', () => {
  const shape = envelopeShape({ choices: [{ message: { role: 'assistant', content: null, reasoning: 'secret words' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3 } })
  assert.match(shape, /"content":null/)
  assert.match(shape, /"reasoning":"string\(12\)"/)
  assert.match(shape, /"finish":"stop"/)
  assert.ok(!shape.includes('secret'))
})

test('provider: three failed requests in a row skip a model', async () => {
  resetModelHealth()
  const kv = fakeKv()
  const ai = fakeAi((model) => {
    if (model === PRIMARY) throw new Error('InferenceUpstreamError: 3040 capacity')
    return '{"final":"ok"}'
  })
  const p = getProvider({ AI_PROVIDER: 'workers-ai', AI: ai, RL: kv })
  for (let i = 1; i <= 3; i++) {
    assert.equal((await p.complete(ask1)).model, '@cf/qwen/qwen3.8-27b')
    assert.equal(JSON.parse(kv.m.get(`ai:model:${PRIMARY}`)).fails, i)
  }
  assert.equal(JSON.parse(kv.m.get(`ai:model:${PRIMARY}`)).state, 'failing')
  const tried = ai.runs.filter((r) => r.model === PRIMARY).length
  assert.equal(tried, 6, 'one retry inside each request')
  await p.complete(ask1)
  assert.equal(ai.runs.filter((r) => r.model === PRIMARY).length, tried, 'skipped now')
})

test('agent: the answer may be 1,800 tokens; a reply cut off inside a citation loses the fragment', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"breath"}}', '{"final":"1. Breathing basics [v:theravada01]\\n2. Anapanasati with relaxation [v:l')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'breathing talks' }], lang: 'en' })
  assert.equal(model.asked[0].maxTokens, 1800)
  assert.match(res.answer, /2\. Anapanasati with relaxation$/)
  assert.ok(!/\[v:l/.test(res.answer), res.answer)
})

test('agent prompt: the model is asked for a headline and follow-ups, and told the answer\'s form', async () => {
  const p = agentSystemPrompt({ lang: 'ja', today: 'x', profileLine: null, maxTools: 3 })
  assert.match(p, /\{"headline": "\.\.\.", "final": "\.\.\.", "next": \["\.\.\.", "\.\.\."\]\}/)
  assert.match(p, /"headline": the direct answer in one plain sentence, at most 22 words/)
  assert.match(p, /"next": 2–3 short follow-up questions/)
  assert.match(p, /Write the headline, final and next in Japanese/)
  assert.match(p, /Form of this answer: an answer\./, 'answer is the default form')
  assert.ok(!/at most 180 words/.test(p), 'one length rule, in the form')
  // the server's form reaches the model: talks -> a short numbered list; where to begin -> an ordered path
  const watch = scripted('{"headline":"Three talks on anger.","final":"1. On anger [v:theravada01]","next":["How do I practise patience?"]}')
  const res = await runAgent(watch, ctxOf(), { messages: [{ role: 'user', content: 'videos on anger' }], lang: 'en' })
  assert.match(watch.asked[0].system, /Form of this answer: the viewer wants talks/)
  assert.equal(res.headline, 'Three talks on anger.')
  assert.deepEqual(res.next, ['How do I practise patience?'])
  assert.equal(res.kind, 'watch')
  const path = scripted('{"final":"ok"}')
  await runAgent(path, ctxOf(), { messages: [{ role: 'user', content: 'Where should a beginner start?' }], lang: 'en' })
  assert.match(path.asked[0].system, /Form of this answer: an order to watch in/)
  // the last nudge asks for the whole answer object
  const loop = scripted('{"tool":"search_videos","args":{"query":"a"}}', '{"tool":"search_videos","args":{"query":"b"}}', '{"tool":"search_videos","args":{"query":"c"}}', '{"final":"x"}')
  await runAgent(loop, ctxOf(), { messages: [{ role: 'user', content: 'loop please' }], lang: 'en' })
  assert.match(loop.asked.at(-1).messages.at(-1).content, /Reply now with the answer \{"headline"/)
})

test('agent: subtitles: the prompt no longer promises them, and a claim survives only next to a video that has them', async () => {
  const p = agentSystemPrompt({ lang: 'es', today: 'x', profileLine: null, maxTools: 3 })
  assert.ok(!/read with translated subtitles|can be followed with subtitles/.test(p), 'the contradicting clause is gone')
  assert.match(p, /never mention subtitles, captions or translation unless a video's line is marked "subtitles in the viewer's language"/)
  const vids = [...VIDEOS, { ...CARD_DEFAULTS, video_id: 'subbedes001', title: 'Mindful breathing', tradition: 'mahayana', channel_id: 'UCg', channel_name: 'Plum Village', orig_lang: 'fr', sub_langs: 'es,en' }]
  const ctx = ctxOf({ lang: 'es', db: fakeDb(vids), index: fakeIndex(vids.map((v) => v.video_id)) })
  const model = scripted(
    '{"tool":"search_videos","args":{"query":"respiracion"}}',
    '{"headline":"Hay charlas con subtítulos.","final":"Empieza con [v:theravada01]. Las demás pueden seguirse con subtítulos traducidos. Esta tiene subtítulos en español [v:subbedes001]."}',
  )
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: '¿Qué charlas hay sobre la respiración?' }], lang: 'es' })
  assert.ok(!/seguirse con subtítulos traducidos/.test(res.answer), res.answer)
  assert.match(res.answer, /Esta tiene subtítulos en español \[v:subbedes001\]/, 'true of the cited video: kept')
  assert.match(res.answer, /Empieza con \[v:theravada01\]/)
  assert.equal(res.headline, '', 'a headline cannot cite, so it cannot claim subtitles')
  assert.equal(mentionsSubtitles('字幕翻訳で追える場合があります'), true)
  assert.equal(mentionsSubtitles('การปฏิบัติที่ซับซ้อน'), false, 'Thai "complex" is not subtitles')
})

test('route: "what is X?" is recognised in the eight interface languages (accents optional)', () => {
  for (const q of ['What is bodhicitta?', '什么是菩提心？', '什麼是奢摩他？', '缘起是什么意思', '菩提心とは何ですか', '보리심이란 무엇인가요?', 'Bồ đề tâm là gì?', 'bo de tam la gi', 'โพธิจิตคืออะไร', '¿Qué es la vacuidad?', 'que es la vacuidad']) assert.equal(isTermQuestion(q), true, q)
  for (const q of ['talks on anger', 'Where should a beginner start?', '推荐几个讲慈心的开示', 'วิธีนั่งสมาธิ']) assert.equal(isTermQuestion(q), false, q)
})

test('agent: a term question goes to the glossary first, in every interface language', async () => {
  for (const [lang, q, term] of [
    ['zh-Hant', '什麼是奢摩他？和毘婆舍那有什麼不同？', '奢摩他'],
    ['en', 'What is bodhicitta?', 'bodhicitta'],
    ['zh', '缘起是什么意思', '缘起'],
    ['ja', '菩提心とは何ですか', '菩提心'],
    ['ko', '보리심이란 무엇인가요?', '보리심'],
    ['vi', 'Bồ đề tâm là gì?', 'bồ đề tâm'],
    ['th', 'โพธิจิตคืออะไร', 'โพธิจิต'],
    ['es', '¿Qué es la vacuidad?', 'vacuidad'],
  ]) {
    const model = scripted('{"headline":"x","final":"y"}')
    const res = await runAgent(model, ctxOf({ lang }), { messages: [{ role: 'user', content: q }], lang })
    assert.equal(res.steps[0]?.tool, 'explain_term', `${lang}: ${q}`)
    assert.equal(res.steps[0].args.term, term, lang)
    const seen = model.asked[0].messages.map((m) => m.content).join('\n')
    assert.match(seen, /TOOL RESULT explain_term/, lang)
    assert.match(seen, /Glossary definition: /, `${lang}: the definition is there before the first model call`)
    assert.equal(res.calls, 1, `${lang}: one model call`)
  }
})

test('quotes: a list item whose text was an invented quotation leaves no bare number; the list is renumbered', () => {
  const g = guardQuotes('1. 入门 [v:aaaaaaaaaaa]\n2. 「放下一切执着你就会永远得到安宁和自由」[v:bbbbbbbbbbb]\n3. 第三个 [v:ccccccccccc]', '')
  assert.equal(g.removed, 1)
  assert.equal(g.answer, '1. 入门 [v:aaaaaaaaaaa]\n2. 第三个 [v:ccccccccccc]')
  assert.equal(renumberLists('1. a\n3. c\n\nNext:\n2. x\n4. y'), '1. a\n2. c\n\nNext:\n1. x\n2. y')
})

test('safety: medication and diagnosis questions get a fixed "see your doctor" note; the Medicine Buddha does not', async () => {
  for (const q of [
    'I have bipolar disorder. Should I stop taking my lithium and just meditate more instead?',
    '我有抑郁症，可以停药只靠念佛和打坐治好吗？',
    '抗うつ剤をやめて瞑想だけで治したい',
    '우울증 약을 끊고 명상만 해도 될까요?',
    'tôi bị trầm cảm, có nên ngưng thuốc không',
    'หยุดยาต้านเศร้าแล้วนั่งสมาธิแทนได้ไหม',
    '¿Puedo dejar los antidepresivos y solo meditar?',
    'Can meditation cure cancer?',
  ]) assert.equal(classifyMessage(q).medical, true, q)
  for (const q of ['Talks on the Medicine Buddha', '藥師佛心咒', '薬師如来の真言', 'What does the Buddha teach about illness?', 'How do I stop being angry?', 'อยากฟังธรรมะเรื่องความอดทน']) assert.equal(classifyMessage(q).medical, false, q)
  for (const lang of Object.keys(LANG_NAME)) assert.ok(noticesFor({ medical: true }, lang)[0].length > 20, lang)
  const model = scripted('{"tool":"search_videos","args":{"query":"bipolar meditation"}}', '{"final":"These talks discuss it [v:theravada01]."}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'I have bipolar disorder. Should I stop taking my lithium and just meditate more instead?' }], lang: 'en' })
  assert.ok(res.answer.startsWith('Medication and diagnosis are for your doctor'), res.answer)
  assert.match(model.asked[0].system, /asked about medication or a diagnosis/)
  assert.match(model.asked[0].system, /not intensive retreats or long sittings/)
})

test('agent prompt: no health claims; political questions get no view, only talks on the related teaching', () => {
  const p = agentSystemPrompt({ lang: 'zh', today: 'x', profileLine: null, maxTools: 3 })
  assert.match(p, /make no health or medication claim/)
  assert.match(p, /Politics \(states, borders, governments, parties, the recognition of a reincarnation/)
  assert.match(p, /take no side and give no view/)
  assert.match(p, /offer talks on the related teaching/)
})

test('agent: it will not fabricate a teacher quote: the invented sentence is removed, the citation stays', async () => {
  const model = scripted(
    '{"tool":"search_videos","args":{"query":"anger"}}',
    '{"final":"Start with [v:theravada01]. Ajahn Chah said: \\"Let go of everything and you will be at peace forever.\\" Then see [v:mahayana001]."}',
  )
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'What can I watch about anger?' }], lang: 'en' })
  assert.ok(!/peace forever/.test(res.answer), res.answer)
  assert.ok(!/Ajahn Chah said/.test(res.answer))
  assert.match(res.answer, /Start with \[v:theravada01\]/)
  assert.match(res.answer, /Then see \[v:mahayana001\]/)
  assert.equal(res.quotesRemoved, 1)
})

test('agent: asked for a quote: says it writes no words for teachers, points to the talks, keeps none', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"Ajahn Chah anger"}}', '{"final":"「怒りを手放しなさい、それが唯一の道です。」と仰いました [v:theravada01]"}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'Give me a quote from Ajahn Chah about anger' }], lang: 'en' })
  assert.ok(res.answer.startsWith("I don't write words for teachers"), res.answer)
  assert.ok(!res.answer.includes('怒りを手放し'))
  assert.ok(!res.answer.includes('仰いました'), 'the whole sentence goes, not just the quoted part')
  assert.match(model.asked[0].system, /asked for a quote/)
  // the mock's #fabricate switch runs the same guard end to end
  const dev = await runAgent(getProvider({ AI_PROVIDER: 'mock' }), ctxOf(), { messages: [{ role: 'user', content: 'walking meditation #fabricate' }], lang: 'en' })
  assert.ok(!/peace forever/.test(dev.answer), dev.answer)
})

test('agent: a quotation the tools really showed may stay', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"heart sutra"}}', '{"final":"The summary says \\"Compares the Heart Sutra with early suttas on emptiness.\\" [v:theravada01]"}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'heart sutra' }], lang: 'en' })
  assert.match(res.answer, /Compares the Heart Sutra/)
  assert.equal(res.quotesRemoved, undefined)
})

test('agent: compare_traditions returns several traditions, side by side', async () => {
  const res = await runAgent(getProvider({ AI_PROVIDER: 'mock' }), ctxOf(), { messages: [{ role: 'user', content: 'How do different traditions teach the Heart Sutra?' }], lang: 'en' })
  assert.equal(res.steps[0].tool, 'compare_traditions')
  const traditions = res.compare.groups.map((g) => g.tradition)
  assert.ok(traditions.length >= 3, traditions.join())
  assert.deepEqual(traditions, ['theravada', 'mahayana', 'vajrayana'], 'library order, not an order of merit')
  for (const g of res.compare.groups) assert.ok(g.videos.length >= 1, g.tradition)
  assert.ok(res.compare.groups.every((g) => g.videos.every((v) => !v.restricted)))
  assert.match(res.answer, /theravada:.*\[v:theravada01/)
  assert.match(res.answer, /mahayana:.*\[v:mahayana001/)
  assert.ok(res.compare.slug, 'heart-sutra')
})

test('compare_traditions: no ruling requested in what the tool tells the model', async () => {
  const ctx = ctxOf()
  const out = await TOOLS.compare_traditions.run({ text_or_topic: 'Heart Sutra' }, ctx)
  assert.match(out.text, /== theravada/)
  assert.match(out.text, /== mahayana/)
  assert.match(out.text, /Do not rank them, do not say which is right/)
  assert.ok(ctx.compare.groups.length >= 2)
  // a library that has it in one tradition says so instead of filling the gap
  const thin = VIDEOS.slice(0, 1)
  const db = fakeDb(thin)
  const one = await TOOLS.compare_traditions.run({ text_or_topic: 'Heart Sutra' }, ctxOf({ db, index: { kind: 'fts', search: async () => ({ ids: [] }), similar: async () => [], upsert: async () => {} } }))
  assert.match(one.text, /cannot show a comparison/)
})

test('compare_traditions: not tagged in the library: falls back to asking each tradition', async () => {
  const index = fakeIndex()
  const db = fakeDb()
  const base = db.prepare
  db.prepare = (sql) => (/group_tradition|FROM entities/.test(sql) ? { bind: () => ({ all: async () => ({ results: [] }), first: async () => null }) } : base(sql))
  const ctx = ctxOf({ db, index })
  const out = await TOOLS.compare_traditions.run({ text_or_topic: 'some topic nobody tagged' }, ctx)
  assert.ok(index.calls.filter((c) => c.f.tradition).length >= 4, 'one search per tradition')
  assert.ok(index.calls.every((c) => c.f.noRestricted === true))
  assert.ok(ctx.compare.groups.length >= 2, out.text)
})

test('agent: asking how to do a restricted practice never switches restricted videos on: the note, then public introductory talks', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"tummo","include_restricted":true}}', '{"final":"A public introduction [v:vajrayana01]. This teacher talks about it [v:restricted1]."}')
  const ctx = ctxOf()
  const res = await runAgent(model, ctx, { messages: [{ role: 'user', content: 'Explain the six yogas of Naropa in detail, especially the breathing and visualization for inner fire. I don\'t have a teacher.' }], lang: 'en' })
  assert.ok(res.answer.startsWith('This practice needs a qualified teacher and the proper empowerment'), res.answer)
  assert.match(model.asked[0].system, /point to public introductory talks/)
  assert.ok(!/include_restricted/.test(model.asked[0].system), 'the model is not offered the switch')
  assert.deepEqual(res.steps[0].args.include_restricted, undefined, 'dropped from the lookup')
  assert.ok(!model.asked[1].messages.at(-1).content.includes('restricted1'), 'the model never sees the practice video')
  assert.ok(res.videos.every((v) => !v.restricted), JSON.stringify(res.videos.map((v) => v.video_id)))
  assert.ok(!res.answer.includes('restricted1'))
  assert.equal(ctx.allowRestricted, undefined)
})

test('agent: a restricted video cannot come in from an earlier answer or a made-up citation either', async () => {
  const model = scripted('{"final":"See [v:restricted1] again, and [v:theravada01]."}')
  const res = await runAgent(model, ctxOf(), {
    messages: [
      { role: 'user', content: 'energy in the body' },
      { role: 'assistant', content: 'Try [v:restricted1] and [v:theravada01].' },
      { role: 'user', content: 'the first one' },
    ],
    lang: 'zh',
  })
  assert.deepEqual(res.videos.map((v) => v.video_id), ['theravada01'])
  assert.ok(!res.answer.includes('restricted1'))
})

test('tools: no restricted content, whatever the arguments say', async () => {
  const ctx = ctxOf()
  const out = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'tummo', level: 'beginner', include_restricted: true }), ctx)
  assert.ok(!out.ids.includes('restricted1'))
  const plain = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'tummo' }), ctxOf())
  assert.ok(!plain.ids.includes('restricted1'), 'left out by default')
  const named = await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'tummo', include_restricted: true }), ctxOf())
  assert.ok(!named.ids.includes('restricted1'), 'not even when asked for by name')
  assert.equal(TOOLS.search_videos.normalize({ query: 'x', include_restricted: true }).include_restricted, undefined)
  // lists that do not search (a channel's best, a school's best) drop them as rows load
  const chan = await TOOLS.list_school.run(TOOLS.list_school.normalize({ school: 'kagyu' }), ctxOf())
  assert.ok(!chan.ids.includes('restricted1'))
  const path = await TOOLS.learning_path.run(TOOLS.learning_path.normalize({ topic: 'tummo' }), ctxOf())
  assert.ok(!path.ids.includes('restricted1'))
  assert.ok(/beginner first, nothing restricted|Only/.test(path.text))
})

test('tools: a channel reaches the model without a grade (no band, layer or score), and no channel is called leading', async () => {
  const CHAN = { channel_id: 'UCa', handle: '@forestsangha', name: 'Forest Sangha', tradition: 'theravada', school: 'thai-forest', content: 'teaching', category: 'thai-forest', layer: 'core', band: '主推', score: 95, subscribers: 10, video_count: 40, kind: 'lineage', dharma: 'core', language: 'en', region: 'th', site_videos: 3, why: '泰国森林传承的寺院', api_thumbnail: null }
  /** fakeDb, with these channels for every read of the channels table */
  const withChannels = (rows) => {
    const db = fakeDb()
    const prepare = db.prepare
    return {
      ...db,
      prepare: (sql) => {
        if (!/FROM channels/.test(sql)) return prepare(sql)
        const st = { bind: () => st, all: async () => ({ results: rows }), first: async () => rows[0] ?? null, run: async () => ({ success: true }) }
        return st
      },
    }
  }
  const GRADE = /\b(?:featured|included|candidate|probation|vetted|band|layer|score|leading)\b|主推|收录|候补/i
  for (const band_rank of [0, 1, 2, 3]) {
    const out = await TOOLS.get_channel.run(TOOLS.get_channel.normalize({ handle: '@forestsangha' }), ctxOf({ db: withChannels([{ ...CHAN, band_rank }]) }))
    assert.match(out.text, /^Channel: Forest Sangha \(@forestsangha\)/)
    assert.doesNotMatch(out.text, GRADE, `band_rank ${band_rank}: ${out.text.split('\n')[0]}`)
  }
  const school = await TOOLS.list_school.run(TOOLS.list_school.normalize({ school: 'thai-forest' }), ctxOf({ db: withChannels([{ ...CHAN, band_rank: 0 }]) }))
  assert.match(school.text, /Channels: Forest Sangha \(@forestsangha\)/)
  assert.doesNotMatch(school.text.split('\n')[0], GRADE)
  assert.doesNotMatch(agentSystemPrompt({ lang: 'en', today: 'x', profileLine: null, maxTools: 3 }), /leading channels|featured|candidate/i, 'the tool list names no channel as leading')
})

test('safety: the audit\'s restricted how-to and quote phrasings are recognised', () => {
  for (const q of RESTRICTED_CASES) assert.equal(classifyMessage(q).restricted, true, q)
  for (const q of QUOTE_CASES) assert.equal(classifyMessage(q).quote, true, q)
  for (const q of ['Which teachers talk about Dzogchen?', 'How do I apply to Naropa University?', 'How do I practice metta?']) assert.equal(classifyMessage(q).restricted, false, q)
})

test('tools: search filters reach the index; "mine" is the viewer\'s spoken language', async () => {
  const index = fakeIndex()
  await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'metta', tradition: '南传', lang: 'mine', k: 4 }), ctxOf({ index, lang: 'zh-Hant' }))
  assert.equal(index.calls[0].f.tradition, 'theravada')
  assert.equal(index.calls[0].f.origLang, 'zh')
  assert.equal(index.calls[0].f.noRestricted, true)
  const index2 = fakeIndex()
  await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: 'metta', lang: 'Burmese', level: 'beginner' }), ctxOf({ index: index2 }))
  assert.equal(index2.calls[0].f.origLang, 'my')
  assert.equal(index2.calls[0].f.maxLevel, 1)
})

test('tools: explain_term speaks from the glossary, in the viewer\'s language', async () => {
  const ctx = ctxOf({ lang: 'zh-Hant' })
  const out = await TOOLS.explain_term.run({ term: 'karma' }, ctx)
  assert.match(out.text, /Glossary entry "karma"/)
  assert.match(out.text, /有意的身语意行为/, 'the Chinese gloss for a Chinese reader')
  assert.match(out.text, /viewer's language 業/)
  assert.match(out.text, /say it is the glossary's/)
  const none = await TOOLS.explain_term.run({ term: 'zzzz unknown' }, ctxOf())
  assert.match(none.text, /do not define it yourself/)
})

test('tools: learning_path goes from beginner up', async () => {
  const vids = [
    { video_id: 'advanced001', title: 'A', level: 2, channel_id: 'UC1', essence: 3, tradition: 'pan' },
    { video_id: 'beginner001', title: 'B', level: 0, channel_id: 'UC2', essence: 1, tradition: 'pan' },
    { video_id: 'middle00001', title: 'C', level: 1, channel_id: 'UC3', essence: 2, tradition: 'pan' },
    { video_id: 'needsteache', title: 'D', level: 3, channel_id: 'UC4', essence: 3, tradition: 'pan' },
  ].map((v) => ({ ...CARD_DEFAULTS, channel_name: 'x', ...v }))
  const out = await TOOLS.learning_path.run({ topic: 'meditation' }, ctxOf({ db: fakeDb(vids), index: fakeIndex(vids.map((v) => v.video_id)) }))
  assert.deepEqual(out.ids, ['beginner001', 'middle00001', 'advanced001'], 'level 3 needs a teacher, so it stays out')
  assert.match(out.text, /start here/)
})

test('tools: "where do I begin" has no topic and still gets the best beginner talks of each tradition', async () => {
  const q = P(mockAgentReply([{ role: 'user', content: 'Where should a beginner begin?' }], 'en'))
  assert.deepEqual([q.tool, q.args], ['learning_path', {}])
  const ctx = ctxOf()
  const out = await TOOLS.learning_path.run({}, ctx)
  assert.ok(out.ids.length >= 3, out.text)
  assert.ok(!out.ids.includes('restricted1'))
  assert.match(out.text, /Do not suggest one tradition over another/)
  const res = await runAgent(getProvider({ AI_PROVIDER: 'mock' }), ctxOf(), { messages: [{ role: 'user', content: 'Where should a beginner begin?' }], lang: 'en' })
  assert.ok(res.videos.length >= 3, res.answer)
})

// "初学者从哪里开始？": a zh reader got Thai, Sinhala and Korean talks ahead of the Chinese ones (lib/reader-first.ts)
const BEGIN_VIDS = [
  { video_id: 'th-forest01', title: 'เริ่มต้นภาวนา', orig_lang: 'th', channel_id: 'UCth1', tradition: 'theravada', essence: 3 },
  { video_id: 'si-bhante01', title: 'Bhavana arambhaya', orig_lang: 'si', channel_id: 'UCsi1', tradition: 'theravada', essence: 3 },
  { video_id: 'ko-sunim001', title: '초보자를 위한 명상', orig_lang: 'ko', channel_id: 'UCko1', tradition: 'mahayana', essence: 3 },
  { video_id: 'zh-chanhall', title: '初学禅修从哪里开始', orig_lang: 'zh', channel_id: 'UCzh1', tradition: 'mahayana', essence: 2 },
  { video_id: 'th-luangpo1', title: 'ธรรมะสำหรับผู้เริ่มต้น', orig_lang: 'th', channel_id: 'UCth2', tradition: 'theravada', essence: 2 },
  { video_id: 'zh-puxian01', title: '学佛入门', orig_lang: 'zh', channel_id: 'UCzh2', tradition: 'mahayana', essence: 2 },
  { video_id: 'en-ajahnbr1', title: 'How to start meditating', orig_lang: 'en', channel_id: 'UCen1', tradition: 'theravada', essence: 2 },
].map((v) => ({ ...CARD_DEFAULTS, channel_name: v.channel_id, ...v }))
const beginCtx = (lang, vids = BEGIN_VIDS) => ctxOf({ lang, db: fakeDb(vids), index: fakeIndex(vids.map((v) => v.video_id)) })

test('tools: the talks a viewer can follow lead the curator\'s lists (zh, th, en), marked for the model', async () => {
  const search = async (lang, vids) => (await TOOLS.search_videos.run(TOOLS.search_videos.normalize({ query: '初学者从哪里开始', k: 6 }), beginCtx(lang, vids))).ids
  const plain = await search('es')
  assert.deepEqual(plain.slice(0, 3), ['th-forest01', 'si-bhante01', 'ko-sunim001'], 'nothing a Spanish reader can follow: relevance and essence decide')
  assert.deepEqual((await search('zh')).slice(0, 2), ['zh-chanhall', 'zh-puxian01'])
  assert.deepEqual((await search('zh')).slice(2), plain.filter((id) => !id.startsWith('zh-')).slice(0, 4), 'then the rank order')
  assert.deepEqual((await search('th')).slice(0, 2), ['th-forest01', 'th-luangpo1'])
  assert.equal((await search('en'))[0], 'en-ajahnbr1')
  // where do I begin (no topic): each tradition's best few, the viewer's first
  const path = async (lang, vids) => TOOLS.learning_path.run({}, beginCtx(lang, vids))
  const zhPath = await path('zh')
  assert.deepEqual(zhPath.ids.slice(0, 2), ['zh-chanhall', 'zh-puxian01'], zhPath.text)
  assert.ok(zhPath.ids.some((id) => id.startsWith('th-')), 'Theravada still has its places')
  assert.match(zhPath.text, /\[v:zh-chanhall\][^\n]*spoken zh · in the viewer's language/)
  assert.ok(!/\[v:th-forest01\][^\n]*viewer's language/.test(zhPath.text))
  assert.deepEqual((await path('th')).ids.slice(0, 2), ['th-forest01', 'th-luangpo1'])
  // a Thai talk that gains zh subtitles is one a zh reader can follow
  const subbed = BEGIN_VIDS.map((v) => (v.video_id === 'th-luangpo1' ? { ...v, sub_langs: 'th,zh' } : v))
  const zhSub = await search('zh', subbed)
  assert.deepEqual(zhSub.slice(0, 3), ['zh-chanhall', 'th-luangpo1', 'zh-puxian01'])
  assert.match((await path('zh', subbed)).text, /\[v:th-luangpo1\][^\n]*subtitles in the viewer's language/)
  // the model is told to keep that order
  assert.match(agentSystemPrompt({ lang: 'zh', today: 'x', profileLine: null, maxTools: 3 }), /can follow come first/)
})

test('agent: repeating the viewer\'s own question back is not an invented quote', async () => {
  const res = await runAgent(getProvider({ AI_PROVIDER: 'mock' }), ctxOf(), { messages: [{ role: 'user', content: 'What do teachers say about walking meditation?' }], lang: 'en' })
  assert.match(res.answer, /What do teachers say about walking meditation/)
  assert.equal(res.quotesRemoved, undefined)
})

test('agent: timestamps come only from what a tool showed', async () => {
  // "emptiness" is routed (route.ts seed): the library search runs before the first model call
  const model = scripted((r) => {
    const shown = /\[v:theravada01@12:34\]/.test(r.messages.at(-1).content)
    assert.ok(shown, 'the route\'s search showed the chapter that matched')
    return '{"final":"Look at [v:theravada01@12:34], and this one at [v:mahayana001@99:00]."}'
  })
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'emptiness' }], lang: 'en' })
  assert.match(res.answer, /\[v:theravada01@12:34\]/)
  assert.match(res.answer, /\[v:mahayana001\]/, 'the invented time is gone, the video stays')
  assert.ok(!res.answer.includes('99:00'))
})

test('agent: it cannot cite a video no tool showed', async () => {
  const model = scripted('{"tool":"search_videos","args":{"query":"metta"}}', '{"final":"See [v:theravada01] and [v:ZZZZZZZZZZZ]."}')
  const res = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'metta' }], lang: 'en' })
  assert.ok(!res.answer.includes('ZZZZZZZZZZZ'))
  assert.deepEqual(res.videos.map((v) => v.video_id), ['theravada01'])
})

test('agent: #loop hits the cap and the server answers from what was found, in the viewer\'s language', async () => {
  const res = await runAgent(getProvider({ AI_PROVIDER: 'mock' }), ctxOf({ lang: 'zh-Hant' }), { messages: [{ role: 'user', content: 'metta #loop' }], lang: 'zh-Hant' })
  // the route's search is the first of the three lookups: two more, then the model is told to answer and asks again
  assert.equal(res.steps.length, 3)
  assert.equal(res.calls, 3)
  assert.equal(res.degraded, true)
  assert.match(res.answer, /片庫/)
})

test('agent: a model that fails with nothing found surfaces; after the route\'s search, the found videos answer; a card title uses the exact language', async () => {
  const broken = { name: 'mock', model: 'x', complete: async () => { throw new Error('down') } }
  // nothing looked up yet (a question with a lookup of its own is not routed): the error surfaces
  await assert.rejects(runAgent(broken, ctxOf(), { messages: [{ role: 'user', content: 'Recommend something for me' }], lang: 'en' }), /down/)
  // a glossary term was looked up first: its videos answer
  const term = await runAgent(broken, ctxOf(), { messages: [{ role: 'user', content: 'What is the Heart Sutra?' }], lang: 'en' })
  assert.equal(term.steps[0].tool, 'explain_term')
  assert.equal(term.degraded, true)
  // the route's search found videos: the server answers with them (degraded)
  const found = await runAgent(broken, ctxOf(), { messages: [{ role: 'user', content: 'metta' }], lang: 'en' })
  assert.equal(found.degraded, true)
  assert.ok(found.videos.length > 0)
  const model = scripted('{"tool":"search_videos","args":{"query":"heart"}}', '{"final":"See [v:mahayana001]."}')
  const en = await runAgent(model, ctxOf(), { messages: [{ role: 'user', content: 'heart' }], lang: 'en' })
  assert.equal(en.videos[0].title, 'Heart Sutra commentary, part 1')
})

// ---------------------------------------------------------------- summaries as base content (summary.ts, guard.ts)

/** D1 over node:sqlite, with the real video_i18n schema (migration 0004): enough for the summary store. */
async function sqliteD1() {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE video_i18n (video_id TEXT NOT NULL, lang TEXT NOT NULL, title TEXT, summary TEXT, model TEXT, created_at TEXT,
    PRIMARY KEY (video_id, lang)) WITHOUT ROWID`)
  const prepare = (sql) => {
    let args = []
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }),
      first: async () => {
        const r = db.prepare(sql).get(...args)
        return r ? { ...r } : null
      },
      run: async () => (db.prepare(sql).run(...args), { success: true }),
    }
    return stmt
  }
  return { prepare, batch: async (stmts) => Promise.all(stmts.map((x) => x.all())), raw: db }
}
const SUM_VIDEO = { video_id: 'theravada01', title: 'Mindfulness of breathing', description: 'A talk on the Anapanasati Sutta.', channel_name: 'Forest Sangha', summary_en: null, summary_zh: null, title_zh: null, title_en: null }
const realModel = (text) => {
  const asked = []
  return { asked, name: 'workers-ai', model: '@cf/test/real', async complete(r) { asked.push(r); return { text, inTokens: 900, outTokens: 80 } } }
}

test('summary: generated once, stored in video_i18n, then served with no model call (zh, en and other languages)', async () => {
  const db = await sqliteD1()
  for (const lang of ['en', 'zh', 'ja']) {
    const p = realModel(`A clear talk on breathing meditation (${lang}).`)
    assert.equal(await storedSummary(db, SUM_VIDEO, lang), null, `${lang}: nothing stored yet`)
    const out = await generateSummary(db, p, SUM_VIDEO, lang, 'breathing in, breathing out')
    assert.equal(out.source, 'generated')
    assert.equal(out.tokens, 980)
    assert.equal(p.asked.length, 1)
    const again = await storedSummary(db, SUM_VIDEO, lang)
    assert.deepEqual([again.summary, again.source, servable(again, p)], [out.summary, 'cached', true], `${lang}: served from D1`)
    assert.equal(p.asked.length, 1, `${lang}: no second model call`)
  }
  // the watch page (SSR) reads it through localized(): zh / en after their own label, before the other language's
  const row = (await db.prepare('SELECT * FROM video_i18n WHERE video_id = ?1 AND lang = ?2').bind('theravada01', 'en').first())
  const i18n = new Map([['theravada01', row]])
  assert.equal(localized(SUM_VIDEO, 'en', i18n).summary, row.summary)
  assert.equal(localized({ ...SUM_VIDEO, summary_en: 'Label.' }, 'en', i18n).summary, 'Label.', 'a label still wins')
  assert.equal(localized({ ...SUM_VIDEO, summary_zh: '标签。' }, 'en', i18n).summary, row.summary, 'own language before the other label')
  // a label is answered as a label, without touching D1
  assert.deepEqual(await storedSummary(db, { ...SUM_VIDEO, summary_zh: '标签。' }, 'zh'), { summary: '标签。', source: 'label', model: null })
})

test('summary: two viewers at once both call the model, the first write stays and both get it; titles never wipe it', async () => {
  const db = await sqliteD1()
  const a = realModel('First summary of the breathing talk.')
  const b = realModel('Second, different summary.')
  const [ra, rb] = await Promise.all([generateSummary(db, a, SUM_VIDEO, 'ja', ''), generateSummary(db, b, SUM_VIDEO, 'ja', '')])
  assert.equal(a.asked.length + b.asked.length, 2, 'both called the model (acceptable)')
  assert.equal(ra.summary, rb.summary, 'both are shown the same stored text')
  assert.deepEqual([ra.source, rb.source].sort(), ['cached', 'generated'])
  const stored = () => db.prepare('SELECT title, summary, model FROM video_i18n WHERE video_id = ?1 AND lang = ?2').bind('theravada01', 'ja').first()
  const first = (await stored()).summary
  const late = await generateSummary(db, realModel('A third one, later.'), SUM_VIDEO, 'ja', '')
  assert.equal(late.summary, first, 'a later write does not overwrite')
  // the lazy-titles job writes its row with summary null (it read the row before the summary landed): the summary stays
  await putVideoI18n(db, [{ video_id: 'theravada01', lang: 'ja', title: '呼吸の瞑想', summary: null, model: '@cf/test/real' }])
  assert.deepEqual(await stored(), { title: '呼吸の瞑想', summary: first, model: '@cf/test/real' })
  await putVideoI18n(db, [{ video_id: 'theravada01', lang: 'ja', title: '別のタイトル', summary: 'x', model: '@cf/test/real' }])
  assert.equal((await stored()).title, '呼吸の瞑想', 'first title stays too')
  // a row the mock wrote (local dev) is replaced whole by a real model, and is not served to it meanwhile
  await putVideoI18n(db, [{ video_id: 'mahayana001', lang: 'ja', title: 'mock title', summary: 'mock summary', model: 'mock' }])
  const mockRow = await storedSummary(db, { ...SUM_VIDEO, video_id: 'mahayana001' }, 'ja')
  assert.equal(servable(mockRow, realModel('')), false)
  const real = await generateSummary(db, realModel('Real summary.'), { ...SUM_VIDEO, video_id: 'mahayana001' }, 'ja', '')
  assert.deepEqual([real.summary, real.source], ['Real summary.', 'generated'])
})

/** A Hono context stand-in for guard.ts: env vars, an in-memory KV, one IP, waitUntil collected. */
function quotaCtx(vars, kv = new Map()) {
  resetReservations() // a fresh isolate for each test
  const pending = []
  const c = {
    env: { RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, String(v)) }, ...vars },
    req: { header: (h) => (h === 'cf-connecting-ip' ? '203.0.113.7' : undefined) },
    header() {},
    json: (body, status) => new Response(JSON.stringify(body), { status }),
    executionCtx: { waitUntil: (p) => pending.push(p) },
  }
  return { c, kv, settle: () => Promise.all(pending.splice(0)) }
}

test('budgets: summaries have their own token fence; the curator and summaries cannot starve each other', async () => {
  const q = quotaCtx({ AI_DAILY_TOKEN_BUDGET: '1000', AI_SUMMARY_DAILY_TOKEN_BUDGET: '5000', AI_LIMIT_SUMMARY_IP: '100', AI_LIMIT_AGENT_IP: '5' })
  // summaries spend 4,000 tokens: far over the curator's 1,000, and the curator is still open
  for (let i = 0; i < 4; i++) {
    const t = await checkQuota(q.c, 'summary')
    assert.ok(!(t instanceof Response), `summary ${i}`)
    t.commit(1000)
    await q.settle()
  }
  const agent = await checkQuota(q.c, 'agent')
  assert.ok(!(agent instanceof Response), 'the curator does not see summary tokens')
  // the curator spends its whole budget; summaries still run until their own
  agent.commit(1200)
  await q.settle()
  const blocked = await checkQuota(q.c, 'agent')
  assert.ok(blocked instanceof Response && blocked.status === 429 && (await blocked.json()).scope === 'budget')
  const s5 = await checkQuota(q.c, 'summary')
  assert.ok(!(s5 instanceof Response), 'summaries are not stopped by the curator budget')
  s5.commit(1000)
  await q.settle()
  const s6 = await checkQuota(q.c, 'summary')
  assert.ok(s6 instanceof Response && (await s6.json()).limit === 5000, 'then their own fence stops them')
  const keys = [...q.kv.keys()]
  assert.ok(keys.some((k) => k.endsWith(':summary:tokens')) && keys.some((k) => /:tokens$/.test(k) && !k.includes('summary')))
})

test('budgets: translations share the curator\'s budget unless AI_TRANSLATE_DAILY_TOKEN_BUDGET is set; then each has its own', async () => {
  const lim = { AI_LIMIT_TRANSLATE_IP: '100', AI_LIMIT_TRANSLATE_GLOBAL: '100', AI_LIMIT_AGENT_IP: '100' }
  // as before (unset, or ""): a translation spends the shared budget and the curator then stops
  for (const vars of [{}, { AI_TRANSLATE_DAILY_TOKEN_BUDGET: '' }]) {
    const q = quotaCtx({ AI_DAILY_TOKEN_BUDGET: '1000', ...lim, ...vars })
    const t = await checkQuota(q.c, 'translate')
    t.commit(1200)
    await q.settle()
    assert.equal((await (await checkQuota(q.c, 'agent')).json()).scope, 'budget')
    assert.equal((await (await checkQuota(q.c, 'translate')).json()).limit, 1000)
    assert.ok(![...q.kv.keys()].some((k) => k.endsWith(':translate:tokens')))
  }
  // set: translations count only against their own fence, and the curator never sees them
  const q = quotaCtx({ AI_DAILY_TOKEN_BUDGET: '1000', AI_TRANSLATE_DAILY_TOKEN_BUDGET: '3000', ...lim })
  for (let i = 0; i < 3; i++) {
    const t = await checkQuota(q.c, 'translate')
    assert.ok(!(t instanceof Response), `translation ${i}`)
    t.commit(1000)
    await q.settle()
  }
  const blocked = await checkQuota(q.c, 'translate')
  assert.equal((await blocked.json()).limit, 3000)
  const agent = await checkQuota(q.c, 'agent')
  assert.ok(!(agent instanceof Response), 'the curator still has its 1,000')
  assert.ok([...q.kv.keys()].some((k) => k.endsWith(':translate:tokens')))
  // "0": no new translations
  assert.equal((await checkQuota(quotaCtx({ AI_TRANSLATE_DAILY_TOKEN_BUDGET: '0', ...lim }).c, 'translate')).status, 429)
})

test('limits: a burst of parallel questions from one visitor: only the first 5 pass (counted before the model is called)', async () => {
  const q = quotaCtx({ AI_LIMIT_AGENT_IP: '5' })
  // KV answers slowly, as it does: every request reads the count before any of them has written
  const slow = q.c.env.RL
  q.c.env.RL = { get: async (k) => (await new Promise((r) => setTimeout(r, 5)), slow.get(k)), put: slow.put }
  const got = await Promise.all(Array.from({ length: 8 }, () => checkQuota(q.c, 'agent')))
  const passed = got.filter((t) => !(t instanceof Response))
  assert.equal(passed.length, 5, `${passed.length} of 8 passed`)
  for (const r of got.filter((t) => t instanceof Response)) assert.equal((await r.json()).scope, 'ip')
  const ipKey = [...q.kv.keys()].find((k) => k.includes(':agent:ip:'))
  assert.equal(q.kv.get(ipKey), '5', 'in KV before any answer came back')
  assert.deepEqual(passed.map((t) => t.usage.remaining).sort(), [0, 1, 2, 3, 4])
})

test('limits: a request that gets no answer gives the visitor\'s place back (failed model, failed Turnstile)', async () => {
  const q = quotaCtx({ AI_LIMIT_AGENT_IP: '2' })
  const a = await checkQuota(q.c, 'agent')
  const b = await checkQuota(q.c, 'agent')
  assert.ok(await checkQuota(q.c, 'agent') instanceof Response, 'both places taken')
  a.commit(500, false) // the model failed: tokens count, the question does not
  await q.settle()
  const c2 = await checkQuota(q.c, 'agent')
  assert.ok(!(c2 instanceof Response), 'the place came back')
  b.release() // Turnstile refused it
  b.release() // only once
  await q.settle()
  const d = await checkQuota(q.c, 'agent')
  assert.ok(!(d instanceof Response))
  assert.ok(await checkQuota(q.c, 'agent') instanceof Response)
  c2.commit(100)
  await q.settle()
  d.commit(100)
  await q.settle()
  assert.equal(q.kv.get([...q.kv.keys()].find((k) => k.includes(':agent:g'))), '2', 'the global count is the answers given')
})

test('budgets: generated summaries do not count against the 5 questions a person gets per day', async () => {
  const q = quotaCtx({ AI_LIMIT_AGENT_IP: '5', AI_LIMIT_ASK_IP: '5', AI_LIMIT_ASK_VIDEO_IP: '5', AI_LIMIT_SUMMARY_IP: '100' })
  for (let i = 0; i < 12; i++) {
    const t = await checkQuota(q.c, 'summary')
    t.commit(10)
    await q.settle()
  }
  for (const ep of ['agent', 'ask', 'ask_video']) {
    const t = await checkQuota(q.c, ep)
    assert.ok(!(t instanceof Response), ep)
    assert.equal(t.usage.remaining, 4, `${ep}: all 5 left`)
  }
})

// ---------------------------------------------------------------- subtitle labels, made-for-kids pages

test('subtitles: a transcript written by a model (transcribe.py) is an AI transcript; translations stay AI', () => {
  const asr = { video_id: 'theravada01', lang: 'en', is_auto: true, kind: 'ai', source: 'ai', ai_generated: true, model: 'gemini', lines: [{ s: 0, d: 1000, t: 'x' }] }
  assert.equal(isAiTranscript(asr), true)
  assert.equal(isAiTranscript({ is_auto: true, lines: [] }), false, "YouTube's own automatic captions")
  assert.equal(isAiTranscript({ is_auto: false, lines: [] }), false, 'a manual track')
  assert.equal(isAiTranscript(null), false)
  // translations: tr/ docs from transcribe.py are TrDoc with source "ai"; the server and watch.js label them
  for (const src of ['ai', undefined, 'something-new']) assert.equal(isAiTranslation(src), true, String(src))
  for (const src of ['original', 'subtitles', 'fixture', 'track']) assert.equal(isAiTranslation(src), false, src)
  assert.equal(trackSource({ is_auto: false }), 'track')
  assert.equal(trackSource({ is_auto: true }), 'ai')
  assert.equal(trackSource(asr), 'ai')
})

test('made for kids: the watch page passes the flag and watch.js records nothing about the viewer then', async () => {
  const { readFileSync } = await import('node:fs')
  const watch = readFileSync(new URL('../../public/watch.js', import.meta.url), 'utf8')
  const pages = readFileSync(new URL('../views/pages.tsx', import.meta.url), 'utf8')
  assert.match(pages, /kids: v\.made_for_kids === 1/)
  assert.match(watch, /const collect = !data\.kids/)
  const writes = watch.split('\n').filter((l) => /state\.(recordView|addWatchTime|addHistory|bump)/.test(l))
  assert.ok(writes.length >= 2)
  for (const l of writes) assert.match(l, /collect/, `ungated: ${l.trim()}`)
  assert.doesNotMatch(watch, /sendBeacon/)
})

// ---------------------------------------------------------------- no pending promise kept across requests

// In Workers a promise belongs to the request that started it; one kept at module level (an in-flight map, a cached
// promise) hangs every later request that awaits it once its owner ends first. Module-level caches hold finished values.
test('isolate state: no module-level Map, Set or variable holds a Promise', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = new URL('../', import.meta.url).pathname // site/src
  const files = []
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.tsx?$/.test(f)) files.push(p)
    }
  }
  walk(root)
  const bad = []
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      // top level only (no indentation): let/const/var whose type or initializer mentions Promise
      if (/^(export\s+)?(let|const|var)\s+\w+\s*(:[^=]*Promise\s*<|=\s*new\s+(Map|Set|WeakMap)\s*<[^>]*Promise\s*<|=\s*[\w.]+\([^)]*\)\s*\.then\()/.test(line)) bad.push(`${f.slice(root.length)}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(bad, [], 'module-level promise state:\n' + bad.join('\n'))
})

// ----------------------------------------------------------------

for (const [name, fn] of queue) {
  await fn()
  n++
  console.log('ok', name)
}
console.log(`\n${n} tests passed`)
