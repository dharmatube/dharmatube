// The routes of the anonymous usage statistics (lib/behavior.ts): the browser's beacon and the operator's read-out.
//   POST /api/b          {"e": [...], "l": lang} from public/beacon.js (navigator.sendBeacon, text/plain: no preflight).
//                        Always 204: the browser never waits or retries. Off (BEHAVIOR_LOG "off"), bots, cross-site posts,
//                        floods (RATE_BEACON_PER_MIN, lib/rate.ts) and bodies over 16 KB are dropped silently; nothing about
//                        the sender is stored. Writes go to the USERS database only, in one batch, behind the response.
//   POST /admin/stats    ?days=N (default 7, at most 90): the operator's numbers as JSON (behavior.ts statsReport). Bearer
//                        ADMIN_TOKEN, as every /admin/* route; reads the USERS database only.
import type { Context } from 'hono'
import type { AppEnv } from '../env'
import { aiEnv } from '../ai/types'
import { sameSecret } from '../ai/embed'
import { readCapped } from '../access/router'
import { countryOf, looksAutomated, MAX_BODY, overLimit, readBeacon, statsDays, statsOn, statsReport, writeBeacon } from './behavior'
import { overRate } from './rate'

type C = Context<AppEnv>

/** This site's own host names (the request's and SITE_ORIGIN's): a referrer on one of them is no arrival. */
function ownHosts(c: C): string[] {
  const hosts = [new URL(c.req.url).host]
  try {
    if (c.env.SITE_ORIGIN) hosts.push(new URL(c.env.SITE_ORIGIN).host)
  } catch {
    /* not a URL: the request's host only */
  }
  return hosts
}

export async function beaconRoute(c: C): Promise<Response> {
  c.header('Cache-Control', 'no-store')
  if (!statsOn(c.env)) return c.body(null, 204)
  const h = (k: string) => c.req.header(k)
  if (looksAutomated(h, new URL(c.req.url).host)) return c.body(null, 204)
  const ip = h('cf-connecting-ip') ?? h('x-forwarded-for')?.split(',')[0]?.trim() ?? '0.0.0.0'
  if (overLimit(ip)) return c.body(null, 204)
  // the per-visitor limit of the rate-limit binding (lib/rate.ts, class beacon, key beacon:<visitor>): this isolate's own
  // count above does not see the other isolates of the location
  if (await overRate(c.env.RATE, c.env, ip, ['beacon'])) return c.body(null, 204)
  // read with a cap (a chunked body has no length to check first): over 16 KB, nothing is read further
  const text = await readCapped(c.req.raw, MAX_BODY).catch(() => null)
  if (text == null) return c.body(null, 204)
  const { events, lang } = readBeacon(text)
  const db = c.env.USERS
  if (events.length && db) {
    // the page's interface language (the beacon says it), else the one the request resolved to (cookie,
    // Accept-Language, en); the country from Cloudflare, two letters only
    const ctx = { lang: lang ?? c.get('lang'), country: countryOf((c.req.raw as Request & { cf?: unknown }).cf), own: ownHosts(c) }
    const job = writeBeacon(db, events, ctx).catch((err) => console.error('beacon', String(err).slice(0, 200)))
    try {
      c.executionCtx.waitUntil(job)
    } catch {
      await job
    }
  }
  return c.body(null, 204)
}

export async function statsRoute(c: C): Promise<Response> {
  const token = aiEnv(c).ADMIN_TOKEN
  if (!token) return c.json({ error: 'not_found' }, 404) // route disabled until the secret exists
  const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
  if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
  c.header('Cache-Control', 'no-store')
  const db = c.env.USERS
  if (!db) return c.json({ error: 'unavailable', detail: 'no USERS binding' }, 503)
  const days = statsDays(c.req.query('days'))
  try {
    return c.json({ on: statsOn(c.env), ...(await statsReport(db, days)) })
  } catch (err) {
    // most likely the migration is not applied yet (migrations-users/0003_stats.sql)
    return c.json({ error: 'failed', detail: String((err as Error)?.message ?? err).slice(0, 200) }, 500)
  }
}
