// Agent access, mounted from src/index.tsx with app.route('/', accessRouter(render)). Unless AGENT_ACCESS is "1"
// (./switch.ts) every route below steps aside (next()), so /mcp, /api/v1/* and /agents answer exactly as before the
// access existed (the site's 404 page; the API's JSON 404) and /llms.txt is the static file (the Worker entry, ai/worker.ts,
// hands it to the assets before the app runs); the admin route works either way.
//   POST /mcp                      MCP, Streamable HTTP, stateless (protocol.ts); GET / DELETE -> 405; OPTIONS = CORS;
//                                  a browser that opens it (Accept: text/html) is sent to /agents
//   GET  /api/v1/search?q=&tradition=&school=&type=&spoken=&channel=&beginner=&since=&limit=   search_videos
//   GET  /api/v1/videos/:id                                                              get_video
//   GET  /api/v1/names/:name?type=&limit=                                                get_name
//   GET  /api/v1/names?type=&tradition=&q=&limit=                                        list_names
//   GET  /api/v1/channels/:channel?limit=                                                get_channel
//   GET  /api/v1/series/:id?limit=                                                       get_series
//   GET  /api/v1/terms/:term                                                             define_term
//   GET  /api/v1/path?topic=                                                             learning_path
//   GET  /api/v1/guide                                                                   library_guide
//   GET  /api/v1/openapi.json · GET /api/v1                                               the description (not counted)
//   GET  /agents                                                                         how to connect (8 languages)
//   GET  /llms.txt                                                                       public/llms.txt with the access added (./llms.ts)
//   POST /admin/agent-usage?days=7  bearer ADMIN_TOKEN -> calls per tool per ET day, new study plans, what was asked and not found
// Both surfaces share one switch, the same rate limits (limits.ts: per IP per minute and per day, site-wide per day) and
// the same KV-kept reads (data.ts). While the switch is on, index.tsx leaves /mcp and /api/v1 out of the per-visitor
// limits and the site guard it applies to other requests: a call is counted here instead, and its D1 work goes through
// the site guard (lib/guard.ts) with the weight of what the tool reads (TOOL_CLASS). Request bodies are capped at
// MAX_BODY bytes (413).
import { SITE_NAME } from '../lib/brand'
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../env'
import { sameSecret } from '../ai/embed'
import { clientIp } from '../ai/guard'
import { aiEnv, type AiBindings } from '../ai/types'
import { guardD1, siteUnitsPerMin } from '../lib/guard'
import { siteOrigin } from '../lib/origin'
import type { RateClass } from '../lib/rate'
import type { LayoutProps } from '../views/layout'
import { checkArgs, INSTRUCTIONS, SERVER_INFO, TOOLS, type Args, type ChannelArgs, type ListNamesArgs, type NameArgs, type PathArgs, type SearchArgs, type SeriesArgs, type TermArgs, type VideoArgs } from './defs'
import { runChannel, runGuide, runListNames, runName, runPath, runSearch, runSeries, runTerm, runVideo, type Ctx, type RunOut } from './data'
import { agentLimits, recordUse, takeCall, usageReport, type Limited, type LimitCtx } from './limits'
import { llmsWithAgents, llmsWithSource } from './llms'
import { repoUrl } from '../lib/repo'
import { openapi } from './openapi'
import { AgentsHead, AgentsPage } from './page'
import { errorMessage, handleMcpHttp, type JsonObject, type McpHost } from './protocol'
import { DEFAULT_SITE } from './shape'
import { accessOn } from './switch'

type C = Context<AppEnv>
export type RenderPage = (c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status?: 200 | 404 | 500) => Promise<Response>

/** Request body cap for POST /mcp: a tools/call with its arguments is well under 1 KB. */
export const MAX_BODY = 8 * 1024
/** tools/list and server/discover may be cached by the client this long (caching.md: ttlMs). */
const LIST_TTL_MS = 3_600_000
const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset|Too many requests queued|queued for too long/i

/** Each tool's weight in the site guard (lib/guard.ts SITE_WEIGHTS), spent only when it reaches D1 (a KV hit is free):
 *  the two that search like /search, the name pages' reads as a filtered list, the rest as one page. */
export const TOOL_CLASS: Record<string, RateClass> = {
  search_videos: 'search',
  learning_path: 'search',
  get_name: 'heavy',
  get_video: 'pages',
  list_names: 'pages',
  get_channel: 'pages',
  get_series: 'pages',
  define_term: 'pages',
  library_guide: 'pages',
}

/** The public origin links are written on: SITE_ORIGIN, else the site's own address. */
export const siteOf = (env: { SITE_ORIGIN?: string }) => siteOrigin(env) || DEFAULT_SITE

// ---------------------------------------------------------------- CORS and Origin

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' }
const DEFAULT_ALLOW_HEADERS = 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID'

function preflight(c: C, methods: string) {
  const asked = c.req.header('access-control-request-headers') ?? ''
  const allow = /^[A-Za-z0-9-]+(\s*,\s*[A-Za-z0-9-]+)*$/.test(asked.trim()) && asked.length < 1000 ? asked : DEFAULT_ALLOW_HEADERS
  return new Response(null, {
    status: 204,
    headers: { ...CORS, 'Access-Control-Allow-Methods': methods, 'Access-Control-Allow-Headers': allow, 'Access-Control-Max-Age': '86400', Vary: 'Access-Control-Request-Headers' },
  })
}

/**
 * The Origin check the transport requires ("Servers MUST validate the Origin header on all incoming connections to
 * prevent DNS rebinding attacks"; present and invalid -> 403). This server is public, read-only and holds no
 * credentials, so a web page anywhere may call it (CORS *): an Origin is valid when it is an https origin or an http
 * one on loopback (local tools such as the MCP Inspector). Opaque ("null"), malformed and other http origins are not.
 */
export function originOk(origin: string | undefined | null): boolean {
  if (origin == null || origin === '') return true
  let u: URL
  try {
    u = new URL(origin)
  } catch {
    return false
  }
  if (u.origin !== origin.replace(/\/$/, '')) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
}

/** The body as text, or null when it is larger than `max` bytes (read as a stream, so a chunked body is capped too). */
export async function readCapped(req: Request, max: number): Promise<string | null> {
  const len = Number(req.headers.get('content-length') ?? '')
  if (Number.isFinite(len) && len > max) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    parts.push(value)
  }
  const all = new Uint8Array(n)
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.byteLength
  }
  return new TextDecoder().decode(all)
}

// ---------------------------------------------------------------- one tool call (both surfaces)

type Run = { limited: Limited } | { error: true; status: 400 | 500 | 503; message: string } | { data: Record<string, unknown>; status: 200 | 404 }

const RUN: Record<string, (c: Ctx, a: Args, env: AiBindings) => Promise<RunOut>> = {
  search_videos: (c, a) => runSearch(c, a as SearchArgs),
  get_video: (c, a) => runVideo(c, a as VideoArgs),
  get_name: (c, a) => runName(c, a as NameArgs),
  list_names: (c, a) => runListNames(c, a as ListNamesArgs),
  get_channel: (c, a) => runChannel(c, a as ChannelArgs),
  get_series: (c, a) => runSeries(c, a as SeriesArgs),
  define_term: (c, a) => runTerm(c, a as TermArgs),
  learning_path: (c, a) => runPath(c, a as PathArgs),
  library_guide: (c, _a, env) => runGuide(c, agentLimits(env)),
}

/** Rate limit, check the arguments, run through the site guard, count. Never throws. */
export async function runTool(c: C, name: string, raw: Record<string, unknown>, via: 'mcp' | 'http'): Promise<Run> {
  const base = aiEnv(c)
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)
  const lc: LimitCtx = { kv: base.RL as never, waitUntil }
  const t = await takeCall(lc, base, clientIp(c))
  if (!t.ok) return { limited: t }
  const chk = checkArgs(name, raw)
  if (!chk.ok) {
    recordUse(lc, { tool: name, via, error: true })
    return { error: true, status: 400, message: chk.message }
  }
  // the site guard, by what this tool reads: the first D1 statement spends from the site-wide budget, a KV hit nothing
  const g = guardD1(base.DB, { rate: base.RATE, unitsPerMin: siteUnitsPerMin(base.SITE_D1_UNITS_PER_MIN), cls: TOOL_CLASS[name] ?? 'pages' })
  const env: AiBindings = { ...base, DB: g.db }
  const ctx: Ctx = { env, host: new URL(c.req.url).hostname, site: siteOf(env), now: Date.now(), kv: (env.PAGE_DATA ?? env.RL) as KVNamespace, limits: lc, waitUntil }
  try {
    const out = await RUN[name](ctx, chk.args, env)
    recordUse(lc, { tool: name, via, wanted: out.wanted })
    return { data: out.data, status: out.status ?? 200 }
  } catch (err) {
    const msg = String((err as Error)?.message ?? err)
    // D1 refused the work, or the site guard did (lib/guard.ts SiteBusy says "D1 DB is overloaded" too)
    const busy = D1_BUSY.test(msg)
    console.error(busy ? 'agent busy' : 'agent error', name, busy ? msg.slice(0, 160) : ((err as Error)?.stack ?? msg).slice(0, 600))
    recordUse(lc, { tool: name, via, error: true })
    return busy
      ? { error: true, status: 503, message: `${SITE_NAME} is busy right now. Try again in about 10 seconds.` }
      : { error: true, status: 500, message: `Something went wrong on ${SITE_NAME}'s side. Try again later.` }
  }
}

function mcpHost(c: C): McpHost {
  return {
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
    tools: TOOLS,
    listTtlMs: LIST_TTL_MS,
    async callTool(name: string, args: JsonObject) {
      const r = await runTool(c, name, args, 'mcp')
      if ('limited' in r) return { kind: 'limited', message: r.limited.message, retryAfterS: r.limited.retryAfterS, data: { scope: r.limited.scope, limit: r.limited.limit, resets_at: r.limited.resetsAt } }
      if ('error' in r) return { kind: 'result', isError: true, text: r.message }
      return { kind: 'result', structured: r.data }
    },
  }
}

// ---------------------------------------------------------------- routes

export function accessRouter(render: RenderPage) {
  const r = new Hono<AppEnv>()
  const off = (c: C) => !accessOn(c.env)

  const mcp = async (c: C) => {
    if (c.req.method === 'OPTIONS') return preflight(c, 'POST, OPTIONS')
    if (!originOk(c.req.header('origin'))) return c.json(errorMessage(undefined, -32600, 'Forbidden: Origin not allowed'), 403, { ...CORS, 'Cache-Control': 'no-store' })
    const body = c.req.method === 'POST' ? await readCapped(c.req.raw, MAX_BODY) : ''
    if (body === null) return c.json(errorMessage(undefined, -32600, `Request body too large (max ${MAX_BODY} bytes)`), 413, { ...CORS, 'Cache-Control': 'no-store' })
    const res = await handleMcpHttp({ method: c.req.method, headers: c.req.raw.headers, body }, mcpHost(c))
    return new Response(res.body, { status: res.status, headers: { ...res.headers, ...CORS, 'Cache-Control': 'no-store' } })
  }
  // A person who opens the address in a browser gets the page that explains it; MCP clients never ask for text/html.
  const person = (c: C) => c.req.method === 'GET' && (c.req.header('accept') ?? '').includes('text/html')
  for (const path of ['/mcp', '/mcp/']) r.all(path, async (c, next) => (off(c) ? next() : person(c) ? c.redirect('/agents', 302) : mcp(c)))

  // the HTTP mirror
  r.use('/api/v1/*', async (c, next) => {
    if (off(c)) return next()
    if (c.req.method === 'OPTIONS') return preflight(c, 'GET, OPTIONS')
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'method_not_allowed' }, 405, { ...CORS, Allow: 'GET, OPTIONS' })
    if (!originOk(c.req.header('origin'))) return c.json({ error: 'forbidden', message: 'Origin not allowed' }, 403, CORS)
    await next()
    for (const [k, v] of Object.entries(CORS)) c.res.headers.set(k, v)
  })
  const api =
    (name: string, args: (c: C) => Record<string, unknown>, cacheS = 60) =>
    async (c: C, next: () => Promise<void>) => {
      if (off(c)) return next()
      const res = await runTool(c, name, args(c), 'http')
      if ('limited' in res) {
        const l = res.limited
        return c.json({ error: 'limit', scope: l.scope, limit: l.limit, remaining: 0, retry_after_s: l.retryAfterS, resets_at: l.resetsAt, message: l.message }, 429, { 'Retry-After': String(l.retryAfterS), 'Cache-Control': 'no-store' })
      }
      if ('error' in res) {
        const code = res.status === 400 ? 'bad_request' : res.status === 503 ? 'busy' : 'internal'
        return c.json({ error: code, message: res.message }, res.status, { 'Cache-Control': 'no-store', ...(res.status === 503 ? { 'Retry-After': '10' } : {}) })
      }
      // help text and safety notes are never kept by a cache on the way
      const kept = res.status === 200 && !('safety' in res.data)
      return c.json(res.data, res.status, { 'Cache-Control': kept ? `public, max-age=${cacheS}` : 'no-store' })
    }
  const qp = (c: C, ...keys: string[]) => {
    for (const k of keys) {
      const v = c.req.query(k)
      if (v != null) return v
    }
    return undefined
  }
  r.get(
    '/api/v1/search',
    api('search_videos', (c) => ({
      query: qp(c, 'q', 'query'),
      tradition: qp(c, 'tradition'),
      school: qp(c, 'school'),
      type: qp(c, 'type'),
      spoken: qp(c, 'spoken', 'lang'),
      channel: qp(c, 'channel'),
      beginner: qp(c, 'beginner'),
      since: qp(c, 'since'),
      limit: qp(c, 'limit'),
    })),
  )
  r.get('/api/v1/videos/:id', api('get_video', (c) => ({ video: c.req.param('id') }), 300))
  r.get('/api/v1/names/:name', api('get_name', (c) => ({ name: c.req.param('name'), type: qp(c, 'type'), limit: qp(c, 'limit') }), 300))
  r.get('/api/v1/names', api('list_names', (c) => ({ type: qp(c, 'type'), tradition: qp(c, 'tradition'), query: qp(c, 'q', 'query'), limit: qp(c, 'limit') }), 300))
  r.get('/api/v1/channels/:channel', api('get_channel', (c) => ({ channel: c.req.param('channel'), limit: qp(c, 'limit') }), 300))
  r.get('/api/v1/series/:id', api('get_series', (c) => ({ series: c.req.param('id'), limit: qp(c, 'limit') }), 300))
  r.get('/api/v1/terms/:term', api('define_term', (c) => ({ term: c.req.param('term') }), 3600))
  r.get('/api/v1/path', api('learning_path', (c) => ({ topic: qp(c, 'topic', 'q') }), 300))
  r.get('/api/v1/guide', api('library_guide', () => ({}), 3600))
  r.get('/api/v1/openapi.json', (c, next) => (off(c) ? next() : c.json(openapi(siteOf(c.env), agentLimits(c.env)), 200, { 'Cache-Control': 'public, max-age=3600' })))
  r.get('/api/v1', (c, next) => {
    if (off(c)) return next()
    const site = siteOf(c.env)
    return c.json({ name: `${SITE_NAME} API`, openapi: `${site}/api/v1/openapi.json`, mcp: `${site}/mcp`, docs: `${site}/agents` }, 200, { ...CORS, 'Cache-Control': 'public, max-age=3600' })
  })
  // any other path under /api/v1: a JSON 404 that no cache keeps
  r.get('/api/v1/*', (c, next) => (off(c) ? next() : c.json({ error: 'not_found', message: `No such endpoint. The endpoints: ${siteOf(c.env)}/api/v1/openapi.json` }, 404, { 'Cache-Control': 'no-store' })))

  // How to connect, in the reader's language (strings agents.* in src/i18n). Off: the site's 404 page, as before.
  r.get('/agents', (c, next) => {
    if (off(c)) return next()
    const t = c.get('t')
    return render(c, {
      page: 'agents',
      nav: 'about',
      title: t('agents.title'),
      description: t('agents.lede'),
      head: <AgentsHead />,
      children: <AgentsPage t={t} site={siteOf(c.env)} limits={agentLimits(c.env)} lang={c.get('lang')} repo={repoUrl(c.env)} />,
    })
  })

  // /llms.txt: public/llms.txt with the access added while it is on, and the Source line while REPO_URL is set
  // (./llms.ts). With both off, the Worker entry serves the file before the app runs; should a request reach this route
  // anyway, it gets the file as it is.
  r.get('/llms.txt', async (c) => {
    const file = await c.env.ASSETS.fetch(new URL('/llms.txt', c.req.url))
    const repo = repoUrl(c.env)
    if ((off(c) && !repo) || !file.ok) return file
    let text = await file.text()
    if (!off(c)) text = llmsWithAgents(text, siteOf(c.env), agentLimits(c.env))
    if (repo) text = llmsWithSource(text, repo)
    return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' } })
  })

  // calls per tool per ET day, new study plans, and what agents asked that the library answered poorly (admin; works
  // with the switch off)
  r.post('/admin/agent-usage', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const days = Math.max(1, Math.min(30, Number.parseInt(c.req.query('days') ?? '7', 10) || 7))
    return c.json({ on: accessOn(env), limits: agentLimits(env), days: await usageReport(env.RL as never, days) })
  })

  return r
}
