// GET /ask: the DharmaTube curator chat, in the site layout. public/ai.js drives it (POST /api/agent);
// the conversation stays in sessionStorage. ?q= prefills the composer and waits for a tap; it is sent at once only when
// this site's own Ask button or /ask link brought the visitor (public/app.js askGo). Without JavaScript the form just
// reloads /ask?q=.
import { SITE_NAME } from '../lib/brand'
import type { Lang } from '../i18n'
import { AI_CSS_HREF, type LayoutProps } from '../views/layout'
import type { C } from './types'

export type RenderPage = (c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>) => Promise<Response>

type AskStrings = { title: string; lead: string; label: string; placeholder: string; send: string; reset: string; fine: string; noscript: string; suggest: string; prompts: string[] }

const S: Record<Lang, AskStrings> = {
  en: {
    title: `Ask ${SITE_NAME}`,
    lead: 'Ask about a teacher, a text, a topic or a practice. It finds the talks, across every tradition and language, and says where in the video to look.',
    label: 'Message',
    placeholder: 'Ask about a teacher, a text, a practice…',
    send: 'Send',
    reset: 'New chat',
    fine: 'Written by AI, and it can be wrong. Every video comes from the library; the teaching is in the talk itself.',
    noscript: 'The chat needs JavaScript.',
    suggest: 'Try',
    prompts: ['How do different traditions teach the Heart Sutra?', 'Where should a beginner begin?', 'What does emptiness mean?', 'Find talks on the breath in my language'],
  },
  zh: {
    title: `问 ${SITE_NAME}`,
    lead: '问老师、经论、主题或修法。它会跨传承、跨语言找到开示，并告诉你看视频的哪一段。',
    label: '消息',
    placeholder: '问老师、经论、修法…',
    send: '发送',
    reset: '新对话',
    fine: '由 AI 整理，可能出错。每条视频都来自片库，讲法以老师本人为准。',
    noscript: '对话需要 JavaScript。',
    suggest: '试试',
    prompts: ['不同传承怎么讲《心经》？', '新手应该从哪里开始？', '空性是什么意思？', '用我的语言找讲安般念的开示'],
  },
  'zh-Hant': {
    title: `問 ${SITE_NAME}`,
    lead: '問老師、經論、主題或修法。它會跨傳承、跨語言找到開示，並告訴你看影片的哪一段。',
    label: '訊息',
    placeholder: '問老師、經論、修法…',
    send: '送出',
    reset: '新對話',
    fine: '由 AI 整理，可能出錯。每部影片都來自片庫，講法以老師本人為準。',
    noscript: '對話需要 JavaScript。',
    suggest: '試試',
    prompts: ['不同傳承怎麼講《心經》？', '新手應該從哪裡開始？', '空性是什麼意思？', '用我的語言找講安般念的開示'],
  },
  ja: {
    title: `${SITE_NAME} に聞く`,
    lead: '先生、経典、テーマ、修行法について聞いてください。伝統や言語を越えて法話を探し、動画のどこを見ればよいかもお伝えします。',
    label: 'メッセージ',
    placeholder: '先生、経典、修行法について…',
    send: '送信',
    reset: '新しい会話',
    fine: 'AI がまとめたもので、間違うことがあります。動画はすべてライブラリのものです。教えは法話そのものでお確かめください。',
    noscript: 'この会話には JavaScript が必要です。',
    suggest: '例えば',
    prompts: ['伝統ごとに般若心経をどう説いていますか？', '初心者はどこから始めればいいですか？', '空とはどういう意味ですか？', '私の言語で呼吸の瞑想の法話を探して'],
  },
  ko: {
    title: `${SITE_NAME}에 묻기`,
    lead: '스승, 경전, 주제, 수행법을 물어보세요. 전통과 언어를 넘어 법문을 찾아 드리고, 영상의 어느 부분을 보면 되는지도 알려 드립니다.',
    label: '메시지',
    placeholder: '스승, 경전, 수행법을 물어보세요…',
    send: '보내기',
    reset: '새 대화',
    fine: 'AI가 정리한 내용이라 틀릴 수 있습니다. 모든 영상은 자료실에 있는 것이며, 가르침은 법문에서 직접 확인하세요.',
    noscript: '대화에는 JavaScript가 필요합니다.',
    suggest: '예를 들면',
    prompts: ['전통마다 반야심경을 어떻게 가르치나요?', '초보자는 어디서 시작해야 하나요?', '공은 무슨 뜻인가요?', '내 언어로 호흡 수행 법문을 찾아 주세요'],
  },
  vi: {
    title: `Hỏi ${SITE_NAME}`,
    lead: 'Hỏi về một vị thầy, một bộ kinh, một chủ đề hay một pháp tu. Trang sẽ tìm bài giảng ở mọi truyền thống và ngôn ngữ, và chỉ cho bạn đoạn nào trong video.',
    label: 'Tin nhắn',
    placeholder: 'Hỏi về vị thầy, bộ kinh, pháp tu…',
    send: 'Gửi',
    reset: 'Cuộc trò chuyện mới',
    fine: 'Do AI viết, có thể sai. Mọi video đều từ thư viện; lời dạy nằm trong chính bài giảng.',
    noscript: 'Cần JavaScript để trò chuyện.',
    suggest: 'Thử hỏi',
    prompts: ['Các truyền thống giảng Tâm Kinh khác nhau thế nào?', 'Người mới nên bắt đầu từ đâu?', 'Tánh Không nghĩa là gì?', 'Tìm bài giảng về quán hơi thở bằng ngôn ngữ của tôi'],
  },
  th: {
    title: `ถาม ${SITE_NAME}`,
    lead: 'ถามเรื่องครูบาอาจารย์ คัมภีร์ หัวข้อ หรือวิธีปฏิบัติ ระบบจะหาธรรมบรรยายจากทุกสายและทุกภาษา และบอกว่าควรดูช่วงไหนของวิดีโอ',
    label: 'ข้อความ',
    placeholder: 'ถามเรื่องครูบาอาจารย์ คัมภีร์ การปฏิบัติ…',
    send: 'ส่ง',
    reset: 'เริ่มคุยใหม่',
    fine: 'เรียบเรียงโดย AI อาจผิดพลาดได้ วิดีโอทุกคลิปมาจากคลัง คำสอนให้ดูจากธรรมบรรยายนั้นเอง',
    noscript: 'การสนทนาต้องใช้ JavaScript',
    suggest: 'ลองถาม',
    prompts: ['แต่ละสายสอนปรัชญาปารมิตาหฤทัยสูตรอย่างไร', 'ผู้เริ่มต้นควรเริ่มจากตรงไหน', 'สุญญตาหมายความว่าอะไร', 'หาธรรมบรรยายเรื่องอานาปานสติเป็นภาษาของฉัน'],
  },
  es: {
    title: `Pregunta a ${SITE_NAME}`,
    lead: 'Pregunta por un maestro, un texto, un tema o una práctica. Encuentra las enseñanzas en todas las tradiciones e idiomas, y te dice en qué parte del video mirar.',
    label: 'Mensaje',
    placeholder: 'Pregunta por un maestro, un texto, una práctica…',
    send: 'Enviar',
    reset: 'Nueva conversación',
    fine: 'Lo escribe una IA y puede equivocarse. Todos los videos son de la biblioteca; la enseñanza está en la charla misma.',
    noscript: 'La conversación necesita JavaScript.',
    suggest: 'Prueba con',
    prompts: ['¿Cómo enseñan el Sutra del Corazón las distintas tradiciones?', '¿Por dónde debería empezar un principiante?', '¿Qué significa la vacuidad?', 'Busca charlas sobre la respiración en mi idioma'],
  },
}
export const askStrings = (lang: Lang) => S[lang] ?? S.en

const SendIcon = () => (
  <svg class="ai-composer__arrow" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </svg>
)

export function askPage(c: C, render: RenderPage) {
  const s = askStrings(c.get('lang'))
  const q = (c.req.query('q') ?? '').slice(0, 500)
  return render(c, {
    page: 'ask',
    title: s.title,
    description: s.lead,
    scripts: ['/ai.js'],
    // the composer is server-rendered: its styles load with the page, not after ai.js (ensureCss sees this link)
    head: <link rel="stylesheet" href={AI_CSS_HREF} data-ai-css="" />,
    children: (
      <section class="ai-chat" id="ai-chat" aria-labelledby="ai-chat-title">
        <header class="ai-chat__head">
          <h1 class="ai-chat__title" id="ai-chat-title">
            {s.title}
          </h1>
          <button class="ai-chat__reset" type="button" data-chat-reset hidden>
            {s.reset}
          </button>
        </header>
        <div class="ai-chat__intro" id="chat-intro">
          <p class="ai-chat__lead">{s.lead}</p>
          <div class="ai-chat__suggest" role="group" aria-label={s.suggest}>
            {s.prompts.map((p) => (
              <button class="ai-chip" type="button" data-prompt={p}>
                {p}
              </button>
            ))}
          </div>
        </div>
        <ol class="ai-chat__log" id="chat-log" aria-live="polite" aria-relevant="additions"></ol>
        <form class="ai-composer" id="chat-form" method="get" action="/ask">
          <span class="ai-ring" aria-hidden="true"></span>
          <label class="visually-hidden" for="chat-input">
            {s.label}
          </label>
          <span class="ai-composer__field">
            <textarea id="chat-input" class="ai-composer__input" name="q" rows={1} maxlength={500} placeholder={s.placeholder} autocomplete="off" enterkeyhint="send" required>
              {q}
            </textarea>
            <span class="ask-hint" aria-hidden="true"></span>
            <kbd class="ai-composer__tab" aria-hidden="true">
              →
            </kbd>
          </span>
          <button class="ai-composer__send ask-btn" type="submit" aria-label={s.send} title={s.send}>
            <span class="ask-btn__sheen" aria-hidden="true"></span>
            <SendIcon />
          </button>
        </form>
        <p class="ai-chat__fine">{s.fine}</p>
        <noscript>
          <p class="ai-note">{s.noscript}</p>
        </noscript>
      </section>
    ),
  })
}
