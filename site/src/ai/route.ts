// Which lookup runs before the first model call (fewer model round trips: each Workers AI call takes seconds), and the
// form the answer takes. Pure, no imports, only erasable TypeScript (node runs src/ai/agent.test.mjs on it).
//   seed      most questions: one library search with the viewer's words, shown to the model as a lookup it already
//             made, so the model can usually answer in its first call (it still has lookups left)
//   none      greetings, thanks, follow-ups that point back at an earlier answer ("the second one", "more like
//             that"), and questions another lookup answers better (how the traditions teach something: compare_traditions;
//             what a term means: explain_term; picks for me: recommend; a channel by @handle; talks in my language):
//             the model picks its lookup as before
// form: answer (default) | watch (the viewer asked for talks: videos lead, text short) | path (an order to watch in:
// where to start, a course, step by step). Safety comes first and is not here: a crisis message never reaches the agent
// (safety.ts), and the agent's rules for restricted practice and distress apply to every route.

export type Form = 'answer' | 'watch' | 'path'
export type Route = { route: 'seed' | 'none'; form: Form }

/** Greetings and thanks in the eight UI languages, the whole message. */
const SMALL_TALK =
  /^(?:hi|hello|hey|thanks|thank you|ok|okay|good (?:morning|evening)|你好|您好|谢谢|謝謝|多谢|多謝|好的|こんにちは|ありがとう(?:ございます)?|안녕하세요|감사합니다|고맙습니다|xin chào|chào|cảm ơn|สวัสดี(?:ครับ|ค่ะ)?|ขอบคุณ(?:ครับ|ค่ะ)?|hola|gracias|buenas)[\s!.,。！～~]*$/iu

/** A follow-up that points back at what was shown: it needs the conversation, not a new search. */
const POINTS_BACK =
  /^(?:the (?:first|second|third|last) one|that one|more like (?:that|this)|another one|why (?:that|this) one|第[一二三四五]个|第[一二三四五]個|这个|這個|那个|那個|更多|还有吗|還有嗎|それ|もっと|그거|더|cái (?:đó|này)|thêm|อันนั้น|เพิ่ม|ese|otro|más)[\s?？!。.]*$/iu

/** The viewer asked for talks themselves. */
const WATCH =
  /\b(?:videos?|talks?|teachings? on|lectures?|dharma talks?)\b|视频|視頻|影片|开示|開示|讲座|講座|法会|法會|動画|法話|講話|영상|법문|강의|bài giảng|pháp thoại|video|วิดีโอ|ธรรมบรรยาย|คลิป|vídeos?|charlas?/iu
/** An order to watch in. */
const PATH =
  /\b(?:where (?:do|should) i (?:start|begin)|where to (?:start|begin)|beginners?|step by step|in order|a course|learning path|syllabus)\b|从哪|從哪|入门|入門|初学|初學|系统地?学|系統地?學|循序|順序|どこから|入門|初心者|順番|어디서부터|입문|초보|순서|bắt đầu từ đâu|người mới|lộ trình|เริ่มจากตรงไหน|มือใหม่|ผู้เริ่ม|por dónde empiezo|principiantes?|paso a paso/iu

/** Questions with a lookup of their own (tools.ts): the model chooses it and its arguments. */
const OWN_TOOL = [
  // how the traditions teach it: compare_traditions
  /\btraditions?\b|\bcompare\b|各传承|各傳承|不同传承|不同傳承|比较|比較|伝統|전통|truyền thống|แต่ละสาย|สายการปฏิบัติ|tradiciones/iu,
  // what a term means: explain_term
  /\bwhat (?:is|are|does)\b|\bwhat's\b|\bexplain\b|\bmeaning\b|是什么|是什麼|什么是|什麼是|意思|解释|解釋|とは|何ですか|무엇|뜻|là gì|คืออะไร|qu[eé] es|qu[eé] significa/iu,
  // personal picks: recommend
  /\brecommend\b|\bfor me\b|推荐|推薦|适合我|適合我|おすすめ|추천|gợi ý|แนะนำ|recomienda/iu,
  // a channel, talks in the viewer's own language
  /@[\w.-]{2,}|in my (?:own )?language|我的语言|我的語言|母语|母語|私の言語|내 언어|ngôn ngữ của tôi|ภาษาของฉัน|mi idioma/iu,
]

/** "What is X?" in the eight interface languages (Latin accents ignored: "la gi" is "là gì"). With X in the glossary,
 *  agent.ts runs explain_term before the first model call, so the definition is there from the start (audit F13). */
const TERM_QUESTION =
  /\bwhat (?:is|are)\b|\bwhat's\b|\bwhat does .{1,40} mean\b|\bmeaning of\b|\bdefin(?:e|ition)\b|\bexplain\b|是什么|是什麼|什么是|什麼是|是啥|啥是|什么意思|什麼意思|的意思|指什么|指什麼|定义|定義|解释|解釋|とは|って何|ってなに|の意味|何ですか|이란|란\s*무엇|무엇인가|뭐예요|뭔가요|뜻|의미가|\bla gi\b|nghia la gi|\bco nghia\b|dinh nghia|คืออะไร|หมายถึงอะไร|แปลว่าอะไร|ความหมายของ|\bque es\b|\bque son\b|que significa|significado de|definicion de|\bexplica/iu

export function isTermQuestion(question: string): boolean {
  const q = String(question ?? '').normalize('NFKC').normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC').replace(/đ/gi, 'd').toLowerCase()
  return TERM_QUESTION.test(q)
}

export function planRoute(question: string, o: { followUp?: boolean } = {}): Route {
  const q = String(question ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
  const form: Form = PATH.test(q) ? 'path' : WATCH.test(q) ? 'watch' : 'answer'
  if (!q || SMALL_TALK.test(q)) return { route: 'none', form: 'answer' }
  if (o.followUp && (POINTS_BACK.test(q) || q.length <= 3)) return { route: 'none', form }
  if (form === 'path' || OWN_TOOL.some((re) => re.test(q))) return { route: 'none', form }
  return { route: 'seed', form }
}
