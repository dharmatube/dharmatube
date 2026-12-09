// Messages to the owner's phone, sent by the Worker itself (logic ported from the sister site's notify.ts, 11-27). Two
// channels, each off until its secrets exist; a message goes to every channel that is on:
//   Bark      wrangler secret put BARK_KEY             the device key shown in the Bark app (fast iOS push)
//             BARK_SERVER (var, optional)              a self-hosted Bark server; unset = https://api.day.app
//   Telegram  wrangler secret put TELEGRAM_BOT_TOKEN   from @BotFather
//             wrangler secret put TELEGRAM_CHAT_ID     the ops chat the bot posts in (history on every device)
// With no channel on, every message is logged (console) and nothing fails. Nothing here ever throws.
//
// Alerts (lib/health.ts decides what is wrong): each problem has a stable key. The first time it is seen it is pushed
// at once; while it lasts it is pushed again at most once per ALERT_REPEAT_MS (6 hours); when it clears, one
// "recovered" message. State per open alert in KV RL under ops:alert:<key>, the state kept as the key's metadata so one
// list() reads every open alert: {since, sent, ok, title} (times in epoch ms; ok 0 = no channel accepted the last
// push, so the next run pushes again instead of waiting 6 hours). Written only when something changes; expires after
// 7 days so an alert whose check no longer exists cannot stay open for ever.
// Messages are short, in Chinese, for the owner: what broke, since when, what visitors see, what to do first. They never
// carry a secret, a visitor's data or a raw upstream error body.
import { SITE_NAME } from './brand'

export type NotifyEnv = {
  RL: KVNamespace
  BARK_KEY?: string
  BARK_SERVER?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
}

export const ALERT_PREFIX = 'ops:alert:'
export const ALERT_REPEAT_MS = 6 * 3600_000
const ALERT_KEEP_S = 7 * 86_400
const TIMEOUT_MS = 10_000
const SITE = SITE_NAME

const barkKey = (env: NotifyEnv) => (env.BARK_KEY ?? '').trim()
const tg = (env: NotifyEnv) => ({ token: (env.TELEGRAM_BOT_TOKEN ?? '').trim(), chat: (env.TELEGRAM_CHAT_ID ?? '').trim() })
/** Which channels are on (their secrets exist). */
export const channels = (env: NotifyEnv) => ({ bark: !!barkKey(env), telegram: !!tg(env).token && !!tg(env).chat })
export const channelsOn = (env: NotifyEnv) => {
  const c = channels(env)
  return c.bark || c.telegram
}

/** Per channel: true accepted, false refused or unreachable, null not configured (or not asked). */
export type Sent = { bark: boolean | null; telegram: boolean | null }
export const delivered = (s: Sent) => s.bark === true || s.telegram === true

async function bark(env: NotifyEnv, title: string, body: string, urgent: boolean): Promise<boolean | null> {
  const key = barkKey(env)
  if (!key) return null
  try {
    const base = (env.BARK_SERVER ?? '').trim().replace(/\/+$/, '') || 'https://api.day.app'
    const r = await fetch(`${base}/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ device_key: key, title, body: body.slice(0, 900), group: SITE, level: urgent ? 'timeSensitive' : 'active' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    r.body?.cancel().catch(() => undefined)
    if (!r.ok) console.error('notify: bark answered', r.status)
    return r.ok
  } catch (err) {
    console.error('notify: bark', err instanceof Error ? err.name : 'error')
    return false
  }
}

async function telegram(env: NotifyEnv, title: string, body: string): Promise<boolean | null> {
  const { token, chat } = tg(env)
  if (!token || !chat) return null
  try {
    // the token is part of the URL: never log the URL, nor a fetch error's message (it can quote the URL)
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ chat_id: chat, text: (body ? `${title}\n${body}` : title).slice(0, 3500), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    r.body?.cancel().catch(() => undefined)
    if (!r.ok) console.error('notify: telegram answered', r.status)
    return r.ok
  } catch (err) {
    console.error('notify: telegram', err instanceof Error ? err.name : 'error')
    return false
  }
}

/** One message to every channel that is on (`only`: one channel). With none on, the message is logged. Never throws. */
export async function send(env: NotifyEnv, title: string, body: string, o: { urgent?: boolean; only?: 'telegram' | 'bark' } = {}): Promise<Sent> {
  const [b, t] = await Promise.all([
    o.only === 'telegram' ? Promise.resolve(null) : bark(env, title, body, !!o.urgent),
    o.only === 'bark' ? Promise.resolve(null) : telegram(env, title, body),
  ])
  if (b === null && t === null) console.log(JSON.stringify({ evt: 'notify', channels: 'none', title, body }))
  return { bark: b, telegram: t }
}

// ---------------------------------------------------------------- alerts

/** One thing that is wrong now. `key` is stable for the same problem (e.g. "ai_chat", "ai_breaker:<model>"); the part
 *  before the first ":" is its family (a check that ran clears the open alerts of its family it did not raise). */
export type Problem = {
  key: string
  /** what broke, one short line: the message title */
  title: string
  /** what was measured (status, error code, numbers); no secrets, no visitor data */
  detail: string
  /** what visitors see meanwhile */
  visitors: string
  /** the first thing to do (and where the runbook says more) */
  fix: string
}
export type AlertState = { since: number; sent: number; ok: 0 | 1; title: string }
export const familyOf = (key: string) => key.split(':')[0]

const ET_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
/** "11-27 14:05 ET" */
export function etTime(ms: number): string {
  const p = Object.fromEntries(ET_FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return `${p.month}-${p.day} ${p.hour}:${p.minute} ET`
}
/** A duration in Chinese, as the alerts write it: "3 小时 10 分" (3 h 10 min) / "25 分钟" (25 min) */
export function span(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`
  return `${Math.round(h / 24)} 天`
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function alertText(p: Problem, since: number, now: number, repeat: boolean): { title: string; body: string } {
  return {
    title: clip(`${SITE}${repeat ? ' 仍未恢复' : ' 报警'}：${p.title}`, 120),
    body: [clip(p.detail, 300), `开始：${etTime(since)}${repeat ? `（已 ${span(now - since)}）` : ''}`, `访客：${p.visitors}`, `先做：${p.fix}`].join('\n'),
  }
}
export function recoveredText(title: string, since: number, now: number): { title: string; body: string } {
  return { title: clip(`${SITE} 已恢复：${title}`, 120), body: `从 ${etTime(since)} 起，持续 ${span(now - since)}。` }
}

async function putState(kv: KVNamespace, key: string, st: AlertState): Promise<void> {
  await kv.put(ALERT_PREFIX + key, '1', { expirationTtl: ALERT_KEEP_S, metadata: st }).catch((err) => console.error('notify: alert state', key, String(err).slice(0, 120)))
}

/** Every open alert, from one list() (more pages only past 1,000 open alerts). */
export async function openAlerts(kv: KVNamespace): Promise<Map<string, AlertState>> {
  const out = new Map<string, AlertState>()
  let cursor: string | undefined
  for (let page = 0; page < 5; page++) {
    const r = await kv.list<AlertState>({ prefix: ALERT_PREFIX, cursor })
    for (const k of r.keys) {
      const m = k.metadata
      if (m && typeof m.since === 'number') out.set(k.name.slice(ALERT_PREFIX.length), { since: m.since, sent: Number(m.sent) || 0, ok: m.ok ? 1 : 0, title: String(m.title ?? '') })
    }
    if (r.list_complete) break
    cursor = (r as { cursor?: string }).cursor
    if (!cursor) break
  }
  return out
}

export type AlertAction = 'sent' | 'repeated' | 'quiet' | 'failed' | 'recovered'

/** The problem is there now: push it (first time, last push not delivered, or 6 hours since the last push). */
export async function raise(env: NotifyEnv, p: Problem, state: AlertState | undefined, now = Date.now()): Promise<AlertAction> {
  const repeat = !!state && state.ok === 1
  if (repeat && now - state.sent < ALERT_REPEAT_MS) return 'quiet'
  const since = state?.since ?? now
  const { title, body } = alertText(p, since, now, repeat)
  // with no channel on, the log line is the delivery: it is not repeated every run
  const ok = channelsOn(env) ? delivered(await send(env, title, body, { urgent: true })) : (await send(env, title, body), true)
  if (ok || !state) await putState(env.RL, p.key, { since, sent: ok ? now : (state?.sent ?? 0), ok: ok ? 1 : 0, title: clip(p.title, 120) })
  return ok ? (repeat ? 'repeated' : 'sent') : 'failed'
}

/** The problem is gone: one "recovered" message, then the state is dropped (kept when no channel took the message, so
 *  the next run tries again). */
export async function recover(env: NotifyEnv, key: string, state: AlertState, now = Date.now()): Promise<AlertAction> {
  const { title, body } = recoveredText(state.title || key, state.since, now)
  const ok = channelsOn(env) ? delivered(await send(env, title, body)) : (await send(env, title, body), true)
  if (!ok) return 'failed'
  await env.RL.delete(ALERT_PREFIX + key).catch((err) => console.error('notify: alert clear', key, String(err).slice(0, 120)))
  return 'recovered'
}

export type AlertSummary = { open: number; actions: Record<string, AlertAction> }

/**
 * One health run's verdict -> alerts. `problems`: what is wrong now. `families`: the checks that actually ran (a check
 * skipped this run, e.g. the daily one, neither raises nor clears). Open alerts of a family that ran and are not in
 * `problems` get their "recovered" message. Never throws.
 */
export async function syncAlerts(env: NotifyEnv, problems: Problem[], families: Iterable<string>, now = Date.now()): Promise<AlertSummary> {
  const actions: Record<string, AlertAction> = {}
  let open: Map<string, AlertState>
  try {
    open = await openAlerts(env.RL)
  } catch (err) {
    console.error('notify: open alerts', String(err).slice(0, 120))
    open = new Map()
  }
  const ran = new Set(families)
  const current = new Set(problems.map((p) => p.key))
  for (const p of problems) {
    try {
      actions[p.key] = await raise(env, p, open.get(p.key), now)
    } catch (err) {
      console.error('notify: raise', p.key, String(err).slice(0, 120))
      actions[p.key] = 'failed'
    }
  }
  for (const [key, st] of open) {
    if (current.has(key) || !ran.has(familyOf(key))) continue
    try {
      actions[key] = await recover(env, key, st, now)
    } catch (err) {
      console.error('notify: recover', key, String(err).slice(0, 120))
      actions[key] = 'failed'
    }
  }
  const still = [...open.keys()].filter((k) => actions[k] !== 'recovered')
  return { open: new Set([...still, ...problems.map((p) => p.key)]).size, actions }
}

/** POST /admin/health?alert=1: a test message on every channel that is on. */
export function testMessage(): { title: string; body: string } {
  return {
    title: `${SITE} 测试`,
    body: '推送已接通。出问题时，在发现的那个整点报警；同一问题每 6 小时最多再提醒一次，恢复时另发一条。日报每天早上发到 Telegram。',
  }
}
