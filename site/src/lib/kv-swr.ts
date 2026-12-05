// Page data kept in KV: answered from the stored copy, refreshed behind the response. (Ported from FashionTube, 11-17.)
//
// Why: D1 runs one query at a time and refuses every query for some seconds once a 10-second window used too much
// CPU and memory ("D1 DB is overloaded"); FashionTube's load test (1.24M rows) hit that at four uncached pages at a
// time. The edge HTML cache is per data centre, per interface language and per layout, so a heavy page (home, a large
// teacher or text, a search) was computed again and again around the world. KV is global: the heavy read runs once,
// every data centre, language and layout renders from its result. KV holds DATA, never rendered HTML.
//
//   fresh   (younger than freshS)  -> the stored value, no D1
//   stale   (older, still stored)  -> the stored value now; one refresh behind the response (see `spacing`)
//   missing                        -> load(), stored behind the response; or, with `standIn`, standIn() now and
//                                     load() behind the response (spaced like a refresh)
//
// A refresh that fails (D1 busy) leaves the stored value in place: the page keeps working on slightly old data.
// Nothing here keeps a promise across requests (a promise belongs to the request that made it, see meta() in db.ts):
// a miss loads in the request that saw it, a refresh runs in that request's waitUntil, and the in-isolate `refreshing`
// map holds only start times.
export type SwrCtx = { kv: KVNamespace; waitUntil: (p: Promise<unknown>) => void }
export type SwrOpts<T> = {
  /** seconds a stored value is served without a refresh */
  freshS: number
  /** seconds KV keeps it (it stands in while D1 is busy); at least 60 */
  keepS: number
  /** false = do not store this result (e.g. a search whose vector branch timed out, a small entity) */
  keep?: (v: T) => boolean
  /** Refreshes of stale values that share this name start at most once per `everyS` seconds, everywhere (a KV marker;
   *  KV is eventually consistent, so this is approximate). For reads so heavy that a few in a row overload D1.
   *  A function decides from the stored value (an entity page knows its size only from its data). */
  spacing?: SwrSpacing | ((stored: T) => SwrSpacing | undefined)
  /** When nothing is stored: answer with standIn() (a cheaper, bounded read) and run load() behind the response, under
   *  the same spacing as a refresh (a function `spacing` is not consulted: there is no stored value), storing its
   *  result. The stand-in is never stored. Without it, a miss runs load() in the request. */
  standIn?: () => Promise<T>
}
export type SwrSpacing = { name: string; everyS: number }
/** A stale value without its own spacing is refreshed at most once per this many seconds per key, everywhere (a KV
 *  marker): without it every isolate in every data centre that saw a popular list go stale refreshed it (finding B12). */
export const DEFAULT_REFRESH_EVERY_S = 60
/** Values stored together go stale together: a key's fresh time is stretched by up to this share, fixed per key. */
export const FRESH_SPREAD = 0.25
/** [0, 1): a fixed share for this key (FNV-1a). */
export function keySpread(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193)
  return (h >>> 0) / 0x100000000
}
type Box<T> = { at: number; v: T }

/** keys this isolate is refreshing -> when it started (plain values: nothing here is awaited across requests).
 *  An entry older than a minute is ignored: its request was cut off before it could clear it. */
const refreshing = new Map<string, number>()
const REFRESH_GIVE_UP_MS = 60_000

const store = <T>(c: SwrCtx, key: string, v: T, keepS: number) =>
  c.kv.put(key, JSON.stringify({ at: Date.now(), v } satisfies Box<T>), { expirationTtl: Math.max(60, keepS) }).catch((err) => console.error('swr put', key.slice(0, 60), String(err).slice(0, 160)))

/** Store a value computed elsewhere (the cron refreshes the home page's data this way). */
export const swrPut = <T>(kv: KVNamespace, key: string, v: T, keepS: number) => store({ kv, waitUntil: () => undefined }, key, v, keepS)

export async function swr<T>(c: SwrCtx, key: string, o: SwrOpts<T>, load: () => Promise<T>): Promise<T> {
  const box = (await c.kv.get(key, 'json').catch(() => null)) as Box<T> | null
  const usable = !!box && typeof box.at === 'number' && 'v' in box
  if (usable && Date.now() - box.at < o.freshS * 1000 * (1 + FRESH_SPREAD * keySpread(key))) return box.v
  if (usable || o.standIn) {
    if (Date.now() - (refreshing.get(key) ?? 0) > REFRESH_GIVE_UP_MS) {
      refreshing.set(key, Date.now())
      c.waitUntil(
        (async () => {
          try {
            const own = typeof o.spacing === 'function' ? (usable ? o.spacing(box.v) : undefined) : o.spacing
            const spacing = own ?? { name: key, everyS: DEFAULT_REFRESH_EVERY_S }
            if (spacing) {
              const mark = `swr:space:${spacing.name}`
              const last = Number(await c.kv.get(mark).catch(() => null)) || 0
              if (Date.now() - last < spacing.everyS * 1000) return
              await c.kv.put(mark, String(Date.now()), { expirationTtl: Math.max(60, spacing.everyS) }).catch(() => undefined)
            }
            const v = await load()
            if (!o.keep || o.keep(v)) await store(c, key, v, o.keepS)
          } catch (err) {
            console.error('swr refresh', key.slice(0, 60), String(err).slice(0, 160))
          } finally {
            refreshing.delete(key)
          }
        })(),
      )
    }
    return usable ? box.v : o.standIn!()
  }
  const v = await load()
  if (!o.keep || o.keep(v)) c.waitUntil(store(c, key, v, o.keepS))
  return v
}

/** A short, stable key part for free text (a search query): the first 16 bytes of its SHA-256 as hex. */
export async function keyHash(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
