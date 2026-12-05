// The answer stream (stream.ts) and the routing before the first model call (route.ts): pure parts.
// Run: node --test src/ai/stream.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planRoute } from './route.ts'
import { decodeEvent, encodeEvent, FinalStream, SSE_HEADERS, SSE_PAD, sseData, textChunks } from './stream.ts'

test('stream: one JSON line per event with ms, padding first, headers keep Cloudflare from buffering', () => {
  const line = encodeEvent({ t: 'delta', f: 'body', text: 'a\nb "q"' }, Date.now() - 5)
  assert.ok(line.endsWith('\n'))
  assert.equal(line.split('\n').length, 2) // a newline inside the text stays escaped
  const ev = decodeEvent(line)
  assert.equal(ev.text, 'a\nb "q"')
  assert.ok(ev.ms >= 5)
  assert.equal(decodeEvent(SSE_PAD), null)
  assert.equal(decodeEvent('data: {"t":"done"}').t, 'done')
  assert.equal(decodeEvent('not json'), null)
  assert.match(SSE_HEADERS['Content-Type'], /text\/event-stream/)
  assert.match(SSE_HEADERS['Cache-Control'], /no-transform/)
  assert.ok(SSE_PAD.length > 2000)
})

test('stream: the answer object comes out as it is written; tool calls and other replies stay silent', () => {
  const run = (txt, step) => {
    const got = { headline: '', final: '' }
    const fs = new FinalStream((f, t) => (got[f] += t))
    for (let i = 0; i < txt.length; i += step) fs.push(txt.slice(i, i + step))
    return { state: fs.state, got, emitted: fs.emitted }
  }
  const reply =
    '<think>hmm</think>\n```json\n{"headline": "Several traditions teach the Heart Sutra.", "final": "Start with [v:abcdefghijk]\\nthen \\"form is emptiness\\" \\u00e9", "next": ["a", {"x": "}"}]}\n```'
  for (const step of [1, 2, 7, 1000]) {
    const r = run(reply, step)
    assert.deepEqual(r.got, { headline: 'Several traditions teach the Heart Sutra.', final: 'Start with [v:abcdefghijk]\nthen "form is emptiness" é' }, `step ${step}`)
    assert.equal(r.state, 'end')
  }
  assert.deepEqual(run('{"tool": "search_videos", "args": {"query": "metta"}}', 3).got, { headline: '', final: '' })
  assert.equal(run('[{"tool": "a"}]', 3).state, 'off')
  assert.equal(run('Plain text answer.', 3).state, 'off')
  assert.equal(run('{"final": "cut off mid', 1).got.final, 'cut off mid')
  assert.deepEqual(sseData('{"response":"hi"}'), { text: 'hi' })
  assert.deepEqual(sseData('{"choices":[{"delta":{"content":"yo"}}]}'), { text: 'yo' })
  assert.deepEqual(sseData('[DONE]'), { text: '', done: true })
  const text = 'One. Two? 三。四！\nfive'
  assert.deepEqual(textChunks(text), ['One. ', 'Two? ', '三。', '四！\n', 'five'])
  assert.equal(textChunks(text).join(''), text)
})

test('route: a library search before the first model call for most questions; small talk and pointing back do not search', () => {
  assert.deepEqual(planRoute('metta'), { route: 'seed', form: 'answer' })
  assert.deepEqual(planRoute('Ajahn Chah on patience'), { route: 'seed', form: 'answer' })
  assert.deepEqual(planRoute('心经'), { route: 'seed', form: 'answer' })
  for (const q of ['hi', 'Thanks!', '你好', 'ありがとう', 'xin chào', 'สวัสดีครับ', 'gracias']) assert.equal(planRoute(q).route, 'none', q)
  assert.equal(planRoute('the second one', { followUp: true }).route, 'none')
  assert.equal(planRoute('第二个', { followUp: true }).route, 'none')
  assert.equal(planRoute('the second one').route, 'seed', 'a first question is never a follow-up')
})

test('route: questions with a lookup of their own go to the model, which picks it; the form follows the question', () => {
  for (const q of ['How do different traditions teach the Heart Sutra?', '各传承怎么讲《心经》？', 'What is emptiness?', '什么是空性？', 'recommend something for me', 'talks by @plumvillage', 'talks on the breath in my language'])
    assert.equal(planRoute(q).route, 'none', q)
  assert.equal(planRoute('Where should a beginner start?').form, 'path')
  assert.equal(planRoute('禅修入门从哪里开始').form, 'path')
  assert.equal(planRoute('videos about walking meditation').form, 'watch')
  assert.equal(planRoute('找一些讲慈心的开示').form, 'watch')
  assert.equal(planRoute('metta').form, 'answer')
})
