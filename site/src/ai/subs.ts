// Which subtitles a video has, and how the site learns of new ones (migration 0011, docs/SUBTITLES.md).
//   loadTranscript   the talk's transcript: the first of lib/reader-first transcriptKeys (the site's own, ai_langs
//                    "subs:<lang>", then the export's tracks, sub_langs) that is in R2 with lines. Its language is the
//                    doc's own `lang`, not a position in a list.
//   addAiLang        one UPDATE by primary key that adds "subs:<lang>" or "tr:<lang>" to videos.ai_langs, once. The test
//                    and the append are in the statement itself, so two writers never lose each other's entry, and an
//                    entry already there writes nothing.
//   subtitle state   a video's page is edge-cached for hours with its subtitle state baked in ("no transcript"). When a
//                    transcript is registered, KV (PAGE_DATA, else RL) gets "subs:<id>" = the video's new state for
//                    SUBS_STATE_TTL_S, longer than any edge copy of a page lives (lib/page-cache STALE_KEEP_S); a page
//                    that says "no transcript" asks GET /api/sub-state/:id once (public/watch.js) and shows the
//                    transcript at once. One KV read, never D1: every watch view without a transcript makes this call.
//                    The edge copies themselves cannot be purged: the Cache API deletes in one data centre only, and a
//                    workers.dev host has no zone to purge.
//   POST /admin/subs/register {video_id, lang, kind: "transcript" | "translation"}   bearer ADMIN_TOKEN (router.ts)
//                    after a batch upload to R2 (docs/SUBTITLES.md): checks the object (subs/<id>/<lang>.json or
//                    tr/<id>/<lang>.json, plain or .gz) is there with lines, for this video and language (a translation:
//                    finished, of a video with a transcript), adds it to ai_langs, and for a transcript writes the
//                    subtitle state. Safe to call twice.
//                    -> {ok, video_id, lang, kind, key, lines, ai_langs, state}
//                    Errors: 400 bad_request {field} · 401 · 404 not_found (no such video; or no ADMIN_TOKEN) ·
//                    404 no_object {key} · 409 no_transcript · 422 bad_object {key, why}
import { isLang } from '../i18n'
import { LANG_RE, VIDEO_ID_RE } from '../lib/format'
import { transcriptKeys, type Followable } from '../lib/reader-first'
import { r2GetJson, trKey } from './store'
import { canonLang, cleanLines, type Line } from './text'
import { aiEnv, type AiBindings, type C } from './types'

export type SubsDoc = { video_id?: string; lang?: string; source?: string; is_auto?: boolean; partial?: boolean; lines?: unknown }
export type Transcript = { key: string; lang: string; lines: Line[]; doc: SubsDoc }

export const subsKey = (id: string, lang: string) => `subs/${id}/${lang}.json`

/** The doc's own language when it states a usable one, else the key it was stored under. */
const docLang = (doc: SubsDoc, key: string) => (typeof doc.lang === 'string' && LANG_RE.test(doc.lang) ? doc.lang : key)

/** The talk's transcript (see the top of this file), or null when none of its places has lines. */
export async function loadTranscript(bucket: R2Bucket, id: string, v: Followable): Promise<Transcript | null> {
  for (const key of transcriptKeys(v)) {
    if (!LANG_RE.test(key)) continue
    const doc = await r2GetJson<SubsDoc>(bucket, subsKey(id, key))
    const lines = cleanLines(doc?.lines)
    if (doc && lines.length) return { key, lang: docLang(doc, key), lines, doc }
  }
  return null
}

/** Add one entry ("subs:th", "tr:zh") to videos.ai_langs unless it is there. -> the column after, or null (no such video). */
export async function addAiLang(db: D1Database, id: string, entry: string): Promise<string | null> {
  const row = await db
    .prepare(`UPDATE videos SET ai_langs = CASE WHEN ai_langs IS NULL OR ai_langs = '' THEN ?2 ELSE ai_langs || ',' || ?2 END
      WHERE video_id = ?1 AND (ai_langs IS NULL OR instr(',' || ai_langs || ',', ',' || ?2 || ',') = 0) RETURNING ai_langs`)
    .bind(id, entry)
    .first<{ ai_langs: string }>()
  if (row) return row.ai_langs
  const now = await db.prepare(`SELECT ai_langs FROM videos WHERE video_id = ?1`).bind(id).first<{ ai_langs: string | null }>()
  return now ? (now.ai_langs ?? '') : null
}

// ---------------------------------------------------------------- the watch page's subtitle state (KV)

/** Two days and a half: a page's edge copy lives at most a day (lib/page-cache STALE_KEEP_S), a copy under the previous
 *  page version as long; any copy older than the registration is gone before its marker. */
export const SUBS_STATE_TTL_S = 216_000
export type SubsState = { orig: string | null; sub_langs: string[]; ai_langs: string; at: string }
const stateKv = (env: Pick<AiBindings, 'PAGE_DATA' | 'RL'>) => env.PAGE_DATA ?? env.RL
const stateKey = (id: string) => `subs:${id}`

export function subsStateOf(v: Followable): Omit<SubsState, 'at'> {
  return { orig: transcriptKeys(v)[0] ?? null, sub_langs: (v.sub_langs ?? '').split(',').filter(Boolean), ai_langs: v.ai_langs ?? '' }
}

export async function noteSubsState(env: Pick<AiBindings, 'PAGE_DATA' | 'RL'>, id: string, v: Followable): Promise<SubsState | null> {
  const kv = stateKv(env)
  if (!kv) return null
  const state: SubsState = { ...subsStateOf(v), at: new Date().toISOString() }
  await kv.put(stateKey(id), JSON.stringify(state), { expirationTtl: SUBS_STATE_TTL_S })
  return state
}

/** GET /api/sub-state/:id -> {video_id} (nothing new since the page was rendered), or {video_id, orig, sub_langs,
 *  ai_langs, at} when a transcript was registered in the last SUBS_STATE_TTL_S. One KV read, no D1. */
export async function subsStateRoute(c: C): Promise<Response> {
  const id = c.req.param('id') ?? ''
  if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_request' }, 400)
  const kv = stateKv(aiEnv(c))
  const state = kv ? await kv.get<SubsState>(stateKey(id), 'json').catch(() => null) : null
  c.header('Cache-Control', 'public, max-age=60')
  return c.json({ video_id: id, ...(state ?? {}) })
}


// ---------------------------------------------------------------- POST /admin/subs/register

export type Kind = 'transcript' | 'translation'

export async function registerRoute(c: C, denied: (c: C) => Promise<Response | null>): Promise<Response> {
  const no = await denied(c)
  if (no) return no
  c.header('Cache-Control', 'no-store')
  const body = (await c.req.json<Record<string, unknown>>().catch(() => null)) ?? {}
  const id = String(body.video_id ?? '')
  const lang = String(body.lang ?? '')
  const kind = body.kind
  if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_request', field: 'video_id' }, 400)
  if (kind !== 'transcript' && kind !== 'translation') return c.json({ error: 'bad_request', field: 'kind' }, 400)
  // a transcript is in whatever language the talk is spoken; a translation is into one of the site's languages
  if (!LANG_RE.test(lang) || (kind === 'translation' && !isLang(lang))) return c.json({ error: 'bad_request', field: 'lang' }, 400)
  const env = aiEnv(c)
  const video = await env.DB.prepare(`SELECT video_id, sub_langs, ai_langs FROM videos WHERE video_id = ?1`).bind(id).first<{ video_id: string; sub_langs: string | null; ai_langs: string | null }>()
  if (!video) return c.json({ error: 'not_found', video_id: id }, 404)
  const key = kind === 'transcript' ? subsKey(id, lang) : trKey(id, lang)
  const doc = await r2GetJson<SubsDoc>(env.SUBS, key)
  if (!doc) return c.json({ error: 'no_object', key }, 404)
  const bad = (why: string) => c.json({ error: 'bad_object', key, why }, 422)
  const lines = cleanLines(doc.lines)
  if (!lines.length) return bad('no lines')
  if (doc.video_id != null && doc.video_id !== id) return bad(`video_id is ${String(doc.video_id)}`)
  if (doc.lang != null && canonLang(doc.lang) !== canonLang(lang)) return bad(`lang is ${String(doc.lang)}`)
  if (kind === 'translation' && doc.partial) return bad('partial: only a finished translation is registered')
  if (kind === 'translation' && !transcriptKeys(video).length) return c.json({ error: 'no_transcript', video_id: id }, 409)
  const ai = await addAiLang(env.DB, id, `${kind === 'transcript' ? 'subs' : 'tr'}:${lang}`)
  if (ai == null) return c.json({ error: 'not_found', video_id: id }, 404)
  // the watch page shows a transcript at once (a translation is fetched by the page itself: nothing to tell it)
  const state = kind === 'transcript' ? await noteSubsState(env, id, { sub_langs: video.sub_langs, ai_langs: ai }) : null
  return c.json({ ok: true, video_id: id, lang, kind, key, lines: lines.length, ai_langs: ai, state })
}
