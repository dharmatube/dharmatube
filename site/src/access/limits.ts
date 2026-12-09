// Agent access: rate limits and the demand signal, in KV (binding RL, the site's rate-limit namespace), in the style of
// ai/guard.ts. Every key starts with "agent:".
//
//   per IP, per ET day and per minute   agent:ip:<ET day>:<ip>   {d: calls today, m: minute index, n: calls that minute}
//                                       one key, one read and one write per call; IPv6 per /64 (ai/guard.ts ipBucket)
//   per IP, per minute, this isolate    memory (exact inside one isolate; catches bursts before KV, which is eventually
//                                       consistent and takes one write per second per key, has seen them)
//   site-wide per ET day                agent:use:<ET day> .total (read at most every GLOBAL_READ_MS per isolate)
//   new study plans per ET day          agent:paths:<ET day> (learning_path built from D1, not from KV: AGENT_PATHS_DAY)
//   demand: calls per tool per ET day   agent:use:<ET day> {total, tools: {name: n}, via: {mcp, http}, errors}
//   demand: asked, little found         agent:wanted:<ET day> {search: {query: n}, name: {…}, path: {…}, term: {…}}
//                                       (at most WANTED_MAX words each; never a crisis message)
// Days roll at midnight America/New_York. Counters are approximate (KV is eventually consistent; writes are batched
// per isolate and flushed at most every FLUSH_MS, behind the response). Nothing about a caller is stored but the
// per-IP counter, which expires after 48 hours. Only module state that is a plain value lives across requests
// (lib/isolate-cache.ts explains why never a promise).
import { SITE_NAME } from '../lib/brand'
import { etDay } from '../lib/format'
import { nextEtMidnight } from '../ai/guard'

export type LimitVars = { AGENT_LIMIT_IP_DAY?: string; AGENT_LIMIT_IP_MINUTE?: string; AGENT_LIMIT_GLOBAL_DAY?: string; AGENT_PATHS_DAY?: string }
/** Defaults when the vars are unset. Hosted clients (Claude, ChatGPT) call from a few shared addresses, so a busy one
 *  can reach the per-IP day; the site-wide day is the fence on D1 and KV. */
export const DEFAULT_AGENT_LIMITS = { ipDay: 500, ipMinute: 20, globalDay: 10_000, pathsDay: 200 }

const num = (v: string | undefined, def: number) => {
  if (v == null || v.trim() === '') return def
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def
}
export function agentLimits(env: LimitVars) {
  return {
    ipDay: num(env.AGENT_LIMIT_IP_DAY, DEFAULT_AGENT_LIMITS.ipDay),
    ipMinute: num(env.AGENT_LIMIT_IP_MINUTE, DEFAULT_AGENT_LIMITS.ipMinute),
    globalDay: num(env.AGENT_LIMIT_GLOBAL_DAY, DEFAULT_AGENT_LIMITS.globalDay),
    pathsDay: num(env.AGENT_PATHS_DAY, DEFAULT_AGENT_LIMITS.pathsDay),
  }
}
export type Limits = ReturnType<typeof agentLimits>

type KV = {
  get(key: string, type: 'json'): Promise<unknown>
  put(key: string, value: string, o?: { expirationTtl?: number }): Promise<void>
}
export type LimitCtx = { kv: KV; waitUntil(p: Promise<unknown>): void; now?: number }

export const ipKey = (day: string, ip: string) => `agent:ip:${day}:${ip}`
export const useKey = (day: string) => `agent:use:${day}`
export const wantedKey = (day: string) => `agent:wanted:${day}`
export const pathsKey = (day: string) => `agent:paths:${day}`
const IP_TTL = 60 * 60 * 48
const USE_TTL = 60 * 60 * 24 * 90
const WANTED_TTL = 60 * 60 * 24 * 60
const WANTED_MAX = 200
export const FLUSH_MS = 10_000
const GLOBAL_READ_MS = 5_000

export type Limited = { ok: false; scope: 'ip_minute' | 'ip_day' | 'global_day'; limit: number; retryAfterS: number; resetsAt: string; message: string }
export type Taken = { ok: true; remainingToday: number } | Limited

// ---------------------------------------------------------------- isolate state (plain values only)

/** ip -> calls in the current minute, this isolate */
const minuteMem = new Map<string, { m: number; n: number }>()
/** the site-wide count last read from KV, and when */
let globalSeen = { day: '', total: 0, at: 0 }

type Use = { total: number; errors: number; tools: Record<string, number>; via: Record<string, number> }
export type WantedKind = 'search' | 'name' | 'path' | 'term'
type Wanted = Record<WantedKind, Record<string, number>>
/** day -> counts not written yet (this isolate) */
const pendingUse = new Map<string, Use>()
const pendingWanted = new Map<string, Wanted>()
let lastFlush = 0
/** when a flush was queued behind a response (0 = none); one older than QUEUED_STALE_MS is taken as lost (its request
 *  was cut off before the flush ran) */
let flushQueuedAt = 0
const QUEUED_STALE_MS = 30_000

const emptyUse = (): Use => ({ total: 0, errors: 0, tools: {}, via: {} })
const emptyWanted = (): Wanted => ({ search: {}, name: {}, path: {}, term: {} })
const pendingTotal = (day: string) => pendingUse.get(day)?.total ?? 0

/** Test hook: forget all isolate state. */
export function resetLimitState() {
  minuteMem.clear()
  pendingUse.clear()
  pendingWanted.clear()
  globalSeen = { day: '', total: 0, at: 0 }
  lastFlush = 0
  flushQueuedAt = 0
}

function limited(scope: Limited['scope'], limit: number, retryAfterS: number, resetsAt: Date): Limited {
  const what = scope === 'ip_minute' ? `${limit} tool calls per minute from one IP` : scope === 'ip_day' ? `${limit} tool calls per day from one IP` : `the site-wide limit of ${limit} tool calls per day`
  const s = Math.max(1, Math.ceil(retryAfterS))
  return { ok: false, scope, limit, retryAfterS: s, resetsAt: resetsAt.toISOString(), message: `${SITE_NAME} rate limit: ${what}. Retry after ${s} seconds (${resetsAt.toISOString()}).` }
}

/**
 * Count one tool call against the limits, or say which limit it hit. Checked before the call; the counter is written
 * behind the response (approximate under concurrency, like ai/guard.ts).
 */
export async function takeCall(c: LimitCtx, env: LimitVars, ip: string): Promise<Taken> {
  const lim = agentLimits(env)
  const now = c.now ?? Date.now()
  const day = etDay(new Date(now))
  const minute = Math.floor(now / 60_000)
  const toNextMinute = 60 - Math.floor((now % 60_000) / 1000)
  const midnight = nextEtMidnight(new Date(now))
  const toMidnight = (midnight.getTime() - now) / 1000

  const mem = minuteMem.get(ip)
  const memN = mem && mem.m === minute ? mem.n : 0
  if (memN >= lim.ipMinute) return limited('ip_minute', lim.ipMinute, toNextMinute, new Date((minute + 1) * 60_000))

  const key = ipKey(day, ip)
  const rec = (await c.kv.get(key, 'json').catch(() => null)) as { d?: number; m?: number; n?: number } | null
  const d = Number(rec?.d) || 0
  const kvN = rec?.m === minute ? Number(rec?.n) || 0 : 0
  if (d >= lim.ipDay) return limited('ip_day', lim.ipDay, toMidnight, midnight)
  if (Math.max(kvN, memN) >= lim.ipMinute) return limited('ip_minute', lim.ipMinute, toNextMinute, new Date((minute + 1) * 60_000))

  if (globalSeen.day !== day || now - globalSeen.at > GLOBAL_READ_MS) {
    const use = (await c.kv.get(useKey(day), 'json').catch(() => null)) as Partial<Use> | null
    globalSeen = { day, total: Number(use?.total) || 0, at: now }
  }
  if (globalSeen.total + pendingTotal(day) >= lim.globalDay) return limited('global_day', lim.globalDay, toMidnight, midnight)

  minuteMem.set(ip, { m: minute, n: memN + 1 })
  if (minuteMem.size > 5000) for (const [k, v] of minuteMem) if (v.m !== minute) minuteMem.delete(k)
  c.waitUntil(
    c.kv
      .put(key, JSON.stringify({ d: d + 1, m: minute, n: Math.max(kvN, memN) + 1 }), { expirationTtl: IP_TTL })
      .catch((err) => console.error('agent limit put', String(err).slice(0, 160))),
  )
  return { ok: true, remainingToday: Math.max(0, lim.ipDay - d - 1) }
}

/** One new study plan built from D1 today (learning_path on a KV miss), or false when today's AGENT_PATHS_DAY are made.
 *  Approximate like the counters above (read, then written behind the response). */
export async function takePathBuild(c: LimitCtx, env: LimitVars): Promise<boolean> {
  const max = agentLimits(env).pathsDay
  if (max <= 0) return false
  const key = pathsKey(etDay(new Date(c.now ?? Date.now())))
  const n = Number(await c.kv.get(key, 'json').catch(() => 0)) || 0
  if (n >= max) return false
  c.waitUntil(c.kv.put(key, String(n + 1), { expirationTtl: IP_TTL }).catch((err) => console.error('agent paths put', String(err).slice(0, 160))))
  return true
}

/** A query worth keeping as demand: short, no e-mail, link or long number (nothing that identifies someone). */
export function wantedTerm(raw: string): string | null {
  const t = raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
  if (t.length < 2 || t.length > 80) return null
  if (/@|https?:|www\.|\d{5,}/.test(t)) return null
  return t
}

/** Count one finished tool call (and, when it found little, what was asked). Written behind the response. */
export function recordUse(c: LimitCtx, o: { tool: string; via: 'mcp' | 'http'; error?: boolean; wanted?: { kind: WantedKind; term: string } }) {
  const day = etDay(new Date(c.now ?? Date.now()))
  const u = pendingUse.get(day) ?? emptyUse()
  u.total++
  if (o.error) u.errors++
  else u.tools[o.tool] = (u.tools[o.tool] ?? 0) + 1
  u.via[o.via] = (u.via[o.via] ?? 0) + 1
  pendingUse.set(day, u)
  const term = o.wanted ? wantedTerm(o.wanted.term) : null
  if (o.wanted && term) {
    const w = pendingWanted.get(day) ?? emptyWanted()
    const m = w[o.wanted.kind]
    if (term in m || Object.keys(m).length < WANTED_MAX) m[term] = (m[term] ?? 0) + 1
    pendingWanted.set(day, w)
  }
  scheduleFlush(c)
}

/** At most one flush per FLUSH_MS per isolate: now if the last one is old enough, else once, behind this response. */
function scheduleFlush(c: LimitCtx) {
  const t = Date.now()
  if (flushQueuedAt && t - flushQueuedAt < QUEUED_STALE_MS) return
  const wait = Math.max(0, lastFlush + FLUSH_MS - t)
  const mark = (flushQueuedAt = t)
  c.waitUntil(
    (wait
      ? new Promise<void>((r) => {
          const t = setTimeout(r, wait) as unknown as { unref?: () => void }
          t.unref?.() // node (tests) only: a pending flush does not keep the process alive
        })
      : Promise.resolve())
      .then(() => flush(c.kv))
      .finally(() => {
        if (flushQueuedAt === mark) flushQueuedAt = 0
      }),
  )
}

const addCounts = (a: Record<string, number>, b: Record<string, number>, max = Infinity) => {
  for (const [k, n] of Object.entries(b)) if (k in a || Object.keys(a).length < max) a[k] = (a[k] ?? 0) + n
  return a
}

/** Write the pending counts (read-modify-write per day key). On failure they go back to pending. */
export async function flush(kv: KV): Promise<void> {
  lastFlush = Date.now()
  const uses = [...pendingUse.entries()]
  const wants = [...pendingWanted.entries()]
  pendingUse.clear()
  pendingWanted.clear()
  for (const [day, u] of uses) {
    try {
      const cur = ((await kv.get(useKey(day), 'json').catch(() => null)) as Partial<Use> | null) ?? {}
      const next: Use = {
        total: (Number(cur.total) || 0) + u.total,
        errors: (Number(cur.errors) || 0) + u.errors,
        tools: addCounts({ ...(cur.tools ?? {}) }, u.tools),
        via: addCounts({ ...(cur.via ?? {}) }, u.via),
      }
      await kv.put(useKey(day), JSON.stringify(next), { expirationTtl: USE_TTL })
      if (globalSeen.day === day) globalSeen = { ...globalSeen, total: Math.max(globalSeen.total, next.total) }
    } catch (err) {
      console.error('agent use flush', String(err).slice(0, 160))
      const back = pendingUse.get(day) ?? emptyUse()
      back.total += u.total
      back.errors += u.errors
      addCounts(back.tools, u.tools)
      addCounts(back.via, u.via)
      pendingUse.set(day, back)
    }
  }
  for (const [day, w] of wants) {
    try {
      const cur = ((await kv.get(wantedKey(day), 'json').catch(() => null)) as Partial<Wanted> | null) ?? {}
      const next = emptyWanted()
      for (const k of Object.keys(next) as WantedKind[]) addCounts(addCounts(next[k], cur[k] ?? {}), w[k], WANTED_MAX)
      await kv.put(wantedKey(day), JSON.stringify(next), { expirationTtl: WANTED_TTL })
    } catch (err) {
      console.error('agent wanted flush', String(err).slice(0, 160))
    }
  }
}

/** The admin view: per ET day, calls per tool, new study plans, and what was asked that the library answered poorly. */
export async function usageReport(kv: KV, days: number, now = Date.now()) {
  const out: Record<string, unknown> = {}
  for (let i = 0; i < days; i++) {
    const day = etDay(new Date(now - i * 86_400_000))
    const [use, wanted, paths] = await Promise.all([
      kv.get(useKey(day), 'json').catch(() => null),
      kv.get(wantedKey(day), 'json').catch(() => null),
      kv.get(pathsKey(day), 'json').catch(() => null),
    ])
    if (use || wanted || paths) out[day] = { ...((use as object) ?? {}), ...(paths ? { new_paths: Number(paths) || 0 } : {}), ...(wanted ? { wanted } : {}) }
  }
  return out
}
