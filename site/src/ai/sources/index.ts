// The outside sources the curator may use, and their per-request hooks. See types.ts for the interface and
// docs/SOURCES.md for adding one. Today: the web only.
//   SOURCES            every source, in prompt order
//   sourceHooks()      the sources offered for one request (mode not off, under today's cap), each asked at most once;
//                      letters run on across sources (web A–C, the next source D…), so every [w:X] mark is unique
//   preferredHosts()   hosts every source trusts: the web search prefers them
// Runtime imports: the sources (pure); tests load them through ../test-setup.mjs.
import type { Source, SourceAnswer, SourceCtx, SourceEnv, SourceHook } from './types'
import { WEB_SOURCE } from './web'

export const SOURCES: Source[] = [WEB_SOURCE]

/** host -> name, from every source's `prefer`. */
export function preferredHosts(list: Source[] = SOURCES): Record<string, string> {
  return Object.assign({}, ...list.map((s) => s.prefer ?? {}))
}

/** Re-letter one answer's cites from `start` (0 = A) and rewrite its [w:X] marks to match. */
export function relabel(a: SourceAnswer, start: number): SourceAnswer {
  if (!start || !a.cites.length) return a
  const map = new Map<string, string>()
  const cites = a.cites.map((c, i) => {
    const l = String.fromCharCode(65 + start + i)
    if (c.letter) map.set(c.letter, l)
    return { ...c, letter: l }
  })
  const marked = (a.marked ?? '').replace(/\[w:([A-Z])\]/g, (m, x) => (map.has(x) ? `[w:${map.get(x)}]` : ''))
  return { ...a, cites, marked }
}

/**
 * The sources open for this request, by tool name. Empty map = none offered (all off, or every cap used up).
 * `list` defaults to SOURCES (tests pass their own).
 */
export async function sourceHooks(env: SourceEnv, ctx: SourceCtx, list: Source[] = SOURCES): Promise<Map<string, SourceHook>> {
  const out = new Map<string, SourceHook>()
  const shared = { letters: 0 }
  const prefer = { ...preferredHosts(list), ...(ctx.prefer ?? {}) }
  for (const source of list) {
    const mode = source.mode(env, ctx)
    if (mode === 'off') continue
    if (mode === 'live' && !(await source.open(env, ctx.now).catch(() => false))) continue
    let result: SourceAnswer | null = null
    let asked = false
    out.set(source.tool, {
      source,
      get result() {
        return result
      },
      async ask(a) {
        if (asked) return null
        asked = true
        const r = relabel(await source.ask(env, a, { ...ctx, prefer }), shared.letters)
        shared.letters += r.cites.length
        result = r
        return r
      },
    })
  }
  return out
}
