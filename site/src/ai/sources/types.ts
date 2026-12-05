// Outside sources for the curator: places beyond the library that can answer what the videos cannot (dates, news, who
// runs a monastery now) or that hold text the videos do not (a sutra corpus, a glossary, a directory). The library
// stays first: a source is a tool the curator MAY call, at most once per question, and every fact it brings is cited
// with its own mark ([w:A]) and shown apart from the library's videos.
//
// One source today: the live web (web.ts, DeepSeek's server-side web search). docs/SOURCES.md says how to add another
// (SuttaCentral, CBETA, a monastery directory …): implement `Source`, add it to SOURCES in index.ts, and it is offered
// to the curator as its own tool, capped, mocked offline and filtered like the web. A source that is only a list of
// trusted sites goes in `prefer` instead, and the web search leans on it.
//
// No runtime imports here (types only), so node runs the tests directly.
import type { AiBindings } from '../types'

/** A cited page as a card: publisher name, page title, date (YYYY-MM-DD) when the source gives one, its letter (the
 *  [w:A] marks in the answer), pref = a site we prefer, source = which Source found it ("web"). */
export type SourceCite = { url: string; title: string; site: string; date?: string; letter?: string; pref?: boolean; source: string }

export type SourceReason = 'off' | 'cap' | 'error' | 'timeout' | 'empty'

/** What one call to a source brings back. Never thrown: ok false + reason when off, capped, failed or empty. */
export type SourceAnswer = {
  ok: boolean
  reason?: SourceReason
  /** plain text for logs and tests */
  text: string
  /** the text with [w:A] marks after the facts each cite supports: what the curator reads */
  marked?: string
  cites: SourceCite[]
  /** the queries the source ran (shown as the step: "checked the web for …") */
  queries?: string[]
  /** billed upstream calls (searches + page reads), counted against the source's daily cap */
  calls: number
  inTokens: number
  outTokens: number
  ms: number
  mock?: boolean
}

/** One request's context for a source. */
export type SourceCtx = {
  /** the UI language code and its name for prompts */
  lang: string
  langName: string
  /** the viewer's messages in this conversation, oldest first (the last one is the question) */
  userTexts: string[]
  /** the chat provider is the mock: every source is the mock too (offline, zero spend) */
  mock?: boolean
  /** the request came to a local host: no key -> mock instead of off */
  local?: boolean
  now?: number
  fetch?: typeof fetch
  /** hosts other sources trust, host -> name (index.ts preferredHosts): the web search leans on them */
  prefer?: Record<string, string>
}

export type SourceArgs = { query: string; url?: string }

export type SourceEnv = Pick<AiBindings, 'RL' | 'DEEPSEEK_API_KEY' | 'WEB_DAILY_CALLS' | 'WEB_MODEL' | 'WEB_ENABLED'>

export interface Source {
  /** short id, also the `source` of its cites: "web", later e.g. "suttacentral" */
  id: string
  /** the tool name the curator calls it by */
  tool: string
  /** the tool's line in the prompt's TOOLS section: `name {args}  what it returns` */
  brief: string
  /** one line for the prompt: when to use it (and when not) */
  when: string
  /** hosts this source trusts, host -> name; the web search prefers them (index.ts preferredHosts) */
  prefer?: Record<string, string>
  /** live: real calls · mock: offline stand-in · off: not offered at all */
  mode(env: SourceEnv, o: { mock?: boolean; local?: boolean }): 'live' | 'mock' | 'off'
  /** false when today's cap is used up (the tool is then not offered) */
  open(env: SourceEnv, now?: number): Promise<boolean>
  /** normalize the model's loose args */
  normalize(a: Record<string, unknown>): SourceArgs
  ask(env: SourceEnv, args: SourceArgs, ctx: SourceCtx): Promise<SourceAnswer>
}

/** A source for one request: asked at most once, its answer kept. */
export type SourceHook = {
  readonly source: Source
  /** null when it was already asked for this question */
  ask(a: SourceArgs): Promise<SourceAnswer | null>
  readonly result: SourceAnswer | null
}
