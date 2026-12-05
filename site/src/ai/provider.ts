// Model providers behind one interface: complete({system, messages, maxTokens, json?}) -> {text, inTokens, outTokens}.
//   workers-ai     the "AI" binding (DEFAULT in production: free daily allocation). Model = var AI_CF_MODEL
//                  (default @cf/deepseek-ai/deepseek-v4.1-flash-1017), then the fallbacks in order: AI_CF_FALLBACK_MODELS
//                  (comma list) or AI_CF_FALLBACK_MODEL (default @cf/qwen/qwen3.8-27b). The next model is tried on an error
//                  or a timeout; a retired model, or one that failed 3 requests in a row, is skipped for 10 minutes and
//                  its state is kept in KV (see "model health" below). qwen3-30b-a3b-fp8 and llama-3.1-8b-instruct-fp8
//                  were retired 2026-11-20.
//   openai-compat  optional upgrade when the AI_API_KEY secret is set (e.g. DeepSeek: AI_BASE_URL https://api.deepseek.com, AI_MODEL deepseek-chat)
//   mock           deterministic offline output so the whole flow runs in `wrangler dev`
// Selection (AI_PROVIDER=auto): localhost -> mock (no real calls from dev unless AI_PROVIDER is set explicitly);
// else AI_API_KEY -> openai-compat; else AI binding -> workers-ai; else 503 ai_unconfigured.
// Models are judged on quality and price, whoever makes them (decided 11-09). Keys are never logged; upstream error bodies are
// truncated and redacted.
import { mockAgentReply } from './agent-mock'
import { sseData } from './stream'
import { estTokens, numberLines, parseNumbered, TS_CITE_RE } from './text'
import { numVar, type AiBindings } from './types'

export type Msg = { role: 'user' | 'assistant'; content: string }
export type Task = 'translate' | 'titles' | 'summary' | 'ask_video' | 'agent' | 'learn'
export type CompleteReq = {
  system: string
  messages: Msg[]
  maxTokens: number
  json?: boolean
  temperature?: number
  /** Only used by the mock (and for log lines). */
  task?: Task
  lang?: string
  /** "none": Workers AI DeepSeek models answer without their default thinking (reasoning_effort "none"); "" lets them think.
   *  Unset: the AI_REASONING var (default "none"). Other models ignore it (Qwen3 gets "/no_think" instead). The thinking was
   *  counted in the output tokens and cut answers off at the cap (audit 2026-11-26 F2: 2 of 9 answers stopped mid-sentence). */
  reasoning?: 'none' | ''
  /** Stream: called with each new piece of the reply as the model writes it (Workers AI stream: true, OpenAI SSE, the
   *  mock in chunks). The result is still the whole reply. If the stream fails before its first piece, the call falls
   *  back to the normal request (and retry / fallback model); after that it throws. */
  onDelta?: (text: string) => void
}
export type CompleteRes = { text: string; inTokens: number; outTokens: number; /** ms to the first streamed piece */ ttft?: number; /** the model that answered (Workers AI: the primary or a fallback) */ model?: string }
export type Provider = { name: 'openai-compat' | 'workers-ai' | 'mock'; model: string; complete(r: CompleteReq): Promise<CompleteRes> }

export class AiError extends Error {
  status: number
  retryable: boolean
  retryAfterMs: number
  constructor(message: string, status = 0, retryable = false, retryAfterMs = 0) {
    super(message)
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

/** AI_PROVIDER=openai without a key: refuse instead of silently falling back to mock. */
export class AiConfigError extends Error {}

const redact = (s: string) => s.replace(/(sk-|Bearer\s+|key[=:]\s*)[A-Za-z0-9._-]{6,}/gi, '$1[redacted]')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Read a model's SSE stream ("data: {…}" lines) to the end: pieces go to onDelta as they come. A deadline covers the
 *  whole read. Returns the text, the usage the stream reported (if any) and the time to the first piece. */
async function readModelStream(body: ReadableStream<Uint8Array>, onDelta: (t: string) => void, deadline: number) {
  const reader = body.getReader()
  const dec = new TextDecoder()
  const t0 = Date.now()
  let buf = ''
  let text = ''
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined
  let ttft: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      const step = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), left)
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (step.value) buf += dec.decode(step.value, { stream: true })
      let cut
      while ((cut = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, cut).trim()
        buf = buf.slice(cut + 1)
        if (!line.startsWith('data:')) continue
        const d = sseData(line.slice(5))
        if (d.usage) usage = d.usage
        if (d.text) {
          if (ttft == null) ttft = Date.now() - t0
          text += d.text
          onDelta(d.text)
        }
      }
      if (step.done) break
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    reader.cancel().catch(() => undefined)
  }
  return { text, usage, ttft }
}

/** One retry on 429 / 5xx / network error (not on timeout: the caller's budget is already spent). */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    const retry = err instanceof AiError ? err.retryable : !timeout
    if (!retry) throw err
    const wait = err instanceof AiError && err.retryAfterMs ? Math.min(err.retryAfterMs, 4000) : 600 + Math.random() * 600
    await sleep(wait)
    return fn()
  }
}

function openAiCompat(env: AiBindings): Provider {
  const base = (env.AI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const model = env.AI_MODEL || 'deepseek-chat'
  const timeoutMs = numVar(env.AI_TIMEOUT_MS, 45_000)
  return {
    name: 'openai-compat',
    model,
    async complete(r) {
      if (r.onDelta) {
        let streamed = false
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AI_API_KEY}` },
            body: JSON.stringify({ model, messages: [{ role: 'system', content: r.system }, ...r.messages], max_tokens: r.maxTokens, temperature: r.temperature ?? 0.3, stream: true, stream_options: { include_usage: true } }),
          })
          if (resp.ok && resp.body) {
            const onDelta = r.onDelta
            const out = await readModelStream(resp.body, (t) => {
              streamed = true
              onDelta(t)
            }, Date.now() + timeoutMs)
            if (out.text) return { text: out.text, inTokens: out.usage?.prompt_tokens ?? estTokens(r.system + r.messages.map((m) => m.content).join('\n')), outTokens: out.usage?.completion_tokens ?? estTokens(out.text), ttft: out.ttft }
          } else resp.body?.cancel().catch(() => undefined)
        } catch (err) {
          if (streamed) throw err
          console.error('ai stream failed, retrying without', redact(err instanceof Error ? err.message : String(err)).slice(0, 200))
        }
        if (streamed) throw new AiError('stream ended without text', 502, false)
      }
      const body = JSON.stringify({
        model,
        messages: [{ role: 'system', content: r.system }, ...r.messages],
        max_tokens: r.maxTokens,
        temperature: r.temperature ?? 0.3,
        stream: false,
        ...(r.json ? { response_format: { type: 'json_object' } } : {}),
      })
      const data = await withRetry(async () => {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AI_API_KEY}` },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!resp.ok) {
          const detail = redact((await resp.text().catch(() => '')).slice(0, 200))
          const ra = Number(resp.headers.get('retry-after')) * 1000 || 0
          console.error('ai upstream', resp.status, r.task ?? '', detail)
          throw new AiError(`upstream ${resp.status}`, resp.status, resp.status === 429 || resp.status >= 500, ra)
        }
        return (await resp.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
      })
      const text = data.choices?.[0]?.message?.content ?? ''
      if (!text) throw new AiError('empty completion', 502, false)
      return {
        text,
        inTokens: data.usage?.prompt_tokens ?? estTokens(r.system + r.messages.map((m) => m.content).join('\n')),
        outTokens: data.usage?.completion_tokens ?? estTokens(text),
      }
    },
  }
}

type CfOut = {
  response?: unknown
  choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** Both Workers AI envelopes: {response} (older models) and OpenAI-style {choices} (newer); content may be a parsed object. */
export function cfText(out: CfOut | null | undefined): string {
  const v = out?.response ?? out?.choices?.[0]?.message?.content
  const text = typeof v === 'string' ? v : v != null && typeof v === 'object' ? JSON.stringify(v) : ''
  return text.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim()
}

/** A reply with no text: what its envelope held (keys and value types only, never content), for the log. */
export function envelopeShape(out: unknown): string {
  if (!out || typeof out !== 'object') return typeof out
  const o = out as Record<string, unknown>
  const first = Array.isArray(o.choices) ? (o.choices[0] as { message?: Record<string, unknown>; finish_reason?: unknown } | undefined) : undefined
  const msg = first?.message
  return JSON.stringify({
    keys: Object.keys(o),
    message: msg ? Object.fromEntries(Object.entries(msg).map(([k, v]) => [k, v == null ? null : typeof v === 'string' ? `string(${v.length})` : typeof v])) : undefined,
    finish: first?.finish_reason,
    usage: o.usage,
  }).slice(0, 400)
}

/** Models that take reasoning_effort "none" (Workers AI's DeepSeek V4.x: values max | high | low | none, default high). */
export const takesReasoningNone = (model: string) => /deepseek/i.test(model)

/** The extra input fields that turn a model's thinking off, when the request (or AI_REASONING) asks for that. */
export function reasoningInput(model: string, r: Pick<CompleteReq, 'reasoning'>, env: Pick<AiBindings, 'AI_REASONING'>): Record<string, string> {
  const effort = r.reasoning ?? (env.AI_REASONING ?? 'none').trim().toLowerCase()
  return effort === 'none' && takesReasoningNone(model) ? { reasoning_effort: 'none' } : {}
}

export const CF_DEFAULT_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
export const CF_FALLBACK_MODEL = '@cf/qwen/qwen3.8-27b'

/** The models tried after the primary, in order: AI_CF_FALLBACK_MODELS (comma list) when set, else AI_CF_FALLBACK_MODEL
 *  (one model; "" disables), else CF_FALLBACK_MODEL. The primary and repeats are left out. */
export function fallbackModels(env: Pick<AiBindings, 'AI_CF_MODEL' | 'AI_CF_FALLBACK_MODEL' | 'AI_CF_FALLBACK_MODELS'>): string[] {
  const primary = env.AI_CF_MODEL || CF_DEFAULT_MODEL
  const list = env.AI_CF_FALLBACK_MODELS?.trim() ? env.AI_CF_FALLBACK_MODELS : (env.AI_CF_FALLBACK_MODEL ?? CF_FALLBACK_MODEL)
  return [...new Set(list.split(',').map((m) => m.trim()).filter((m) => m && m !== primary))]
}

// ---------------------------------------------------------------- model health: one circuit per model
// A model is skipped for MODEL_SKIP_MS (10 minutes) after Workers AI says it is retired (HTTP 410 / error 5028: 16 models went
// on 2026-11-20 with 15 days' notice, both of ours among them, and the AI was down 5 days unnoticed), or after MODEL_MAX_FAILS
// (3) failed requests in a row (errors or timeouts; a request's own retry is part of the same request). Then it is tried again:
// one more failure skips it again, a success clears it. When every model in the chain is skipped, all are tried anyway.
// The state is kept in this isolate (plain values, re-read from KV every 30 s) and in KV, so other isolates and a health check
// see it:
//   KV binding RL, key  ai:model:<model id>   e.g. ai:model:@cf/deepseek-ai/deepseek-v4.1-flash-1017
//   value  {"state": "ok" | "failing" | "retired", "fails": <failed requests in a row>, "until": <epoch ms; skipped while now is
//           before it>, "at": <ISO time of this change>, "reason": "retired" | "timeout" | "error"}
//   Written only when something changes (each failure, the first success after failures); expires after 7 days.
// A health check (to be built) should alert on "retired" for any configured model and on "failing" for the primary.
export const MODEL_SKIP_MS = 10 * 60_000
export const MODEL_MAX_FAILS = 3
export const modelKey = (model: string) => `ai:model:${model}`
export type ModelHealth = { state: 'ok' | 'failing' | 'retired'; fails: number; until: number; at: string; reason?: string }
const HEALTHY: ModelHealth = { state: 'ok', fails: 0, until: 0, at: '' }
const HEALTH_MEMO_MS = 30_000
const healthMemo = new Map<string, { h: ModelHealth; readAt: number }>()
/** Tests: forget what this isolate knows about models (KV keeps its copy). */
export const resetModelHealth = () => healthMemo.clear()

async function readHealth(kv: KVNamespace | undefined, model: string, now: number): Promise<ModelHealth> {
  const memo = healthMemo.get(model)
  if (memo && now - memo.readAt < HEALTH_MEMO_MS) return memo.h
  let h = memo?.h ?? HEALTHY
  if (kv) {
    const got = await kv.get<ModelHealth>(modelKey(model), 'json').catch(() => null)
    if (got && typeof got === 'object') h = { ...HEALTHY, ...got }
  }
  healthMemo.set(model, { h, readAt: now })
  return h
}

async function writeHealth(kv: KVNamespace | undefined, model: string, h: ModelHealth): Promise<void> {
  healthMemo.set(model, { h, readAt: Date.now() })
  if (kv) await kv.put(modelKey(model), JSON.stringify(h), { expirationTtl: 7 * 86_400 }).catch((err) => console.error('ai model health', model, String(err)))
}

/** Workers AI says the model is gone: HTTP 410, error 5028, or words to that effect. */
export const isRetiredError = (msg: string) => /\b5028\b|\b410\b|deprecat|retired|no longer (?:available|supported)|has been removed/i.test(msg)
const isTimeout = (err: unknown) => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
const timeoutError = () => Object.assign(new Error('timeout'), { name: 'TimeoutError' })

/** `p`, or a TimeoutError after `ms`. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(timeoutError()), ms)))])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Errors from env.AI.run: a retired model is final (status 410, no retry); anything else is worth one retry. */
function runError(model: string, r: CompleteReq, err: unknown): Error {
  if (isTimeout(err)) return err as Error
  const msg = redact(err instanceof Error ? err.message : String(err)).slice(0, 200)
  console.error('workers-ai error', model, r.task ?? '', msg)
  return isRetiredError(msg) ? new AiError(`workers-ai model retired: ${model}`, 410, false) : new AiError('workers-ai run failed', 502, true)
}

function workersAi(env: AiBindings): Provider {
  const primary = env.AI_CF_MODEL || CF_DEFAULT_MODEL
  const chain = [primary, ...fallbackModels(env)]
  const timeoutMs = numVar(env.AI_TIMEOUT_MS, 45_000)
  const kv: KVNamespace | undefined = env.RL
  const runOnce = async (model: string, r: CompleteReq): Promise<CompleteRes> => {
    // Qwen3 is a hybrid thinking model: "/no_think" turns reasoning off (it would burn output tokens)
    const system = /qwen3/i.test(model) ? `${r.system}\n/no_think` : r.system
    let out: CfOut
    try {
      out = (await withTimeout(
        env.AI!.run(model, {
          messages: [{ role: 'system', content: system }, ...r.messages],
          max_tokens: r.maxTokens,
          temperature: r.temperature ?? 0.3,
          ...(r.json ? { response_format: { type: 'json_object' } } : {}),
          ...reasoningInput(model, r, env),
        }),
        timeoutMs,
      )) as CfOut
    } catch (err) {
      throw runError(model, r, err)
    }
    const text = cfText(out)
    if (!text) {
      console.error('workers-ai empty', model, r.task ?? '', envelopeShape(out))
      throw new AiError('empty completion', 502, true)
    }
    return {
      text,
      inTokens: out.usage?.prompt_tokens ?? estTokens(system + r.messages.map((m) => m.content).join('\n')),
      outTokens: out.usage?.completion_tokens ?? estTokens(text),
    }
  }
  /** stream: true. Some models answer a stream request with a plain object: then that is the reply (no pieces). The request
   *  and the read share one deadline. */
  const runStream = async (model: string, r: CompleteReq, onDelta: (t: string) => void): Promise<CompleteRes> => {
    const system = /qwen3/i.test(model) ? `${r.system}\n/no_think` : r.system
    const deadline = Date.now() + timeoutMs
    let out: unknown
    try {
      out = await withTimeout(
        env.AI!.run(model, {
          messages: [{ role: 'system', content: system }, ...r.messages],
          max_tokens: r.maxTokens,
          temperature: r.temperature ?? 0.3,
          stream: true,
          ...reasoningInput(model, r, env),
        }),
        timeoutMs,
      )
    } catch (err) {
      throw runError(model, r, err)
    }
    const estIn = () => estTokens(system + r.messages.map((m) => m.content).join('\n'))
    if (out && typeof (out as ReadableStream).getReader === 'function') {
      const got = await readModelStream(out as ReadableStream<Uint8Array>, onDelta, deadline)
      const text = got.text.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim()
      if (!text) throw new AiError('empty stream', 502, true)
      return { text, inTokens: got.usage?.prompt_tokens ?? estIn(), outTokens: got.usage?.completion_tokens ?? estTokens(text), ttft: got.ttft }
    }
    const text = cfText(out as CfOut)
    if (!text) throw new AiError('empty completion', 502, true)
    onDelta(text)
    return { text, inTokens: (out as CfOut).usage?.prompt_tokens ?? estIn(), outTokens: (out as CfOut).usage?.completion_tokens ?? estTokens(text) }
  }
  /** One model: streamed when asked (a stream that fails before its first piece falls back to the plain request, unless the
   *  model timed out or is retired), then the plain request with one retry. Pieces already sent: the error is final. */
  const attempt = async (model: string, r: CompleteReq): Promise<CompleteRes> => {
    if (r.onDelta) {
      let streamed = false
      const onDelta = r.onDelta
      try {
        return await runStream(model, r, (t) => {
          streamed = true
          onDelta(t)
        })
      } catch (err) {
        if (streamed) throw Object.assign(err instanceof Error ? err : new Error(String(err)), { streamed: true })
        if (isTimeout(err) || (err instanceof AiError && err.status === 410)) throw err
        console.error('workers-ai stream failed, retrying without', model, redact(err instanceof Error ? err.message : String(err)).slice(0, 200))
      }
    }
    return withRetry(() => runOnce(model, r))
  }
  const failed = async (model: string, prev: ModelHealth, err: unknown) => {
    const retired = err instanceof AiError && err.status === 410
    const fails = prev.fails + 1
    const down = retired || fails >= MODEL_MAX_FAILS
    const now = Date.now()
    const h: ModelHealth = {
      state: retired ? 'retired' : down ? 'failing' : 'ok',
      fails,
      until: down ? now + MODEL_SKIP_MS : 0,
      at: new Date(now).toISOString(),
      reason: retired ? 'retired' : isTimeout(err) ? 'timeout' : 'error',
    }
    if (down) console.error(JSON.stringify({ evt: 'ai_model_down', model, state: h.state, fails, reason: h.reason }))
    await writeHealth(kv, model, h)
  }
  return {
    name: 'workers-ai',
    model: primary,
    async complete(r) {
      const now = Date.now()
      const health = await Promise.all(chain.map((m) => readHealth(kv, m, now)))
      const up = chain.filter((_, i) => !(health[i].until > now))
      const order = up.length ? up : chain
      let lastErr: unknown = new AiError('no model', 503, false)
      for (let i = 0; i < order.length; i++) {
        const model = order[i]
        const prev = health[chain.indexOf(model)]
        try {
          const res = await attempt(model, r)
          if (prev.fails || prev.state !== 'ok') await writeHealth(kv, model, { ...HEALTHY, at: new Date().toISOString() })
          return { ...res, model }
        } catch (err) {
          if ((err as { streamed?: boolean }).streamed) throw err // pieces already went out: the caller decides
          lastErr = err
          await failed(model, prev, err)
          if (i + 1 < order.length) console.error('workers-ai fallback', model, '->', order[i + 1], isTimeout(err) ? 'timeout' : err instanceof AiError && err.status === 410 ? 'retired' : 'error')
        }
      }
      throw lastErr
    },
  }
}

// ---------------------------------------------------------------- mock

// Pseudo-translations are tagged so nobody mistakes them for the real thing while testing the UI, e.g. 〔mock zh-Hant〕.
const mockTag = (lang: string) => `〔mock ${lang}〕`

const MOCK_SUMMARY: Record<string, (title: string, channel: string) => string> = {
  zh: (t, ch) => `（模拟摘要）这段视频来自「${ch}」，讲的是《${t}》。接入真实模型后，这里是两句话的中文摘要。`,
  'zh-Hant': (t, ch) => `（模擬摘要）這段影片來自「${ch}」，講的是《${t}》。接上真實模型後，這裡是兩句話的繁體中文摘要。`,
  en: (t, ch) => `(mock summary) This talk from ${ch} covers “${t}”. A real model writes a two-sentence summary here once one is configured.`,
}

function lastUser(r: CompleteReq) {
  return [...r.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
}

/** Glossary lines of a prompt: "- matched (term) → rendering [note]" -> [source spellings, rendering]. */
function promptGlossary(u: string): [string[], string][] {
  const out: [string[], string][] = []
  for (const m of u.matchAll(/^- (.+?) → (.+?)(?: \[.*\])?$/gm)) {
    const src = m[1].split(/ \(|\)$/).map((x) => x.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()).filter(Boolean)
    out.push([src, m[2]])
  }
  return out
}

function mockText(r: CompleteReq): string {
  const u = lastUser(r)
  const lang = r.lang ?? 'en'
  switch (r.task) {
    case 'translate': {
      // the numbered block after "LINES:". Each line keeps its text, plus ⟦rendering⟧ for the glossary terms the prompt gave it,
      // so a curl shows the terms really reached the model.
      const block = u.split(/^LINES:\s*$/m)[1] ?? u
      const nums = block.split('\n').filter((l) => /^\[\d+\]/.test(l.trim()))
      const parsed = parseNumbered(nums.join('\n'), nums.length)
      const gloss = promptGlossary(u.split(/^LINES:\s*$/m)[0] ?? '')
      return numberLines(
        parsed.map((t) => {
          const plain = (t ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
          const used = gloss.filter(([src]) => src.some((x) => plain.includes(x))).map(([, to]) => `⟦${to}⟧`)
          return `${mockTag(lang)}${t ?? ''}${used.length ? ` ${used.join('')}` : ''}`
        }),
      )
    }
    case 'titles': {
      const block = u.split(/^LINES:\s*$/m)[1] ?? u
      return block
        .split('\n')
        .filter((l) => /^\[\d+\]/.test(l.trim()))
        .map((l) => {
          const m = /^(\[\d+\])\s*(.*)$/.exec(l.trim())!
          return `${m[1]} ${m[2]
            .split(' ||| ')
            .map((x) => `${mockTag(lang)}${x}`)
            .join(' ||| ')}`
        })
        .join('\n')
    }
    case 'summary': {
      const title = /^Title: (.*)$/m.exec(u)?.[1] ?? 'this video'
      const channel = /^Channel: (.*)$/m.exec(u)?.[1] ?? 'the channel'
      return (MOCK_SUMMARY[lang] ?? ((t, ch) => `${mockTag(lang)}${MOCK_SUMMARY.en(t, ch)}`))(title, channel)
    }
    case 'ask_video': {
      const stamps = [...u.matchAll(TS_CITE_RE)].map((m) => m[0])
      const q = /^QUESTION: (.*)$/m.exec(u)?.[1] ?? ''
      if (!stamps.length) return `(mock) There is no transcript for this video, so this answer only uses the title and description. You asked: “${q}”.`
      const a = stamps[Math.min(1, stamps.length - 1)]
      const b = stamps[Math.floor(stamps.length / 2)]
      if (lang === 'zh' || lang === 'zh-Hant') return `（模拟回答）你问的是「${q}」。这段在开头 ${a} 谈到了这一点，后面 ${b} 又展开了。`
      return `${lang === 'en' ? '' : mockTag(lang)}(mock) You asked: “${q}”. The talk touches on it early on ${a} and comes back to it at ${b}.`
    }
    case 'agent':
      return mockAgentReply(r.messages, lang)
    default:
      return '(mock) ok'
  }
}

/** The offline mock. AI_MOCK_DELAY_MS (dev only, a --var for wrangler dev) waits that long per call and streams the reply
 *  in small pieces over about the same time, so the live progress and the streamed answer can be seen without a model. */
function mockProvider(delayMs = 0): Provider {
  return {
    name: 'mock',
    model: 'mock',
    async complete(r) {
      const text = mockText(r)
      if (delayMs) await sleep(delayMs)
      if (r.onDelta) {
        const pieces = text.match(/[\s\S]{1,6}/g) ?? [text]
        for (const p of pieces) {
          r.onDelta(p)
          if (delayMs) await sleep(Math.max(5, Math.round(delayMs / 60)))
        }
      }
      return { text, inTokens: estTokens(r.system + r.messages.map((m) => m.content).join('\n')), outTokens: estTokens(text), ...(r.onDelta ? { ttft: delayMs } : {}) }
    },
  }
}
const mock = mockProvider()

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|.+\.localhost)$/i
export const isLocalHost = (hostname: string) => LOCAL_HOST.test(hostname)

/** See the header comment for the selection rules. `hostname` is the request's (to detect wrangler dev). */
export function getProvider(env: AiBindings, hostname = ''): Provider {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  const mockDelay = Math.min(10_000, numVar(env.AI_MOCK_DELAY_MS, 0))
  if (mode === 'mock') return mockDelay ? mockProvider(mockDelay) : mock
  if (mode === 'openai' || mode === 'openai-compat') {
    if (!env.AI_API_KEY) throw new AiConfigError('AI_PROVIDER=openai but the AI_API_KEY secret is not set')
    return openAiCompat(env)
  }
  if (mode === 'workers-ai') {
    if (!env.AI) throw new AiConfigError('AI_PROVIDER=workers-ai but there is no "ai" binding')
    return workersAi(env)
  }
  if (isLocalHost(hostname)) return mockDelay ? mockProvider(mockDelay) : mock
  if (env.AI_API_KEY) return openAiCompat(env)
  if (env.AI) return workersAi(env)
  throw new AiConfigError('no AI provider: add the "ai" binding (Workers AI) or set the AI_API_KEY secret')
}

/** A cache entry written by the mock must not be served once a real provider is configured. */
export const usableCache = (cachedModel: string | null | undefined, p: Provider) => !((cachedModel === 'mock' || cachedModel === 'fixture') && p.name !== 'mock')
