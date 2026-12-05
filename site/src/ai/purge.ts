// POST /admin/purge {ids:[video_id, ...]} ?dry=1   bearer ADMIN_TOKEN (wired in router.ts)
// Deletes what the site derived from videos that have left it (YouTube Developer Policies III.E.4.d/e/h, audit P1-2):
//   Vectorize  the video's vector (id = video_id, ai/embed.ts upsert)                   VEC.deleteByIds, in chunks
//   R2 SUBS    subs/<id>/<lang>.json (subtitles) and tr/<id>/<lang>.json (translations) list by prefix, then delete
// D1 rows are not touched here: the fix-up SQL (site/seed-fixup/…) deletes those; this route takes the ids files it wrote.
// Safe to call twice: deleting a vector or object that is already gone is a no-op. dry=1 counts and lists, deletes nothing.
// A batch is at most PURGE_MAX_IDS ids: each id costs two R2 list calls, so a full batch stays far below the Workers
// per-request limit on binding calls (~400 lists + a few deletes + 10 Vectorize lookups or 2 deletes).
// Vectorize getByIds takes at most VEC_GET_CHUNK ids a call (more is an error: a dry run of 21+ ids answered 500);
// deleteByIds takes up to 1,000. The R2 lists run R2_LIST_PARALLEL at a time (one after another, 200 ids took ~70 s);
// the report is the same either way: keys in id order, then prefix order.
//   -> {ids, dry, vectors:{requested, found?, deleted_calls, mutation_ids, unbound?}, r2:{listed, deleted, delete_calls, sample}}
// Errors: 400 bad_request {field} · 401 unauthorized · 404 not_found (no ADMIN_TOKEN) · 413 too_large
import { VIDEO_ID_RE } from '../lib/format'
import { aiEnv, type C } from './types'

export const PURGE_MAX_IDS = 200
export const PURGE_MAX_BODY = 16 * 1024
const VEC_CHUNK = 100 // ids per Vectorize deleteByIds call (its limit is 1,000)
export const VEC_GET_CHUNK = 20 // ids per Vectorize getByIds call (its limit)
export const R2_LIST_PARALLEL = 6 // R2 list calls in flight at once
const R2_DELETE_MAX = 1000 // keys per R2 delete() call (binding limit)
export const PURGE_PREFIXES = ['subs/', 'tr/'] as const

type PurgeEnv = { VEC?: Pick<Vectorize, 'deleteByIds' | 'getByIds'>; SUBS: Pick<R2Bucket, 'list' | 'delete'> }

export type PurgeReport = {
  ids: number
  dry: boolean
  vectors: { requested: number; found?: number; deleted_calls: number; mutation_ids: string[]; unbound?: true }
  r2: { listed: number; deleted: number; delete_calls: number; sample: string[] }
}

/** The ids of a request body, or the name of the field that is wrong. Duplicates fold; order is kept. */
export function parseIds(body: unknown): string[] | 'ids' | 'body' {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body'
  const raw = (body as Record<string, unknown>).ids
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PURGE_MAX_IDS) return 'ids'
  if (!raw.every((x) => typeof x === 'string' && VIDEO_ID_RE.test(x))) return 'ids'
  return [...new Set(raw as string[])]
}

async function listAll(bucket: PurgeEnv['SUBS'], prefix: string): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await bucket.list({ prefix, cursor })
    for (const o of page.objects) keys.push(o.key)
    if (!page.truncated || !page.cursor) return keys
    cursor = page.cursor
  }
}

/** Delete (or with dry, only find) the vectors and R2 objects of these videos. */
export async function purgeDerived(env: PurgeEnv, ids: string[], dry = false): Promise<PurgeReport> {
  const rep: PurgeReport = {
    ids: ids.length,
    dry,
    vectors: { requested: ids.length, deleted_calls: 0, mutation_ids: [] },
    r2: { listed: 0, deleted: 0, delete_calls: 0, sample: [] },
  }
  if (!env.VEC) rep.vectors.unbound = true
  else if (dry) {
    let found = 0
    for (let i = 0; i < ids.length; i += VEC_GET_CHUNK) found += (await env.VEC.getByIds(ids.slice(i, i + VEC_GET_CHUNK))).length
    rep.vectors.found = found
  } else {
    for (let i = 0; i < ids.length; i += VEC_CHUNK) {
      const m = await env.VEC.deleteByIds(ids.slice(i, i + VEC_CHUNK))
      rep.vectors.deleted_calls++
      if (m?.mutationId) rep.vectors.mutation_ids.push(m.mutationId)
    }
  }
  // the trailing slash keeps subs/abcdefghijk/ from matching another id that starts with the same 11 characters
  const prefixes = ids.flatMap((id) => PURGE_PREFIXES.map((p) => `${p}${id}/`))
  const found: string[][] = new Array(prefixes.length)
  let next = 0
  const worker = async () => {
    while (next < prefixes.length) {
      const i = next++
      found[i] = await listAll(env.SUBS, prefixes[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(R2_LIST_PARALLEL, prefixes.length) }, worker))
  const keys = found.flat()
  rep.r2.listed = keys.length
  rep.r2.sample = keys.slice(0, 20)
  if (!dry) {
    for (let i = 0; i < keys.length; i += R2_DELETE_MAX) {
      await env.SUBS.delete(keys.slice(i, i + R2_DELETE_MAX))
      rep.r2.delete_calls++
    }
    rep.r2.deleted = keys.length
  }
  return rep
}

/** The route. `denied` is router.ts's adminDenied (404 without ADMIN_TOKEN, 401 without the right bearer token). */
export async function purgeRoute(c: C, denied: (c: C) => Promise<Response | null>): Promise<Response> {
  const no = await denied(c)
  if (no) return no
  c.header('Cache-Control', 'no-store')
  const len = Number(c.req.header('content-length') ?? '0')
  if (len > PURGE_MAX_BODY) return c.json({ error: 'too_large', max_bytes: PURGE_MAX_BODY }, 413)
  const text = await c.req.text()
  if (text.length > PURGE_MAX_BODY) return c.json({ error: 'too_large', max_bytes: PURGE_MAX_BODY }, 413)
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  const ids = parseIds(body)
  if (typeof ids === 'string') return c.json({ error: 'bad_request', field: ids, max_ids: PURGE_MAX_IDS }, 400)
  const env = aiEnv(c)
  return c.json(await purgeDerived({ VEC: env.VEC, SUBS: env.SUBS }, ids, c.req.query('dry') === '1'))
}
