// The DharmaTube curator: a small tool loop over the library.
//   safety.ts first: a crisis message gets real-world help and never reaches a model or a tool.
//   model turn -> parseAgentReply -> {"tool"} runs one of tools.ts and feeds "TOOL RESULT …" back,
//                                    {"final"} ends the turn.
//   At most MAX_TOOL_CALLS lookups per question (then the model is told to answer; a model that still asks
//   for a tool gets a deterministic answer built from what was found). Model calls <= MAX_TOOL_CALLS + 1.
// What the answer may contain is checked here, not left to the model:
//   videos       only ids that a tool showed this turn or that were cited earlier in the conversation (re-hydrated from D1, so a
//                forged history cannot inject videos); unknown ids are dropped.
//   timestamps   only moments a tool showed; any other timestamp is removed and the citation stays on the video.
//   quotations   a sentence quoting words the tools did not show is removed (guardQuotes in text.ts).
//   notices      the fixed lines from safety.ts go ahead of the answer, safety first.
//   help lines   only the site gives them: a sentence where the model names a help line or writes a phone-like number not
//                in the hotline data is removed and the official block leads (safety.ts helpTalk); while it streams,
//                HelpStreamGuard keeps such text off the screen. An answer that needed this is handled as distress.
//   distress     the official help line comes first (no headline above it), talks on death and dying never reach the model
//                or the cards (ctx.exclude), nothing is streamed, and no uncited search hits go out as cards.
//   outside      sources/ (the web): offered only when the router opened them and the question is not crisis, distress,
//                a restricted practice or medication; every fact from them keeps its [w:X] mark, marks for letters no source
//                gave are removed, and the cites go out apart from the videos (payload `web`). An answer that turns to help
//                lines afterwards loses its web sentences and cards: the official block is all that leads.
// The answer is a headline (one sentence that answers directly), a body with the citations, and follow-up questions
// (protocol.ts). Routing (route.ts) runs one library search before the first model call for most questions, so the model
// can usually answer in one call. With `on`, the steps, the candidate videos and the answer as it is written go out as
// events (stream.ts; the router's agentStream).
import type { Lang } from '../i18n'
import { etDay } from '../lib/format'
import { localized, videoI18n } from '../lib/db'
import { howUnderstood } from '../lib/reader-first'
import { NO_MORE_TOOLS, TOOL_RESULT_PREFIX } from './agent-mock'
import { AGENT_MAX_TOKENS, agentSystemPrompt, LANG_NAME } from './prompts'
import { parseAgentReply, toolCallJson } from './protocol'
import { findTerms } from './glossary'
import { isTermQuestion, planRoute, type Form } from './route'
import { FinalStream } from './stream'
import type { Msg, Provider } from './provider'
import { hydrate, LIBRARY_COUNT_CAP, libraryCount, thumbUrl, type SeriesCard, type VideoRow } from './retrieve'
import { planSubjects, searchAllQuery, subjectK } from './ask-terms'
import { answerLang, classifyMessage, crisisText, deathTitled, helpBlock, helpLang, helpTalk, HelpStreamGuard, noticesFor, type SafetyFlags } from './safety'
import { dropSentences, guardQuotes, mentionsSubtitles, oneLine, parseVideoCites, plainText } from './text'
import { SOURCE_OFF, SOURCE_TOOLS, TOOL_NAMES, TOOLS, type ToolCtx } from './tools'
import { sourceGate } from './sources/gate'
import type { SourceCite } from './sources/types'

export const MAX_TOOL_CALLS = 3
/** Videos the search before the first model call shows (tools.ts SEARCH_K_MAX caps it). */
export const SEED_K = 14
/** "More in the library": uncited videos the tools showed that are on the question, under the answer, at most. */
export const MORE_MAX = 8
export const MAX_HISTORY = 8
const MAX_USER_CHARS = 600
const MAX_ASSISTANT_CHARS = 1500

export type AgentVideo = {
  video_id: string
  title: string | null
  channel: string | null
  handle: string | null
  school: string | null
  content: string | null
  tradition: string | null
  orig_lang: string | null
  level: number | null
  restricted: boolean
  thumbnail: string
  duration: number | null // seconds
  published_at: string | null
  /** shown as its whole series (tools.ts collapseSeries): the card says "N parts" and opens the series page */
  series?: { id: string; title: string; n: number; href: string }
}
export type LibraryAll = { q: string; n: number | null; href: string }
export type AgentStep = { tool: string; args: Record<string, unknown>; n: number; error?: boolean }
export type AgentCompare = { subject: string; slug: string | null; groups: { tradition: string; total: number; videos: AgentVideo[] }[] }
export type AgentResult = {
  /** headline + body as one text (JSON clients, the conversation history) */
  answer: string
  /** one sentence that answers directly ('' when the model gave none) */
  headline?: string
  /** the rest of the answer, citations included; safety notices first */
  body?: string
  /** follow-up questions in the viewer's language (≤ 3) */
  next?: string[]
  /** the answer's form: answer | watch (videos lead) | path (an order to watch in) */
  kind?: Form
  videos: AgentVideo[]
  steps: AgentStep[]
  cited: boolean
  calls: number // model calls
  inTokens: number
  outTokens: number
  embedTokens: number
  usedProfile: boolean // recommend ran (personal: never cached)
  degraded?: boolean // answer assembled by the server (model failed or would not finish)
  safety?: 'crisis' | 'distress' // help lines lead this answer: the page shows them apart
  compare?: AgentCompare
  /** invented quotations removed from the model's answer */
  quotesRemoved?: number
  /** pages an outside source (the web) brought, lettered as the [w:X] marks in the answer; shown apart from the videos */
  web?: SourceCite[]
  /** "More in the library": videos the tools showed on the question that the answer does not cite (≤ MORE_MAX) */
  more?: AgentVideo[]
  /** "See all N": the library search for the question's subject; n = keyword matches counted (null: not counted) */
  all?: LibraryAll
  /** tokens and billed calls the outside sources spent (charged to the daily AI budget by the router) */
  sourceTokens?: number
  sourceCalls?: number
}

/** One event of a streamed answer (router.ts agentStream encodes it). */
export type AgentEvent = { t: string } & Record<string, unknown>

/** Thrown when the first model call fails: nothing to fall back on. Carries tokens already spent. */
export class AgentError extends Error {
  tokens: number
  constructor(cause: unknown, tokens: number) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.tokens = tokens
  }
}

export const toAgentVideo = (v: VideoRow, lang: string = 'en', i18n?: Awaited<ReturnType<typeof videoI18n>>, series?: SeriesCard): AgentVideo => ({
  video_id: v.video_id,
  title: localized(v, lang, i18n).title,
  channel: v.channel_name,
  handle: v.channel_handle,
  school: v.school,
  content: v.content,
  tradition: v.tradition,
  orig_lang: v.orig_lang,
  level: v.level,
  restricted: !!v.restricted,
  thumbnail: thumbUrl(v),
  duration: v.duration_sec,
  published_at: v.published_at,
  ...(series ? { series: { id: series.id, title: series.title, n: series.n, href: `/series/${encodeURIComponent(series.id)}` } } : {}),
})

const VREF = /\[v:([A-Za-z0-9_-]{11})(?:@(\d{1,3}(?::\d{1,2}){1,2}))?\]/g

/** Trim, drop leading assistant turns, merge consecutive same-role turns, keep the last MAX_HISTORY + the question. */
export function normalizeMessages(raw: Msg[]): Msg[] {
  const out: Msg[] = []
  for (const m of raw) {
    const content = String(m.content ?? '').trim().slice(0, m.role === 'user' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS)
    if (!content) continue
    if (!out.length && m.role !== 'user') continue
    const prev = out[out.length - 1]
    if (prev && prev.role === m.role) prev.content = `${prev.content}\n\n${content}`.slice(0, MAX_ASSISTANT_CHARS)
    else out.push({ role: m.role, content })
  }
  let tail = out.slice(-(MAX_HISTORY + 1))
  while (tail.length && tail[0].role !== 'user') tail = tail.slice(1)
  return tail
}

/** A talk on death, dying, suicide, rebirth or letting go of everything, by any of its titles (kept from people in distress). */
export const aboutDeath = (r: Pick<VideoRow, 'title' | 'title_en' | 'title_zh'>) => deathTitled([r.title, r.title_en, r.title_zh].filter(Boolean).join('\n'))

/** Glossary terms and texts named in a question (any language), longest and surest first, at most 2: the spellings as typed. */
export function glossaryTermsIn(question: string): string[] {
  const hits = findTerms([question], 'en', 4, { anyLang: true }).filter((h) => !h.weak && h.kind !== 'teacher')
  return [...new Set(hits.map((h) => h.matched))].slice(0, 2)
}

/** A crisis message gets this and nothing else: no model, no tools, no quota, nothing cached. */
export function crisisResult(text: string, uiLang: string): AgentResult {
  return { answer: crisisText(helpLang(text, uiLang)), videos: [], steps: [], cited: false, calls: 0, inTokens: 0, outTokens: 0, embedTokens: 0, usedProfile: false, safety: 'crisis' }
}

async function profileLine(ctx: ToolCtx): Promise<string | null> {
  const p = ctx.profile
  if (!p) return null
  const ids = p.channels.slice(0, 6).map((c) => c.id)
  let names: string[] = []
  if (ids.length) {
    const r = await ctx.db
      .prepare(`SELECT channel_id, name, handle FROM channels WHERE channel_id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(ids))
      .all<{ channel_id: string; name: string | null; handle: string | null }>()
      .catch(() => ({ results: [] as { channel_id: string; name: string | null; handle: string | null }[] }))
    const by = new Map((r.results ?? []).map((x) => [x.channel_id, x.name ?? x.handle ?? '']))
    names = ids.map((id) => by.get(id) ?? '').filter(Boolean)
  }
  const parts = [
    names.length ? `likes channels ${names.join(', ')}` : '',
    p.entities.length ? `topics ${p.entities.slice(0, 6).map((e) => e.slug).join(', ')}` : '',
    p.recent.length ? `watched ${p.recent.length} videos recently` : '',
  ].filter(Boolean)
  return parts.length ? `${parts.join('; ')}. Use recommend for personal picks; do not mention this unless it helps.` : null
}

/** Ids cited in earlier assistant turns: re-hydrate, allow, and spell out titles so follow-ups make sense. */
async function annotateHistory(msgs: Msg[], ctx: ToolCtx): Promise<Msg[]> {
  const refs = msgs.filter((m) => m.role === 'assistant').flatMap((m) => [...m.content.matchAll(VREF)])
  const ids = [...new Set(refs.map((x) => x[1]))].slice(0, 40)
  if (!ids.length) return msgs
  const rows = await hydrate(ctx.db, ids)
  // an earlier answer cannot bring a restricted (or this turn's excluded) video back in
  for (const [id, r] of rows) if (r.restricted || ctx.exclude?.(r)) rows.delete(id)
  for (const r of rows.values()) ctx.seen.set(r.video_id, r)
  for (const x of refs) if (x[2] && rows.has(x[1])) ctx.moments.add(`${x[1]}@${x[2]}`)
  return msgs.map((m) => {
    if (m.role !== 'assistant') return m
    const cited = [...new Set([...m.content.matchAll(VREF)].map((x) => x[1]))].map((id) => rows.get(id)).filter((r): r is VideoRow => !!r)
    if (!cited.length) return m
    const list = cited.map((r) => `[v:${r.video_id}] ${oneLine(r.title ?? '').slice(0, 80)} — ${oneLine(r.channel_name ?? '')}`).join('; ')
    return { role: m.role, content: `${m.content}\n(Videos cited above: ${list})` }
  })
}

const FALLBACK: Record<string, { none: string; head: string }> = {
  en: { none: 'I could not put an answer together this time. Try asking another way, or browse the library by tradition.', head: 'Here is what I found in the library:' },
  zh: { none: '这次没能整理出回答。换个说法再问一次，或者按传承逛逛片库。', head: '我在片库里找到了这些：' },
  'zh-Hant': { none: '這次沒能整理出回答。換個說法再問一次，或者按傳承逛逛片庫。', head: '我在片庫裡找到了這些：' },
  ja: { none: '今回はうまくお答えできませんでした。聞き方を変えるか、伝統ごとに動画を見てみてください。', head: 'ライブラリで見つかったものです：' },
  ko: { none: '이번에는 답을 정리하지 못했습니다. 다르게 물어보시거나 전통별로 둘러보세요.', head: '자료실에서 찾은 영상입니다:' },
  vi: { none: 'Lần này tôi chưa trả lời được. Hãy hỏi theo cách khác hoặc xem thư viện theo từng truyền thống.', head: 'Đây là những gì tôi tìm thấy trong thư viện:' },
  th: { none: 'ครั้งนี้ยังตอบไม่ได้ ลองถามอีกแบบ หรือดูคลังตามสายการปฏิบัติ', head: 'สิ่งที่พบในคลังวิดีโอ:' },
  es: { none: 'Esta vez no pude armar una respuesta. Pregunta de otra manera o explora la biblioteca por tradición.', head: 'Esto es lo que encontré en la biblioteca:' },
}

function fallbackAnswer(ids: string[], ctx: ToolCtx, lang: string): string {
  const s = FALLBACK[lang] ?? FALLBACK.en
  const rows = ids.map((id) => ctx.seen.get(id)).filter((r): r is VideoRow => !!r).slice(0, 6)
  if (!rows.length) return s.none
  return [s.head, ...rows.map((r, i) => `${i + 1}. ${oneLine(localized(r, lang).title ?? r.video_id).slice(0, 100)} [v:${r.video_id}]`)].join('\n')
}

/** "See all N in the library": the subject's search page, with the keyword index's count when the search is compact
 *  (a teacher, a text, a topic: one bounded doclist count); a whole sentence gets the link without a number. */
async function libraryAll(ctx: ToolCtx, question: string, lang: string): Promise<LibraryAll | null> {
  const { q, compact } = searchAllQuery(question, lang)
  if (!q) return null
  const n = compact ? await libraryCount(ctx.db, q, LIBRARY_COUNT_CAP) : null
  if (n === 0) return null
  return { q, n, href: `/search?q=${encodeURIComponent(q)}` }
}

const nudge = (left: number, lang: string) =>
  left > 0
    ? `Lookups left: ${left}. Reply with ONE JSON object: {"tool": …} or the answer {"headline": …, "final": …, "next": […]}.`
    : `${NO_MORE_TOOLS}. Reply now with the answer {"headline": "…", "final": "…", "next": ["…"]} in ${LANG_NAME[lang] ?? 'English'}, using only the videos above.`

/** Up to 3 follow-up questions: plain one-liners, no citations, no duplicates of the question. */
function cleanNext(list: string[] | undefined, question: string): string[] {
  const q = question.trim().toLowerCase()
  return (list ?? [])
    .map((x) => oneLine(plainText(x).replace(/\[v:[^\]]*\]/g, '')).slice(0, 120))
    .filter((x) => x.length >= 3 && x.toLowerCase() !== q)
    .slice(0, 3)
}

export async function runAgent(p: Provider, ctx: ToolCtx, input: { messages: Msg[]; lang: Lang; on?: (ev: AgentEvent) => void }): Promise<AgentResult> {
  const on = input.on
  const emit = (ev: AgentEvent) => {
    try {
      on?.(ev)
    } catch {
      /* a closed stream: the answer still completes */
    }
  }
  const msgs = normalizeMessages(input.messages)
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw new Error('agent: the last message must be from the user')
  const question = msgs[msgs.length - 1].content
  const flags: SafetyFlags = classifyMessage(question)
  if (flags.crisis) return crisisResult(question, input.lang)
  // restricted videos never reach the curator (tools.ts load); a how-to question on such a practice gets the fixed note and
  // public introductory talks. In distress, talks on death and dying are kept from the curator and the cards too.
  if (flags.distress) ctx.exclude = aboutDeath
  // outside sources only for factual questions (sources/gate.ts): never in distress or low mood, about a practice that
  // needs empowerment, medication, politics, or teaching and doctrine. The router checks the same before opening them.
  if (ctx.sources?.size && !sourceGate(question, flags).ok) ctx.sources = undefined
  const offered = ctx.sources?.size ? [...ctx.sources.values()].map((h) => h.source) : []

  const route = planRoute(question, { followUp: msgs.length > 1 })
  const [convo, pLine] = await Promise.all([annotateHistory(msgs, ctx), profileLine(ctx)])
  // the model is told the form the server chose, so a "watch" answer is a short list and a path is in order
  const system = agentSystemPrompt({ lang: input.lang, today: etDay(new Date(ctx.now)), profileLine: pLine, maxTools: MAX_TOOL_CALLS, form: route.form, flags, sources: offered })
  // the fixed notices speak the language the viewer wrote in, like the answer
  const noticeLang = answerLang(question, input.lang)
  // the lists lead with the language the question is written in (tools.ts readerLang)
  if (noticeLang !== input.lang) ctx.askLang = noticeLang

  emit({ t: 'plan', form: route.form, route: route.route })

  const steps: AgentStep[] = []
  const done = new Set<string>()
  // what the tools showed, and what the viewer said: an answer may repeat their question back to them
  const evidence: string[] = msgs.filter((m) => m.role === 'user').map((m) => m.content)
  let lastIds: string[] = []
  /** every video a lookup showed this turn, in the order shown (the "more in the library" line) */
  const shownIds: string[] = []
  let calls = 0
  let toolCalls = 0
  let inTokens = 0
  let outTokens = 0
  let answer: string | null = null
  let headline = ''
  let nextQs: string[] | undefined
  let degraded = false
  let usedProfile = false
  let stepSeq = 0
  let candidatesSent = false
  let webCites: SourceCite[] = []
  let sourceTokens = 0
  let sourceCalls = 0

  /** One lookup: runs the tool, records the step, feeds the result back to the model. */
  const lookup = async (name: string, rawArgs: Record<string, unknown>) => {
    const tool = TOOLS[name]
    const args = tool ? tool.normalize(rawArgs) : {}
    convo.push({ role: 'assistant', content: toolCallJson(name, args) })
    const id = `s${++stepSeq}`
    let result: string
    const sig = `${name}:${JSON.stringify(args)}`
    if (!tool) {
      result = `${TOOL_RESULT_PREFIX} ${name}: ERROR unknown tool. Tools: ${[...TOOL_NAMES].join(', ')}.`
      steps.push({ tool: name.slice(0, 40), args: {}, n: 0, error: true })
    } else if (SOURCE_TOOLS.has(name) && !ctx.sources?.has(name)) {
      // a source this question was not offered (gate, cap, no key): no step on the page, the model is told to go on
      result = `${TOOL_RESULT_PREFIX} ${name}: ${SOURCE_OFF}`
    } else if (done.has(sig)) {
      result = `${TOOL_RESULT_PREFIX} ${name}: already done above; use those results.`
    } else {
      done.add(sig)
      emit({ t: 'step', id, tool: name, state: 'start', args })
      try {
        const out = await tool.run(args, ctx)
        if (out.ids.length) lastIds = out.ids
        for (const x of out.ids) if (!shownIds.includes(x)) shownIds.push(x)
        if (name === 'recommend') usedProfile = true
        if (out.source) {
          sourceTokens += out.source.inTokens + out.source.outTokens
          sourceCalls += out.source.calls
        }
        if (out.cites?.length) {
          for (const c of out.cites) if (!webCites.some((x) => x.url === c.url)) webCites.push(c)
          emit({ t: 'web', sources: webCites })
        }
        const n = out.cites ? out.cites.length : out.ids.length
        steps.push({ tool: name, args, n })
        evidence.push(out.text)
        result = `${TOOL_RESULT_PREFIX} ${name} ${JSON.stringify(args)}: ${out.text}`
        emit({ t: 'step', id, tool: name, state: 'done', args, n, ...(out.source?.queries?.length ? { queries: out.source.queries } : {}) })
        // the first lookup's best videos, while the answer is written (the final list is what the answer cites)
        // (not in distress: no card goes out that the answer does not cite)
        if (on && out.ids.length && !candidatesSent && !flags.distress) {
          candidatesSent = true
          const rows = out.ids.slice(0, 4).map((x) => ctx.seen.get(x)).filter((r): r is VideoRow => !!r && !r.restricted)
          if (rows.length) emit({ t: 'videos', videos: rows.map((r) => toAgentVideo(r, input.lang, undefined, ctx.series?.get(r.video_id))) })
        }
      } catch (err) {
        console.error('agent tool failed', name, err instanceof Error ? err.message : String(err))
        steps.push({ tool: name, args, n: 0, error: true })
        result = `${TOOL_RESULT_PREFIX} ${name}: ERROR the lookup failed. Answer from what you have, or try another lookup.`
        emit({ t: 'step', id, tool: name, state: 'done', args, n: 0, error: true })
      }
    }
    convo.push({ role: 'user', content: `${result}\n\n${nudge(MAX_TOOL_CALLS - toolCalls, input.lang)}` })
  }
  // the route's lookup, made before the first model call (shown to the model as one it already made)
  if (route.route === 'seed') {
    toolCalls++
    // a question on several topics ("zen and theravada meditation"): one search each, so one never crowds another out
    // (ask-terms.ts planSubjects, at most 4, one after another: D1 takes a few heavy reads at a time, not many); the
    // whole set counts as the one lookup the route makes
    const plan = planSubjects(question)
    if (plan.split) for (const s of plan.subjects) await lookup('search_videos', { query: s.query, k: subjectK(plan.subjects.length, SEED_K) })
    else await lookup('search_videos', { query: question.slice(0, 200), k: SEED_K })
  }
  // "what is X?" with X in the glossary, in any interface language: the glossary's entry is the first lookup, so the model
  // has the definition before it writes anything ("什麼是奢摩他？" took 4 calls and never gave it, audit F13). Two terms at
  // most ("X and Y, what is the difference?"); the model keeps a lookup of its own.
  if (route.route === 'none' && route.form !== 'path' && isTermQuestion(question)) {
    for (const term of glossaryTermsIn(question).slice(0, MAX_TOOL_CALLS - 1)) {
      toolCalls++
      await lookup('explain_term', { term })
    }
  }

  while (true) {
    let text: string
    const mid = `m${calls + 1}`
    emit({ t: 'step', id: mid, tool: 'model', state: 'start' })
    // the answer as it is written: the "headline" and "final" strings of the reply, while it is still JSON. Help lines the
    // model writes never reach the screen (the guard stops this reply's pieces and clears them); in distress nothing streams,
    // so the official help line is the first thing the viewer reads.
    const guard = on && !flags.distress ? new HelpStreamGuard((f, text) => emit({ t: 'delta', f, text }), () => emit({ t: 'reset' })) : null
    const fs = guard ? new FinalStream((field, piece) => guard.push(field === 'headline' ? 'headline' : 'body', piece)) : null
    try {
      const r = await p.complete({ system, messages: convo, maxTokens: AGENT_MAX_TOKENS, temperature: 0.3, task: 'agent', lang: input.lang, ...(fs ? { onDelta: (piece: string) => fs.push(piece) } : {}) })
      calls++
      inTokens += r.inTokens
      outTokens += r.outTokens
      text = r.text
    } catch (err) {
      emit({ t: 'step', id: mid, tool: 'model', state: 'done', error: true })
      if (!lastIds.length) throw new AgentError(err, inTokens + outTokens)
      console.error('agent model failed mid-loop', err instanceof Error ? err.message : String(err))
      degraded = true
      break
    }
    emit({ t: 'step', id: mid, tool: 'model', state: 'done' })
    const reply = parseAgentReply(text, TOOL_NAMES)
    if (reply.kind === 'final') {
      answer = reply.text
      headline = reply.headline ?? ''
      nextQs = reply.next
      break
    }
    // a reply that began like an answer and turned into a lookup: what was shown of it goes
    if (fs && (fs.emitted.headline || fs.emitted.final)) emit({ t: 'reset' })
    if (toolCalls >= MAX_TOOL_CALLS) {
      degraded = true // asked to answer, asked for another lookup instead
      break
    }
    toolCalls++
    await lookup(reply.tool, reply.args)
  }

  // a reply cut off at the token cap can end inside a citation ("… [v:l"): that fragment goes
  if (answer != null) answer = answer.replace(/\s*\[\s*v:[^\]\n]*$/, '')

  // help lines are the site's to give: every sentence where the model names one or writes a phone-like number goes, and the
  // official block leads instead. The rules missed this question if it was not flagged: from here on it is distress.
  let helpRemoved = 0
  if (headline && helpTalk(headline)) {
    headline = ''
    helpRemoved++
  }
  if (answer != null) {
    const s = dropSentences(answer, helpTalk)
    answer = s.answer
    helpRemoved += s.removed
  }
  if (nextQs) {
    const kept = nextQs.filter((x) => !helpTalk(x))
    helpRemoved += nextQs.length - kept.length
    nextQs = kept
  }
  const distress = flags.distress || helpRemoved > 0
  if (helpRemoved) console.log(JSON.stringify({ evt: 'agent_help_scrubbed', n: helpRemoved, flagged: flags.distress }))
  if (distress && !flags.distress) {
    // the tools ran without the distress filter: talks on death and dying go now, with the sentences that cite them
    const gone = [...ctx.seen.values()].filter(aboutDeath).map((r) => r.video_id)
    for (const id of gone) ctx.seen.delete(id)
    if (answer && gone.length) answer = dropSentences(answer, (s) => gone.some((id) => s.includes(`v:${id}`))).answer
    lastIds = lastIds.filter((id) => ctx.seen.has(id))
  }
  // in distress nothing from the web stays: its sentences and its cards go
  if (distress && webCites.length) {
    if (answer) answer = dropSentences(answer, (s) => /\[w:[A-Z]\]/.test(s)).answer
    if (headline && /\[w:[A-Z]\]/.test(headline)) headline = ''
    webCites = []
  }
  // a web mark is kept only for a letter a source gave
  const letters = new Set(webCites.map((c) => c.letter))
  const keepMarks = (t: string) => t.replace(/\s*\[w:([A-Z])\]/g, (m, l) => (letters.has(l) ? m : ''))
  if (answer) answer = keepMarks(answer)
  if (headline) headline = keepMarks(headline)
  // a headline that states the web's answer without its mark (seen 11-29: the model left it off) takes the marks of the
  // body's first marked sentence, which it summarises: no web fact goes unmarked
  if (headline && answer && letters.size && !/\[w:[A-Z]\]/.test(headline)) {
    const first = answer.split(/(?<=[.!?。！？])\s+|\n+/).find((x) => /\[w:[A-Z]\]/.test(x))
    const marks = first ? [...new Set(first.match(/\[w:[A-Z]\]/g))].join('') : ''
    // only when they say the same thing: a number, a long word or two CJK letters in common
    const bits = (t: string) => {
      const clean = t.replace(/\[[^\]]*\]/g, ' ').toLowerCase()
      const out = new Set(clean.match(/\d+|[\p{Script=Latin}\p{Script=Cyrillic}]{5,}/gu) ?? [])
      for (const run of clean.match(/[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+/gu) ?? []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
      return out
    }
    const fb = first ? bits(first) : new Set<string>()
    const shared = [...bits(headline)].filter((x) => fb.has(x)).length
    if (marks && shared >= 2) headline = `${headline.replace(/\s+$/, '')} ${marks}`
  }
  // in distress the official help line is what the viewer reads first: no headline above it
  if (distress) headline = ''

  // subtitles are a claim about a video: a sentence may make it only while citing a video that has a track in the reader's
  // language (the tools mark those); most talks have none, and the model used to promise them (audit 2026-11-26 F4)
  const subtitled = new Set([...ctx.seen.values()].filter((r) => howUnderstood(r, input.lang) === 'subtitles').map((r) => r.video_id))
  const subtitleClaim = (s: string) => mentionsSubtitles(s) && ![...s.matchAll(VREF)].some((m) => subtitled.has(m[1]))
  if (headline && mentionsSubtitles(headline)) headline = ''
  if (answer) answer = dropSentences(answer, subtitleClaim).answer

  let quotesRemoved = 0
  // the headline is a plain sentence: no citations, no quotations the tools did not show
  if (headline) {
    const h = guardQuotes(oneLine(plainText(headline).replace(/\[v:[^\]]*\]/g, '')), evidence.join('\n'))
    headline = h.answer.trim().slice(0, 240)
  }
  if (answer != null) {
    const guarded = guardQuotes(plainText(answer), evidence.join('\n'))
    quotesRemoved = guarded.removed
    answer = guarded.answer
    if (quotesRemoved) console.log(JSON.stringify({ evt: 'agent_quote_removed', n: quotesRemoved }))
  }
  // (an answer that was only help lines leaves the official block alone, not a list of search hits)
  if ((answer == null || !answer.trim()) && !headline && !helpRemoved) {
    answer = fallbackAnswer(lastIds, ctx, noticeLang)
    degraded = true
  }
  answer ??= ''
  const parsed = parseVideoCites(plainText(answer), new Set(ctx.seen.keys()), ctx.moments)
  let ids = parsed.ids
  const cited = ids.length > 0
  // no citation: the search's closest videos go out as cards, except in distress (only what the answer cites)
  if (!cited) ids = distress ? [] : lastIds.slice(0, 4)

  const rows = ids.map((id) => ctx.seen.get(id)).filter((r): r is VideoRow => !!r && !r.restricted && !(distress && aboutDeath(r)))
  // under the answer: what else the tools showed on the question, and the library search for its subject (not in
  // distress: only what the answer cites goes out; not for a comparison, whose columns hold the videos)
  const shown = new Set(ids)
  const moreRows = distress || ctx.compare ? [] : shownIds.filter((id) => !shown.has(id)).map((id) => ctx.seen.get(id)).filter((r): r is VideoRow => !!r && !r.restricted).slice(0, MORE_MAX)
  const all = distress || !rows.length ? null : await libraryAll(ctx, question, noticeLang)
  const compareIds = ctx.compare?.groups.flatMap((g) => g.ids) ?? []
  const i18n = input.lang === 'zh' || input.lang === 'en' ? undefined : await videoI18n(ctx.db, [...ids, ...compareIds, ...moreRows.map((r) => r.video_id)], input.lang).catch(() => undefined)

  const notices = noticesFor(flags, noticeLang)
  // not flagged, but the answer turned to help lines: the official block leads, the model's went
  if (distress && !flags.distress) notices.unshift(helpBlock(noticeLang))

  const card = (r: VideoRow) => toAgentVideo(r, input.lang, i18n, ctx.series?.get(r.video_id))
  const compare: AgentCompare | undefined = ctx.compare
    ? {
        subject: ctx.compare.subject,
        slug: ctx.compare.slug,
        groups: ctx.compare.groups.map((g) => ({
          tradition: g.tradition,
          total: g.total,
          videos: g.ids.map((id) => ctx.seen.get(id)).filter((r): r is VideoRow => !!r).map(card),
        })),
      }
    : undefined

  const body = [...notices, parsed.answer].filter((x) => x.trim()).join('\n\n')
  return {
    answer: [headline, body].filter(Boolean).join('\n\n'),
    headline,
    body,
    next: cleanNext(nextQs, question),
    kind: route.form,
    videos: rows.map(card),
    steps,
    cited,
    calls,
    inTokens,
    outTokens,
    embedTokens: ctx.usage.embedTokens,
    usedProfile,
    ...(degraded ? { degraded } : {}),
    ...(distress ? { safety: 'distress' as const } : {}),
    ...(compare ? { compare } : {}),
    ...(quotesRemoved ? { quotesRemoved } : {}),
    ...(webCites.length ? { web: webCites } : {}),
    ...(moreRows.length ? { more: moreRows.map(card) } : {}),
    ...(all ? { all } : {}),
    ...(sourceTokens ? { sourceTokens } : {}),
    ...(sourceCalls ? { sourceCalls } : {}),
  }
}
