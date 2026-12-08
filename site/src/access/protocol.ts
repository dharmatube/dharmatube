// MCP over Streamable HTTP, hand-written, stateless (no session, no stream, no Durable Object). Pure: an HTTP request in
// (method, headers, body text), an HTTP response out; the tools come from a McpHost (src/access/router.tsx).
//
// Dual-era server (spec 2026-07-28, basic/versioning.md, "Backward Compatibility with Initialization-Based Versions":
// "A request carrying modern per-request _meta is served statelessly according to this revision. An initialize request
// selects legacy semantics"):
//   modern  2026-07-28: every request carries _meta io.modelcontextprotocol/protocolVersion + clientCapabilities and
//           the headers MCP-Protocol-Version, Mcp-Method (+ Mcp-Name on tools/call); methods server/discover,
//           tools/list, tools/call; results carry resultType and _meta serverInfo; ping is gone (changelog 2026-07-28,
//           major change 5).
//   legacy  2025-11-25, 2025-06-18, 2025-03-26: initialize (answered without a session id), notifications → 202,
//           ping, tools/list, tools/call. A request without MCP-Protocol-Version is read as 2025-03-26 (2025-11-25
//           transports: "the server SHOULD assume protocol version 2025-03-26"); JSON-RPC batches only then
//           (2025-03-26 transports allow them; 2025-06-18 changelog: "Remove support for JSON-RPC batching").
// HTTP (2026-07-28 transports/streamable-http.md; 2025-11-25 transports.md):
//   POST only; GET / DELETE → 405 ("HTTP GET or DELETE to the MCP endpoint: respond with 405 Method Not Allowed").
//   A notification (or a legacy client's response) → 202, no body. A request → 200 application/json, one object.
//   Unknown method: modern → 404 + -32601 ("it MUST respond with 404 Not Found and a JSON-RPC error with code -32601");
//   legacy → 200 + -32601. Unsupported MCP-Protocol-Version → 400 + -32022 UnsupportedProtocolVersion {supported,
//   requested}. Header and body disagree, or a required header is missing → 400 + -32020 HeaderMismatch. Missing
//   required _meta → 400 + -32602. Malformed JSON → 400 + -32700; not a JSON-RPC 2.0 message → 400 + -32600.
//   Body not JSON (Content-Type) → 415. Accept that rules out application/json → 406 (the client MUST list both
//   application/json and text/event-stream; we only ever answer JSON, so only a header that excludes JSON fails).
//   An error whose request id could not be read has no id (2026-07-28 basic: "has no id"; the schema's id is optional).
//   Over a rate limit → 429 + Retry-After + a JSON-RPC error (code 429: application-defined, outside the JSON-RPC
//   reserved range, as basic/index.md "Error Codes" asks for codes the spec does not define).
// The router adds CORS, the Origin check (403), the body cap (413), Cache-Control and the switch (AGENT_ACCESS).

export const MODERN_VERSIONS = ['2026-07-28']
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS]
/** A legacy request with no MCP-Protocol-Version header. */
export const LEGACY_DEFAULT = '2025-03-26'
/** What initialize answers when the client asks for a version we do not serve under the handshake. */
export const LATEST_LEGACY = '2025-11-25'
/** Elements of one JSON-RPC batch (2025-03-26 only). */
export const MAX_BATCH = 10

export const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_VERSION: -32022,
  /** application-defined: over a rate limit (HTTP 429 + Retry-After) */
  RATE_LIMIT: 429,
} as const

const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities'
const META_SERVER = 'io.modelcontextprotocol/serverInfo'

export type JsonObject = Record<string, unknown>
export type JsonRpcId = string | number

export type ToolDef = {
  name: string
  title: string
  description: string
  inputSchema: JsonObject
  annotations?: JsonObject
}

/** What a tool call came to: a result for the model (isError = a tool execution error the model can act on), or a
 *  rate limit (answered as HTTP 429 with Retry-After). */
export type CallOutcome =
  | { kind: 'result'; structured?: unknown; text?: string; isError?: boolean }
  | { kind: 'limited'; message: string; retryAfterS: number; data: JsonObject }

export type McpHost = {
  serverInfo: { name: string; title?: string; version: string }
  instructions: string
  tools: ToolDef[]
  /** Hints on cacheable results (2026-07-28 server/utilities/caching.md: server/discover and tools/list MUST carry them). */
  listTtlMs: number
  /** `name` is a listed tool and `args` an object (checked here); never throws for a bad argument (that is an
   *  isError result), may throw for a server failure (→ -32603). */
  callTool(name: string, args: JsonObject): Promise<CallOutcome>
}

export type HttpIn = { method: string; headers: Headers; body: string }
export type HttpOut = { status: number; headers: Record<string, string>; body: string | null }

const isObj = (v: unknown): v is JsonObject => !!v && typeof v === 'object' && !Array.isArray(v)
const validId = (v: unknown): v is JsonRpcId => typeof v === 'string' || (typeof v === 'number' && Number.isInteger(v))

export function errorMessage(id: JsonRpcId | undefined, code: number, message: string, data?: unknown): JsonObject {
  return { jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), error: { code, message, ...(data !== undefined ? { data } : {}) } }
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }
const out = (status: number, body: unknown, headers: Record<string, string> = {}): HttpOut => ({
  status,
  headers: { ...JSON_HEADERS, ...headers },
  body: JSON.stringify(body),
})
const accepted = (): HttpOut => ({ status: 202, headers: {}, body: null })

export const unsupportedVersion = (id: JsonRpcId | undefined, requested: unknown) =>
  errorMessage(id, ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested })
const mismatch = (id: JsonRpcId | undefined, message: string) => errorMessage(id, ERR.HEADER_MISMATCH, `Header mismatch: ${message}`)

/** Does an Accept header allow application/json (application/json, application/*, * / *, with q > 0)? */
export function acceptsJson(accept: string): boolean {
  return accept.split(',').some((part) => {
    const [range, ...params] = part.trim().toLowerCase().split(';')
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
    if (q && !(Number(q.slice(2)) > 0)) return false
    return range.trim() === 'application/json' || range.trim() === 'application/*' || range.trim() === '*/*'
  })
}

/** A header value per 2026-07-28 "Value Encoding": plain, or =?base64?…?= (UTF-8). null when the encoding is broken. */
export function decodeHeaderValue(v: string): string | null {
  const m = /^=\?base64\?(.*)\?=$/.exec(v)
  if (!m) return v
  try {
    const bin = atob(m[1])
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))
  } catch {
    return null
  }
}

/** One dispatched message: the JSON-RPC reply (null = a notification, answered 202) and its HTTP status. */
type Dispatched = { reply: JsonObject | null; status: number; headers?: Record<string, string> }

type Era = { kind: 'modern'; version: string } | { kind: 'legacy'; version: string }

export async function handleMcpHttp(req: HttpIn, host: McpHost): Promise<HttpOut> {
  if (req.method !== 'POST') {
    return out(405, errorMessage(undefined, ERR.INVALID_REQUEST, 'Method not allowed: this MCP endpoint takes POST only (no SSE stream, no sessions)'), { Allow: 'POST, OPTIONS' })
  }
  const ct = req.headers.get('content-type')
  if (ct && !/^\s*application\/json\s*(;|$)/i.test(ct)) return out(415, errorMessage(undefined, ERR.INVALID_REQUEST, 'Unsupported Media Type: send Content-Type: application/json'))
  const accept = req.headers.get('accept')
  if (accept && !acceptsJson(accept)) return out(406, errorMessage(undefined, ERR.INVALID_REQUEST, 'Not Acceptable: this server answers with application/json'))
  let msg: unknown
  try {
    msg = JSON.parse(req.body)
  } catch {
    return out(400, errorMessage(undefined, ERR.PARSE, 'Parse error: the body is not valid JSON'))
  }
  const hdr = req.headers.get('mcp-protocol-version')?.trim() || null
  const id = isObj(msg) && validId(msg.id) ? msg.id : undefined
  // 2025-11-25 transports: "an invalid or unsupported MCP-Protocol-Version … MUST respond with 400 Bad Request";
  // 2026-07-28: the body is an UnsupportedProtocolVersionError listing the versions served
  if (hdr !== null && !SUPPORTED_VERSIONS.includes(hdr)) return out(400, unsupportedVersion(id, hdr))
  if (Array.isArray(msg)) return batch(msg, hdr, host)
  const d = await dispatch(msg, hdr, req.headers, host, false)
  return d.reply ? out(d.status, d.reply, d.headers) : accepted()
}

/** JSON-RPC batch: protocol 2025-03-26 only (the version a request without the header is read as). */
async function batch(list: unknown[], hdr: string | null, host: McpHost): Promise<HttpOut> {
  const version = hdr ?? LEGACY_DEFAULT
  if (version !== '2025-03-26') {
    return out(400, errorMessage(undefined, ERR.INVALID_REQUEST, `JSON-RPC batches are not supported in protocol version ${version} (only 2025-03-26 had them)`))
  }
  if (!list.length) return out(400, errorMessage(undefined, ERR.INVALID_REQUEST, 'Invalid Request: empty batch'))
  if (list.length > MAX_BATCH) return out(400, errorMessage(undefined, ERR.INVALID_REQUEST, `Invalid Request: at most ${MAX_BATCH} messages per batch`))
  const replies: JsonObject[] = []
  const headers: Record<string, string> = {}
  // one after another: every tools/call may read D1, which runs one query at a time
  for (const m of list) {
    if (isObj(m) && m.method === 'initialize') {
      // 2025-03-26 lifecycle: "The initialize request MUST NOT be part of a JSON-RPC batch"
      replies.push(errorMessage(validId(m.id) ? m.id : undefined, ERR.INVALID_REQUEST, 'initialize must not be part of a JSON-RPC batch'))
      continue
    }
    const d = await dispatch(m, null, new Headers(), host, true)
    if (d.reply) replies.push(d.reply)
    if (d.headers?.['Retry-After']) headers['Retry-After'] = d.headers['Retry-After']
  }
  return replies.length ? out(200, replies, headers) : accepted()
}

async function dispatch(msg: unknown, hdr: string | null, headers: Headers, host: McpHost, inBatch: boolean): Promise<Dispatched> {
  const modernHdr = hdr !== null && MODERN_VERSIONS.includes(hdr)
  if (!isObj(msg) || msg.jsonrpc !== '2.0') {
    return { reply: errorMessage(isObj(msg) && validId(msg.id) ? msg.id : undefined, ERR.INVALID_REQUEST, 'Invalid Request: expected a JSON-RPC 2.0 message'), status: 400 }
  }
  const method = msg.method
  if (typeof method !== 'string') {
    // a JSON-RPC response from the client: legacy clients answered server requests this way (we never send any)
    if ('id' in msg && ('result' in msg || 'error' in msg)) {
      if (modernHdr) return { reply: errorMessage(undefined, ERR.INVALID_REQUEST, 'Clients must not send JSON-RPC responses in protocol 2026-07-28'), status: 400 }
      return { reply: null, status: 202 }
    }
    return { reply: errorMessage(validId(msg.id) ? msg.id : undefined, ERR.INVALID_REQUEST, 'Invalid Request: method must be a string'), status: 400 }
  }
  if (!('id' in msg)) return { reply: null, status: 202 } // a notification: accepted (notifications/initialized, cancelled …)
  const id = msg.id
  if (!validId(id)) return { reply: errorMessage(undefined, ERR.INVALID_REQUEST, 'Invalid Request: id must be a string or an integer'), status: 400 }
  const params = msg.params
  if (params !== undefined && !isObj(params)) return { reply: errorMessage(id, ERR.INVALID_PARAMS, 'Invalid params: params must be an object'), status: modernHdr ? 400 : 200 }
  const p: JsonObject = params ?? {}

  if (method === 'initialize') return { reply: initialize(id, p, host), status: 200 }

  // which era: modern per-request _meta (or a modern version header), else the legacy handshake's
  const meta = isObj(p._meta) ? p._meta : undefined
  const metaPv = meta?.[META_VERSION]
  let era: Era
  if (inBatch) era = { kind: 'legacy', version: LEGACY_DEFAULT }
  else if (metaPv !== undefined) era = typeof metaPv === 'string' && LEGACY_VERSIONS.includes(metaPv) ? { kind: 'legacy', version: metaPv } : { kind: 'modern', version: String(metaPv) }
  else era = modernHdr ? { kind: 'modern', version: hdr! } : { kind: 'legacy', version: hdr ?? LEGACY_DEFAULT }

  if (era.kind === 'modern') {
    // 2026-07-28 basic/index.md: "A request missing any required field is malformed; the server MUST reject it with
    // JSON-RPC error code -32602 (Invalid params). On HTTP, the response status MUST be 400 Bad Request."
    if (typeof metaPv !== 'string' || !metaPv) return { reply: errorMessage(id, ERR.INVALID_PARAMS, `Invalid params: _meta["${META_VERSION}"] is required`), status: 400 }
    if (!isObj(meta?.[META_CAPS])) return { reply: errorMessage(id, ERR.INVALID_PARAMS, `Invalid params: _meta["${META_CAPS}"] is required`), status: 400 }
    // 2026-07-28 streamable-http.md "Server Validation": a missing or mismatching standard header → 400 + -32020
    if (hdr === null) return { reply: mismatch(id, 'the MCP-Protocol-Version header is required'), status: 400 }
    if (hdr !== metaPv) return { reply: mismatch(id, `MCP-Protocol-Version header value '${hdr}' does not match body value '${metaPv}'`), status: 400 }
    if (!MODERN_VERSIONS.includes(metaPv)) return { reply: unsupportedVersion(id, metaPv), status: 400 }
    const mh = headers.get('mcp-method')
    if (mh === null) return { reply: mismatch(id, 'the Mcp-Method header is required'), status: 400 }
    if (mh !== method) return { reply: mismatch(id, `Mcp-Method header value '${mh}' does not match body value '${method}'`), status: 400 }
    if (method === 'tools/call') {
      const nh = headers.get('mcp-name')
      if (nh === null) return { reply: mismatch(id, 'the Mcp-Name header is required for tools/call'), status: 400 }
      const name = decodeHeaderValue(nh)
      if (name === null) return { reply: mismatch(id, 'the Mcp-Name header has a broken =?base64?…?= value'), status: 400 }
      if (name !== p.name) return { reply: mismatch(id, `Mcp-Name header value '${name}' does not match body value '${String(p.name)}'`), status: 400 }
    }
  }

  const modern = era.kind === 'modern'
  const result = (r: JsonObject): JsonObject => ({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...r, _meta: { [META_SERVER]: host.serverInfo } } : r })
  switch (method) {
    case 'ping':
      if (modern) break // removed in 2026-07-28
      return { reply: result({}), status: 200 }
    case 'server/discover':
      return {
        reply: result({
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: { listChanged: false } },
          ...(modern ? {} : { serverInfo: host.serverInfo }),
          instructions: host.instructions,
          ttlMs: host.listTtlMs,
          cacheScope: 'public',
        }),
        status: 200,
      }
    case 'tools/list':
      // no pagination (9 tools): a cursor is ignored and no nextCursor is given
      return { reply: result({ tools: host.tools, ...(modern ? { ttlMs: host.listTtlMs, cacheScope: 'public' } : {}) }), status: 200 }
    case 'tools/call':
      return callTool(id, p, host, result)
  }
  return { reply: errorMessage(id, ERR.METHOD_NOT_FOUND, `Method not found: ${method}`), status: modern ? 404 : 200 }
}

function initialize(id: JsonRpcId, p: JsonObject, host: McpHost): JsonObject {
  const asked = p.protocolVersion
  if (typeof asked !== 'string' || !asked) return errorMessage(id, ERR.INVALID_PARAMS, 'Invalid params: protocolVersion is required')
  // 2025-11-25 lifecycle: "If the server supports the requested protocol version, it MUST respond with the same version.
  // Otherwise, the server MUST respond with another protocol version it supports. This SHOULD be the latest".
  const version = LEGACY_VERSIONS.includes(asked) ? asked : LATEST_LEGACY
  return {
    jsonrpc: '2.0',
    id,
    result: { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: host.serverInfo, instructions: host.instructions },
  }
}

async function callTool(id: JsonRpcId, p: JsonObject, host: McpHost, result: (r: JsonObject) => JsonObject): Promise<Dispatched> {
  const name = p.name
  if (typeof name !== 'string' || !name) return { reply: errorMessage(id, ERR.INVALID_PARAMS, 'Invalid params: name must be a string'), status: 200 }
  // 2026-07-28 server/tools.md, Error Handling: an unknown tool is a protocol error, -32602
  if (!host.tools.some((t) => t.name === name)) return { reply: errorMessage(id, ERR.INVALID_PARAMS, `Unknown tool: ${name}`), status: 200 }
  const args = p.arguments ?? {}
  if (!isObj(args)) return { reply: errorMessage(id, ERR.INVALID_PARAMS, 'Invalid params: arguments must be an object'), status: 200 }
  let o: CallOutcome
  try {
    o = await host.callTool(name, args)
  } catch (err) {
    console.error('mcp tool', name, String(err).slice(0, 200))
    return { reply: errorMessage(id, ERR.INTERNAL, 'Internal error'), status: 200 }
  }
  if (o.kind === 'limited') {
    return { reply: errorMessage(id, ERR.RATE_LIMIT, o.message, { ...o.data, retry_after_s: o.retryAfterS }), status: 429, headers: { 'Retry-After': String(o.retryAfterS) } }
  }
  // 2026-07-28 server/tools.md: "a tool that returns structured content SHOULD also return the serialized JSON in a
  // TextContent block"; a tool execution error is a result with isError: true (the model can read and act on it)
  const text = o.text ?? JSON.stringify(o.structured ?? null)
  const r: JsonObject = { content: [{ type: 'text', text }], isError: !!o.isError }
  if (!o.isError && o.structured !== undefined) r.structuredContent = o.structured
  return { reply: result(r), status: 200 }
}
