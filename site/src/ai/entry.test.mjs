// The AI's entrances (ai/entry.ts): the switches, the talk's ready questions, the pages' questions, the ready forms the
// agent keeps a day. Bundled with esbuild first (the module imports without extensions). Run: node --test src/ai/entry.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const out = await build({
  stdin: { contents: "export * from './entry.ts'\nexport { makeT } from '../i18n/index.ts'", resolveDir: dirname(fileURLToPath(import.meta.url)), loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
})
const E = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
const en = E.makeT('en')
const zh = E.makeT('zh')

test('switches: "1" on, "preview", anything off-like or unset off; the edge key part only while one is not off', () => {
  assert.deepEqual(['1', 'preview', ' PREVIEW ', '0', 'off', 'false', '', undefined].map(E.gate), ['on', 'preview', 'preview', 'off', 'off', 'off', 'off', 'off'])
  assert.equal(E.gateTag({}), '')
  assert.equal(E.gateTag({ AI_COMPANION: '0', AI_FLOAT: '0' }), '')
  assert.equal(E.gateTag({ AI_COMPANION: 'preview', AI_FLOAT: 'preview' }), 'pp')
  assert.equal(E.gateTag({ AI_COMPANION: '1', AI_FLOAT: '0' }), 'ox')
})

const talk = (o = {}) => ({ video_id: 'abcdefghijk', content_type: 'commentary', transcript: true, entities: [], ...o })
const heart = [
  { type: 'teacher', name: 'Ajahn Chah' },
  { type: 'text', name: 'Heart Sutra' },
  { type: 'topic', name: 'emptiness' },
]

test("a talk's ready questions: what it says first (with a transcript), then its subject; at most 4, the same every time", () => {
  const qs = E.videoQuestions(talk({ entities: heart }), en)
  assert.equal(qs.length, E.MAX_READY)
  assert.deepEqual(qs.slice(0, 2).map((x) => [x.id, x.route]), [['v_points', 'video'], ['v_text', 'video']])
  assert.equal(qs[1].q, 'What does this talk say about Heart Sutra?')
  assert.deepEqual(E.videoQuestions(talk({ entities: heart }), en), qs, 'deterministic per talk')
  // without a transcript: only questions about its subject, which go to the agent
  const none = E.videoQuestions(talk({ entities: heart, transcript: false }), en)
  assert.ok(none.length > 0 && none.every((x) => x.route === 'expert'))
  assert.equal(none[0].q, 'What is Heart Sutra about?')
  // nothing to go by: nothing (the strip keeps the field)
  assert.deepEqual(E.videoQuestions(talk({ transcript: false }), en), [])
  // a guided meditation asks how it guides; a Q&A which questions it answers
  assert.equal(E.videoQuestions(talk({ content_type: 'guided-meditation' }), en)[0].id, 'v_guide')
  assert.equal(E.videoQuestions(talk({ content_type: 'qa' }), en)[0].id, 'v_questions')
  // in the reader's language, a text's name in its book marks
  const zq = E.videoQuestions(talk({ entities: [{ type: 'text', name: '心经' }], transcript: false }), zh)
  assert.equal(zq[0].q, '《心经》讲的是什么？')
})

test("the pages' questions: by the name's kind, a channel, a tradition, the home page's text of the day", () => {
  assert.deepEqual(E.nameAsks(en, 'Ajahn Chah', 'teacher').map((x) => x.q), ['Where do I start with Ajahn Chah’s talks?', 'What does Ajahn Chah teach most?', 'Who is Ajahn Chah?'])
  assert.equal(E.nameAsks(en, 'Heart Sutra', 'text').length, 3)
  assert.equal(E.channelAsks(en, 'Plum Village')[0].q, 'What does Plum Village teach?')
  assert.equal(E.traditionAsks(en, 'Theravada').length, 3)
  const day = Date.parse('2026-12-04T15:00:00Z')
  const a = E.homeAsks(en, ['Heart Sutra', 'Lotus Sutra'], new Date(day))
  const b = E.homeAsks(en, ['Heart Sutra', 'Lotus Sutra'], new Date(day + 86_400_000))
  assert.equal(a.length, 3)
  assert.notEqual(a[2].q, b[2].q, 'another text the next ET day')
  assert.equal(E.homeAsks(en, []).at(-1).q, 'What are the Four Noble Truths?')
  assert.equal(E.pageAsks(zh)[0].q, '初学佛法从哪里开始？')
})

test('ready forms: a question of a page or companion form is kept a day; anything else is not', () => {
  assert.ok(E.fixedForm('What is Heart Sutra about?', 'en'))
  assert.ok(E.fixedForm('  Who is   Ajahn Chah? ', 'en'))
  assert.ok(E.fixedForm('How do I start meditating?', 'en'))
  assert.ok(E.fixedForm('《心经》讲的是什么？', 'zh'))
  assert.ok(!E.fixedForm('Why did Ajahn Chah leave the monastery in 1946?', 'en'))
  assert.ok(!E.fixedForm('', 'en'))
})

test("a ready video question's key: per video, language and question, the same for the same words", async () => {
  const k = await E.askVideoKey('abcdefghijk', 'en', 'What are the main points of this talk?')
  assert.match(k, /^av:v1:abcdefghijk:en:[0-9a-f]{32}$/)
  assert.equal(await E.askVideoKey('abcdefghijk', 'en', ' What are the main  points of this talk? '), k)
  assert.notEqual(await E.askVideoKey('abcdefghijk', 'zh', 'What are the main points of this talk?'), k)
})
