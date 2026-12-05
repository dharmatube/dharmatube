// Alerts to Bark and Telegram (lib/notify.ts). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'
import { fakeKv, SECRETS, stubFetch } from './ops-test-kit.mjs'

const { syncAlerts, openAlerts, send, ALERT_PREFIX, ALERT_REPEAT_MS, etTime } = await import('./notify.ts')

const problem = { key: 'ai_chat', title: 'AI 主模型不回答', detail: '模型 @cf/x：超时 15 秒', visitors: '备用模型在回答', fix: '换主模型（RUNBOOK ai_chat）' }
const H = 3600_000

test('an alert is pushed once, stays quiet for 6 hours, is pushed again, then one "recovered" message', async () => {
  const f = stubFetch()
  try {
    const env = { RL: fakeKv(), ...SECRETS }
    const t0 = Date.UTC(2026, 10, 27, 19, 0)
    let r = await syncAlerts(env, [problem], ['ai_chat'], t0)
    assert.equal(r.actions.ai_chat, 'sent')
    assert.equal(r.open, 1)
    assert.equal(f.calls.length, 2, 'Bark and Telegram')
    const bark = f.calls.find((c) => c.url.includes('api.day.app'))
    const tg = f.calls.find((c) => c.url.includes('api.telegram.org'))
    assert.equal(bark.body.level, 'timeSensitive')
    assert.match(bark.body.title, /报警：AI 主模型不回答/)
    assert.match(bark.body.body, /开始：11-27 14:00 ET/)
    assert.match(bark.body.body, /访客：备用模型在回答/)
    assert.equal(tg.body.chat_id, SECRETS.TELEGRAM_CHAT_ID)
    for (const c of f.calls) assert.ok(!JSON.stringify(c.body).includes(SECRETS.TELEGRAM_BOT_TOKEN), 'the bot token is never in a message')

    // the next hourly runs: still broken, nothing pushed
    for (let h = 1; h < 6; h++) {
      r = await syncAlerts(env, [problem], ['ai_chat'], t0 + h * H)
      assert.equal(r.actions.ai_chat, 'quiet', `hour ${h}`)
    }
    assert.equal(f.calls.length, 2)
    // six hours after the push: once more, as a reminder with the duration
    r = await syncAlerts(env, [problem], ['ai_chat'], t0 + ALERT_REPEAT_MS)
    assert.equal(r.actions.ai_chat, 'repeated')
    assert.equal(f.calls.length, 4)
    assert.match(f.calls.slice(2).find((c) => c.url.includes('api.day.app')).body.title, /仍未恢复/)
    assert.match(f.calls.slice(2).find((c) => c.url.includes('api.day.app')).body.body, /已 6 小时/)
    r = await syncAlerts(env, [problem], ['ai_chat'], t0 + ALERT_REPEAT_MS + H)
    assert.equal(r.actions.ai_chat, 'quiet')

    // fixed: one "recovered" message, not urgent, then nothing more
    r = await syncAlerts(env, [], ['ai_chat'], t0 + 8 * H)
    assert.equal(r.actions.ai_chat, 'recovered')
    assert.equal(r.open, 0)
    assert.equal(f.calls.length, 6)
    const rec = f.calls.slice(4).find((c) => c.url.includes('api.day.app'))
    assert.match(rec.body.title, /已恢复：AI 主模型不回答/)
    assert.match(rec.body.body, /持续 8 小时/)
    assert.equal(rec.body.level, 'active')
    assert.equal((await openAlerts(env.RL)).size, 0)
    r = await syncAlerts(env, [], ['ai_chat'], t0 + 9 * H)
    assert.deepEqual(r.actions, {})
    assert.equal(f.calls.length, 6)
  } finally {
    f.restore()
  }
})

test('a check that did not run (another family) neither raises nor clears; KV is written only on a change', async () => {
  const f = stubFetch()
  try {
    const env = { RL: fakeKv(), ...SECRETS }
    const t0 = Date.UTC(2026, 10, 27, 13, 0)
    await syncAlerts(env, [{ ...problem, key: 'library', title: '片库 50 天没有新视频' }], ['library'], t0)
    const puts = env.RL.puts
    const r = await syncAlerts(env, [], ['ai_chat', 'db'], t0 + H)
    assert.deepEqual(r.actions, {}, 'the daily check did not run this hour: its alert stays open')
    assert.equal(r.open, 1)
    assert.equal(env.RL.puts, puts, 'nothing written while nothing changed')
  } finally {
    f.restore()
  }
})

test('a channel that fails: the alert is not marked as sent, so the next run pushes it again; nothing throws', async () => {
  let down = true
  const f = stubFetch(() => {
    if (down) throw new TypeError('network down')
    return new Response('{}')
  })
  try {
    const env = { RL: fakeKv(), ...SECRETS }
    const t0 = Date.UTC(2026, 10, 27, 13, 0)
    let r = await syncAlerts(env, [problem], ['ai_chat'], t0)
    assert.equal(r.actions.ai_chat, 'failed')
    const st = (await openAlerts(env.RL)).get('ai_chat')
    assert.equal(st.ok, 0)
    assert.equal(st.since, t0)
    down = false
    r = await syncAlerts(env, [problem], ['ai_chat'], t0 + H)
    assert.equal(r.actions.ai_chat, 'sent', 'delivered one hour later, not six')
    const again = (await openAlerts(env.RL)).get('ai_chat')
    assert.equal(again.since, t0, 'the problem keeps its first-seen time')
    assert.equal(again.ok, 1)
    // Telegram answers 500, Bark accepts: delivered
    const g = stubFetch((u) => new Response('{}', { status: u.includes('telegram') ? 500 : 200 }))
    try {
      const s = await send(env, 't', 'b')
      assert.deepEqual(s, { bark: true, telegram: false })
    } finally {
      g.restore()
    }
  } finally {
    f.restore()
  }
})

test('no secrets configured: alerts are logged, throttled the same way, and nothing fails', async () => {
  const f = stubFetch(() => {
    throw new Error('no request may leave without a channel')
  })
  const logged = []
  const log = console.log
  console.log = (...a) => logged.push(a.join(' '))
  try {
    const env = { RL: fakeKv() }
    const t0 = Date.UTC(2026, 10, 27, 13, 0)
    assert.deepEqual(await send(env, 'x', 'y'), { bark: null, telegram: null })
    let r = await syncAlerts(env, [problem], ['ai_chat'], t0)
    assert.equal(r.actions.ai_chat, 'sent')
    r = await syncAlerts(env, [problem], ['ai_chat'], t0 + H)
    assert.equal(r.actions.ai_chat, 'quiet')
    r = await syncAlerts(env, [], ['ai_chat'], t0 + 2 * H)
    assert.equal(r.actions.ai_chat, 'recovered')
    assert.equal(f.calls.length, 0)
    assert.ok(logged.some((l) => /"channels":"none"/.test(l) && /AI 主模型不回答/.test(l)), 'the alert is in the log')
    assert.equal([...env.RL.m.keys()].filter((k) => k.startsWith(ALERT_PREFIX)).length, 0)
  } finally {
    console.log = log
    f.restore()
  }
})

test('times are written in New York time, across daylight saving', () => {
  assert.equal(etTime(Date.UTC(2026, 10, 27, 19, 5)), '11-27 14:05 ET')
  assert.equal(etTime(Date.UTC(2026, 6, 1, 12, 0)), '07-01 08:00 ET')
})
