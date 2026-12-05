// Minutes in which the database was overloaded, for the health check (lib/health.ts) and the daily digest. The smallest
// counter that answers "did D1, or the site guard, refuse work in the last hour?" without a write per request:
//   noteBusy(kind)   remembers in this isolate when it last saw it (a plain number, no I/O)
//                      d1     D1 itself said it is overloaded, reset or queued too long (lib/page-cache isD1Busy)
//                      guard  the site-wide guard refused D1 work (over its budget, or backing off: lib/guard.ts)
//   flushBusy()      after a request (ai/worker.ts): if this isolate saw it in a minute it has not written yet, one KV
//                    put of ops:busy:<kind>:<YYYYMMDDHHmm UTC> = "1" (kept 3 days). At most one write per kind per
//                    minute per isolate; many isolates writing the same minute key in a burst is harmless (same value;
//                    a refused write loses nothing the others did not write).
//   busyMinutes()    how many distinct minutes in a time range: one list() per UTC hour (or day) the range touches.
// Nothing is kept across requests but numbers.
export type BusyKind = 'd1' | 'guard'
export const BUSY_PREFIX = 'ops:busy:'
const KEEP_S = 3 * 86_400

const seenAt: Record<BusyKind, number> = { d1: 0, guard: 0 }
const writtenMinute: Record<BusyKind, number> = { d1: -1, guard: -1 }
/** Tests only. */
export const resetBusy = () => {
  seenAt.d1 = seenAt.guard = 0
  writtenMinute.d1 = writtenMinute.guard = -1
}

export function noteBusy(kind: BusyKind, now = Date.now()): void {
  if (now > seenAt[kind]) seenAt[kind] = now
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
/** UTC YYYYMMDDHHmm of an epoch minute. */
export function minuteStamp(minute: number): string {
  const d = new Date(minute * 60_000)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`
}
export const busyKey = (kind: BusyKind, minute: number) => `${BUSY_PREFIX}${kind}:${minuteStamp(minute)}`

/** Write what this isolate saw (at most one KV put per kind per minute). Never throws; `waitUntil` keeps the write alive
 *  after the response. */
export function flushBusy(kv: KVNamespace | undefined, waitUntil: (p: Promise<unknown>) => void): void {
  if (!kv) return
  for (const kind of ['d1', 'guard'] as const) {
    if (!seenAt[kind]) continue
    const minute = Math.floor(seenAt[kind] / 60_000)
    if (minute <= writtenMinute[kind]) continue
    writtenMinute[kind] = minute
    try {
      waitUntil(kv.put(busyKey(kind, minute), '1', { expirationTtl: KEEP_S }).catch((err) => console.error('busy flush', String(err).slice(0, 120))))
    } catch {
      /* no execution context */
    }
  }
}

/** Distinct minutes of `kind` in [fromMs, toMs). Lists per UTC hour for a range up to 3 hours, else per UTC day. */
export async function busyMinutes(kv: KVNamespace, kind: BusyKind, fromMs: number, toMs: number): Promise<number> {
  const from = Math.floor(fromMs / 60_000)
  const to = Math.ceil(toMs / 60_000)
  const hourly = to - from <= 180
  const prefixes = new Set<string>()
  for (let m = from; m < to; m += 60) prefixes.add(minuteStamp(m).slice(0, hourly ? 10 : 8))
  prefixes.add(minuteStamp(to - 1).slice(0, hourly ? 10 : 8))
  const lo = minuteStamp(from)
  const hi = minuteStamp(to)
  let n = 0
  for (const p of prefixes) {
    let cursor: string | undefined
    for (let page = 0; page < 3; page++) {
      const r = await kv.list({ prefix: `${BUSY_PREFIX}${kind}:${p}`, cursor })
      for (const k of r.keys) {
        const stamp = k.name.slice(BUSY_PREFIX.length + kind.length + 1)
        if (stamp >= lo && stamp < hi) n++
      }
      if (r.list_complete) break
      cursor = (r as { cursor?: string }).cursor
      if (!cursor) break
    }
  }
  return n
}
