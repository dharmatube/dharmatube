// Agent tool protocol. The model replies with ONE JSON value:
//   {"tool": "<name>", "args": {...}}   a library lookup,
//   [{"tool": …}, {"tool": …}]          several lookups at once (run side by side), or
//   {"headline": "…", "final": "…", "blocks": […], "next": ["…"], "names": ["…"]}   the answer: a one-sentence direct
//                                       answer, the body, structured parts (raw here; answer.ts checks them), follow-up
//                                       questions, and the teachers / texts / subjects it is about (all but "final" optional;
//                                       a bare {"final": "…"} is still an answer).
// Workers AI function calling differs per model, so the protocol lives in the prompt and this parser is
// forgiving on purpose: <think> blocks (closed, unclosed, or only a closing tag), code fences, prose
// around the JSON, raw newlines inside strings, trailing commas, OpenAI / ReAct style key names, args as a
// JSON string, flattened args, arrays of calls (first one wins), a final cut off by max_tokens, and plain
// text (treated as the final answer).
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

export type ToolCall = { tool: string; args: Record<string, unknown> }
export type AgentReply =
  | { kind: 'tool'; tool: string; args: Record<string, unknown>; more?: ToolCall[] }
  | { kind: 'final'; text: string; headline?: string; next?: string[]; names?: string[]; blocks?: unknown }

const strList = (v: unknown, max: number): string[] | undefined => {
  if (!Array.isArray(v)) return undefined
  const out = v.filter((x): x is string => typeof x === 'string').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)
  return out.length ? [...new Set(out)].slice(0, max) : undefined
}
/** The optional parts of an answer object. */
function extras(v: Record<string, unknown>): { headline?: string; next?: string[]; names?: string[]; blocks?: unknown } {
  const h = typeof v.headline === 'string' ? v.headline.trim() : ''
  const next = strList(v.next ?? v.follow_ups ?? v.followups ?? v.suggestions, 3)
  const names = strList(v.names ?? v.entities, 8)
  const blocks = v.blocks ?? v.components
  return { ...(h ? { headline: h } : {}), ...(next ? { next } : {}), ...(names ? { names } : {}), ...(blocks != null ? { blocks } : {}) }
}

/** Drop model reasoning: <think>…</think>, an unclosed <think> (cut off mid-thought), or text before a lone </think>. */
export function stripThink(s: string): string {
  let t = s.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const close = t.toLowerCase().lastIndexOf('</think>')
  if (close >= 0) t = t.slice(close + '</think>'.length) // Qwen3 templates sometimes open the tag in the prompt
  t = t.replace(/<think>[\s\S]*$/i, '')
  return t.trim()
}

/** Remove ``` fences (keeping their content). */
const unfence = (s: string) => s.replace(/```[a-zA-Z]*\s*\n?/g, '').replace(/```/g, '')

/**
 * Balanced {...} / [...] spans in the text, outermost first, in order. Strings and escapes are respected.
 * An unterminated span (output cut off) is returned up to the end of the text, then scanning resumes inside it.
 */
export function jsonSpans(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const start = text.slice(i).search(/[{[]/)
    if (start < 0) break
    const s = i + start
    let depth = 0
    let inStr = false
    let esc = false
    let end = -1
    for (let j = s; j < text.length; j++) {
      const ch = text[j]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end < 0) {
      out.push(text.slice(s)) // cut off: still worth a try (and keep looking for complete spans inside it)
      i = s + 1
      continue
    }
    out.push(text.slice(s, end + 1))
    i = end + 1
  }
  return out
}

/** Escape raw control characters inside strings and drop trailing commas: the two common model JSON slips. */
export function repairJson(s: string): string {
  let out = ''
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) {
        esc = false
        out += ch
        continue
      }
      if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      else if (ch === '\n') {
        out += '\\n'
        continue
      } else if (ch === '\r') continue
      else if (ch === '\t') {
        out += '\\t'
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') inStr = true
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function tryParse(span: string): unknown {
  for (const cand of [span, repairJson(span)]) {
    try {
      return JSON.parse(cand)
    } catch {
      /* next */
    }
  }
  return undefined
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export const normTool = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/^functions?[.:]/, '')
    .replace(/[\s-]+/g, '_')
    .replace(/\(\)$/, '')

const FINAL_KEYS = ['final', 'final_answer', 'answer', 'response', 'reply']
const TOOL_KEYS = ['tool', 'tool_name', 'name', 'function', 'action']
const ARG_KEYS = ['args', 'arguments', 'parameters', 'params', 'input', 'action_input', 'tool_input']

function asText(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (isObj(v)) {
    for (const k of ['text', 'answer', 'content', 'message']) if (typeof v[k] === 'string') return v[k] as string
  }
  return null
}

function asArgs(v: unknown): Record<string, unknown> | null {
  if (isObj(v)) return v
  if (typeof v === 'string') {
    const p = tryParse(v.trim())
    if (isObj(p)) return p
    if (v.trim()) return { query: v.trim() } // ReAct: "action_input": "metta basics"
  }
  return null
}

/**
 * One parsed JSON value -> a reply, or null if it is neither a tool call nor a final answer.
 * "tool"/"tool_name" always mean a call; the looser "name"/"function"/"action" only when an args key is
 * present or the name is a known tool (so a JSON fact like {"name": "Plum Village"} inside prose is not a call).
 */
function fromValue(v: unknown, known?: Set<string>): AgentReply | null {
  if (Array.isArray(v)) {
    // several calls at once: the first is the reply, the rest ride along in `more` (a final inside wins only if first)
    let first: AgentReply | null = null
    const more: ToolCall[] = []
    for (const x of v) {
      const r = fromValue(x, known)
      if (!r) continue
      if (!first) first = r
      else if (r.kind === 'tool' && first.kind === 'tool') more.push({ tool: r.tool, args: r.args }, ...(r.more ?? []))
    }
    if (first?.kind === 'tool' && more.length) return { ...first, more: [...(first.more ?? []), ...more] }
    return first
  }
  if (!isObj(v)) return null
  // wrappers: {"tool_call": {...}}, {"function_call": {...}}, {"tool_calls": [...]}, {"function": {"name", "arguments"}}
  for (const k of ['tool_call', 'function_call', 'tool_calls', 'call']) {
    if (k in v) {
      const r = fromValue(v[k], known)
      if (r) return r
    }
  }
  if (isObj(v.function) && typeof v.function.name === 'string') return fromValue(v.function, known)
  for (const k of FINAL_KEYS) {
    const t = asText(v[k])
    if (t != null) return { kind: 'final', text: t, ...extras(v) }
  }
  // a headline with no body ({"headline": "Hi! …"}) is a complete short answer
  if (typeof v.headline === 'string' && v.headline.trim() && !TOOL_KEYS.some((k) => typeof v[k] === 'string')) return { kind: 'final', text: '', ...extras(v) }
  for (const k of TOOL_KEYS) {
    if (typeof v[k] !== 'string' || !v[k]) continue
    const tool = normTool(v[k] as string)
    const strict = k === 'tool' || k === 'tool_name'
    const hasArgs = ARG_KEYS.some((a) => a in v)
    const isFinalName = tool === 'final' || tool === 'final_answer' || tool === 'answer'
    if (!strict && !hasArgs && !isFinalName && !(known?.has(tool) ?? false)) continue
    let args: Record<string, unknown> | null = null
    for (const a of ARG_KEYS) {
      if (a in v) {
        args = asArgs(v[a])
        if (args) break
      }
    }
    if (!args) {
      // flattened: {"tool": "search_videos", "query": "…"}
      args = {}
      for (const [key, val] of Object.entries(v)) if (key !== k) args[key] = val
    }
    if (isFinalName) {
      const t = asText(args.text ?? args.answer ?? args.query ?? args.final ?? '')
      return { kind: 'final', text: t ?? '' }
    }
    return { kind: 'tool', tool, args }
  }
  return null
}

/** A final answer cut off by max_tokens: {"headline": "…", "final": "text… (no closing quote/brace). */
function truncatedFinal(text: string): string | null {
  const m = /^\s*\{\s*(?:"headline"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"(?:final|final_answer|answer)"\s*:\s*"([\s\S]*)$/.exec(text)
  if (!m) return null
  let body = m[1].replace(/\s*\}\s*$/, '')
  // the body string closed and a later key ("blocks", "next") was cut off: keep the string only
  for (let i = 0, esc = false; i < body.length; i++) {
    if (esc) esc = false
    else if (body[i] === '\\') esc = true
    else if (body[i] === '"') {
      body = body.slice(0, i + 1)
      break
    }
  }
  const tail = /(\\*)("?)$/.exec(body)!
  if (tail[2] && tail[1].length % 2 === 0) body = body.slice(0, -1) // a closing quote, not an escaped one
  else if (!tail[2] && tail[1].length % 2 === 1) body = body.slice(0, -1) // cut inside an escape
  const parsed = tryParse(`"${body}"`)
  return typeof parsed === 'string' ? parsed : body.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
}

/** Parse one model reply. Never throws: anything that is not a recognizable tool call is the final answer. */
export function parseAgentReply(raw: string, known?: Set<string>): AgentReply {
  const text = stripThink(String(raw ?? ''))
  const body = unfence(text).trim()
  for (const span of jsonSpans(body)) {
    const v = tryParse(span)
    if (v === undefined) continue
    const r = fromValue(v, known)
    if (r) return r.kind === 'final' ? { ...r, text: r.text.trim() } : r
  }
  const cut = truncatedFinal(body)
  if (cut != null) {
    const h = /^\s*\{\s*"headline"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body)?.[1]
    const headline = h != null ? (tryParse(`"${h}"`) as string | undefined) : undefined
    return { kind: 'final', text: cut.trim(), ...(typeof headline === 'string' && headline.trim() ? { headline: headline.trim() } : {}) }
  }
  return { kind: 'final', text: body }
}

/** The canonical way to echo a tool call back into the conversation (assistant turn). */
export const toolCallJson = (tool: string, args: Record<string, unknown>) => JSON.stringify({ tool, args })
