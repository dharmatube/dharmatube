// Deterministic stand-in for the model in `wrangler dev` (provider "mock", task "agent"). It speaks the
// same JSON protocol as a real model, so the real parser, tool loop, citation checks and quotation guard run end to end.
// Tool calls come wrapped in a <think> block and a ```json fence on purpose (exercises the parser).
//   greetings / thanks           -> {"final"} directly, no tools
//   keywords                     -> one tool (compare_traditions, learning_path, explain_term, recommend, get_channel, list_school,
//                                   search_videos for anything else), then a final answer citing the first ids it saw
//   "#loop" anywhere             -> keeps calling search_videos, even when told to stop (tests the 3-call cap and the fallback)
//   "#fabricate" anywhere        -> the final answer invents a teacher quotation (tests that the server removes it)
//   "#web", or a question about dates, schedules, retreats, news ("when is …", "2027") -> after the library lookup, one
//                                   web_search; the final answer keeps the web facts' [w:X] marks (tests the sources layer)
// A real model follows the prompt; this only makes the plumbing visible, so its answers say (mock) in the viewer's language.
// No imports and only erasable TypeScript.

type M = { role: 'user' | 'assistant'; content: string }

export const TOOL_RESULT_PREFIX = 'TOOL RESULT'
export const NO_MORE_TOOLS = 'No lookups left'

/** A few school names (zh, en): "格鲁派的频道", "Gelug channels". Only with a word for channels, so questions about a subject still search. */
const SCHOOL_ZH: [RegExp, string][] = [
  [/格鲁|格魯|gelug/i, 'gelug'],
  [/宁玛|寧瑪|nyingma/i, 'nyingma'],
  [/噶举|噶舉|kagyu/i, 'kagyu'],
  [/萨迦|薩迦|sakya/i, 'sakya'],
  [/森林传承|森林傳承|thai forest/i, 'thai-forest'],
  [/梅村|plum village/i, 'plum-village'],
]

const SPOKEN_MINE = /in my language|my own language|我的语言|我的語言|母语|母語|母語で|私の言語|내 언어|ngôn ngữ của tôi|ภาษาของฉัน|mi idioma/i

/** Mock "query writing": trigger words out, what is left is the topic ('' when nothing is). */
function topicOf(q: string): string {
  const cleaned = q
    .replace(/[?？!！.,，。、]/g, ' ')
    .replace(
      /\b(?:how|do|does|did|different|traditions?|teach(?:es)?|build|me|a|an|the|path|to|understand|learn|learning|what|is|are|in|of|on|work|works|explain|give|videos?|talks?|for|about|recommend|show|this|week|where|should|beginner|start|begin|my|language|mean|means|compare)\b/gi,
      ' ',
    )
    .replace(/不同传承|不同傳承|各传承|各傳承|如何|怎么|怎麼|怎样|怎樣|什么是|什麼是|是什么|是什麼|讲解|講解|讲|講|的|意思|从哪|從哪|开始|開始|入门|入門|新手|我的语言|我的語言|视频|影片|学习|學習|路径|路徑|比较|比較|应该|應該|哪里|哪裡|哪|里|裡|从|從/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
}

const fence = (obj: unknown) => `<think>mock: choosing a lookup</think>\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``

const COMPARE = /tradition|compare|各传承|各傳承|不同传承|不同傳承|比较|比較|伝統|전통|truyền thống|แต่ละสาย|สายการปฏิบัติ|ประเพณี|tradiciones/i
const PATH = /where (?:should|do|can) .*(?:start|begin)|beginner|path|learn|从哪|從哪|入门|入門|新手|路径|路徑|どこから|初心者|어디서|입문|bắt đầu|เริ่มต้น|เริ่มจาก|dónde.*empez|principiante/i
const EXPLAIN = /what is|what's|what are|what does|explain|meaning|是什么|是什麼|什么是|什麼是|啥是|意思|解释|解釋|とは|何ですか|무엇|뜻|là gì|คืออะไร|qu[eé] es|qu[eé] significa/i
const WEB = /#web|\bwhen (?:is|does|will)\b|schedule|retreats? (?:in|on|at|for)|\bnews\b|\b20[2-3]\d\b|still (?:alive|teaching)|日程|时间表|時間表|什么时候|什麼時候|几时|閉關|闭关|法会|法會|新闻|新聞|いつ|일정|언제|lịch|khi nào|เมื่อไหร่|cuándo|noticias/i
const RECOMMEND = /recommend|for me|推荐|推薦|适合我|適合我|おすすめ|추천|gợi ý|แนะนำ|recomienda/i

function pickTool(q: string): { tool: string; args: Record<string, unknown> } | null {
  const t = q.trim()
  if (/^(hi|hello|hey|thanks|thank you|你好|您好|谢谢|謝謝|嗨|こんにちは|ありがとう|안녕하세요|감사합니다|xin chào|cảm ơn|สวัสดี|ขอบคุณ|hola|gracias)[!！。.]?$/i.test(t)) return null
  const handle = /@[\w.-]{2,}/.exec(q)?.[0]
  if (handle) return { tool: 'get_channel', args: { handle } }
  const channels = /频道|頻道|\bchannels?\b/i.test(q)
  const school = /\bschool\s+([a-z][a-z-]{1,24})\b/i.exec(q)?.[1] ?? (channels ? SCHOOL_ZH.find(([re]) => re.test(q))?.[1] : undefined)
  if (school) return { tool: 'list_school', args: { school: school.toLowerCase(), k: 8 } }
  const content = /\bcontent\s+([a-z]{2,12})\b/i.exec(q)?.[1] ?? (channels && /chanting|诵经|誦經|梵呗|梵唄/i.test(q) ? 'chant' : undefined)
  if (content) return { tool: 'list_school', args: { content: content.toLowerCase(), k: 8 } }
  const topic = topicOf(q)
  const about = topic || q.slice(0, 60)
  if (SPOKEN_MINE.test(q)) return { tool: 'search_videos', args: { query: about, lang: 'mine', k: 8 } }
  if (COMPARE.test(q)) return { tool: 'compare_traditions', args: { text_or_topic: about } }
  if (PATH.test(q)) return { tool: 'learning_path', args: topic ? { topic } : {} }
  if (EXPLAIN.test(q)) return { tool: 'explain_term', args: { term: about } }
  if (RECOMMEND.test(q)) return { tool: 'recommend', args: { k: 6 } }
  return { tool: 'search_videos', args: { query: about, k: 8 } }
}

type Words = { hi: string; none: (q: string) => string; path: (q: string) => string; step: (n: number) => string; about: (q: string) => string; then: string; and: string; compare: (q: string) => string; head: (q: string) => string; next: (q: string) => string[] }

const WORDS: Record<string, Words> = {
  en: {
    hi: '(mock) Hello. Ask about a teacher, a text, a topic or a practice, and I will find talks across traditions.',
    none: (q) => `(mock) Nothing in the library fits “${q}” yet. Try browsing by tradition.`,
    path: (q) => `(mock) A path for “${q}”:`,
    step: (n) => `Step ${n}`,
    about: (q) => `(mock) For “${q}”, start with`,
    then: ', then compare',
    and: ' and',
    compare: (q) => `(mock) “${q}” as each tradition teaches it:`,
    head: (q) => `(mock) The library has several talks on “${q}”.`,
    next: (q) => [`Which tradition teaches “${q}” most?`, 'Where should a beginner start?'],
  },
  zh: {
    hi: '（模拟回答）你好。可以问我老师、经论、主题或修法，我帮你跨传承找开示。',
    none: (q) => `（模拟回答）片库里还没有对得上「${q}」的视频。可以先按传承逛逛。`,
    path: (q) => `（模拟回答）「${q}」的学习路径：`,
    step: (n) => `第 ${n} 步`,
    about: (q) => `（模拟回答）关于「${q}」，可以先看`,
    then: '，再对照',
    and: ' 和',
    compare: (q) => `（模拟回答）各传承怎么讲「${q}」：`,
    head: (q) => `（模拟回答）片库里有好几场讲「${q}」的开示。`,
    next: (q) => [`哪个传承讲「${q}」最多？`, '初学者从哪里开始？'],
  },
  'zh-Hant': {
    hi: '（模擬回答）你好。可以問我老師、經論、主題或修法，我幫你跨傳承找開示。',
    none: (q) => `（模擬回答）片庫裡還沒有對得上「${q}」的影片。可以先按傳承逛逛。`,
    path: (q) => `（模擬回答）「${q}」的學習路徑：`,
    step: (n) => `第 ${n} 步`,
    about: (q) => `（模擬回答）關於「${q}」，可以先看`,
    then: '，再對照',
    and: ' 和',
    compare: (q) => `（模擬回答）各傳承怎麼講「${q}」：`,
    head: (q) => `（模擬回答）片庫裡有好幾場講「${q}」的開示。`,
    next: (q) => [`哪個傳承講「${q}」最多？`, '初學者從哪裡開始？'],
  },
}
const wordsFor = (lang: string): Words => {
  if (WORDS[lang]) return WORDS[lang]
  // the other UI languages share English wording under a language tag, so a tester can still see which language was asked for
  const en = WORDS.en
  const tag = (s: string) => s.replace('(mock)', `(mock ${lang})`)
  return { ...en, hi: tag(en.hi), none: (q) => tag(en.none(q)), path: (q) => tag(en.path(q)), about: (q) => tag(en.about(q)), compare: (q) => tag(en.compare(q)), head: (q) => tag(en.head(q)) }
}

export function mockAgentReply(messages: M[], lang = 'en'): string {
  const w = wordsFor(lang)
  let qi = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].content.startsWith(TOOL_RESULT_PREFIX)) {
      qi = i
      break
    }
  }
  const q = qi >= 0 ? messages[qi].content.trim() : ''
  const after = messages.slice(qi + 1)
  const calls = after.filter((m) => m.role === 'assistant').length
  const results = after.filter((m) => m.role === 'user' && m.content.startsWith(TOOL_RESULT_PREFIX))
  const loop = q.includes('#loop')
  const fabricate = q.includes('#fabricate')
  const plain = q.replace(/#loop|#fabricate|#web/g, '').trim()

  if (!results.length) {
    const pick = pickTool(plain)
    if (!pick) return JSON.stringify({ final: w.hi })
    return fence(pick)
  }
  if (loop) return fence({ tool: 'search_videos', args: { query: `${topicOf(plain) || plain} ${calls + 1}`, k: 4 } })
  const webDone = results.some((m) => m.content.startsWith(`${TOOL_RESULT_PREFIX} web_search`))
  if (WEB.test(q) && !webDone) return fence({ tool: 'web_search', args: { query: plain.slice(0, 120) } })
  // the web's facts, with their marks, lead a mock answer that used it
  const webLine = webDone ? /Web answer[^\n]*\n([^\n]+)/.exec(results.find((m) => m.content.startsWith(`${TOOL_RESULT_PREFIX} web_search`))!.content)?.[1] ?? '' : ''

  const refs = [...new Set(results.flatMap((m) => [...m.content.matchAll(/\[v:([A-Za-z0-9_-]{11})\]/g)].map((x) => x[1])))]
  const moment = (id: string) => results.map((m) => new RegExp(`\\[v:${id}@\\d[\\d:]*\\]`).exec(m.content)?.[0]).find(Boolean)
  const cite = (id: string) => moment(id) ?? `[v:${id}]`
  const lastTool = /^TOOL RESULT (\w+)/.exec(results[results.length - 1].content)?.[1] ?? ''
  if (!refs.length) return JSON.stringify(webLine ? { headline: webLine, final: webLine } : { final: w.none(plain) })
  if (lastTool === 'learning_path') {
    const steps = refs.slice(0, 6).map((id, i) => `${i + 1}. ${w.step(i + 1)} ${cite(id)}`)
    return JSON.stringify({ final: `${w.path(plain)}\n${steps.join('\n')}` })
  }
  if (lastTool === 'compare_traditions') {
    // one line per tradition, in the order the tool gave them
    const body = results[results.length - 1].content
    const lines = [...body.matchAll(/== (\w+) .*?==\n\[v:([A-Za-z0-9_-]{11})\]/g)].map((m) => `${m[1]}: ${cite(m[2])}`)
    return JSON.stringify({ final: `${w.compare(topicOf(plain) || plain)}\n${lines.join('\n')}` })
  }
  const [a, b, c] = refs
  if (fabricate) {
    return JSON.stringify({ final: `Start with [v:${a}]. The teacher once said: "Let go of everything and you will be at peace forever." Then see ${b ? `[v:${b}]` : `[v:${a}]`}.` })
  }
  const lib = `${w.about(plain)} ${cite(a)}${b ? `${w.then} ${cite(b)}` : ''}${c ? `${w.and} ${cite(c)}` : ''}.`
  return JSON.stringify({ headline: w.head(plain), final: webLine ? `${webLine}\n\n${lib}` : lib, next: w.next(plain) })
}
