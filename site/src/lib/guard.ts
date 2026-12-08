// Site-wide admission for work that reaches D1 (11-27, after the 11-26 load test: D1 refused every query at about two
// uncached page views a second, while one visitor may make three a second: the per-visitor limits cannot protect it).
//
// D1 runs one query at a time and, once a 10-second window has used too much, refuses everything for some seconds:
// every uncached page then fails at once. This guard refuses a request's D1 work before that point, so the edge serves
// its kept copy (X-Cache: STALE) or the short "busy, retry" page (503 + Retry-After, which crawlers honour) instead.
//   budget   each request that actually runs a D1 statement spends units from one site-wide budget per minute
//            (SITE_D1_UNITS_PER_MIN, default DEFAULT_SITE_UNITS_PER_MIN; "0" = no budget): a new search 4, a filtered
//            list or entity page 2, any other page 1. Counted by the Workers Rate Limiting binding (RATE, key
//            "site:d1"): per Cloudflare location and eventually consistent, so it is approximate (a Durable Object
//            would make it exact). A request served from KV or the edge never spends anything: units are taken at
//            its first D1 statement.
//   backoff  when D1 answers "overloaded", this isolate refuses new D1 work for BUSY_BACKOFF_MS instead of adding
//            to the queue that keeps D1's window full; a spent budget backs off for OVER_BACKOFF_MS.
// Refused work throws SiteBusy, whose message lib/page-cache isD1Busy reads as a busy D1: 503 + Retry-After, or the
// kept copy. Reads that a page can do without (translated titles, a search's side reads) fall back as for a busy D1.
// Nothing here keeps a promise across requests: the per-request admission lives in the wrapper made for that request,
// the isolate keeps a number.
import { RATE_UNITS, type RateBinding, type RateClass } from './rate'
import { noteBusy } from './busy'

/** beacon: never spent (POST /api/b reads nothing of the library's DB, and rateClasses gives it no class). */
export const SITE_WEIGHTS: Record<RateClass, number> = { search: 4, heavy: 2, pages: 1, beacon: 0 }
/** Units a minute, site-wide per location: about 4 uncached page views a second, or one new search a second. Tune with
 *  scripts/load-test.mjs (its first 5xx marks the real ceiling). */
export const DEFAULT_SITE_UNITS_PER_MIN = 240
export const BUSY_BACKOFF_MS = 5000
export const OVER_BACKOFF_MS = 1000
export const SITE_KEY = 'site:d1'

/** This isolate refuses new D1 work until this time (ms). A plain number: nothing awaited across requests. */
const state = { until: 0 }
/** Tests only. */
export const resetGuard = () => void (state.until = 0)

export class SiteBusy extends Error {
  constructor(why: string) {
    // "D1 DB is overloaded" is what lib/page-cache isD1Busy looks for: the same answer as D1's own refusal
    super(`D1 DB is overloaded (site guard: ${why})`)
    this.name = 'SiteBusy'
  }
}

export function siteUnitsPerMin(raw: string | undefined): number {
  const n = raw == null || String(raw).trim() === '' ? DEFAULT_SITE_UNITS_PER_MIN : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

const BUSY = /D1 DB is overloaded|Too many requests queued|queued for too long/i
const isBusy = (err: unknown) => {
  for (let e: unknown = err, d = 0; e && d < 4; e = (e as { cause?: unknown }).cause, d++) if (BUSY.test(String((e as Error)?.message ?? e))) return true
  return false
}

export type Guarded = { db: D1Database; admit: () => Promise<void> }

/**
 * The request's D1, admitted on its first statement (or by admit(), for a route that must know before it starts).
 * `cls` is the request's most specific rate class (lib/rate rateClasses).
 */
export function guardD1(db: D1Database, o: { rate?: RateBinding; unitsPerMin: number; cls: RateClass }): Guarded {
  let admitted: Promise<void> | null = null // this request's only
  const admit = () =>
    (admitted ??= (async () => {
      if (Date.now() < state.until) {
        noteBusy('guard') // counted for the health check (lib/busy.ts)
        throw new SiteBusy('backing off')
      }
      if (!o.rate || o.unitsPerMin <= 0) return
      const delta = Math.max(1, Math.floor(RATE_UNITS / o.unitsPerMin)) * SITE_WEIGHTS[o.cls]
      let ok = true
      try {
        ok = (await o.rate.limit({ key: SITE_KEY, delta })).success
      } catch {
        ok = true // a broken binding lets work through, as the per-visitor limits do
      }
      if (!ok) {
        state.until = Math.max(state.until, Date.now() + OVER_BACKOFF_MS)
        noteBusy('guard') // counted for the health check (lib/busy.ts)
        throw new SiteBusy('over budget')
      }
    })())
  const seen = (err: unknown): never => {
    if (isBusy(err) && !(err instanceof SiteBusy)) {
      state.until = Math.max(state.until, Date.now() + BUSY_BACKOFF_MS)
      noteBusy('d1')
    }
    throw err
  }
  const watch = (s: D1PreparedStatement): D1PreparedStatement => {
    const r = s as unknown as Record<string, (...a: unknown[]) => unknown>
    const bind = r.bind.bind(s)
    r.bind = (...a: unknown[]) => watch(bind(...a) as D1PreparedStatement)
    for (const k of ['all', 'first', 'raw', 'run']) {
      const f = r[k]
      if (typeof f === 'function') r[k] = async (...a: unknown[]) => (await admit(), (f.apply(s, a) as Promise<unknown>).catch(seen))
    }
    return s
  }
  const guarded = {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: async (stmts: D1PreparedStatement[]) => (await admit(), db.batch(stmts).catch(seen)),
    exec: async (sql: string) => (await admit(), db.exec(sql).catch(seen)),
    dump: () => db.dump(),
    withSession: (c?: string) => (db as D1Database & { withSession: (c?: string) => unknown }).withSession(c),
  } as unknown as D1Database
  return { db: guarded, admit }
}
