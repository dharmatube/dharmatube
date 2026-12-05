// Streaming for /api/agent, the pure part (no imports, only erasable TypeScript: node runs src/ai/agent.test.mjs on it).
//   encodeEvent   one event = one JSON line (text/event-stream + no-transform so Cloudflare neither
//                 buffers nor compresses; the body stays NDJSON; a ":" padding line goes first)
//   FinalStream   reads a model reply as it streams and passes on the text of its "headline" and "final" strings as they
//                 grow, so the answer appears token by token while the reply is still JSON ({"headline": …, "final": …,
//                 "blocks": […], "next": […]}); a tool call ({"tool": …}) or anything else emits nothing. Each element of
//                 the "blocks" array is handed on as raw JSON the moment it closes (the caller checks it, answer.ts), so
//                 the components appear one by one after the body
//   sseData       one "data:" payload of a model stream (Workers AI {response} / OpenAI {choices[].delta}) -> text, usage
//   textChunks    a finished answer in sentence-sized pieces (when the reply could not be streamed as it came)

export const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
}
/** A comment line first (":" = ignored by the client): some proxies hold the first few KB; this pushes the first event out. */
export const SSE_PAD = `:${' '.repeat(2048)}\n`
/** One event line: the object plus ms since the request started. Line breaks inside strings are escaped by JSON. */
export const encodeEvent = (o: Record<string, unknown>, t0?: number) => `${JSON.stringify(t0 == null ? o : { ...o, ms: Date.now() - t0 })}\n`

/** One stream line back into an event (":" padding and blank lines -> null; a "data:" prefix is tolerated). */
export function decodeEvent(line: string): Record<string, unknown> | null {
  const data = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
  if (!data.startsWith('{')) return null
  try {
    return JSON.parse(data) as Record<string, unknown>
  } catch {
    return null
  }
}

export type Field = 'headline' | 'final'
const STREAM_KEYS: Record<string, Field> = { headline: 'headline', final: 'final', final_answer: 'final', answer: 'final' }
const TOOLISH = new Set(['tool', 'tool_name', 'tool_call', 'tool_calls', 'function', 'function_call', 'action', 'name', 'call', 'args', 'arguments'])

/**
 * Incremental reader of one model reply. push(chunk) as the model streams; `on(field, text)` gets the decoded new text of
 * the "headline" and "final" strings (JSON escapes resolved, \uXXXX waited for). A leading <think>…</think> and a ```json
 * fence are skipped. The reply is "off" (nothing more is emitted) when it is not a JSON object or when a tool key comes
 * before any answer text. `emitted` holds what was passed on, so the caller can tell whether the finished, fully parsed
 * answer was streamed whole.
 */
export class FinalStream {
  private buf = ''
  private i = 0
  private st: 'pre' | 'obj' | 'key' | 'colon' | 'value' | 'str' | 'skip' | 'prim' | 'off' | 'end' = 'pre'
  private key = ''
  private field: Field | null = null
  private depth = 0
  private inStr = false
  private esc = false
  emitted: Record<Field, string> = { headline: '', final: '' }
  /** raw JSON of each "blocks" element seen so far */
  blocks: string[] = []
  private skipKey = ''
  private elemStart = -1
  private on: (field: Field, text: string) => void
  private extra: { block?(raw: string, i: number): void; blocksStart?(): void }
  constructor(on: (field: Field, text: string) => void, extra: { block?(raw: string, i: number): void; blocksStart?(): void } = {}) {
    this.on = on
    this.extra = extra
  }

  get state() {
    return this.st
  }
  /** true once a tool key was seen first, or the reply is not an object: this reply is not streamed */
  get off() {
    return this.st === 'off'
  }

  push(chunk: string) {
    this.buf += chunk
    const out: Partial<Record<Field, string>> = {}
    const newBlocks: string[] = []
    let blocksStarted = false
    const b = this.buf
    let i = this.i
    scan: while (i < b.length) {
      const ch = b[i]
      switch (this.st) {
        case 'pre': {
          if (/\s/.test(ch)) {
            i++
            break
          }
          const rest = b.slice(i)
          if (rest.startsWith('<')) {
            if ('<think>'.startsWith(rest.slice(0, 7)) && rest.length < 7) break scan // wait for more
            if (rest.startsWith('<think>')) {
              const end = rest.indexOf('</think>')
              if (end < 0) break scan
              i += end + '</think>'.length
              break
            }
            this.st = 'off'
            break scan
          }
          if (rest.startsWith('`')) {
            if (rest.length < 3) break scan
            if (!rest.startsWith('```')) {
              this.st = 'off'
              break scan
            }
            const nl = rest.indexOf('\n')
            if (nl < 0) break scan
            i += nl + 1
            break
          }
          if (ch === '{') {
            this.st = 'obj'
            i++
            break
          }
          this.st = 'off'
          break scan
        }
        case 'obj':
          if (/[\s,]/.test(ch)) i++
          else if (ch === '"') {
            this.st = 'key'
            this.key = ''
            this.esc = false
            i++
          } else if (ch === '}') {
            this.st = 'end'
            i++
          } else {
            this.st = 'off'
            break scan
          }
          break
        case 'key':
          if (this.esc) {
            this.key += ch
            this.esc = false
          } else if (ch === '\\') this.esc = true
          else if (ch === '"') this.st = 'colon'
          else this.key += ch
          i++
          break
        case 'colon':
          if (/\s/.test(ch)) i++
          else if (ch === ':') {
            const k = this.key.trim().toLowerCase()
            if (TOOLISH.has(k) && !this.emitted.headline && !this.emitted.final) {
              this.st = 'off'
              break scan
            }
            this.field = STREAM_KEYS[k] ?? null
            this.skipKey = k
            if (k === 'blocks') blocksStarted = true
            this.st = 'value'
            i++
          } else {
            this.st = 'off'
            break scan
          }
          break
        case 'value':
          if (/\s/.test(ch)) i++
          else if (ch === '"') {
            this.st = 'str'
            this.esc = false
            i++
          } else if (ch === '{' || ch === '[') {
            this.st = 'skip'
            this.depth = 1
            this.inStr = false
            this.esc = false
            i++
          } else this.st = 'prim'
          break
        case 'str': {
          if (this.esc) {
            if (ch === 'u') {
              const hex = b.slice(i + 1, i + 5)
              if (hex.length < 4) break scan // wait for the 4 digits
              const code = /^[0-9a-fA-F]{4}$/.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : ''
              this.emit(out, code)
              i += 5
            } else {
              this.emit(out, ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '' : ch === 'b' || ch === 'f' ? '' : ch)
              i++
            }
            this.esc = false
            break
          }
          if (ch === '\\') {
            this.esc = true
            i++
            break
          }
          if (ch === '"') {
            this.st = 'obj'
            this.field = null
            i++
            break
          }
          this.emit(out, ch)
          i++
          break
        }
        case 'skip':
          if (this.inStr) {
            if (this.esc) this.esc = false
            else if (ch === '\\') this.esc = true
            else if (ch === '"') this.inStr = false
          } else if (ch === '"') this.inStr = true
          else if (ch === '{' || ch === '[') {
            this.depth++
            // an element of the "blocks" array starts
            if (this.skipKey === 'blocks' && this.depth === 2 && ch === '{') this.elemStart = i
          } else if (ch === '}' || ch === ']') {
            this.depth--
            if (this.skipKey === 'blocks' && this.depth === 1 && ch === '}' && this.elemStart >= 0) {
              newBlocks.push(b.slice(this.elemStart, i + 1))
              this.elemStart = -1
            }
            if (this.depth === 0) this.st = 'obj'
          }
          i++
          break
        case 'prim':
          if (ch === ',' || ch === '}') this.st = 'obj'
          else i++
          break
        default:
          break scan
      }
    }
    this.i = i
    for (const f of ['headline', 'final'] as Field[]) if (out[f]) this.on(f, out[f]!)
    if (blocksStarted) this.extra.blocksStart?.()
    for (const raw of newBlocks) {
      this.blocks.push(raw)
      this.extra.block?.(raw, this.blocks.length - 1)
    }
  }

  private emit(out: Partial<Record<Field, string>>, s: string) {
    if (!this.field || !s) return
    out[this.field] = (out[this.field] ?? '') + s
    this.emitted[this.field] += s
  }
}

/** One "data:" payload of a model stream -> its text piece and usage (Workers AI {response, usage}; OpenAI-style
 *  {choices:[{delta:{content}}], usage}). Reasoning deltas are ignored. "[DONE]" -> done. */
export function sseData(data: string): { text: string; usage?: { prompt_tokens?: number; completion_tokens?: number }; done?: boolean } {
  const d = data.trim()
  if (!d) return { text: '' }
  if (d === '[DONE]') return { text: '', done: true }
  try {
    const j = JSON.parse(d) as Record<string, any>
    const c = j.choices?.[0]
    const piece = typeof j.response === 'string' ? j.response : typeof c?.delta?.content === 'string' ? c.delta.content : typeof c?.text === 'string' ? c.text : ''
    return { text: piece, ...(j.usage && typeof j.usage === 'object' ? { usage: j.usage } : {}) }
  } catch {
    return { text: '' }
  }
}

/** A finished text in sentence-sized pieces (keeps every character: joining them gives the text back). */
export function textChunks(text: string): string[] {
  const out = text.match(/[^.!?。！？\n]*(?:[.!?。！？]+["”’)\]]*\s*|\n+|$)/g) ?? [text]
  return out.filter((s) => s.length > 0)
}
