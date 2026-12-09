// The daily digest: one line to Telegram (not Bark: it is not urgent) about the ET day before, sent by the first hourly
// health run at or after OPS_DIGEST_HOUR_ET (default 08:00 ET; lib/health.ts). OPS_DIGEST "0" turns it off.
// Only counters that already exist, or the overload minutes the health check added; no new write per request:
//   requests answered    Cloudflare's own Workers analytics (GraphQL, workersInvocationsAdaptive for this script), when
//                        CF_ACCOUNT_ID (var) and CF_ANALYTICS_TOKEN (secret, Account Analytics: Read) are set; else "—"
//   AI                   KV RL ai:<day>:<endpoint>:g (calls that reached the model, ai/guard.ts) and the two token
//                        budgets ai:<day>:tokens / ai:<day>:summary:tokens against AI_DAILY_TOKEN_BUDGET and
//                        AI_SUMMARY_DAILY_TOKEN_BUDGET (and ai:<day>:translate:tokens against
//                        AI_TRANSLATE_DAILY_TOKEN_BUDGET while that is set); query embeddings searchvec:<day>:n against SEARCH_VECTOR_DAILY_MAX
//   database overloads   minutes D1 refused work, and minutes the site guard did (lib/busy.ts)
//   ingest               with INGEST_ENABLED "1": D1 ingest_usage for the ET day (ingest/ingest.ts ingestDay): videos
//                        added / skipped / taken down, YouTube units against INGEST_UNITS_DAY, labelling spend
//   passes               while PASSES_OPEN is not off (src/passes/): people with a live pass by tier, codes used the day
//                        before (USERS passes, by index), and the pass holders' tokens ai:<day>:pass:tokens against
//                        PASS_DAILY_TOKEN_BUDGET
//   alerts open          after this hour's run (lib/notify.ts)
// Cost: ~10 KV reads, 2-4 KV lists and one GraphQL query a day (+1 KV read and 2 USERS reads with passes on).
import { SITE_NAME } from './brand'
import { budgetFor, DEFAULT_SUMMARY_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET, nextEtMidnight } from '../ai/guard'
import { DEFAULT_SEARCH_VECTOR_DAILY_MAX } from '../ai/search'
import { numVar, type AiBindings } from '../ai/types'
import { DEFAULTS as INGEST_DEFAULTS, ingestDay } from '../ingest/ingest'
import { busyMinutes } from './busy'
import { etDay } from './format'
import type { HealthEnv } from './health'
import { send } from './notify'
import { digestFigures } from '../passes/db'
import { passesGate } from '../passes/gate'
import { DEFAULT_PASS_TOKEN_BUDGET } from '../passes/tiers'

/** The Worker's name in wrangler.jsonc: what the analytics are filtered by. */
export const SCRIPT_NAME = 'dharmatube'
const EPS = ['agent', 'ask', 'ask_video', 'summary', 'translate', 'titles'] as const

/** 1234 -> "1,234"; 81234 -> "81k"; 1000000 -> "1M"; 2500000 -> "2.5M" */
export function short(n: number): string {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`
  return n.toLocaleString('en')
}
const pct = (n: number, of: number) => (of > 0 ? `${Math.round((100 * n) / of)}%` : '-')

/** Requests the Worker answered in [from, to), from Cloudflare's analytics; null when not configured. Throws on an API error. */
export async function workerRequests(env: HealthEnv, from: number, to: number): Promise<{ requests: number; errors: number } | null> {
  const account = (env.CF_ACCOUNT_ID ?? '').trim()
  const token = (env.CF_ANALYTICS_TOKEN ?? '').trim()
  if (!account || !token) return null
  const query = `query ($a: string!, $s: string!, $from: string!, $to: string!) { viewer { accounts(filter: {accountTag: $a}) {
    workersInvocationsAdaptive(limit: 10000, filter: {scriptName: $s, datetime_geq: $from, datetime_leq: $to}) { sum { requests errors } } } } }`
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { a: account, s: SCRIPT_NAME, from: new Date(from).toISOString(), to: new Date(to - 1000).toISOString() } }),
    signal: AbortSignal.timeout(10_000),
  })
  const j = (await r.json().catch(() => null)) as { data?: { viewer?: { accounts?: { workersInvocationsAdaptive?: { sum?: { requests?: number; errors?: number } }[] }[] } }; errors?: unknown[] } | null
  if (!r.ok || !j || j.errors?.length) throw new Error(`analytics ${r.status}${j?.errors?.length ? ' (query error)' : ''}`)
  const rows = j.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? []
  return rows.reduce((a, x) => ({ requests: a.requests + (x.sum?.requests ?? 0), errors: a.errors + (x.sum?.errors ?? 0) }), { requests: 0, errors: 0 })
}

export type Digest = { day: string; line: string; sent: boolean | null; figures: Record<string, unknown> }

/** Yesterday's line, sent to Telegram. `openAlerts`: after this hour's run. Never throws. */
export async function dailyDigest(env: HealthEnv, now: number, openAlerts: number): Promise<Digest | null> {
  if ((env.OPS_DIGEST ?? '1').trim() === '0') return null
  const end = nextEtMidnight(new Date(now - 86_400_000)).getTime() // today 00:00 ET
  const start = nextEtMidnight(new Date(end - 86_400_000 - 2 * 3600_000)).getTime() // yesterday 00:00 ET (23 to 25 hours before)
  const day = etDay(new Date(start + 3600_000))
  const n = async (k: string) => Number((await env.RL.get(k).catch(() => null)) ?? 0) || 0
  // translation's own budget, when the owner has set one (ai/guard.ts budgetFor); else it is inside the shared one
  const trBudget = budgetFor(env as AiBindings, 'translate')
  const ingestOn = ((env as { INGEST_ENABLED?: string }).INGEST_ENABLED ?? '').trim() === '1'
  const usersDb = (env as { USERS?: D1Database }).USERS
  const passesOn = passesGate(env) !== 'off' && !!usersDb
  const [calls, tokens, summaryTokens, trTokens, qvec, d1, guard, req, ing, pass] = await Promise.all([
    Promise.all(EPS.map((ep) => n(`ai:${day}:${ep}:g`))),
    n(`ai:${day}:tokens`),
    n(`ai:${day}:summary:tokens`),
    trBudget.counter === 'translate:tokens' ? n(`ai:${day}:translate:tokens`) : Promise.resolve(null),
    n(`searchvec:${day}:n`),
    busyMinutes(env.RL, 'd1', start, end).catch(() => null),
    busyMinutes(env.RL, 'guard', start, end).catch(() => null),
    workerRequests(env, start, end).catch((err) => (console.error('digest analytics', String(err).slice(0, 120)), undefined)),
    ingestOn ? ingestDay(env.DB, day) : Promise.resolve(null),
    passesOn
      ? Promise.all([digestFigures(usersDb!, start, end), n(`ai:${day}:pass:tokens`)]).catch((err) => (console.error('digest passes', String(err).slice(0, 120)), null))
      : Promise.resolve(null),
  ])
  const c = Object.fromEntries(EPS.map((ep, i) => [ep, calls[i]])) as Record<(typeof EPS)[number], number>
  const budget = numVar(env.AI_DAILY_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET)
  const sBudget = numVar(env.AI_SUMMARY_DAILY_TOKEN_BUDGET, DEFAULT_SUMMARY_TOKEN_BUDGET)
  const qMax = numVar(env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX)
  const answers = c.agent + c.ask + c.ask_video
  const parts = [
    req ? `请求 ${req.requests.toLocaleString('en')}（出错 ${req.errors.toLocaleString('en')}）` : `请求 —${req === null ? '（未接分析令牌）' : '（分析接口出错）'}`,
    `AI 回答 ${answers}${answers ? `（对话 ${c.agent + c.ask}、单视频 ${c.ask_video}）` : ''}`,
    `摘要 ${c.summary} · 翻译 ${c.translate} · 标题 ${c.titles}`,
    `词元 ${short(tokens)}/${short(budget)}（${pct(tokens, budget)}）`,
    `摘要词元 ${short(summaryTokens)}/${short(sBudget)}（${pct(summaryTokens, sBudget)}）`,
    ...(trTokens != null ? [`翻译词元 ${short(trTokens)}/${short(trBudget.budget)}（${pct(trTokens, trBudget.budget)}）`] : []),
    `查询向量 ${short(qvec)}/${short(qMax)}`,
    `数据库过载 ${d1 ?? '?'} 分钟（限流 ${guard ?? '?'} 分钟）`,
    ...(ingestOn ? [ingestPart(ing, numVar((env as { INGEST_UNITS_DAY?: string }).INGEST_UNITS_DAY, INGEST_DEFAULTS.unitsDay))] : []),
    ...(passesOn ? [passPart(pass, numVar((env as { PASS_DAILY_TOKEN_BUDGET?: string }).PASS_DAILY_TOKEN_BUDGET, DEFAULT_PASS_TOKEN_BUDGET))] : []),
    `未解决报警 ${openAlerts}`,
  ]
  const line = `${SITE_NAME} 日报 ${day.slice(5)}：${parts.join(' · ')}`
  const s = await send(env, line, '', { only: 'telegram' })
  return { day, line, sent: s.telegram, figures: { requests: req ?? null, calls: c, tokens, summary_tokens: summaryTokens, ...(trTokens != null ? { translate_tokens: trTokens } : {}), query_vectors: qvec, d1_minutes: d1, guard_minutes: guard, open_alerts: openAlerts, ...(ingestOn ? { ingest: ing } : {}), ...(passesOn && pass ? { passes: { ...pass[0], tokens: pass[1] } } : {}) } }
}

/** The passes in one part: people with a live pass by tier, codes used the day before, the pass holders' tokens. */
export function passPart(p: [{ tiers: Record<string, number>; redeemed: number }, number] | null, budget: number): string {
  if (!p) return '通行证 读取失败'
  const [f, tokens] = p
  return `通行证 体验 ${f.tiers.trial ?? 0}·亲友 ${f.tiers.friend ?? 0}·团体 ${f.tiers.org ?? 0} · 昨天用码 ${f.redeemed} · 通行证词元 ${short(tokens)}/${short(budget)}（${pct(tokens, budget)}）`
}

/** The ingest's day in one part: added, skipped, taken down, units, spend. */
export function ingestPart(d: Record<string, number> | null, unitsCap: number): string {
  if (!d) return '收录 没有记录'
  const usd = ((d.usd_u ?? 0) / 1e6).toFixed(2)
  return `收录 新增 ${d.added ?? 0}（跳过 ${d.skipped ?? 0}、下架 ${d.removed ?? 0}）· YouTube 单位 ${short(d.units ?? 0)}/${short(unitsCap)} · 标注 ${d.labelled ?? 0} 条 ` + '$' + usd
}
