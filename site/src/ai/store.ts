// R2 / KV helpers. R2 objects may be plain JSON or the pipeline's gzip bytes uploaded as-is
// (same sniffing as /api/subs and /api/tr in index.tsx).
import { cleanLines, type Line } from './text'

export async function r2GetJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = (await bucket.get(key)) ?? (await bucket.get(`${key}.gz`))
  if (!obj) return null
  let buf = new Uint8Array(await obj.arrayBuffer())
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
  }
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T
  } catch {
    return null
  }
}

export async function r2PutJson(bucket: R2Bucket, key: string, value: unknown, meta: Record<string, string> = {}) {
  await bucket.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: meta,
  })
}

/** subs/<id>/<lang>.json -> lines (null if the object is missing or empty). */
export async function loadLines(bucket: R2Bucket, id: string, lang: string): Promise<Line[] | null> {
  const doc = await r2GetJson<{ lines?: unknown }>(bucket, `subs/${id}/${lang}.json`)
  const lines = cleanLines(doc?.lines)
  return lines.length ? lines : null
}

/** Translation cache document at tr/<id>/<lang>.json (also served by GET /api/tr/:id/:lang). */
export type TrDoc = {
  video_id: string
  lang: string
  from: string
  source: 'ai' // what the UI labels; a translated subtitle is never the teacher's own words
  provider: string
  model: string
  glossary: string // GLOSSARY_VERSION it was translated with
  prompt: string // TRANSLATE_PROMPT_VERSION
  created_at: string
  /** not finished: lines [done, lines.length) have t: "" (a request stopped part-way; the next one continues from done) */
  partial?: boolean
  done?: number
  /** [from, to) line ranges the model returned untranslated twice: their t is "" (the original shows instead) */
  failed?: [number, number][]
  /** h: lineKey of the source line it was translated from (docs from pipeline/transcribe.py have none: matched by `s`) */
  lines: (Line & { h?: string })[]
}

export const trKey = (id: string, lang: string) => `tr/${id}/${lang}.json`

/** Translations stored before page-wise storage were cut at this many lines (partial: true, no done, the rest t: ""). */
export const OLD_MAX_LINES = 1600

/** How many lines from the start a stored translation covers: all of them unless partial; `done` when it was stored page by
 *  page; an older partial doc has the first OLD_MAX_LINES. */
export function trDone(doc: { partial?: boolean; done?: unknown; lines: unknown[] }): number {
  const n = doc.lines.length
  if (!doc.partial) return n
  const d = typeof doc.done === 'number' && Number.isFinite(doc.done) ? doc.done : OLD_MAX_LINES
  return Math.max(0, Math.min(n, Math.floor(d)))
}

/** A short fingerprint of a source line's text (32-bit FNV-1a, base 36), kept on each stored translation line as `h`: a
 *  stored translation is reused for a line only while the line still says the same. */
export function lineKey(t: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(36)
}

type StoredDoc = { partial?: boolean; done?: unknown; from?: string; failed?: unknown; lines?: unknown }
export type Resume = {
  /** aligned to the source: lines [0, done) carry the stored translation, the rest t: "" */
  lines: Line[]
  done: number
  failed: [number, number][]
  /** the stored doc already covers every one of these lines: nothing to ask the model, serve it as it is */
  complete: boolean
}

/**
 * Where a stored translation continues for these source lines (language `from`), or null when it cannot (another source
 * language, or no lines). Lines are matched by position from the start: a line counts as done while it starts at the same
 * time (`s`, ms: what a growing transcript keeps when segments are appended) and, where the doc kept the fingerprint `h`,
 * says the same (a line merged with the next segment's first fragment, or fixed, is translated again from there). At most
 * what the doc covers (trDone). So a transcript that grew from 400 to 1,000 lines resumes at line 400, and a partial doc
 * at its `done`; nothing already translated is asked for again. Failed ranges inside the reused part are kept.
 */
export function resumeOf(doc: StoredDoc | null, src: Line[], from: string): Resume | null {
  if (!doc || !Array.isArray(doc.lines) || (doc.from && doc.from !== from)) return null
  const raw = (doc.lines as unknown[]).filter((l): l is Record<string, unknown> => !!l && typeof (l as { s?: unknown }).s === 'number')
  const stored = cleanLines(raw)
  if (!stored.length) return null
  const limit = Math.min(src.length, trDone({ partial: doc.partial, done: doc.done, lines: stored }))
  let done = 0
  while (done < limit) {
    const h = raw[done].h
    if (stored[done].s !== src[done].s || (typeof h === 'string' && h !== lineKey(src[done].t))) break
    done++
  }
  const failed = (Array.isArray(doc.failed) ? doc.failed : [])
    .filter((r): r is [number, number] => Array.isArray(r) && r.length === 2 && r.every((x) => Number.isInteger(x)) && r[0] < r[1])
    .filter((r) => r[0] < done)
    .map((r): [number, number] => [r[0], Math.min(r[1], done)])
  const lines = src.map((l, i) => ({ s: l.s, ...(l.d != null ? { d: l.d } : {}), t: i < done ? stored[i].t : '' }))
  return { lines, done, failed, complete: done === src.length }
}
