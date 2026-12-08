// Guardrails for the AI endpoints (no surprise bills; limits read as steps, not walls).
//   per-IP daily count per endpoint      ai:<ET day>:<ep>:ip:<ip>      vars AI_LIMIT_<EP>_IP
//   global daily count per endpoint      ai:<ET day>:<ep>:g            vars AI_LIMIT_<EP>_GLOBAL
//   global daily token budget (in+out)   ai:<ET day>:tokens            var  AI_DAILY_TOKEN_BUDGET
//   titles' share of that budget          ai:<ET day>:titles:tokens     var  AI_TITLES_BUDGET_SHARE (default 0.25)
//   summaries' own daily token budget     ai:<ET day>:summary:tokens    var  AI_SUMMARY_DAILY_TOKEN_BUDGET
//     Summaries are base content written on page views, so they have their own fence instead of a share: they neither
//     count toward AI_DAILY_TOKEN_BUDGET nor stop when it is spent, and the curator never waits on them either.
//   subtitle translation's own budget     ai:<ET day>:translate:tokens  var  AI_TRANSLATE_DAILY_TOKEN_BUDGET
//     Only when that var is set (a number, "0" = no translations): then translations count there, outside
//     AI_DAILY_TOKEN_BUDGET, the way summaries do. Unset or "" (the default): they share AI_DAILY_TOKEN_BUDGET with the
//     curator, questions and titles, exactly as before. The owner sets the number; nothing here raises one.
// Days roll at midnight America/New_York (etDay() in lib/format.ts). KV is eventually
// consistent, so caps are approximate. Only model calls are counted: cache hits and label summaries
// are free and skip both the counters and Turnstile.
// The per-visitor count is reserved before the model is called, then the decision is made (audit 2026-11-26 F17: a burst of
// parallel requests from one visitor all read the same count and all passed). The place is taken in this isolate at once
// (one request runs at a time here, so a burst on one connection is counted exactly) and written to KV before the call, not
// after the answer (other isolates see it as KV allows: at once in the same location, within about a minute elsewhere). A
// request that ends without an answer gives its place back (commit(tokens, false), release(): a failed model, a failed
// Turnstile check). The global count and the token budgets are written after the call, as before.
// Signed in (account/session.ts; accounts 11-29): the per-visitor limit is AI_SIGNED_IN_FACTOR times higher (default 2)
// and is counted on the account (ai:<ET day>:<ep>:u:<user id>) and on the IP's bucket, both checked against that higher
// limit: the same allowance on every device, and neither signing out nor a second account on the same network adds to
// it. Signed out, as before: the IP's bucket and the per-visitor limit.
// A pass (src/passes/, while PASSES_OPEN is not off; the answer endpoints agent, ask, ask_video): the tier's limit
// (passes/tiers.ts tierLimit), counted on the account only (ai:<ET day>:<ep>:p:<user id>), against the pass holders' own
// token budget PASS_DAILY_TOKEN_BUDGET (ai:<ET day>:pass:tokens), not AI_DAILY_TOKEN_BUDGET or the global caps. With
// that budget spent, the person has the free signed-in allowance above for the rest of the day, and the reply carries
// pass.paused (429) or usage.paused (an answer). Crisis help is answered before any of this, on every path (router.ts).
import { etDay } from '../lib/format'
import { turnstileHosts } from '../lib/origin'
import { currentAccount } from '../account/session'
import { aiEnv, numVar, type AiBindings, type C } from './types'
import { addUsage, livePasses } from '../passes/db'
import { passesGate, passesVisible } from '../passes/gate'
import { DEFAULT_PASS_TOKEN_BUDGET, PASS_ENDPOINTS, pickPass, REFERRAL, tierLimit, type PassRow, type Tier } from '../passes/tiers'

export type Endpoint = 'translate' | 'ask_video' | 'ask' | 'summary' | 'agent' | 'titles'

export const DEFAULT_LIMITS: Record<Endpoint, { ip: number; global: number }> = {
  translate: { ip: 20, global: 200 },
  ask_video: { ip: 30, global: 1000 },
  ask: { ip: 30, global: 1000 },
  summary: { ip: 100, global: 3000 },
  agent: { ip: 40, global: 2000 },
  titles: { ip: 120, global: 4000 }, // batches that reach the model; rows already stored are free
}
export const DEFAULT_TOKEN_BUDGET = 4_000_000
export const DEFAULT_SUMMARY_TOKEN_BUDGET = 5_000_000
/** Lazy titles must not eat the budget that subtitles and the curator need. */
export const DEFAULT_TITLES_SHARE = 0.25

export const DEFAULT_SIGNED_IN_FACTOR = 2
/** A signed-in person's daily limit for an endpoint: the per-visitor one times AI_SIGNED_IN_FACTOR. */
export const signedInLimit = (env: AiBindings, perVisitor: number) => Math.floor(perVisitor * numVar(env.AI_SIGNED_IN_FACTOR, DEFAULT_SIGNED_IN_FACTOR))

export function limitsFor(env: AiBindings, ep: Endpoint) {
  const k = ep.toUpperCase() as 'TRANSLATE' | 'ASK_VIDEO' | 'ASK' | 'SUMMARY' | 'AGENT' | 'TITLES'
  return {
    ip: numVar(env[`AI_LIMIT_${k}_IP`], DEFAULT_LIMITS[ep].ip),
    global: numVar(env[`AI_LIMIT_${k}_GLOBAL`], DEFAULT_LIMITS[ep].global),
  }
}

/** Next midnight in America/New_York as a Date (DST-safe: midnight is never skipped or repeated). */
export function nextEtMidnight(now = new Date()): Date {
  const [y, m, d] = etDay(now).split('-').map(Number)
  const tomorrow = etDay(new Date(Date.UTC(y, m - 1, d + 1, 12)))
  for (const offH of [4, 5]) {
    const t = new Date(Date.UTC(y, m - 1, d + 1, offH))
    if (etDay(t) === tomorrow && etDay(new Date(t.getTime() - 1)) !== tomorrow) return t
  }
  return new Date(Date.UTC(y, m - 1, d + 1, 5))
}

/**
 * The counting bucket of an address: IPv4 as it is; IPv6 by its /64, so the addresses one allocation rotates through share
 * a counter. The text is expanded first ("::" stands for any run of zero groups, so "2001:db8::1:2:3:4" is
 * 2001:db8:0:0:1:2:3:4), then the first four groups are written without leading zeros: one /64 is always one key,
 * "2001:db8:0:0::/64". An IPv4 address written as IPv6 (::ffff:1.2.3.4) is that IPv4 address. Anything unreadable is kept
 * as it is (lower-cased), so it still has a bucket of its own.
 */
export function ipBucket(raw: string): string {
  let ip = raw.trim().toLowerCase().replace(/%.*$/, '').replace(/^\[|\]$/g, '')
  if (!ip.includes(':')) return ip
  const v4 = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip) ?? /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
  if (v4) return v4[1]
  // an embedded IPv4 tail counts as two groups
  ip = ip.replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_m, a, b, c2, d) => `${((+a << 8) | +b).toString(16)}:${((+c2 << 8) | +d).toString(16)}`)
  const halves = ip.split('::')
  if (halves.length > 2) return ip
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return ip
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ip
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

export const clientIp = (c: C) => ipBucket(c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '0.0.0.0')

/** tier: the pass the limit is a pass's (or, with paused, the pass whose budget is spent: this is the free allowance). */
export type Usage = { limit: number; remaining: number; resets_at: string; tier?: string; paused?: boolean; ways?: ReturnType<typeof waysFor>['ways'] }
/** commit: after the model call (tokens spent; countRequest false gives the visitor's place back). release: no call was made. */
export type Ticket = { usage: Usage; commit(tokens: number, countRequest?: boolean): void; release(): void }

const TTL = { expirationTtl: 60 * 60 * 48 }

/** Per-visitor places this isolate has counted today and not given back, by the visitor's KV key (plain numbers). */
const reservedHere = new Map<string, number>()
/** Tests: forget this isolate's counts (KV keeps its own). */
export const resetReservations = () => reservedHere.clear()
function pruneReservations(day: string) {
  if (reservedHere.size <= 20_000) return
  for (const k of reservedHere.keys()) if (!k.startsWith(`ai:${day}:`)) reservedHere.delete(k)
  if (reservedHere.size > 20_000) reservedHere.clear()
}

export function limitBody(scope: 'ip' | 'global' | 'budget', limit: number, resetsAt: Date) {
  return { error: 'limit', scope, limit, remaining: 0, resets_at: resetsAt.toISOString() }
}

/** A budget var that is set to a number (>= 0), else null ("" or unset: not set). */
const setBudget = (v: string | undefined): number | null => {
  if (v == null || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Which daily token budget an endpoint spends from: [tokens, KV counter key suffix]. Summaries always have their own;
 *  translations have their own only while AI_TRANSLATE_DAILY_TOKEN_BUDGET is set; everything else shares one. */
export function budgetFor(env: AiBindings, ep: Endpoint): { budget: number; counter: 'tokens' | 'summary:tokens' | 'translate:tokens' } {
  if (ep === 'summary') return { budget: numVar(env.AI_SUMMARY_DAILY_TOKEN_BUDGET, DEFAULT_SUMMARY_TOKEN_BUDGET), counter: 'summary:tokens' }
  const tr = ep === 'translate' ? setBudget(env.AI_TRANSLATE_DAILY_TOKEN_BUDGET) : null
  if (tr != null) return { budget: tr, counter: 'translate:tokens' }
  return { budget: numVar(env.AI_DAILY_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET), counter: 'tokens' }
}

/** A pass's facts a reply carries (src/passes/): its tier, the organisation's name of an org pass, and `paused` when the
 *  pass holders' daily token budget is spent (the free allowance applies until midnight ET). */
export type PassInfo = { tier: string; via?: string; paused?: true }
const passInfo = (p: PassRow, paused = false): PassInfo => ({ tier: p.tier, ...(p.org_name ? { via: p.org_name } : {}), ...(paused ? { paused: true as const } : {}) })

const num = (v: unknown) => Number(v ?? 0) || 0
/** Runs a write after the reply (waitUntil), logged on failure. */
function laterOf(c: C) {
  return (p: Promise<unknown>) => {
    const w = p.catch((err) => console.error('quota write', String(err)))
    try {
      c.executionCtx.waitUntil(w)
    } catch {
      /* no execution context (tests) */
    }
  }
}

/**
 * Takes this request's place in a person's counts (`keys`, read as `counts`): in this isolate at once, then in KV before
 * the model is called. Returns `release`, which gives the place back once (no answer came of the request).
 */
async function takePlace(c: C, env: AiBindings, keys: string[], counts: number[], day: string) {
  keys.forEach((k) => reservedHere.set(k, (reservedHere.get(k) ?? 0) + 1))
  pruneReservations(day)
  // in KV before the model is called, so other isolates count it during the answer, not after it
  await Promise.all(keys.map((k, i) => env.RL.put(k, String(counts[i] + 1), TTL).catch((err) => console.error('quota reserve', String(err)))))
  const later = laterOf(c)
  let given = false
  return () => {
    if (given) return
    given = true
    for (const k of keys) {
      reservedHere.set(k, Math.max(0, (reservedHere.get(k) ?? 1) - 1))
      later(env.RL.get(k).then((v) => env.RL.put(k, String(Math.max(0, num(v) - 1)), TTL)))
    }
  }
}

/** The pass that applies to this person now, or null: none, passes off, no accounts database, or the read failed (a
 *  failure never stops an answer: the free allowance applies). */
async function passOf(c: C, userId: string): Promise<PassRow | null> {
  const env = aiEnv(c)
  if (passesGate(env) === 'off') return null
  const db = (env as { USERS?: D1Database }).USERS
  if (!db) return null
  try {
    return pickPass(await livePasses(db, userId))
  } catch (err) {
    console.error('pass read', String(err).slice(0, 160))
    return null
  }
}

/**
 * A pass holder's quota (src/passes/tiers.ts): counted on the account only (ai:<day>:<ep>:p:<user id>), against the tier's
 * limit and the pass holders' own token budget (PASS_DAILY_TOKEN_BUDGET, counter ai:<day>:pass:tokens), not the free
 * caps. Returns a ticket, a 429, or null when that budget is spent (the caller then applies the free allowance).
 */
async function passQuota(c: C, ep: Endpoint, pass: PassRow, userId: string, day: string): Promise<Ticket | Response | null> {
  const env = aiEnv(c)
  const budget = numVar(env.PASS_DAILY_TOKEN_BUDGET, DEFAULT_PASS_TOKEN_BUDGET)
  const tKey = `ai:${day}:pass:tokens`
  const key = `ai:${day}:${ep}:p:${userId}`
  const [tRaw, raw] = await Promise.all([env.RL.get(tKey), env.RL.get(key)])
  const tN = num(tRaw)
  if (tN >= budget) return null
  const lim = limitsFor(env, ep)
  const limit = tierLimit(pass.tier as Tier, lim.ip, signedInLimit(env, lim.ip))
  const resets = nextEtMidnight()
  c.header('Cache-Control', 'no-store')
  const used = Math.max(num(raw), reservedHere.get(key) ?? 0)
  if (used >= limit) return c.json({ ...limitBody('ip', limit, resets), pass: passInfo(pass), ...waysFor(c, ep, true) }, 429)
  const release = await takePlace(c, env, [key], [used], day)
  const later = laterOf(c)
  // the last one of the day: the card the next question shows needs the ways on now (public/ai-limit.js)
  const usage: Usage = { limit, remaining: Math.max(0, limit - used - 1), resets_at: resets.toISOString(), tier: pass.tier, ...(used + 1 >= limit ? waysFor(c, ep, true) : {}) }
  const db = (env as { USERS?: D1Database }).USERS
  return {
    usage,
    release,
    commit(tokens, countRequest = true) {
      if (!countRequest) release()
      later(
        (async () => {
          const t2 = await env.RL.get(tKey)
          if (tokens > 0) await env.RL.put(tKey, String(Math.max(tN, num(t2)) + Math.ceil(tokens)), TTL)
        })(),
      )
      // the code's day, as totals (admin list, digest): nothing about who asked
      if (db && (countRequest || tokens > 0)) later(addUsage(db, pass.source, day, countRequest ? 1 : 0, tokens))
    },
  }
}

/** The ways on a limit card offers while passes are shown to this request (public/ai-limit.js waysOn): whether the person
 *  is signed in, and what signing in and an invitation give on this endpoint. {} while passes are not shown. */
function waysFor(c: C, ep: Endpoint, signedIn: boolean) {
  if (!passesVisible(c)) return {}
  const env = aiEnv(c)
  const floor = signedInLimit(env, limitsFor(env, ep).ip)
  return { ways: { signed_in: signedIn, daily: { signin: floor, trial: tierLimit('trial', limitsFor(env, ep).ip, floor) }, days: REFERRAL.daysEach } }
}

/** Check the caps before a model call. Returns a 429 Response, or a ticket to commit after the call. */
export async function checkQuota(c: C, ep: Endpoint): Promise<Ticket | Response> {
  const env = aiEnv(c)
  const lim = limitsFor(env, ep)
  const { budget, counter } = budgetFor(env, ep)
  const day = etDay()
  const ipKey = `ai:${day}:${ep}:ip:${clientIp(c)}`
  const who = await currentAccount(c).catch(() => null)
  // a pass first (signed in, on the answer endpoints): its own count and budget. Its budget spent, the free allowance
  // below applies for the rest of the day, and the reply says so (paused).
  let paused: PassRow | null = null
  if (who && PASS_ENDPOINTS.has(ep)) {
    const pass = await passOf(c, who.user.id)
    if (pass) {
      const r = await passQuota(c, ep, pass, who.user.id, day)
      if (r) return r
      paused = pass
    }
  }
  // the counts this request is checked against: the IP's bucket, and the account's when signed in
  const personKeys = who ? [`ai:${day}:${ep}:u:${who.user.id}`, ipKey] : [ipKey]
  const personLimit = who ? signedInLimit(env, lim.ip) : lim.ip
  const gKey = `ai:${day}:${ep}:g`
  const tKey = `ai:${day}:${counter}`
  const shareKey = ep === 'titles' ? `ai:${day}:titles:tokens` : null
  const [gRaw, tRaw, shareRaw, ...personRaw] = await Promise.all([env.RL.get(gKey), env.RL.get(tKey), shareKey ? env.RL.get(shareKey) : null, ...personKeys.map((k) => env.RL.get(k))])
  const gN = num(gRaw)
  const tN = num(tRaw)
  const resets = nextEtMidnight()
  c.header('Cache-Control', 'no-store')
  if (tN >= budget) return c.json(limitBody('budget', budget, resets), 429)
  const shareN = num(shareRaw)
  if (shareKey) {
    const fraction = Math.min(1, numVar(env.AI_TITLES_BUDGET_SHARE, DEFAULT_TITLES_SHARE))
    const cap = Math.floor(budget * fraction)
    if (shareN >= cap) return c.json(limitBody('budget', cap, resets), 429)
  }
  if (gN >= lim.global) return c.json(limitBody('global', lim.global, resets), 429)
  // count first, then decide: what this isolate already counted for the visitor (in flight or done) is in the count, and
  // this request takes its place in the same synchronous step, so a parallel request here sees it
  const counts = personKeys.map((k, i) => Math.max(num(personRaw[i]), reservedHere.get(k) ?? 0))
  const used = Math.max(...counts)
  if (used >= personLimit) {
    // the person's own limit: a pass holder on the free allowance is told why; anyone else, while passes are shown, gets
    // the ways on (sign in, invite a friend, a code) on the card (public/ai-limit.js)
    const extra = paused ? { pass: passInfo(paused, true) } : PASS_ENDPOINTS.has(ep) ? waysFor(c, ep, !!who) : {}
    return c.json({ ...limitBody('ip', personLimit, resets), ...extra }, 429)
  }
  const release = await takePlace(c, env, personKeys, counts, day)
  const usage: Usage = {
    limit: personLimit,
    remaining: Math.max(0, personLimit - used - 1),
    resets_at: resets.toISOString(),
    ...(paused ? { tier: paused.tier, paused: true } : used + 1 >= personLimit && PASS_ENDPOINTS.has(ep) ? waysFor(c, ep, !!who) : {}),
  }
  const later = laterOf(c)
  return {
    usage,
    release,
    commit(tokens, countRequest = true) {
      if (!countRequest) release()
      // read-modify-write again so concurrent requests in this isolate don't overwrite each other's counts
      later(
        (async () => {
          const [g2, t2] = await Promise.all([env.RL.get(gKey), env.RL.get(tKey)])
          await Promise.all([
            countRequest ? env.RL.put(gKey, String(Math.max(gN, num(g2)) + 1), TTL) : null,
            tokens > 0 ? env.RL.put(tKey, String(Math.max(tN, num(t2)) + Math.ceil(tokens)), TTL) : null,
            tokens > 0 && shareKey ? env.RL.get(shareKey).then((v) => env.RL.put(shareKey, String(Math.max(shareN, num(v)) + Math.ceil(tokens)), TTL)) : null,
          ])
        })(),
      )
    },
  }
}

/**
 * Turnstile, only on paths that will call the model. Skipped (X-Turnstile: skipped) while the
 * TURNSTILE_SECRET secret is unset (local dev). Token: header cf-turnstile-response or body.turnstile.
 * Missing token -> 403 {error:"turnstile_required", site_key} so the client can render the widget and retry.
 * Besides `success`, the token must have been made on this site's host and for this endpoint's action (security audit
 * P2-1; Cloudflare: "Validate the action and hostname"): a token solved elsewhere, or for another AI endpoint, fails.
 */
/** The action each AI endpoint's Turnstile token is made for (public/ai.js tsActionOf); 'signin': the sign-in code
 *  request (account/router.tsx, public/account-page.js); 'learn': a new course (learn/router.tsx, public/learn.js). */
export type TurnstileAction = 'agent' | 'ask' | 'translate' | 'summary' | 'ask_video' | 'signin' | 'learn'

export async function verifyTurnstile(c: C, bodyToken: unknown, action: TurnstileAction): Promise<Response | null> {
  const env = aiEnv(c)
  const secret = env.TURNSTILE_SECRET
  if (!secret) {
    c.header('X-Turnstile', 'skipped')
    return null
  }
  const token = c.req.header('cf-turnstile-response') || (typeof bodyToken === 'string' ? bodyToken : '')
  if (!token) return c.json({ error: 'turnstile_required', site_key: env.TURNSTILE_SITE_KEY || null }, 403)
  const form = new FormData()
  form.append('secret', secret)
  form.append('response', token.slice(0, 2048))
  form.append('remoteip', c.req.header('cf-connecting-ip') ?? '')
  let ok = false
  let codes: string[] = []
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form, signal: AbortSignal.timeout(8000) })
    const out = (await r.json().catch(() => ({}))) as { success?: boolean; 'error-codes'?: string[]; hostname?: string; action?: string }
    codes = out['error-codes'] ?? []
    // the request's own host, or the canonical one and its www. (lib/origin.ts): while the domain moves, a page from the
    // workers.dev address and one from SITE_ORIGIN are both genuine
    const hosts = turnstileHosts(env, new URL(c.req.url).hostname)
    if (out.success && !hosts.has(String(out.hostname ?? '').toLowerCase())) codes = [...codes, 'hostname_mismatch']
    else if (out.success && out.action !== action) codes = [...codes, 'action_mismatch']
    else ok = !!out.success
  } catch {
    codes = ['siteverify_unreachable']
  }
  if (!ok) return c.json({ error: 'turnstile_failed', codes, site_key: env.TURNSTILE_SITE_KEY || null }, 403)
  c.header('X-Turnstile', 'verified')
  return null
}
