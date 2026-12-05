// The query vector for a piece of text, shared by the /search page (search.ts), /api/search/semantic and the agent's
// retrieval (vector.ts).
//   cache   the vector is cached at the edge (caches.default) by normalized text for 30 days; the model, dims and query
//           instruction are in the key, so changing any of them never serves old vectors (the same key as before this
//           module existed, so cached vectors stay valid).
//   cap     only cache misses call the model; they count in KV searchvec:<ET day>:n against the caller's daily max
//           (SEARCH_VECTOR_DAILY_MAX). One query embedding is ~25 tokens (instruction included) ≈ $0.0000003.
//   budget  queryVectorWithin() races the embedding against a timeout: the embedding model's latency is not ours (Workers
//           AI embeddings have taken 3-13 s per call at times, normally 0.2-0.9 s), so no page or answer may wait for it
//           without a limit. A late embedding still lands in the cache for the next request.
//           `until`: a caller that is waiting for something else anyway lets the embedding use that time too: the wait
//           is max(timeoutMs, until settles), never more than UNTIL_MAX_MS.
import { etDay } from '../lib/format'
import { embedQueries, QUERY_MAX_CHARS, readProfile, type EmbedProfile } from './embed-model'
import type { AiBindings } from './types'

const QVEC_MAX_AGE = 60 * 60 * 24 * 30
const DAY_TTL = { expirationTtl: 60 * 60 * 48 }

/** profile: the embedding profile to use (default: the read profile). */
export type QvecCtx = { env: AiBindings; hostname: string; profile?: EmbedProfile }

/** Cache key text: what is embedded. NFKC, lower case, single spaces. */
export const normQuery = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, QUERY_MAX_CHARS)

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** v = the vector; cached = it came from the edge cache (no model call); writes = cache + counter writes to keep alive;
 *  tokens = billed input tokens of the embedding call (cache misses). */
export type Qvec = { v: number[]; cached: boolean; writes?: Promise<unknown>; tokens?: number } | 'cap'

/** The edge-cache key text of a query vector: the profile's model, dims and query instruction, then the normalized text. */
export const qvecKeyText = (p: EmbedProfile, text: string) => `${p.model}|${p.dims}|${p.queryPrompt}|${text}`

/** The query vector: edge cache first, else one embedding call under the daily cap (then cached and counted). `text` is
 *  already normalized (normQuery). Throws when the embedding call fails. */
export async function queryVector(ctx: QvecCtx, text: string, max: number): Promise<Qvec> {
  const { env } = ctx
  const p = ctx.profile ?? readProfile(env)
  const edge = typeof caches !== 'undefined' ? caches.default : null
  const key = new Request(`https://${ctx.hostname}/__qvec/${await sha256Hex(qvecKeyText(p, text))}`)
  const hit = edge ? await edge.match(key).catch(() => undefined) : undefined
  if (hit) {
    const v = (await hit.json().catch(() => null)) as unknown
    if (Array.isArray(v) && v.length === p.dims && v.every((x) => typeof x === 'number')) return { v, cached: true }
  }
  const nKey = `searchvec:${etDay()}:n`
  const used = Number((await env.RL.get(nKey)) ?? 0) || 0
  if (used >= max) return 'cap'
  const { vectors, tokens } = await embedQueries(env.AI!, [text])
  const v = vectors[0]
  const writes = Promise.all([
    edge?.put(key, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${QVEC_MAX_AGE}` } })),
    // read again so concurrent misses in other requests are not overwritten (approximate, like ai/guard.ts)
    env.RL.get(nKey).then((n2) => env.RL.put(nKey, String(Math.max(used, Number(n2 ?? 0) || 0) + 1), DAY_TTL)),
  ]).catch((err) => console.error('query vector cache', String(err).slice(0, 200)))
  return { v, cached: false, writes, tokens: tokens ?? Math.ceil(text.length / 4) + 20 }
}

export type QvecWithin = { v: number[] | null; state: 'ok' | 'cap' | 'timeout' | 'error'; cached: boolean; ms: number; tokens?: number }

/** Longest wait when a caller passes `until`: the answer must not wait longer for its query vector. */
export const UNTIL_MAX_MS = 6000

/**
 * The query vector within `timeoutMs`, or v = null with the reason (late, capped, failed). Never throws. Pass
 * `waitUntil` so the Worker stays alive for a late embedding and the cache writes: the next request for the same text
 * then finds the vector in the cache.
 */
export async function queryVectorWithin(
  ctx: QvecCtx,
  query: string,
  o: { max: number; timeoutMs: number; until?: Promise<unknown>; waitUntil?(p: Promise<unknown>): void },
): Promise<QvecWithin> {
  const t0 = Date.now()
  const text = normQuery(query)
  if (!text || !ctx.env.AI || o.max <= 0) return { v: null, state: 'cap', cached: false, ms: 0 }
  const work = queryVector(ctx, text, o.max)
  try {
    o.waitUntil?.(work.then((r) => (r === 'cap' ? undefined : r.writes)).catch(() => undefined))
  } catch {
    /* no execution context (tests) */
  }
  const timers: ReturnType<typeof setTimeout>[] = []
  const after = (ms: number) => new Promise<'timeout'>((resolve) => void timers.push(setTimeout(() => resolve('timeout'), ms)))
  // with `until`: wait for both the budget and the other work, but never past UNTIL_MAX_MS
  const timeout = o.until
    ? Promise.race([Promise.all([after(o.timeoutMs), o.until.catch(() => undefined)]).then(() => 'timeout' as const), after(Math.max(o.timeoutMs, UNTIL_MAX_MS))])
    : after(o.timeoutMs)
  try {
    const r = await Promise.race([work, timeout])
    const ms = Date.now() - t0
    if (r === 'timeout') return { v: null, state: 'timeout', cached: false, ms }
    if (r === 'cap') return { v: null, state: 'cap', cached: false, ms }
    return { v: r.v, state: 'ok', cached: r.cached, ms, ...(r.tokens ? { tokens: r.tokens } : {}) }
  } catch (err) {
    console.error('query vector', String(err).slice(0, 200))
    return { v: null, state: 'error', cached: false, ms: Date.now() - t0 }
  } finally {
    for (const t of timers) clearTimeout(t)
  }
}
