// DharmaTube AI endpoints, mounted from index.tsx with app.route('/', aiRouter(render)).
//   POST /api/translate    {video_id, lang}            -> {video_id, lang, from, source:"ai"|"original"|"subtitles", model?, glossary?, cached?, partial?, lines:[{s,d,t}]}
//   POST /api/i18n/titles  {lang, ids[≤30]}            -> {items:[{id,title,summary,title_ai,source:"ai"|"original"}], limited?}   stored rows free; the rest translated once, then shared
//   GET  /api/summary/:id  ?lang=                      -> {video_id, lang, summary, source:"label"|"generated"|"cached"}   generated once, kept in D1 video_i18n (summary.ts)
//   POST /api/ask-video    {video_id, question, lang, ready?}  -> {answer, cites:[{t_ms,ref,label,text,i}], grounded, cached?}
//                          (ready = one of the watch page's ready questions: kept and free once checked, entry.ts)
//   POST /api/agent        {messages:[{role,content}], lang, profile?}
//                          -> {answer, videos:[{video_id,title,channel,handle,school,content,tradition,orig_lang,level,restricted,thumbnail,duration,published_at}],
//                              steps:[{tool,args,n}], cited, usage, cached?, degraded?, safety?:"crisis"|"distress", compare?,
//                              web?:[{url,title,site,date?,letter,pref?,source}]}   (agent.ts, tools.ts; web = sources/, the [w:X] marks)
//   POST /api/ask          {question, lang}            -> {answer, videos:[{video_id,title,channel,thumbnail}], cited, keywords, steps}
//                          (thin wrapper: the agent with one user message; limits AI_LIMIT_ASK_*)
//   GET  /api/related2/:id                             -> {videos: VideoCard[], source: "vector"|"overlap"}
//   POST /admin/embed      ?n=500[&dry=1]  bearer ADMIN_TOKEN -> embedding job report (embed.ts); n=0 -> status
//                          (pending / failed from partial indexes, never a scan of the videos table)
//   POST /admin/search-debug ?q=          bearer ADMIN_TOKEN -> the vector half of /search for one query: every match with
//                          its exact and approximate score, the floors in force, embedding and query timings (no cache, no cap)
//   POST /admin/db-where                  bearer ADMIN_TOKEN -> {DB_READ_REPLICAS, plain, session}: served_by_region /
//                          served_by_primary of one read without and one through a D1 session (read replication check)
//   POST /admin/health    [?alert=1][&rebaseline=1]  bearer ADMIN_TOKEN -> the hourly health check's probes as JSON
//                          (lib/health.ts; 503 when one fails); alert=1 also sends a test message to Bark and Telegram
//   POST /admin/backups   ?prefix=backup/[<date>/]  bearer ADMIN_TOKEN -> the backups pipeline/backup_r2.py put in R2
//                          (lib/backups.ts: dates, or one date's objects with size and MD5; wrangler cannot list)
//   POST /admin/passes    {action: create|list|revoke|extend, ...}  bearer ADMIN_TOKEN -> pass codes (passes/router.tsx)
//   POST /admin/subs/register {video_id, lang, kind: transcript|translation}  bearer ADMIN_TOKEN -> after a batch upload to
//                          R2: checks the doc, adds it to videos.ai_langs, tells cached watch pages (ai/subs.ts)
//   GET  /ask            ?q= (prefill + auto-send)   -> chat page (site layout) driving POST /api/agent
// Errors: 400 bad_request · 404 not_found|no_subtitles · 413 too_large · 403 turnstile_required|turnstile_failed
//         · 429 {error:"limit", scope, limit, remaining:0, resets_at} · 502 ai_unavailable · 503 ai_unconfigured
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from '../env'
import { isLang, makeT, type Lang } from '../i18n'
import { ASK_VIDEO_TTL, askVideoKey, FIXED_AGENT_TTL, fixedForm, videoQuestions } from './entry'
import { hasTranscript } from '../lib/reader-first'
import { nameOf } from '../views/components'
import * as q from '../lib/db'
import { VIDEO_ID_RE } from '../lib/format'
import { AgentError, crisisResult, runAgent, type AgentCompare, type AgentEvent, type AgentStep, type AgentVideo, type LibraryAll } from './agent'
import { encodeEvent, SSE_HEADERS, SSE_PAD } from './stream'
import { embedStatus, runEmbedJob, sameSecret } from './embed'
import { entryBySlug, GLOSSARY_VERSION, renderingOf } from './glossary'
import { checkQuota, verifyTurnstile, type Endpoint, type Ticket, type Usage } from './guard'
import { askPage, type RenderPage } from './page'
import { askVideoPrompt, TRANSLATE_PROMPT_VERSION } from './prompts'
import { AiConfigError, getProvider, isLocalHost, usableCache, type Msg, type Provider } from './provider'
import { LANG_NAME } from './prompts'
import { sourceGate } from './sources/gate'
import { sourceHooks } from './sources/index'
import type { SourceCite } from './sources/types'
import { diversify } from './rank'
import { isStudyRequest } from '../learn/logic'
import { classifyMessage, crisisText, helpLang } from './safety'
import { lineKey, loadLines, r2GetJson, r2PutJson, resumeOf, trKey, type TrDoc } from './store'
import { addAiLang, loadTranscript, registerRoute } from './subs'
import { aiLangs, transcriptKeys } from '../lib/reader-first'
import { canonLang, extractKeywords, guardQuotes, parseCitations, plainText, transcriptForPrompt } from './text'
import { generateSummary, servable, storedSummary } from './summary'
import { sanitizeProfile, type Profile } from './tools'
import { translateLines, translateTitles, type TitleItem, type TranslateResult } from './translate'
import { aiEnv, numVar, type C } from './types'
import { adminHealth, type HealthEnv } from '../lib/health'
import { listBackups } from '../lib/backups'
import { passesAdmin } from '../passes/router'
import { HYBRID_WINDOW, normQuery } from './search'
import { debugView, DEFAULT_EXACT_MS, scoredQuery } from './vec-score'
import { embedQueries, getIndex, VectorizeIndex } from './vector'

const MAX_BODY = 4 * 1024
const MAX_QUESTION = 500
const ASK_VIDEO_CONTEXT_TOKENS = 6000
const MAX_TITLE_IDS = 30

const limitBody = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: 'too_large', max_bytes: MAX_BODY }, 413) })

type Body = Record<string, unknown>
async function readBody(c: C): Promise<Body | null> {
  const b = await c.req.json<unknown>().catch(() => null)
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : null
}
const bad = (c: C, field: string) => c.json({ error: 'bad_request', field }, 400)
const pickLang = (c: C, v: unknown): Lang | null => (v == null || v === '' ? c.get('lang') : isLang(v) ? v : null)

function provider(c: C): Provider | Response {
  try {
    return getProvider(aiEnv(c), new URL(c.req.url).hostname)
  } catch (err) {
    if (err instanceof AiConfigError) {
      console.error('ai config', err.message)
      return c.json({ error: 'ai_unconfigured' }, 503)
    }
    throw err
  }
}
function upstreamFailed(c: C, err: unknown, ticket?: Ticket, tokens = 0) {
  console.error('ai failed', c.req.path, err instanceof Error ? err.message : String(err))
  ticket?.commit(tokens, false) // spend counts toward the token budget; the viewer's request does not
  return c.json({ error: 'ai_unavailable' }, 502)
}
const trimDesc = (s: string | null | undefined, n: number) => (s ?? '').replace(/\n{3,}/g, '\n\n').trim().slice(0, n)

// No in-isolate de-dupe of model jobs. A shared pending promise belongs to the request that started it: if that request
// ends first (its viewer closed the tab, or a cached reply came back), Workers cancels its I/O, the promise never settles,
// and every other request awaiting it hangs. Each request runs its own job; the result lands in R2 (translations) or
// D1 video_i18n (titles) before the reply, so the next viewer reads the stored copy. Same rule as meta() in db.ts.

// ---------------------------------------------------------------- lazy titles

type TitlesJob = { rows: Map<string, { title: string | null; summary: string | null }>; tokens: number }

/** What to translate a title from: the original, unless it is in a language outside the UI set and the label gives a better start. */
function titleSource(v: q.VideoCard): string {
  const spoken = v.orig_lang ?? ''
  const known = ['zh', 'en', 'ja', 'ko', 'vi', 'th', 'es'].includes(spoken)
  return (known ? v.title : (v.title_en ?? v.title_zh ?? v.title)) ?? ''
}

/** A summary to translate. zh-Hant starts from the Chinese one when there is one: it is closer than going through English. */
const summarySource = (v: q.VideoCard, lang: string) => (lang === 'zh-Hant' ? (v.summary_zh ?? v.summary_en) : lang === 'zh' ? v.summary_en : lang === 'en' ? v.summary_zh : (v.summary_en ?? v.summary_zh)) ?? null

/** Labels on the video itself, for the two languages the pipeline writes. */
const labelled = (v: q.VideoCard, lang: string) => ({
  title: lang === 'zh' ? v.title_zh : lang === 'en' ? v.title_en : null,
  summary: lang === 'zh' ? v.summary_zh : lang === 'en' ? v.summary_en : null,
})

/** Same language as the original title: nothing to translate. orig_lang "zh" says nothing about the script, so Chinese is never skipped. */
const titleIsNative = (v: q.VideoCard, lang: string) => !lang.startsWith('zh') && v.orig_lang === lang

// ---------------------------------------------------------------- agent plumbing

const AGENT_MAX_BODY = 32 * 1024 // history + profile
const AGENT_MAX_MESSAGES = 30
const AGENT_CACHE_TTL = 3 * 60 * 60 // single-question answers (suggested prompts) are shared for 3 h
const agentLimit = bodyLimit({ maxSize: AGENT_MAX_BODY, onError: (c) => c.json({ error: 'too_large', max_bytes: AGENT_MAX_BODY }, 413) })

type AgentPayload = {
  lang: Lang
  /** headline + body as one text (older clients, the conversation history) */
  answer: string
  headline?: string
  body?: string
  next?: string[]
  kind?: string
  videos: AgentVideo[]
  steps: AgentStep[]
  cited: boolean
  usage?: Usage & { model_calls: number; tokens_in: number; tokens_out: number; tokens_embed: number }
  cached?: boolean
  degraded?: boolean
  safety?: 'crisis' | 'distress'
  compare?: AgentCompare
  /** pages from the web the answer's [w:X] marks point to (sources/), shown apart from the videos */
  web?: SourceCite[]
  /** "More in the library" and "See all N" under the answer (agent.ts) */
  more?: AgentVideo[]
  all?: LibraryAll
  /** a study request ("系统学《心经》"): the course page that makes it a course (src/learn/router.tsx) */
  learn?: string
}

/** The ask answer's "make it a course" link, for a study request (learn/logic.ts isStudyRequest), never beside help. */
const withLearn = (p: AgentPayload, question: string): AgentPayload =>
  !p.safety && isStudyRequest(question) ? { ...p, learn: `/learn?q=${encodeURIComponent(question.slice(0, 300))}` } : p

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Shared by /api/agent and /api/ask: cache (single question) -> provider -> quota -> Turnstile -> loop. */
/**
 * The agent's answer. `stream`: once the checks pass (help in a crisis, the cache, the quota, Turnstile; each of those
 * answers as plain JSON), the answer goes out as an event stream (stream.ts: one JSON line per event, a padding line
 * first): plan · step (start / done, the model's calls too) · videos (the first lookup's candidates) · delta (headline /
 * body as the model writes them) · reset (a reply that turned into a lookup) · done (the payload below) · error.
 */
async function agentReply(c: C, input: { messages: Msg[]; lang: Lang; profile: Profile | null }, ep: Endpoint, turnstile: unknown, stream = false): Promise<AgentPayload | Response> {
  const env = aiEnv(c)
  // before the provider, the quota and Turnstile: help must not depend on any of them, and is never cached
  const question = input.messages[input.messages.length - 1].content
  if (classifyMessage(question).crisis) {
    c.header('Cache-Control', 'no-store')
    const r = crisisResult(question, input.lang)
    return { lang: input.lang, answer: r.answer, videos: [], steps: [], cited: false, safety: 'crisis' }
  }
  const p = provider(c)
  if (p instanceof Response) return p
  const single = input.messages.length === 1
  // v5 (11-29): answers may carry web facts ([w:X] marks, payload.web)
  const cacheKey = single ? `agent:v6:${input.lang}:${await sha256hex(input.messages[0].content.normalize('NFKC').trim().toLowerCase())}` : null
  if (cacheKey) {
    const hit = await env.RL.get<{ model?: string; payload?: AgentPayload }>(cacheKey, 'json').catch(() => null)
    if (hit?.payload && usableCache(hit.model, p)) {
      c.header('Cache-Control', 'no-store')
      return withLearn({ ...hit.payload, cached: true }, question)
    }
  }
  const ticket = await checkQuota(c, ep)
  if (ticket instanceof Response) return ticket
  const ts = await verifyTurnstile(c, turnstile, ep === 'ask' ? 'ask' : 'agent')
  if (ts) {
    ticket.release() // no model call: the visitor keeps their place
    return ts
  }
  const host = new URL(c.req.url).hostname
  const now = Date.now()
  // outside sources (the web): crisis was answered above, before any of this. Only a factual question opens them
  // (sources/gate.ts: not distress, low mood, restricted practice, medication, politics or doctrine); the agent checks
  // again. The web follows the chat provider: the mock means the web mock too.
  const gate = sourceGate(question, classifyMessage(question))
  const sources = !gate.ok ? new Map() : await sourceHooks(env, {
    lang: input.lang,
    langName: LANG_NAME[input.lang] ?? 'English',
    userTexts: input.messages.filter((m) => m.role === 'user').map((m) => m.content),
    mock: p.name === 'mock',
    local: isLocalHost(host),
    now,
  }).catch((err) => {
    console.error('sources', String(err).slice(0, 200))
    return new Map()
  })
  const ctx = { db: env.DB, index: getIndex(env, host), lang: input.lang, profile: input.profile, seen: new Map(), moments: new Set<string>(), usage: { embedTokens: 0 }, now, subs: env.SUBS, sources }
  /** The run after the checks: the agent, the counters, the cache; the payload as the JSON answer returns it. */
  const finish = async (on?: (ev: AgentEvent) => void): Promise<AgentPayload> => {
    const res = await runAgent(p, ctx, { messages: input.messages, lang: input.lang, on })
    return settle(res)
  }
  if (stream) {
    const t0 = Date.now()
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const writer = writable.getWriter()
    const enc = new TextEncoder()
    let open = true
    const write = (o: Record<string, unknown>) => {
      if (!open) return
      writer.write(enc.encode(encodeEvent(o, t0))).catch(() => {
        open = false // the reader went away: the answer still completes and is counted
      })
    }
    writer.write(enc.encode(SSE_PAD)).catch(() => (open = false))
    const work = finish((ev) => write(ev))
      .then((payload) => write({ t: 'done', ...payload }))
      .catch((err) => {
        console.error('ai failed', c.req.path, err instanceof Error ? err.message : String(err))
        ticket.commit(err instanceof AgentError ? err.tokens : 0, false)
        write({ t: 'error', error: 'ai_unavailable' })
      })
      .finally(() => writer.close().catch(() => undefined))
    try {
      c.executionCtx.waitUntil(work)
    } catch {
      /* no execution context (tests): the stream still runs */
    }
    return new Response(readable, { headers: SSE_HEADERS })
  }
  let res
  try {
    res = await runAgent(p, ctx, { messages: input.messages, lang: input.lang })
  } catch (err) {
    return upstreamFailed(c, err, ticket, err instanceof AgentError ? err.tokens : 0)
  }
  return settle(res)

  function settle(res: Awaited<ReturnType<typeof runAgent>>): AgentPayload {
    // (a function declaration: the narrowing above does not reach in)
    const tk = ticket as Ticket
    const prov = p as Provider
  // the web's tokens count against the same daily budget as the curator's own
  const tokens = res.inTokens + res.outTokens + res.embedTokens + (res.sourceTokens ?? 0)
  tk.commit(tokens)
  console.log(JSON.stringify({ evt: 'agent', ep, index: ctx.index.kind, calls: res.calls, steps: res.steps.map((s) => s.tool), tin: res.inTokens, tout: res.outTokens, temb: res.embedTokens, tsrc: res.sourceTokens ?? 0, web: res.web?.length ?? 0, gate: gate.why, videos: res.videos.length, degraded: !!res.degraded }))
  const payload: AgentPayload = {
    lang: input.lang,
    answer: res.answer,
    headline: res.headline ?? '',
    body: res.body ?? res.answer,
    next: res.next ?? [],
    kind: res.kind ?? 'answer',
    videos: res.videos,
    steps: res.steps,
    cited: res.cited,
    ...(res.degraded ? { degraded: true } : {}),
    ...(res.safety ? { safety: res.safety } : {}),
    ...(res.compare ? { compare: res.compare } : {}),
    ...(res.web?.length ? { web: res.web } : {}),
    ...(res.more?.length ? { more: res.more } : {}),
    ...(res.all ? { all: res.all } : {}),
  }
  if (cacheKey && !res.usedProfile && !res.degraded && !res.safety && res.videos.length) {
    // a question of one of the ready forms the pages offer (entry.ts: the Ask button's questions, the companion's
    // questions about a talk's subject) is asked again and again: kept 24 hours instead of 3
    const ttl = fixedForm(question, input.lang) ? FIXED_AGENT_TTL : AGENT_CACHE_TTL
    const write = env.RL.put(cacheKey, JSON.stringify({ model: prov.model, at: new Date().toISOString(), payload }), { expirationTtl: ttl }).catch((err) => console.error('agent cache', String(err)))
    try {
      c.executionCtx.waitUntil(write)
    } catch {
      /* no execution context */
    }
  }
  return withLearn({ ...payload, usage: { ...tk.usage, model_calls: res.calls, tokens_in: res.inTokens, tokens_out: res.outTokens, tokens_embed: res.embedTokens } }, question)
  }
}

/** messages:[{role:"user"|"assistant", content}] -> Msg[] or the name of the bad field. */
function readMessages(v: unknown): Msg[] | string {
  if (!Array.isArray(v) || !v.length || v.length > AGENT_MAX_MESSAGES) return 'messages'
  const out: Msg[] = []
  for (const m of v) {
    if (!m || typeof m !== 'object') return 'messages'
    const role = (m as Record<string, unknown>).role
    const content = (m as Record<string, unknown>).content
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return 'messages'
    out.push({ role, content })
  }
  const last = out[out.length - 1]
  if (last.role !== 'user' || !last.content.trim() || last.content.length > MAX_QUESTION) return 'messages'
  return out
}

/** Admin routes: 404 until the ADMIN_TOKEN secret exists, 401 without the right bearer token, else null. */
async function adminDenied(c: C): Promise<Response | null> {
  const token = aiEnv(c).ADMIN_TOKEN
  if (!token) return c.json({ error: 'not_found' }, 404) // route disabled until the secret exists
  const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
  if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
  return null
}

export function aiRouter(render: RenderPage) {
  const ai = new Hono<AppEnv>()

  // AI POSTs take JSON only (security audit P2-3): a cross-site form can send text/plain, form or multipart bodies
  // without a preflight, and c.req.json() reads them all the same; application/json from another site needs CORS,
  // which this site does not grant. 415 before any work.
  ai.use('/api/*', async (c, next) => {
    if (c.req.method === 'POST' && !/^application\/json\s*(?:;|$)/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'unsupported_media_type', expected: 'application/json' }, 415)
    }
    return next()
  })

  // ---------------------------------------------------------------- translate
  ai.post('/api/translate', limitBody, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const id = String(body.video_id ?? '')
    const lang = body.lang
    if (!VIDEO_ID_RE.test(id)) return bad(c, 'video_id')
    if (!isLang(lang)) return bad(c, 'lang')
    const env = aiEnv(c)
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    const subLangs = (video.sub_langs ?? '').split(',').filter(Boolean)
    if (!transcriptKeys(video).length) return c.json({ error: 'no_subtitles' }, 404)
    const p = provider(c)
    if (p instanceof Response) return p

    // the transcript (the site's own first, then the export's tracks; its language is the doc's own) and what is stored
    const [cached, src] = await Promise.all([
      r2GetJson<Partial<Omit<TrDoc, 'source'>> & { source?: string }>(env.SUBS, trKey(id, lang)),
      loadTranscript(env.SUBS, id, video),
    ])
    const usable = !!cached && Array.isArray(cached.lines) && cached.lines.length > 0 && usableCache(cached.model, p)
    const orig = src?.lang ?? cached?.from ?? ''
    // where the stored translation stands against the transcript now: complete, or continued from its first line not
    // translated yet (a partial doc, or a transcript that has grown since: store.ts resumeOf)
    const resume = usable && src ? resumeOf(cached, src.lines, orig) : null
    const cachedReply = () =>
      c.json({
        video_id: id,
        lang,
        from: cached?.from ?? orig,
        source: cached?.source === 'fixture' ? 'fixture' : 'ai', // anything in tr/ was written by a model; fixtures are sample data
        cached: true,
        ...(cached?.model ? { model: cached.model } : {}),
        ...(cached?.glossary ? { glossary: cached.glossary } : {}),
        partial: src ? !resume?.complete : !!cached?.partial,
        lines: cached?.lines,
      })
    if (!src) return usable ? cachedReply() : c.json({ error: 'no_subtitles' }, 404)
    // the transcript itself, or a subtitle track already in exactly that language: free, and not an AI translation.
    // canonLang keeps them apart: a zh-Hant track does not serve a zh viewer, or the other way round.
    if (canonLang(orig) === lang) return c.json({ video_id: id, lang, from: orig, source: 'original', lines: src.lines })
    const same = subLangs.find((l) => l !== src.key && canonLang(l) === lang)
    if (same) {
      const lines = await loadLines(env.SUBS, id, same)
      if (lines) return c.json({ video_id: id, lang, from: same, source: 'subtitles', lines })
    }
    if (resume?.complete) return cachedReply()
    const lines = src.lines

    const ticket = await checkQuota(c, 'translate')
    if (ticket instanceof Response) return usable ? cachedReply() : ticket // out of allowance: what is stored is still served
    const ts = await verifyTurnstile(c, body.turnstile, 'translate')
    if (ts) {
      ticket.release() // no model call: the visitor keeps their place
      return ts
    }

    const tally = { inTokens: 0, outTokens: 0 }
    const created = new Date().toISOString()
    const last: { doc: TrDoc | null } = { doc: null }
    const keys = lines.map((l) => lineKey(l.t))
    // each page is stored as soon as it is done: a 2-hour talk is several pages, and the next request continues from `done`.
    // Each line keeps the fingerprint of the source line it was made from (h): a later request reuses it only while that
    // line is unchanged.
    const store = async (r: TranslateResult) => {
      const doc: TrDoc = {
        video_id: id,
        lang,
        from: orig,
        source: 'ai',
        provider: p.name,
        model: p.model,
        glossary: GLOSSARY_VERSION,
        prompt: TRANSLATE_PROMPT_VERSION,
        created_at: created,
        ...(r.partial ? { partial: true, done: r.done } : {}),
        ...(r.failed.length ? { failed: r.failed } : {}),
        lines: r.lines.map((l, i) => ({ ...l, h: keys[i] })),
      }
      await r2PutJson(env.SUBS, trKey(id, lang), doc, { model: p.model, from: orig, glossary: GLOSSARY_VERSION })
      last.doc = doc
    }
    let res: TranslateResult
    try {
      // names of the teachers tagged on this video, in exactly the target language, so a misheard name can be recognised
      const teachers = await q
        .videoEntities(env.DB, id)
        .then((ents) => ents.filter((e) => e.type === 'teacher').slice(0, 4).map((e) => (entryBySlug(e.slug) ? renderingOf(entryBySlug(e.slug)!, lang) : e.name)).filter(Boolean))
        .catch(() => [] as string[])
      res = await translateLines(p, { lines, lang, title: video.title ?? '', channel: video.channel_name ?? '', from: orig, tradition: video.tradition, teachers, resume, onPage: store }, tally)
      if (!last.doc || last.doc.partial) await store(res) // nothing left to translate (a resumed doc already complete)
      console.log(JSON.stringify({ evt: 'translate', id, lang, lines: res.lines.length, from_line: resume?.done ?? 0, terms: res.terms, fallbacks: res.fallbacks, failed: res.failed, tin: res.inTokens, tout: res.outTokens }))
    } catch (err) {
      const doc = last.doc
      if (doc || usable) {
        // what is stored so far is served (partial); the next request continues from where this one stopped
        console.error('translate stopped part-way', id, lang, doc?.done ?? resume?.done, err instanceof Error ? err.message : String(err))
        ticket.commit(tally.inTokens + tally.outTokens)
        if (!doc) return cachedReply()
        return c.json({ video_id: id, lang, from: orig, source: 'ai', model: p.model, glossary: GLOSSARY_VERSION, partial: !!doc.partial, lines: doc.lines, usage: ticket.usage })
      }
      return upstreamFailed(c, err, ticket, tally.inTokens + tally.outTokens)
    }
    ticket.commit(res.inTokens + res.outTokens)
    // a finished translation counts for the reader's lists (lib/reader-first.ts): ai_langs gets "tr:<lang>", once
    if (!res.partial && !aiLangs(video.ai_langs).tr.includes(lang)) await addAiLang(env.DB, id, `tr:${lang}`).catch((err) => console.error('ai_langs', id, lang, String(err).slice(0, 160)))
    return c.json({ video_id: id, lang, from: orig, source: 'ai', model: p.model, glossary: GLOSSARY_VERSION, partial: res.partial, lines: res.lines, usage: ticket.usage })
  })

  // ---------------------------------------------------------------- lazy titles and summaries
  // Background work for every card on every page, so no Turnstile (a widget per scroll is no way to read a page). Same-site only,
  // per-IP and global caps, its own share of the daily budget. Hitting a cap is not an error here: stored rows still come back.
  ai.post('/api/i18n/titles', limitBody, async (c) => {
    if (c.req.header('sec-fetch-site') === 'cross-site') return c.json({ error: 'forbidden' }, 403)
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const lang = body.lang
    if (!isLang(lang)) return bad(c, 'lang')
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > MAX_TITLE_IDS) return bad(c, 'ids')
    const ids = [...new Set(body.ids as unknown[])].filter((x): x is string => typeof x === 'string' && VIDEO_ID_RE.test(x))
    if (!ids.length) return bad(c, 'ids')
    const env = aiEnv(c)
    c.header('Cache-Control', 'no-store')

    const [videos, stored] = await Promise.all([q.videosByIds(env.DB, ids), q.videoI18n(env.DB, ids, lang)])
    const p0 = provider(c)
    const realProvider = p0 instanceof Response ? null : p0

    // title_ai: this title is a translation, not the one the channel wrote. source says whether anything in the item is.
    type Item = { id: string; title: string | null; summary: string | null; title_ai: boolean; source: 'ai' | 'original' }
    const items = new Map<string, Item>()
    const todo: q.VideoCard[] = []
    const wantTitle = new Set<string>()
    for (const v of videos) {
      const label = labelled(v, lang)
      const row = stored.get(v.video_id)
      const rowOk = row && (!realProvider || usableCache(row.model, realProvider))
      const title = label.title ?? (rowOk ? row.title : null)
      const summary = label.summary ?? (rowOk ? row.summary : null)
      const native = titleIsNative(v, lang)
      // the same title back (a talk in this language, or a translation that left it as it was) is not marked as AI
      const translated = !!title && !native && !q.sameTitle(title, v.title)
      items.set(v.video_id, {
        id: v.video_id,
        title: translated ? title : v.title,
        summary,
        title_ai: translated,
        source: title || summary ? 'ai' : 'original',
      })
      // what is missing and worth a model call: a title in another language, or a summary we could write from another language
      const needsTitle = !title && !native && !!titleSource(v)
      const needsSummary = !summary && !!summarySource(v, lang)
      if (needsTitle) wantTitle.add(v.video_id)
      if (needsTitle || needsSummary) todo.push(v)
    }
    const reply = (extra: Record<string, unknown> = {}) => c.json({ items: ids.map((id) => items.get(id)).filter(Boolean), ...extra })
    if (!todo.length) return reply()
    if (!realProvider) return reply({ limited: 'unconfigured' })
    const ticket = await checkQuota(c, 'titles')
    if (ticket instanceof Response) {
      const info = (await ticket.json().catch(() => ({}))) as { scope?: string; resets_at?: string }
      return reply({ limited: info.scope ?? 'limit', resets_at: info.resets_at })
    }

    let done: TitlesJob
    try {
      const input: TitleItem[] = todo.map((v) => ({ title: titleSource(v), summary: summarySource(v, lang) }))
      const r = await translateTitles(realProvider, input, lang)
      const rows: TitlesJob['rows'] = new Map()
      todo.forEach((v, i) => {
        const got = r.out[i]
        if (got?.title || got?.summary) rows.set(v.video_id, { title: got.title, summary: got.summary })
      })
      // a row keeps what it already had when this batch only filled the other half
      await q
        .putVideoI18n(
          env.DB,
          [...rows].map(([video_id, t]) => {
            const old = stored.get(video_id)
            const keep = old && usableCache(old.model, realProvider) ? old : null
            return { video_id, lang, title: keep?.title ?? (wantTitle.has(video_id) ? t.title : null), summary: keep?.summary ?? t.summary, model: realProvider.model }
          }),
        )
        .catch((err) => console.error('i18n store', err instanceof Error ? err.message : String(err)))
      done = { rows, tokens: r.inTokens + r.outTokens }
    } catch (err) {
      // the originals are already on the page: nothing for the viewer to see, only the spend to record
      console.error('titles failed', err instanceof Error ? err.message : String(err))
      ticket.commit(0, false)
      return reply({ limited: 'unavailable' })
    }
    for (const v of todo) {
      const t = done.rows.get(v.video_id)
      const it = items.get(v.video_id)
      if (!t || !it) continue
      const title = wantTitle.has(v.video_id) ? t.title : null
      if (title && !q.sameTitle(title, v.title)) {
        it.title = title
        it.title_ai = true
      }
      it.summary = it.summary ?? t.summary
      if (title || t.summary) it.source = 'ai'
    }
    ticket.commit(done.tokens)
    return reply({ usage: ticket.usage })
  })

  // ---------------------------------------------------------------- summary
  ai.get('/api/summary/:id', async (c) => {
    const id = c.req.param('id')
    const lang = pickLang(c, c.req.query('lang'))
    if (!VIDEO_ID_RE.test(id)) return bad(c, 'id')
    if (!lang) return bad(c, 'lang')
    const env = aiEnv(c)
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    // free answers first: the label, or a summary stored in video_i18n (generated once, kept for everyone)
    // (served even while no provider is configured: it costs nothing)
    const free = await storedSummary(env.DB, video, lang)
    const p = provider(c)
    if (free && servable(free, p instanceof Response ? null : p)) {
      c.header('Cache-Control', 'public, max-age=3600')
      return c.json({ video_id: id, lang, summary: free.summary, source: free.source })
    }
    if (p instanceof Response) return p
    // own token budget (AI_SUMMARY_DAILY_TOKEN_BUDGET) and own call caps: never the curator's budget or questions
    const ticket = await checkQuota(c, 'summary')
    if (ticket instanceof Response) return ticket
    const ts = await verifyTurnstile(c, undefined, 'summary')
    if (ts) {
      ticket.release() // no model call: the visitor keeps their place
      return ts
    }
    const lines = (await loadTranscript(env.SUBS, id, video))?.lines ?? null
    let head = ''
    for (const l of lines ?? []) {
      if (head.length > 1500) break
      head += (head ? ' ' : '') + l.t
    }
    let out
    try {
      out = await generateSummary(env.DB, p, video, lang, head)
    } catch (err) {
      return upstreamFailed(c, err, ticket)
    }
    ticket.commit(out.tokens)
    if (!out.summary) return upstreamFailed(c, new Error('empty summary'))
    return c.json({ video_id: id, lang, summary: out.summary, source: out.source, usage: ticket.usage })
  })

  // ---------------------------------------------------------------- ask about this video
  // body.ready = true: one of the watch page's ready questions (entry.ts, the companion): its answer is kept per video,
  // language and question for 30 days and served free (no daily count, no Turnstile, no D1 read) once the server has
  // checked that the question is one of this talk's own (from its entities, before anything is kept: a forged or
  // out-of-date question is answered as the visitor's own and not kept). A question of one's own is never kept, as before.
  // A crisis is answered first, before the cache, the quota and the model, whatever the question claims to be.
  ai.post('/api/ask-video', limitBody, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const id = String(body.video_id ?? '')
    const question = String(body.question ?? body.q ?? '').trim()
    const lang = pickLang(c, body.lang)
    if (!VIDEO_ID_RE.test(id)) return bad(c, 'video_id')
    if (!question || question.length > MAX_QUESTION) return bad(c, 'question')
    if (!lang) return bad(c, 'lang')
    if (classifyMessage(question).crisis) {
      c.header('Cache-Control', 'no-store')
      return c.json({ video_id: id, lang, answer: crisisText(helpLang(question, lang)), cites: [], grounded: 'safety', safety: 'crisis' })
    }
    const env = aiEnv(c)
    const p = provider(c)
    if (p instanceof Response) return p
    const key = body.ready === true ? await askVideoKey(id, lang, question) : null
    if (key) {
      const hit = await env.RL.get<{ model?: string; payload?: Record<string, unknown> }>(key, 'json').catch(() => null)
      if (hit?.payload && usableCache(hit.model, p)) {
        c.header('Cache-Control', 'no-store')
        return c.json({ ...hit.payload, cached: true })
      }
    }
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    // a ready question is kept only when it is one of this talk's own (its entities: one indexed read, on a miss only)
    let keep = false
    if (key) {
      const entities = await q.videoEntities(env.DB, id).catch(() => [] as q.Entity[])
      const facts = { video_id: id, content_type: video.content_type, transcript: hasTranscript(video), entities: entities.map((e) => ({ type: e.type, name: nameOf(e, lang).text })) }
      keep = videoQuestions(facts, makeT(lang)).some((x) => x.route === 'video' && x.q === question)
    }
    const ticket = await checkQuota(c, 'ask_video')
    if (ticket instanceof Response) return ticket
    const ts = await verifyTurnstile(c, body.turnstile, 'ask_video')
    if (ts) {
      ticket.release() // no model call: the visitor keeps their place
      return ts
    }

    const [lines, stored] = await Promise.all([
      loadTranscript(env.SUBS, id, video).then((t) => t?.lines ?? null),
      q.videoI18n(env.DB, [id], lang).catch(() => null), // a summary generated (or translated) for this language
    ])
    const zhFirst = lang === 'zh' || lang === 'zh-Hant'
    const summary = (zhFirst ? video.summary_zh : null) ?? video.summary_en ?? video.summary_zh ?? stored?.get(id)?.summary ?? null
    const tr = lines ? transcriptForPrompt(lines, ASK_VIDEO_CONTEXT_TOKENS) : null
    let r
    try {
      r = await p.complete(
        askVideoPrompt({
          lang,
          title: video.title ?? '',
          channel: video.channel_name ?? '',
          description: trimDesc(video.description, 2000),
          summary,
          transcript: tr?.text,
          sampled: tr?.sampled,
          restricted: !!video.restricted,
          question,
        }),
      )
    } catch (err) {
      return upstreamFailed(c, err, ticket)
    }
    const evidence = [question, video.title, video.description, summary, tr?.text].filter(Boolean).join('\n')
    const answer = guardQuotes(plainText(r.text), evidence).answer
    const cites = lines ? parseCitations(answer, lines) : []
    ticket.commit(r.inTokens + r.outTokens)
    const payload = { video_id: id, lang, answer, cites, grounded: lines ? 'transcript' : 'metadata', sampled: !!tr?.sampled }
    // kept for everyone who taps the same ready question on this talk (an answer from the transcript only)
    if (key && keep && lines) {
      const write = env.RL.put(key, JSON.stringify({ model: p.model, at: new Date().toISOString(), payload }), { expirationTtl: ASK_VIDEO_TTL }).catch((err) => console.error('ask-video cache', String(err)))
      try {
        c.executionCtx.waitUntil(write)
      } catch {
        /* no execution context (tests) */
      }
    }
    return c.json({ ...payload, usage: ticket.usage })
  })

  // ---------------------------------------------------------------- the agent
  ai.post('/api/agent', agentLimit, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const messages = readMessages(body.messages)
    if (typeof messages === 'string') return bad(c, messages)
    const lang = pickLang(c, body.lang)
    if (!lang) return bad(c, 'lang')
    const out = await agentReply(c, { messages, lang, profile: sanitizeProfile(body.profile) }, 'agent', body.turnstile, body.stream === true)
    return out instanceof Response ? out : c.json(out)
  })

  // ---------------------------------------------------------------- ask DharmaTube (legacy contract, now the agent)
  ai.post('/api/ask', limitBody, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const question = String(body.question ?? body.q ?? '').trim()
    const lang = pickLang(c, body.lang)
    if (!question || question.length > MAX_QUESTION) return bad(c, 'question')
    if (!lang) return bad(c, 'lang')
    const out = await agentReply(c, { messages: [{ role: 'user', content: question }], lang, profile: null }, 'ask', body.turnstile)
    if (out instanceof Response) return out
    return c.json({
      lang,
      answer: out.answer,
      videos: out.videos.map((v) => ({ video_id: v.video_id, title: v.title, channel: v.channel, thumbnail: v.thumbnail })),
      cited: out.cited,
      keywords: extractKeywords(question),
      steps: out.steps,
      ...(out.videos.length || out.safety ? {} : { empty: true }),
      ...(out.safety ? { safety: out.safety } : {}),
      ...(out.web?.length ? { web: out.web } : {}),
      ...(out.cached ? { cached: true } : {}),
      ...(out.usage ? { usage: out.usage } : {}),
    })
  })

  // ---------------------------------------------------------------- related videos by vector similarity
  // Same card shape as GET /api/related/:id. Vectorize: getByIds(id) -> query (max 3 per channel). Falls
  // back to the channel + shared-entity overlap when there is no index or the video is not embedded yet.
  ai.get('/api/related2/:id', async (c) => {
    const id = c.req.param('id')
    if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_id' }, 400)
    const env = aiEnv(c)
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    const index = getIndex(env, new URL(c.req.url).hostname)
    let source: 'vector' | 'overlap' = 'overlap'
    let videos: q.VideoCard[] = []
    if (index.kind === 'vectorize') {
      const ids = await index.similar([id], {}, 36).catch((err) => {
        console.error('related2 vectorize', String(err).slice(0, 200))
        return [] as string[]
      })
      if (ids.length >= 4) {
        videos = diversify((await q.videosByIds(env.DB, ids.slice(0, 60))).filter((v) => !v.restricted), (v) => v.channel_id, 3, 12)
        source = 'vector'
      }
    }
    if (source === 'overlap') videos = await q.related(env.DB, id, video.channel_id)
    c.header('Cache-Control', 'public, max-age=3600')
    return c.json({ videos: videos.map(q.publicCard), source })
  })

  // ---------------------------------------------------------------- embedding job (admin)
  ai.post('/admin/embed', async (c) => {
    const env = aiEnv(c)
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    const n = Math.max(0, Math.min(2000, Number.parseInt(c.req.query('n') ?? '500', 10) || 0))
    if (n === 0) return c.json(await embedStatus(env))
    const rep = await runEmbedJob(env, { n, dry: c.req.query('dry') === '1', source: 'admin' })
    return c.json(rep, rep.ok ? 200 : rep.skipped === 'unconfigured' ? 503 : 500)
  })

  // ---------------------------------------------------------------- search tuning (admin)
  // POST /admin/search-debug?q=…  -> the vector half of /search for one query (no cache, no cap): the order the read
  // used, every match with its exact cosine and Vectorize's approximate score, how many clear each floor, the timings.
  // For setting SEARCH_VECTOR_MIN_SCORE (exact) and SEARCH_VECTOR_APPROX_MIN_SCORE (the fallback): run relevant and
  // unrelated queries in several languages and set each floor between them.
  ai.post('/admin/search-debug', async (c) => {
    const env = aiEnv(c)
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    const index = getIndex(env, new URL(c.req.url).hostname)
    const text = normQuery(c.req.query('q') ?? '')
    if (!(index instanceof VectorizeIndex) || !env.AI || !text) return c.json({ error: 'unavailable' }, 503)
    const t0 = Date.now()
    const { vectors, tokens } = await embedQueries(env.AI, [text])
    const t1 = Date.now()
    // the exact stage gets a long budget here, so both orders are complete; budget_ms says what production allows
    const r = await scoredQuery((env as { VEC: Vectorize }).VEC, vectors[0], { n: HYBRID_WINDOW, profile: index.profile, exactMs: 15_000, keep: true })
    const view = debugView(r, { n: HYBRID_WINDOW, floor: index.profile.floor, approxFloor: index.profile.approxFloor, budgetMs: numVar(env.AI_VECTOR_EXACT_MS, DEFAULT_EXACT_MS) })
    const cards = new Map((await q.videosByIds(env.DB, view.matches.map((m) => m.id))).map((v) => [v.video_id, v]))
    const named = <T extends { id: string }>(rows: T[]) => rows.map((m) => ({ ...m, title: cards.get(m.id)?.title ?? null, channel: cards.get(m.id)?.channel_name ?? null }))
    return c.json({
      q: text,
      floor: index.profile.floor,
      approx_floor: index.profile.approxFloor,
      tokens,
      ...view,
      ms: { embed: t1 - t0, ...view.ms },
      matches: named(view.matches),
    })
  })

  ai.post('/admin/purge', async (c) => (await import('./purge')).purgeRoute(c, adminDenied)) // vectors + R2 subs/tr of removed videos (purge.ts)
  // ---------------------------------------------------------------- daily ingest (admin): ingest/ingest.ts
  // POST /admin/ingest                     the switch, caps, last runs, today's counters and the queue (reads only)
  // POST /admin/ingest?dry=1               discovery + videos.list, nothing written, no model: `would` lists every upload
  //      &channels=UC…,UC…  &max_channels=N  &max_units=N (default 50, at most 200; these units count on the key's day)
  // POST /admin/ingest?run=1               one real pass now (only with INGEST_ENABLED "1"; the cron's lock and caps)
  ai.post('/admin/ingest', async (c) => {
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    const I = await import('../ingest/ingest')
    const env = aiEnv(c) as unknown as import('../ingest/ingest').IngestEnv
    const qs = (k: string) => c.req.query(k) ?? ''
    if (qs('dry') === '1') {
      const channels = qs('channels').split(',').map((x) => x.trim()).filter((x) => /^UC[\w-]{22}$/.test(x))
      const maxUnits = Math.max(1, Math.min(200, Number.parseInt(qs('max_units') || '50', 10) || 50))
      const maxChannels = Number.parseInt(qs('max_channels'), 10)
      const rep = await I.runIngest(env, { source: 'dry', dry: true, maxUnits, ...(channels.length ? { channels } : {}), ...(maxChannels > 0 ? { maxChannels } : {}) })
      return c.json(rep, rep.ok ? 200 : 500)
    }
    if (qs('run') === '1') {
      const rep = await I.runIngest(env, { source: 'admin' })
      return c.json(rep, rep.ok ? 200 : rep.skipped ? 409 : 500)
    }
    return c.json(await I.ingestStatus(env))
  })
  ai.post('/admin/subs/register', (c) => registerRoute(c, adminDenied)) // a batch upload of subs/ or tr/ docs becomes known (subs.ts)
  // passes and invitations (passes/router.tsx passesAdmin): create, list, revoke, extend codes; site/scripts/passes.mjs
  ai.post('/admin/passes', (c) => passesAdmin(c, adminDenied))

  // ---------------------------------------------------------------- D1 read replication (admin)
  // POST /admin/db-where -> which instance answers a read made through a session, and one made without
  // ({served_by_region, served_by_primary} from the result's meta). With read replication enabled on the database and
  // DB_READ_REPLICAS "1", `session.served_by_primary` is false most of the time. Admin routes themselves keep the
  // primary (ai/worker.ts forRequest), so this reads env.DB both ways.
  ai.post('/admin/db-where', async (c) => {
    const env = aiEnv(c)
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    const where = (r: { meta?: Record<string, unknown> } | null) => ({
      served_by_region: r?.meta?.served_by_region ?? null,
      served_by_primary: r?.meta?.served_by_primary ?? null,
      ms: r?.meta?.duration ?? null,
    })
    const db = env.DB as D1Database & { withSession?: (constraint?: string) => { prepare: D1Database['prepare'] } }
    const plain = await env.DB.prepare('SELECT 1 AS x').all().catch(() => null)
    const session = typeof db.withSession === 'function' ? await db.withSession('first-unconstrained').prepare('SELECT 1 AS x').all().catch(() => null) : null
    return c.json({ DB_READ_REPLICAS: env.DB_READ_REPLICAS ?? null, plain: where(plain), session: where(session) })
  })

  // ---------------------------------------------------------------- health (admin): lib/health.ts
  ai.post('/admin/health', async (c) => {
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    const q = (k: string) => c.req.query(k) === '1'
    const rep = await adminHealth(aiEnv(c) as HealthEnv, { ctx: c.executionCtx as unknown as ExecutionContext, origin: new URL(c.req.url).origin, alert: q('alert'), rebaseline: q('rebaseline') })
    return c.json(rep, rep.ok ? 200 : 503)
  })
  ai.post('/admin/backups', async (c) => {
    const denied = await adminDenied(c)
    if (denied) return denied
    c.header('Cache-Control', 'no-store')
    return c.json(await listBackups(aiEnv(c).SUBS, c.req.query('prefix') ?? 'backup/'))
  })

  // ---------------------------------------------------------------- /ask page
  ai.get('/ask', (c) => askPage(c, render))

  return ai
}
