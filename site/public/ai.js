// DharmaTube AI client. Safe on any page: each part runs only if its hook exists.
//   watch page  #ai-panel  -> summary (when the page has none) + "Ask about this video"
//               #sub-lang  -> subtitle translation (inside the strip root that carries data-video-id)
//   /ask page   #ai-chat   -> the curator chat (POST /api/agent as an event stream; ?q= prefills and sends once):
//               live steps, the answer as it is written, the cited talks, follow-up chips
//   anywhere    window.DTAnswer.mount(): one streamed answer (the search page's answer panel)
// Contracts with watch.js (documented in site/README.md, section AI):
//   seek         window.ftSeek(ms) when watch.js defines it; else click the transcript line; else location.hash = "t=SEC"
//   translation  document 'dt:translation' CustomEvent, detail {video_id, lang, lines:[{s,d,t}] | null, source, partial}
//                source: "ai" (label it) | "original" | "subtitles" | "fixture" (local sample data) | "off"
// The free answers used up (429 {error: "limit"}, or "0 left" after an answer): /ask and the search page's answer show the
// card from ai-limit.js (when more come, the closest videos, "See all results"); the browser keeps the limit until it
// ends, so later questions show the card at once and the ask box says so. Translations keep their quiet one-line message.
// All text goes in via textContent (model output is never parsed as HTML).
// Language codes are exact: zh is Simplified, zh-Hant is Traditional. Compare tags with canon(), never by the part before "-".

import { t as ui, uiLang } from './i18n.js'
import { skeletonLines, toast } from './feedback.js'
import { knownLimit, limitCard, LIMIT_EVENT, LIMIT_KEY, lt as limitText, nearlyNote, noteReply, usageKind } from './ai-limit.js'

const LANG = uiLang() // the UI language code: en, zh-Hant, zh (Simplified) … (sent as `lang` to the AI endpoints)
const S = {
  en: {
    summary: 'Summary',
    ai_summary: 'AI summary',
    ask_label: 'Ask about this video',
    ask_ph: 'Which sutra is this? Where does the talk turn to practice?',
    ask_btn: 'Ask',
    thinking: 'Looking…',
    no_transcript: 'No transcript for this video, so this answer only uses the title and description.',
    sampled: 'Long video: the answer is based on excerpts of the transcript.',
    moments: 'Moments',
    error: 'Something went wrong. Try again in a moment.',
    unavailable: 'AI is unavailable right now. Try again in a moment.',
    turnstile: 'The browser check did not pass. Tap Try again, then complete the check that appears.',
    turnstile_blocked: 'The browser check could not load: a content blocker or this network may be blocking challenges.cloudflare.com. Allow it or switch networks, then tap Try again.',
    left: '{n} left today · resets {time}',
    limit_ip: 'You have used today’s free {what}. More at {time} ({rel}).',
    limit_global: 'DharmaTube AI is at its daily limit. It resets at {time} ({rel}).',
    what_translate: 'translations',
    what_ask: 'questions',
    what_summary: 'summaries',
    alt_translate: 'Translations other viewers already made still load. On YouTube itself: Settings → Subtitles → Auto-translate.',
    alt_ask: 'The transcript below stays free to read and search.',
    alt_site: 'Search still works without limits.',
    translating: 'Translating…',
    translate_btn: 'Translate subtitles',
    partial: 'Long video: the first part is translated.',
    no_subs: 'No transcript to translate yet. On YouTube itself: Settings → Subtitles → Auto-translate.',
    site_empty: 'Nothing in the library matches that yet. Try a teacher, a text, a topic or a practice.',
    site_videos: 'Closest videos',
    help_first: 'Please read this first',
    compared: 'Side by side',
    restricted: 'Received from a teacher',
    spoken: 'Spoken in {lang}',
    in_videos: '{n} videos',
    step_search: 'Searched “{q}”',
    step_browse: 'Browsed',
    step_in_school: ' in {t}',
    step_since: ' since {s}',
    step_days: ' · last {n} days',
    step_channel: 'Looked up {h}',
    step_school: 'Browsed {t}',
    step_term: 'Looked up “{t}” in the glossary',
    step_recommend: 'Picked from your history',
    step_path: 'Built a path for “{t}”',
    step_path_any: 'Built a learning path',
    step_compare: 'Compared traditions on “{t}”',
    trad_theravada: 'Theravada',
    trad_mahayana: 'Mahayana',
    trad_vajrayana: 'Vajrayana',
    trad_secular: 'Secular',
    trad_pan: 'Across traditions',
    stopped: 'The answer stopped before it was finished. Ask again.',
    writing: 'Writing the answer…',
    read_more: 'Read more',
    read_less: 'Show less',
    retry: 'Try again',
    step_search_run: 'Searching the library for “{q}”…',
    found_n: '{n} found',
    lib_title: 'Talks in the library',
    path_title: 'Watch in this order',
    next_label: 'Ask next',
    web_title: 'From the web',
    more_title: 'More in the library',
    see_all: 'See all {n} in the library',
    see_all_many: 'See all {n}+ in the library',
    search_all: 'Search the whole library',
    learn_cta: 'Make it a course: talk by talk',
    series_parts: '{n} parts',
    play_all: 'Play all',
    web_note: 'Found on the web today, not in the library. Check the source.',
    web_mark: 'web',
    step_web: 'Checked the web for “{q}”',
    step_web_run: 'Checking the web for “{q}”…',
    step_web_any: 'Checked the web',
  },
  zh: {
    summary: '摘要',
    ai_summary: 'AI 摘要',
    ask_label: '问问这条视频',
    ask_ph: '比如：这讲的是哪部经？从哪里开始讲修行？',
    ask_btn: '提问',
    thinking: '查找中…',
    no_transcript: '这条视频没有文稿，回答只依据标题和简介。',
    sampled: '视频较长，回答依据文稿节选。',
    moments: '相关片段',
    error: '出了点问题，稍后再试。',
    unavailable: 'AI 暂时不可用，稍后再试。',
    turnstile: '浏览器验证没有通过。点「再试一次」，然后完成出现的验证。',
    turnstile_blocked: '浏览器验证加载不出来：可能是广告拦截插件或当前网络挡住了 challenges.cloudflare.com。放行它或换个网络，再点「再试一次」。',
    left: '今天还剩 {n} 次 · {time} 重置',
    limit_ip: '今天的免费{what}用完了，{time}（{rel}）恢复。',
    limit_global: '今天 AI 用量已到上限，{time}（{rel}）恢复。',
    what_translate: '翻译',
    what_ask: '提问',
    what_summary: '摘要',
    alt_translate: '别人已经翻过的字幕照常能看。到 YouTube 打开：设置 → 字幕 → 自动翻译。',
    alt_ask: '下面的整篇文稿随时可看、可搜。',
    alt_site: '搜索不受限制，照常可用。',
    translating: '翻译中…',
    translate_btn: '翻译字幕',
    partial: '长视频，已翻译前面部分。',
    no_subs: '这条视频还没有可翻译的文稿。到 YouTube 打开：设置 → 字幕 → 自动翻译。',
    site_empty: '片库里还没有对得上的视频。试试老师、经论、主题或修法。',
    site_videos: '最接近的视频',
    help_first: '请先看这里',
    compared: '放在一起看',
    restricted: '需依止师长',
    spoken: '原声 {lang}',
    in_videos: '{n} 条',
    step_search: '搜索了「{q}」',
    step_browse: '按条件浏览',
    step_in_school: '（{t}）',
    step_since: '，自 {s}',
    step_days: '，近 {n} 天',
    step_channel: '查看了频道 {h}',
    step_school: '浏览了{t}',
    step_term: '查了术语库「{t}」',
    step_recommend: '按你看过的挑了',
    step_path: '排了「{t}」的学习路径',
    step_path_any: '排了学习路径',
    step_compare: '比较了各传承讲「{t}」',
    trad_theravada: '南传',
    trad_mahayana: '汉传与大乘',
    trad_vajrayana: '藏传',
    trad_secular: '世俗内观',
    trad_pan: '跨传承',
    stopped: '回答没写完就停了。请再问一次。',
    writing: '正在写回答…',
    read_more: '展开',
    read_less: '收起',
    retry: '再试一次',
    step_search_run: '正在片库里搜「{q}」…',
    found_n: '找到 {n} 个',
    lib_title: '片库里的开示',
    path_title: '按这个顺序看',
    next_label: '接着问',
    web_title: '来自网络',
    more_title: '片库里还有',
    see_all: '查看片库里全部 {n} 条',
    see_all_many: '查看片库里全部 {n}+ 条',
    search_all: '在整个片库里搜索',
    learn_cta: '排成一门课，一讲一讲跟着学',
    series_parts: '全 {n} 讲',
    play_all: '整套播放',
    web_note: '今天从网上查到的，不在片库里。请以原网页为准。',
    web_mark: '网络',
    step_web: '在网上查了「{q}」',
    step_web_run: '正在网上查「{q}」…',
    step_web_any: '在网上查了一下',
  },
  'zh-Hant': {
    summary: '摘要',
    ai_summary: 'AI 摘要',
    ask_label: '問問這部影片',
    ask_ph: '例如：這講的是哪部經？從哪裡開始講修行？',
    ask_btn: '提問',
    thinking: '查找中…',
    no_transcript: '這部影片沒有文稿，回答只依據標題和簡介。',
    sampled: '影片較長，回答依據文稿節選。',
    moments: '相關片段',
    error: '出了點問題，稍後再試。',
    unavailable: 'AI 暫時無法使用，稍後再試。',
    turnstile: '瀏覽器驗證沒有通過。點「再試一次」，然後完成出現的驗證。',
    turnstile_blocked: '瀏覽器驗證載入不了：可能是廣告攔截外掛或目前的網路擋住了 challenges.cloudflare.com。放行它或換個網路，再點「再試一次」。',
    left: '今天還剩 {n} 次 · {time} 重置',
    limit_ip: '今天的免費{what}用完了，{time}（{rel}）恢復。',
    limit_global: '今天 AI 用量已達上限，{time}（{rel}）恢復。',
    what_translate: '翻譯',
    what_ask: '提問',
    what_summary: '摘要',
    alt_translate: '別人已經翻過的字幕照常能看。到 YouTube 開啟：設定 → 字幕 → 自動翻譯。',
    alt_ask: '下面的整篇文稿隨時可看、可搜。',
    alt_site: '搜尋不受限制，照常可用。',
    translating: '翻譯中…',
    translate_btn: '翻譯字幕',
    partial: '長影片，已翻譯前面部分。',
    no_subs: '這部影片還沒有可翻譯的文稿。到 YouTube 開啟：設定 → 字幕 → 自動翻譯。',
    site_empty: '片庫裡還沒有對得上的影片。試試老師、經論、主題或修法。',
    site_videos: '最接近的影片',
    help_first: '請先看這裡',
    compared: '放在一起看',
    restricted: '需依止師長',
    spoken: '原聲 {lang}',
    in_videos: '{n} 部',
    step_search: '搜尋了「{q}」',
    step_browse: '按條件瀏覽',
    step_in_school: '（{t}）',
    step_since: '，自 {s}',
    step_days: '，近 {n} 天',
    step_channel: '查看了頻道 {h}',
    step_school: '瀏覽了{t}',
    step_term: '查了術語庫「{t}」',
    step_recommend: '按你看過的挑了',
    step_path: '排了「{t}」的學習路徑',
    step_path_any: '排了學習路徑',
    step_compare: '比較了各傳承講「{t}」',
    trad_theravada: '南傳',
    trad_mahayana: '漢傳與大乘',
    trad_vajrayana: '藏傳',
    trad_secular: '世俗內觀',
    trad_pan: '跨傳承',
    stopped: '回答沒寫完就停了。請再問一次。',
    writing: '正在寫回答…',
    read_more: '展開',
    read_less: '收起',
    retry: '再試一次',
    step_search_run: '正在片庫裡搜「{q}」…',
    found_n: '找到 {n} 個',
    lib_title: '片庫裡的開示',
    path_title: '照這個順序看',
    next_label: '接著問',
    web_title: '來自網路',
    more_title: '片庫裡還有',
    see_all: '查看片庫裡全部 {n} 部',
    see_all_many: '查看片庫裡全部 {n}+ 部',
    search_all: '在整個片庫裡搜尋',
    learn_cta: '排成一門課，一講一講跟著學',
    series_parts: '全 {n} 講',
    play_all: '整套播放',
    web_note: '今天從網路上查到的，不在片庫裡。請以原網頁為準。',
    web_mark: '網路',
    step_web: '在網路上查了「{q}」',
    step_web_run: '正在網路上查「{q}」…',
    step_web_any: '在網路上查了一下',
  },
  ja: {
    summary: '概要',
    ai_summary: 'AI 要約',
    ask_label: 'この動画について聞く',
    ask_ph: 'どの経典の話ですか？修行の話はどこからですか？',
    ask_btn: '聞く',
    thinking: '探しています…',
    no_transcript: 'この動画には文字起こしがないため、タイトルと説明だけをもとに答えています。',
    sampled: '長い動画のため、文字起こしの抜粋をもとに答えています。',
    moments: '該当箇所',
    error: 'うまくいきませんでした。少し後でもう一度お試しください。',
    unavailable: 'AI は今使えません。少し後でもう一度お試しください。',
    turnstile: 'ブラウザの確認が完了しませんでした。「もう一度試す」を押して、表示される確認を済ませてください。',
    turnstile_blocked: 'ブラウザの確認を読み込めませんでした。コンテンツブロッカーかこのネットワークが challenges.cloudflare.com を止めている可能性があります。許可するか別のネットワークにして、「もう一度試す」を押してください。',
    left: '今日はあと {n} 回 · {time} にリセット',
    limit_ip: '今日の無料の{what}を使い切りました。{time}（{rel}）に戻ります。',
    limit_global: '今日の AI の上限に達しました。{time}（{rel}）に戻ります。',
    what_translate: '翻訳',
    what_ask: '質問',
    what_summary: '要約',
    alt_translate: '他の方が翻訳した字幕はそのまま読めます。YouTube では：設定 → 字幕 → 自動翻訳。',
    alt_ask: '下の文字起こしはいつでも読めて、検索できます。',
    alt_site: '検索は制限なく使えます。',
    translating: '翻訳しています…',
    translate_btn: '字幕を翻訳',
    partial: '長い動画のため、前半を翻訳しました。',
    no_subs: 'まだ翻訳できる文字起こしがありません。YouTube では：設定 → 字幕 → 自動翻訳。',
    site_empty: 'ライブラリに合う動画がまだありません。先生、経典、テーマ、修行法で試してください。',
    site_videos: '近い動画',
    help_first: '最初にお読みください',
    compared: '並べて見る',
    restricted: '師から受けるもの',
    spoken: '{lang}音声',
    in_videos: '{n} 本',
    step_search: '「{q}」を検索',
    step_browse: '条件で閲覧',
    step_in_school: '（{t}）',
    step_since: '、{s} 以降',
    step_days: '、直近 {n} 日',
    step_channel: '{h} を確認',
    step_school: '{t}を閲覧',
    step_term: '用語集で「{t}」を確認',
    step_recommend: '視聴履歴から選びました',
    step_path: '「{t}」の学ぶ順番を作成',
    step_path_any: '学ぶ順番を作成',
    step_compare: '「{t}」を伝統ごとに比較',
    trad_theravada: '上座部',
    trad_mahayana: '大乗',
    trad_vajrayana: 'チベット仏教',
    trad_secular: '世俗の実践',
    trad_pan: '伝統を越えて',
    stopped: '回答が途中で止まりました。もう一度お尋ねください。',
    writing: '回答を書いています…',
    read_more: '続きを読む',
    read_less: '閉じる',
    retry: 'もう一度試す',
    step_search_run: 'ライブラリで「{q}」を検索中…',
    found_n: '{n} 件',
    lib_title: 'ライブラリの法話',
    path_title: 'この順で見る',
    next_label: '続けて聞く',
    web_title: 'ウェブから',
    more_title: 'ライブラリにはほかにも',
    see_all: 'ライブラリの {n} 本をすべて見る',
    see_all_many: 'ライブラリの {n} 本以上をすべて見る',
    search_all: 'ライブラリ全体で検索',
    learn_cta: '講座にして一本ずつ学ぶ',
    series_parts: '全{n}回',
    play_all: 'すべて再生',
    web_note: '今日ウェブで調べた情報で、ライブラリの動画ではありません。元のページで確かめてください。',
    web_mark: 'ウェブ',
    step_web: 'ウェブで「{q}」を調べました',
    step_web_run: 'ウェブで「{q}」を調べています…',
    step_web_any: 'ウェブで調べました',
  },
  ko: {
    summary: '요약',
    ai_summary: 'AI 요약',
    ask_label: '이 영상에 대해 묻기',
    ask_ph: '어떤 경전인가요? 수행 이야기는 어디서부터 나오나요?',
    ask_btn: '묻기',
    thinking: '찾는 중…',
    no_transcript: '이 영상에는 자막 원문이 없어 제목과 설명만으로 답합니다.',
    sampled: '긴 영상이라 자막 원문의 일부를 바탕으로 답합니다.',
    moments: '해당 구간',
    error: '문제가 생겼습니다. 잠시 후 다시 시도해 주세요.',
    unavailable: '지금은 AI를 쓸 수 없습니다. 잠시 후 다시 시도해 주세요.',
    turnstile: '브라우저 확인을 통과하지 못했습니다. 다시 시도를 누른 뒤 나타나는 확인을 마쳐 주세요.',
    turnstile_blocked: '브라우저 확인을 불러오지 못했습니다. 콘텐츠 차단기나 지금 네트워크가 challenges.cloudflare.com을 막고 있을 수 있습니다. 허용하거나 네트워크를 바꾼 뒤 다시 시도를 눌러 주세요.',
    left: '오늘 {n}회 남음 · {time} 초기화',
    limit_ip: '오늘의 무료 {what}을(를) 다 썼습니다. {time}({rel})에 다시 가능합니다.',
    limit_global: '오늘 AI 사용량이 한도에 도달했습니다. {time}({rel})에 다시 가능합니다.',
    what_translate: '번역',
    what_ask: '질문',
    what_summary: '요약',
    alt_translate: '다른 분이 번역한 자막은 그대로 볼 수 있습니다. YouTube에서는: 설정 → 자막 → 자동 번역.',
    alt_ask: '아래 자막 원문은 언제든 읽고 검색할 수 있습니다.',
    alt_site: '검색은 제한 없이 쓸 수 있습니다.',
    translating: '번역 중…',
    translate_btn: '자막 번역',
    partial: '긴 영상이라 앞부분만 번역했습니다.',
    no_subs: '아직 번역할 자막 원문이 없습니다. YouTube에서는: 설정 → 자막 → 자동 번역.',
    site_empty: '자료실에 맞는 영상이 아직 없습니다. 스승, 경전, 주제, 수행법으로 찾아보세요.',
    site_videos: '가까운 영상',
    help_first: '먼저 읽어 주세요',
    compared: '나란히 보기',
    restricted: '스승에게서 받는 수행',
    spoken: '{lang} 음성',
    in_videos: '{n}개',
    step_search: '「{q}」 검색',
    step_browse: '조건으로 찾아봄',
    step_in_school: ' ({t})',
    step_since: ', {s} 이후',
    step_days: ', 최근 {n}일',
    step_channel: '{h} 확인',
    step_school: '{t} 둘러봄',
    step_term: '용어집에서 「{t}」 확인',
    step_recommend: '시청 기록에서 골랐습니다',
    step_path: '「{t}」 공부 순서를 만들었습니다',
    step_path_any: '공부 순서를 만들었습니다',
    step_compare: '「{t}」를 전통별로 비교',
    trad_theravada: '상좌부',
    trad_mahayana: '대승',
    trad_vajrayana: '티베트 불교',
    trad_secular: '세속 수행',
    trad_pan: '전통을 넘어',
    stopped: '답변이 끝나기 전에 멈췄습니다. 다시 물어봐 주세요.',
    writing: '답변을 쓰는 중…',
    read_more: '더 보기',
    read_less: '접기',
    retry: '다시 시도',
    step_search_run: '자료실에서 「{q}」 검색 중…',
    found_n: '{n}개 찾음',
    lib_title: '자료실의 법문',
    path_title: '이 순서로 보기',
    next_label: '이어서 묻기',
    web_title: '웹에서',
    more_title: '자료실에 더 있습니다',
    see_all: '자료실의 {n}개 모두 보기',
    see_all_many: '자료실의 {n}개 이상 모두 보기',
    search_all: '자료실 전체에서 찾기',
    learn_cta: '과정으로 만들어 한 편씩 배우기',
    series_parts: '전 {n}강',
    play_all: '전체 재생',
    web_note: '오늘 웹에서 찾은 정보이며 자료실 영상이 아닙니다. 원문을 확인하세요.',
    web_mark: '웹',
    step_web: '웹에서 “{q}”을(를) 찾아봤습니다',
    step_web_run: '웹에서 “{q}”을(를) 찾는 중…',
    step_web_any: '웹에서 찾아봤습니다',
  },
  vi: {
    summary: 'Tóm tắt',
    ai_summary: 'Tóm tắt của AI',
    ask_label: 'Hỏi về video này',
    ask_ph: 'Đây là bộ kinh nào? Đoạn nào nói về thực hành?',
    ask_btn: 'Hỏi',
    thinking: 'Đang tìm…',
    no_transcript: 'Video này không có bản chép lời, nên câu trả lời chỉ dựa vào tiêu đề và mô tả.',
    sampled: 'Video dài: câu trả lời dựa trên các đoạn trích của bản chép lời.',
    moments: 'Các đoạn liên quan',
    error: 'Có lỗi xảy ra. Hãy thử lại sau ít phút.',
    unavailable: 'AI hiện không dùng được. Hãy thử lại sau ít phút.',
    turnstile: 'Bước xác minh trình duyệt chưa qua. Bấm Thử lại, rồi hoàn tất bước xác minh hiện ra.',
    turnstile_blocked: 'Không tải được bước xác minh trình duyệt: trình chặn nội dung hoặc mạng này có thể đang chặn challenges.cloudflare.com. Hãy cho phép hoặc đổi mạng, rồi bấm Thử lại.',
    left: 'Hôm nay còn {n} lượt · đặt lại lúc {time}',
    limit_ip: 'Bạn đã dùng hết lượt {what} miễn phí hôm nay. Có lại lúc {time} ({rel}).',
    limit_global: 'AI đã đạt giới hạn hôm nay. Có lại lúc {time} ({rel}).',
    what_translate: 'dịch',
    what_ask: 'hỏi',
    what_summary: 'tóm tắt',
    alt_translate: 'Phụ đề người khác đã dịch vẫn xem được. Trên YouTube: Cài đặt → Phụ đề → Tự động dịch.',
    alt_ask: 'Bản chép lời bên dưới vẫn đọc và tìm kiếm được.',
    alt_site: 'Tìm kiếm vẫn dùng được, không giới hạn.',
    translating: 'Đang dịch…',
    translate_btn: 'Dịch phụ đề',
    partial: 'Video dài: đã dịch phần đầu.',
    no_subs: 'Chưa có bản chép lời để dịch. Trên YouTube: Cài đặt → Phụ đề → Tự động dịch.',
    site_empty: 'Thư viện chưa có video phù hợp. Hãy thử một vị thầy, bộ kinh, chủ đề hoặc pháp tu.',
    site_videos: 'Các video gần nhất',
    help_first: 'Xin đọc phần này trước',
    compared: 'Đặt cạnh nhau',
    restricted: 'Thọ nhận từ vị thầy',
    spoken: '{lang}',
    in_videos: '{n} video',
    step_search: 'Đã tìm “{q}”',
    step_browse: 'Đã duyệt',
    step_in_school: ' ({t})',
    step_since: ' từ {s}',
    step_days: ' · {n} ngày gần đây',
    step_channel: 'Đã xem {h}',
    step_school: 'Đã xem {t}',
    step_term: 'Đã tra “{t}” trong bảng thuật ngữ',
    step_recommend: 'Chọn theo những gì bạn đã xem',
    step_path: 'Đã sắp lộ trình cho “{t}”',
    step_path_any: 'Đã sắp lộ trình học',
    step_compare: 'Đã so sánh các truyền thống về “{t}”',
    trad_theravada: 'Nam truyền',
    trad_mahayana: 'Đại thừa',
    trad_vajrayana: 'Kim Cương thừa',
    trad_secular: 'Thế tục',
    trad_pan: 'Liên truyền thống',
    stopped: 'Câu trả lời dừng lại khi chưa xong. Hãy hỏi lại.',
    writing: 'Đang viết câu trả lời…',
    read_more: 'Xem thêm',
    read_less: 'Thu gọn',
    retry: 'Thử lại',
    step_search_run: 'Đang tìm “{q}” trong thư viện…',
    found_n: 'Tìm thấy {n}',
    lib_title: 'Bài giảng trong thư viện',
    path_title: 'Xem theo thứ tự này',
    next_label: 'Hỏi tiếp',
    web_title: 'Từ web',
    more_title: 'Thư viện còn có',
    see_all: 'Xem tất cả {n} video trong thư viện',
    see_all_many: 'Xem tất cả hơn {n} video trong thư viện',
    search_all: 'Tìm trong toàn thư viện',
    learn_cta: 'Xếp thành khóa học, học từng bài',
    series_parts: '{n} bài',
    play_all: 'Phát tất cả',
    web_note: 'Tìm trên web hôm nay, không có trong thư viện. Hãy kiểm tra trang gốc.',
    web_mark: 'web',
    step_web: 'Đã tìm trên web “{q}”',
    step_web_run: 'Đang tìm trên web “{q}”…',
    step_web_any: 'Đã tìm trên web',
  },
  th: {
    summary: 'สรุป',
    ai_summary: 'สรุปโดย AI',
    ask_label: 'ถามเกี่ยวกับวิดีโอนี้',
    ask_ph: 'เป็นคัมภีร์อะไร เริ่มพูดเรื่องการปฏิบัติตรงไหน',
    ask_btn: 'ถาม',
    thinking: 'กำลังค้นหา…',
    no_transcript: 'วิดีโอนี้ไม่มีบทถอดเสียง คำตอบจึงอิงจากชื่อและคำอธิบายเท่านั้น',
    sampled: 'วิดีโอยาว คำตอบอิงจากบางช่วงของบทถอดเสียง',
    moments: 'ช่วงที่เกี่ยวข้อง',
    error: 'มีบางอย่างผิดพลาด ลองอีกครั้งในอีกสักครู่',
    unavailable: 'ตอนนี้ใช้ AI ไม่ได้ ลองอีกครั้งในอีกสักครู่',
    turnstile: 'การยืนยันเบราว์เซอร์ไม่ผ่าน แตะลองอีกครั้ง แล้วทำการยืนยันที่ปรากฏขึ้น',
    turnstile_blocked: 'โหลดการยืนยันเบราว์เซอร์ไม่ได้ ตัวบล็อกเนื้อหาหรือเครือข่ายนี้อาจบล็อก challenges.cloudflare.com อยู่ อนุญาตหรือเปลี่ยนเครือข่าย แล้วแตะลองอีกครั้ง',
    left: 'วันนี้เหลือ {n} ครั้ง · รีเซ็ต {time}',
    limit_ip: 'ใช้{what}ฟรีของวันนี้หมดแล้ว ใช้ได้อีกครั้ง {time} ({rel})',
    limit_global: 'AI ถึงขีดจำกัดของวันนี้แล้ว ใช้ได้อีกครั้ง {time} ({rel})',
    what_translate: 'การแปล',
    what_ask: 'การถาม',
    what_summary: 'การสรุป',
    alt_translate: 'คำบรรยายที่คนอื่นแปลไว้แล้วยังดูได้ ใน YouTube: การตั้งค่า → คำบรรยาย → แปลอัตโนมัติ',
    alt_ask: 'บทถอดเสียงด้านล่างยังอ่านและค้นหาได้',
    alt_site: 'การค้นหายังใช้ได้ไม่จำกัด',
    translating: 'กำลังแปล…',
    translate_btn: 'แปลคำบรรยาย',
    partial: 'วิดีโอยาว แปลเฉพาะช่วงแรก',
    no_subs: 'ยังไม่มีบทถอดเสียงให้แปล ใน YouTube: การตั้งค่า → คำบรรยาย → แปลอัตโนมัติ',
    site_empty: 'ยังไม่มีวิดีโอที่ตรงในคลัง ลองค้นด้วยครูบาอาจารย์ คัมภีร์ หัวข้อ หรือวิธีปฏิบัติ',
    site_videos: 'วิดีโอที่ใกล้เคียง',
    help_first: 'กรุณาอ่านส่วนนี้ก่อน',
    compared: 'ดูเทียบกัน',
    restricted: 'ต้องรับจากครู',
    spoken: 'พูด{lang}',
    in_videos: '{n} คลิป',
    step_search: 'ค้นหา “{q}”',
    step_browse: 'เรียกดูตามเงื่อนไข',
    step_in_school: ' ({t})',
    step_since: ' ตั้งแต่ {s}',
    step_days: ' · {n} วันล่าสุด',
    step_channel: 'ดูข้อมูล {h}',
    step_school: 'เรียกดู {t}',
    step_term: 'ค้น “{t}” ในอภิธานศัพท์',
    step_recommend: 'เลือกจากที่คุณเคยดู',
    step_path: 'จัดลำดับการเรียนเรื่อง “{t}”',
    step_path_any: 'จัดลำดับการเรียน',
    step_compare: 'เทียบแต่ละสายเรื่อง “{t}”',
    trad_theravada: 'เถรวาท',
    trad_mahayana: 'มหายาน',
    trad_vajrayana: 'วัชรยาน',
    trad_secular: 'แนวฆราวาส',
    trad_pan: 'ข้ามสาย',
    stopped: 'คำตอบหยุดก่อนจะเสร็จ ลองถามอีกครั้ง',
    writing: 'กำลังเขียนคำตอบ…',
    read_more: 'อ่านต่อ',
    read_less: 'ย่อลง',
    retry: 'ลองอีกครั้ง',
    step_search_run: 'กำลังค้นหา “{q}” ในคลัง…',
    found_n: 'พบ {n} รายการ',
    lib_title: 'ธรรมบรรยายในคลัง',
    path_title: 'ดูตามลำดับนี้',
    next_label: 'ถามต่อ',
    web_title: 'จากเว็บ',
    more_title: 'ในคลังยังมีอีก',
    see_all: 'ดูทั้งหมด {n} คลิปในคลัง',
    see_all_many: 'ดูทั้งหมดกว่า {n} คลิปในคลัง',
    search_all: 'ค้นทั้งคลัง',
    learn_cta: 'จัดเป็นคอร์ส เรียนทีละคลิป',
    series_parts: '{n} ตอน',
    play_all: 'เล่นทั้งหมด',
    web_note: 'ค้นจากเว็บวันนี้ ไม่ได้อยู่ในคลังวิดีโอ โปรดตรวจสอบที่หน้าต้นทาง',
    web_mark: 'เว็บ',
    step_web: 'ค้นเว็บเรื่อง “{q}” แล้ว',
    step_web_run: 'กำลังค้นเว็บเรื่อง “{q}”…',
    step_web_any: 'ค้นเว็บแล้ว',
  },
  es: {
    summary: 'Resumen',
    ai_summary: 'Resumen de IA',
    ask_label: 'Pregunta sobre este video',
    ask_ph: '¿Qué sutra es este? ¿Dónde empieza a hablar de la práctica?',
    ask_btn: 'Preguntar',
    thinking: 'Buscando…',
    no_transcript: 'Este video no tiene transcripción, así que la respuesta solo usa el título y la descripción.',
    sampled: 'Video largo: la respuesta se basa en extractos de la transcripción.',
    moments: 'Momentos',
    error: 'Algo salió mal. Inténtalo de nuevo en un momento.',
    unavailable: 'La IA no está disponible ahora. Inténtalo de nuevo en un momento.',
    turnstile: 'La verificación del navegador no se completó. Toca Reintentar y completa la verificación que aparece.',
    turnstile_blocked: 'No se pudo cargar la verificación del navegador: un bloqueador de contenido o esta red pueden estar bloqueando challenges.cloudflare.com. Permítelo o cambia de red y toca Reintentar.',
    left: 'Quedan {n} hoy · se reinicia a las {time}',
    limit_ip: 'Ya usaste tus {what} gratis de hoy. Más a las {time} ({rel}).',
    limit_global: 'La IA de DharmaTube llegó a su límite de hoy. Se reinicia a las {time} ({rel}).',
    what_translate: 'traducciones',
    what_ask: 'preguntas',
    what_summary: 'resúmenes',
    alt_translate: 'Las traducciones que ya hicieron otras personas siguen disponibles. En YouTube: Ajustes → Subtítulos → Traducción automática.',
    alt_ask: 'La transcripción de abajo se puede leer y buscar sin límite.',
    alt_site: 'La búsqueda sigue funcionando sin límites.',
    translating: 'Traduciendo…',
    translate_btn: 'Traducir subtítulos',
    partial: 'Video largo: se tradujo la primera parte.',
    no_subs: 'Aún no hay transcripción para traducir. En YouTube: Ajustes → Subtítulos → Traducción automática.',
    site_empty: 'Aún no hay nada en la biblioteca que coincida. Prueba con un maestro, un texto, un tema o una práctica.',
    site_videos: 'Videos más cercanos',
    help_first: 'Por favor, lee esto primero',
    compared: 'Lado a lado',
    restricted: 'Se recibe de un maestro',
    spoken: 'Audio: {lang}',
    in_videos: '{n} videos',
    step_search: 'Buscó “{q}”',
    step_browse: 'Exploró',
    step_in_school: ' en {t}',
    step_since: ' desde {s}',
    step_days: ' · últimos {n} días',
    step_channel: 'Consultó {h}',
    step_school: 'Exploró {t}',
    step_term: 'Consultó “{t}” en el glosario',
    step_recommend: 'Elegido según lo que has visto',
    step_path: 'Armó un camino para “{t}”',
    step_path_any: 'Armó un camino de estudio',
    step_compare: 'Comparó las tradiciones sobre “{t}”',
    trad_theravada: 'Theravada',
    trad_mahayana: 'Mahayana',
    trad_vajrayana: 'Vajrayana',
    trad_secular: 'Secular',
    trad_pan: 'Entre tradiciones',
    stopped: 'La respuesta se detuvo antes de terminar. Pregunta de nuevo.',
    writing: 'Escribiendo la respuesta…',
    read_more: 'Leer más',
    read_less: 'Mostrar menos',
    retry: 'Reintentar',
    step_search_run: 'Buscando “{q}” en la biblioteca…',
    found_n: '{n} encontrados',
    lib_title: 'Charlas de la biblioteca',
    path_title: 'Míralas en este orden',
    next_label: 'Pregunta después',
    web_title: 'De la web',
    more_title: 'Más en la biblioteca',
    see_all: 'Ver los {n} de la biblioteca',
    see_all_many: 'Ver los más de {n} de la biblioteca',
    search_all: 'Buscar en toda la biblioteca',
    learn_cta: 'Convertirlo en curso, charla a charla',
    series_parts: '{n} partes',
    play_all: 'Reproducir todo',
    web_note: 'Encontrado hoy en la web, no en la biblioteca. Verifica la fuente.',
    web_mark: 'web',
    step_web: 'Buscó en la web “{q}”',
    step_web_run: 'Buscando en la web “{q}”…',
    step_web_any: 'Buscó en la web',
  },
}
const canon = (tag) => {
  const s = String(tag || '').trim().replace(/_/g, '-')
  if (/^zh(-.*)?-(hant|tw|hk|mo)(-.*)?$/i.test(s)) return 'zh-Hant'
  if (/^zh(-|$)/i.test(s)) return 'zh'
  return s.toLowerCase().replace(/-.*$/, '')
}
const tr = (k, vars) => {
  let s = (S[LANG] || S.en)[k] ?? S.en[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}
/** "Spoken in Thai", worded as the site's cards word it (i18n video.spoken), the name from the browser like lib/format
 *  spokenName's fallback. '' when the language is not known. */
const spokenLabel = (code) => {
  if (!code) return ''
  let name = code
  try {
    name = new Intl.DisplayNames([LANG], { type: 'language' }).of(code) || code
  } catch {
    /* an unknown code: shown as it is */
  }
  return tr('spoken', { lang: name })
}
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/** The answer styles: a <link data-ai-css> in the head (/ask) or added here (the search page and the watch page
 *  load them only when an answer is shown). Resolves once the stylesheet is there (or failed: the answer shows anyway).
 *  Keep the version in step with AI_CSS_HREF in src/views/layout.tsx. */
let cssReady = null
function ensureCss() {
  if (cssReady) return cssReady
  const have = document.querySelector('link[data-ai-css]')
  const l = have || document.createElement('link')
  cssReady = l.sheet
    ? Promise.resolve()
    : new Promise((resolve) => {
        l.addEventListener('load', resolve, { once: true })
        l.addEventListener('error', resolve, { once: true })
        setTimeout(resolve, 8000) // never hold an answer back for good
      })
  if (!have) {
    l.rel = 'stylesheet'
    l.href = '/ai.css?v=27'
    l.dataset.aiCss = ''
    document.head.append(l)
  }
  return cssReady
}

// ---------------------------------------------------------------- API + Turnstile + soft limits

let siteKey = null
let tsLoad = null
let tsWidget = null
let tsWaiter = null

let tsBox = null
let tsAction = null // the action the current widget was made with (tokens name it; the server checks it)
// After a failed check the widget is drawn visibly (appearance "always") so a person can complete it, and the message
// says which failure it was (walkthrough 11-28: "Please complete the check" with no check on screen).
let tsProblem = null // 'blocked': the script never loaded (content blocker, network) | 'failed': the check did not pass
let tsVisible = false
let tsLook = null // the appearance the current widget was made with
const TS_LOAD_MS = 10000 // challenges.cloudflare.com silently blocked never fires onerror: give up after this
const TS_WAIT_MS = 60000 // an invisible check; a visible one waits for the person (TS_WAIT_VISIBLE_MS)
const TS_WAIT_VISIBLE_MS = 300000
const tsFailed = (kind) => {
  tsProblem = kind
  tsVisible = true
}

function loadTurnstile() {
  tsLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    const fail = () => {
      clearTimeout(timer)
      s.remove()
      tsLoad = null // a later try (the Retry button) loads it again
      tsFailed('blocked')
      reject(new Error('turnstile_load'))
    }
    const timer = setTimeout(fail, TS_LOAD_MS)
    s.onload = () => {
      clearTimeout(timer)
      if (window.turnstile) resolve(window.turnstile)
      else fail()
    }
    s.onerror = fail
    document.head.append(s)
  })
  return tsLoad
}

/** The Turnstile action of an AI request (the server checks the token names the endpoint it is sent to). */
const tsActionOf = (url) => {
  const p = new URL(url, location.href).pathname
  return p.startsWith('/api/summary/') ? 'summary' : p === '/api/ask-video' ? 'ask_video' : p === '/api/translate' ? 'translate' : p === '/api/ask' ? 'ask' : 'agent'
}

/** A fresh Turnstile token per AI request (tokens are single-use). Only used once the server asked for one. */
async function turnstileToken(host, action = 'agent') {
  const ts = await loadTurnstile()
  return new Promise((resolve, reject) => {
    const look = tsVisible ? 'always' : 'interaction-only'
    const timer = setTimeout(() => {
      tsFailed('failed')
      tsWaiter?.(null, new Error('turnstile_timeout'))
    }, tsVisible ? TS_WAIT_VISIBLE_MS : TS_WAIT_MS)
    tsWaiter = (tok, err) => {
      clearTimeout(timer)
      tsWaiter = null
      if (!err) tsProblem = null
      err ? reject(err) : resolve(tok)
    }
    // the widget's box left the page (an answer tried again in a new place), this request is for another endpoint
    // (each token names its action), or the check failed and the widget must now be visible: a new widget
    if (tsWidget != null && (!tsBox?.isConnected || tsAction !== action || tsLook !== look)) {
      try {
        ts.remove(tsWidget)
      } catch {
        /* already gone */
      }
      tsWidget = null
    }
    if (tsWidget == null) {
      const box = el('div', tsVisible ? 'ai-turnstile ai-turnstile--visible' : 'ai-turnstile')
      tsBox = box
      // a visible check leads its place (before an answer's loading lines), where the eye already is
      if (tsVisible) host.prepend(box)
      else host.append(box)
      tsAction = action
      tsLook = look
      tsWidget = ts.render(box, {
        sitekey: siteKey,
        action,
        appearance: look,
        execution: 'execute',
        language: LANG === 'zh-Hant' ? 'zh-tw' : LANG === 'zh' ? 'zh-cn' : LANG,
        callback: (tok) => tsWaiter?.(tok),
        'error-callback': () => {
          tsFailed('failed')
          tsWaiter?.(null, new Error('turnstile_error'))
          return true // handled here: no console error from the widget
        },
        'timeout-callback': () => {
          tsFailed('failed')
          tsWaiter?.(null, new Error('turnstile_timeout'))
        },
      })
      // the widget fills its box a moment later (an iframe): then bring it into view
      if (tsVisible) setTimeout(() => box.isConnected && box.scrollIntoView?.({ block: 'center', behavior: 'smooth' }), 700)
    } else ts.reset(tsWidget)
    ts.execute(tsWidget)
  })
}

async function api(method, url, body, host = document.body) {
  const send = async () => {
    const headers = body ? { 'content-type': 'application/json' } : {}
    if (siteKey) headers['cf-turnstile-response'] = await turnstileToken(host, tsActionOf(url)).catch(() => '')
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const data = await r.json().catch(() => ({}))
    return { ok: r.ok, status: r.status, data }
  }
  let res = await send()
  if (res.status === 403 && /^turnstile_/.test(res.data.error || '') && res.data.site_key && !siteKey) {
    siteKey = res.data.site_key
    res = await send()
  }
  return res
}

function resetWords(iso) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return { time: '', rel: '', date: '' }
  const time = at.toLocaleTimeString(LANG, { hour: 'numeric', minute: '2-digit' })
  const date = at.toLocaleDateString(LANG, { month: 'long', day: 'numeric' }) // a monthly allowance comes back on the 1st
  const mins = Math.max(1, Math.round((at.getTime() - Date.now()) / 60000))
  let rel = ''
  try {
    const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' })
    rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
  } catch {
    rel = `${Math.round(mins / 60)} h`
  }
  return { time, rel, date }
}

/** The browser check (Turnstile) did not pass: the server still says turnstile_* after the check ran. */
const checkFailed = (status, data) => {
  const failed = status === 403 && /^turnstile_/.test(data?.error || '')
  // the server refused the token (or got none): the next try draws the widget visibly
  if (failed) tsFailed(tsProblem === 'blocked' ? 'blocked' : 'failed')
  return failed
}
/** What a failed check says: the script never loaded (a blocker or the network), or the check did not pass. */
const checkText = () => tr(tsProblem === 'blocked' ? 'turnstile_blocked' : 'turnstile')

/** The failed check's line with a "Try again" button that runs the check again (/ask and the search page's answer). */
function retryNote(onRetry) {
  const p = el('p', 'ai-note ai-note--soft ai-retry', checkText())
  p.setAttribute('role', 'status')
  const b = el('button', 'ai-btn ai-btn--small ai-retry__btn', tr('retry'))
  b.type = 'button'
  b.dataset.retry = ''
  if (onRetry) b.addEventListener('click', onRetry, { once: true })
  p.append(' ', b)
  return p
}

/** Soft message for an error response; `what` = translate | ask | summary, `alt` = where else to go. */
function errorText(res, what, alt) {
  const d = res.data || {}
  if (res.status === 429 && d.error === 'limit') {
    const w = resetWords(d.resets_at)
    const main = d.scope === 'ip' ? tr('limit_ip', { what: tr(`what_${what}`), ...w }) : tr('limit_global', w)
    return alt ? `${main} ${tr(alt)}` : main
  }
  if (checkFailed(res.status, d)) return checkText()
  if (res.status === 502 || res.status === 503) return tr('unavailable')
  return tr('error')
}

/** A notice once 80% of the daily allowance is used. answers = an answer surface (the agent, "Ask about this
 *  video"): "almost used up" and, after the last one, "That was your last AI answer today", never how many are left.
 *  Translations and summaries keep "N left". */
function usageText(usage, answers = false) {
  // a pass holder on the free answers for the rest of the day: the pass holders' budget is spent (src/passes/)
  if (usage && usage.paused && usage.remaining > 0) return limitText(LANG, 'paused_note', { time: resetWords(usage.resets_at).time })
  const kind = usageKind(usage)
  if (!kind) return ''
  const time = resetWords(usage.resets_at).time
  if (answers && kind === 'last') return limitText(LANG, 'last', { time })
  if (answers) return limitText(LANG, 'nearly', { time })
  return tr('left', { n: usage.remaining, time })
}

// ---------------------------------------------------------------- the free answers used up (ai-limit.js)
// A limit the browser knows (a 429, or "0 left" after an answer) shows the card at once on the next question, without
// asking the server; the ask box says so in its placeholder until the limit ends.

/** The card for a refused question q; o.search false = without "See all results" and the videos, o.extra = one more line.
 *  The remembered limit goes in whole: whose it is changes the card's words. */
function limitView(lim, q, o = {}) {
  return limitCard({ ...lim, lang: LANG, q, search: o.search !== false, extra: o.extra })
}
/** The ask box's placeholder key for a limit (ai-limit.js limitKey, written out here). */
const phKey = (lim) => (lim.scope !== 'ip' ? 'ph_site' : 'ph_ip')
/** A 429 {error: "limit"} as the entry ai-limit.js keeps (null for any other reply). */
const limitOf = (res, bucket) => (res?.status === 429 && res.data?.error === 'limit' ? noteReply(429, res.data, bucket) : null)
/** The ask box's placeholder while a limit holds (its own placeholder back when it ends), and a repaint when it ends. */
function watchLimit(bucket, input, host) {
  const own = input.placeholder
  let timer = null
  const paint = () => {
    const lim = knownLimit(bucket)
    clearTimeout(timer)
    if (!lim) {
      input.placeholder = own
      delete host.dataset.aiLimit
      return
    }
    host.dataset.aiLimit = lim.scope
    input.placeholder = limitText(LANG, phKey(lim), resetWords(lim.resets_at))
    timer = setTimeout(paint, Math.min(lim.until - Date.now() + 500, 2 ** 31 - 1))
  }
  document.addEventListener(LIMIT_EVENT, paint)
  addEventListener('storage', (e) => e.key === LIMIT_KEY && paint()) // another tab hit or cleared it
  paint()
}

// ---------------------------------------------------------------- seeking

function seek(ms, lineIdx) {
  if (typeof window.ftSeek === 'function') {
    window.ftSeek(ms)
    // the player has scrolled away (it is pinned only on phones held upright): it comes back into view, so the moment
    // asked for is seen (the companion's answers sit under the title)
    const box = document.querySelector('.player')
    const b = box?.getBoundingClientRect()
    const top = document.getElementById('appbar')?.getBoundingClientRect().bottom ?? 0
    if (b && b.height && Math.min(b.bottom, innerHeight) - Math.max(b.top, Math.max(0, top)) < b.height / 2) box.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' })
    return
  }
  const btn = lineIdx != null ? document.querySelector(`#transcript-list [data-i="${lineIdx}"]`) : null
  if (btn) {
    btn.click() // watch.js seeks the player on transcript clicks
  } else {
    location.hash = `t=${Math.floor(ms / 1000)}`
  }
  const player = document.getElementById('yt-player')
  const r = player?.getBoundingClientRect()
  if (r && (r.bottom < 0 || r.top > innerHeight)) player.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

/** A citation from the chat links to /v/ID#t=SEC. Seek once the player exists; window.ftSeek does nothing before that. */
function seekFromHash() {
  const sec = Number(/^#t=(\d{1,6})$/.exec(location.hash)?.[1])
  if (!sec || typeof window.ftSeek !== 'function') return
  let tries = 0
  const timer = setInterval(() => {
    const player = window.YT?.get?.('yt-player')
    if (typeof player?.getPlayerState === 'function') {
      clearInterval(timer)
      window.ftSeek(sec * 1000)
    } else if (++tries > 60) clearInterval(timer)
  }, 500)
}

// ---------------------------------------------------------------- answer rendering

const TS_RE = /\[(\d{1,3}(?::\d{1,2}){1,2})(?:\s*[-–~]\s*\d{1,3}(?::\d{1,2}){1,2})?\]/g
const VREF_RE = /\[v:([A-Za-z0-9_-]{11})(?:@(\d{1,3}(?::\d{1,2}){1,2}))?\]/g
const parseTs = (label) => {
  const p = label.split(':').map(Number)
  const [h, m, s] = p.length === 3 ? p : [0, p[0], p[1]]
  return ((h * 60 + m) * 60 + s) * 1000
}

/** Paragraphs of text with inline markers turned into nodes by `mark(match) -> Node | null`. */
function richText(text, re, mark) {
  const frag = document.createDocumentFragment()
  for (const para of text.split(/\n{2,}/)) {
    const p = el('p', 'ai-answer__p')
    para.split('\n').forEach((line, li) => {
      if (li) p.append(document.createElement('br'))
      let last = 0
      for (const m of line.matchAll(re)) {
        p.append(line.slice(last, m.index))
        p.append(mark(m) ?? m[0])
        last = m.index + m[0].length
      }
      p.append(line.slice(last))
    })
    frag.append(p)
  }
  return frag
}

function citeButton(label, ms, i, extra) {
  const b = el('button', 'ai-cite', label)
  b.type = 'button'
  b.addEventListener('click', () => seek(ms, i))
  if (extra) {
    b.classList.add('ai-cite--chip')
    b.append(el('span', 'ai-cite__text', extra))
  }
  return b
}

// ---------------------------------------------------------------- watch page

function watchData() {
  try {
    return JSON.parse(document.getElementById('watch-data')?.textContent || '{}')
  } catch {
    return {}
  }
}

/** o.ask false: the summary only (the companion has the field for one's own question). */
function initPanel(panel, videoId, o = {}) {
  panel.hidden = false
  panel.replaceChildren()

  // summary, only when the page shows none
  const pageSummary = document.querySelector('.summary__text, [data-summary-text]')?.textContent?.trim()
  if (!pageSummary && panel.dataset.hasSummary !== '1') {
    // while it loads: the heading and three grey lines where the summary will be (aria-busy; the lines are aria-hidden)
    const box = el('section', 'ai-summary')
    const head = el('div', 'ai-summary__head')
    head.append(el('h2', 'ai-summary__title', tr('summary')))
    box.setAttribute('aria-busy', 'true')
    box.append(head, el('span', 'visually-hidden', ui('ui.loading')), skeletonLines(3))
    panel.append(box)
    const quiet = () => box.remove() // nice-to-have: stay quiet on errors and limits
    api('GET', `/api/summary/${videoId}?lang=${encodeURIComponent(LANG)}`, null, panel).then((res) => {
      if (!res.ok || !res.data.summary) return quiet()
      if (res.data.source !== 'label') head.append(el('span', 'ai-badge', tr('ai_summary')))
      box.replaceChildren(head, el('p', 'ai-summary__text', res.data.summary))
      box.removeAttribute('aria-busy')
    }).catch(quiet) // offline or a dropped request: no summary, quietly
  }

  if (o.ask === false) {
    if (!panel.childElementCount) panel.hidden = true
    return
  }
  // ask about this video
  const form = el('form', 'ai-ask')
  const id = 'ai-ask-input'
  const label = el('label', 'ai-ask__label', tr('ask_label'))
  label.htmlFor = id
  const row = el('div', 'ai-ask__row')
  const input = el('input', 'ai-ask__input')
  Object.assign(input, { id, type: 'text', maxLength: 500, placeholder: tr('ask_ph'), autocomplete: 'off', enterKeyHint: 'send', required: true })
  const btn = el('button', 'ai-btn', tr('ask_btn'))
  btn.type = 'submit'
  row.append(input, btn)
  const out = el('div', 'ai-out')
  out.setAttribute('aria-live', 'polite')
  form.append(label, row)
  panel.append(form, out)

  let busy = false
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const question = input.value.trim()
    if (!question || busy) return
    busy = true
    btn.disabled = true
    out.setAttribute('aria-busy', 'true')
    out.replaceChildren(el('p', 'ai-note', tr('thinking')), skeletonLines(3))
    const res = await api('POST', '/api/ask-video', { video_id: videoId, question, lang: LANG }, panel).catch(() => ({ ok: false, status: 0, data: {} }))
    busy = false
    btn.disabled = false
    out.removeAttribute('aria-busy')
    out.replaceChildren()
    if (!res.ok) {
      out.append(el('p', 'ai-note ai-note--soft', errorText(res, 'ask', 'alt_ask')))
      return
    }
    out.append(videoAnswer(res.data))
  })
}

/** One answer of POST /api/ask-video: help first in a crisis, its timestamps as buttons that seek the player, the moments
 *  it cites, what is left of today's answers. */
function videoAnswer(d) {
  const cites = Array.isArray(d.cites) ? d.cites : []
  const answer = el('div', 'ai-answer')
  if (d.safety) {
    dispatchEvent(new CustomEvent('dt:calm'))
    answer.classList.add('ai-answer--safety')
    answer.append(el('p', 'ai-safety__head', tr('help_first')))
  }
  if (d.grounded === 'metadata') answer.append(el('p', 'ai-note', tr('no_transcript')))
  else if (d.sampled) answer.append(el('p', 'ai-note', tr('sampled')))
  answer.append(
    richText(String(d.answer || ''), TS_RE, (m) => {
      if (d.grounded !== 'transcript') return null
      const c = cites.find((x) => x.ref === m[1])
      return c ? citeButton(m[1], c.t_ms, c.i) : citeButton(m[1], parseTs(m[1]))
    }),
  )
  if (cites.length) {
    const list = el('div', 'ai-cites')
    list.setAttribute('aria-label', tr('moments'))
    for (const c of cites) list.append(citeButton(c.label, c.t_ms, c.i, c.text))
    answer.append(list)
  }
  const left = usageText(d.usage)
  if (left) answer.append(el('p', 'ai-note', left))
  return answer
}

// ---------------------------------------------------------------- the watch page's companion (src/ai/entry.ts)
// The strip [data-companion] (views/pages.tsx Companion, under the channel line): the talk's ready questions and the
// field for one's own. A ready question: "video" ones POST /api/ask-video {ready: true} (its answer is kept and free once
// checked, router.ts), "expert" ones the agent (mount below, compact; a kept answer is free, so a known limit does not
// stop the request). One's own question: POST /api/ask-video, as the old box did. The talk keeps playing: nothing
// navigates, a timestamp seeks the player (and brings it back into view). The Ask button (app.js) steps aside while the
// answer is open (event dt:companion) and calls the strip into view on this page (dt:companion-call).
// A crisis is answered first by both endpoints (help, never a cached answer), whatever the question.

const CLOSE_D = 'M6 6l12 12M18 6L6 18'
function closeGlyph() {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('class', 'companion__x')
  s.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', CLOSE_D)
  s.append(p)
  return s
}

function initCompanion(strip, videoId) {
  // counted (anonymous daily totals, beacon.js; only where the page's video is known not to be made for kids, which
  // beacon.js decides): shown once it is in view (cs), a ready question tapped (cq), a question of one's own sent (co)
  const count = (k) => window.dtStats?.track({ t: 'a', k })
  const chips = [...strip.querySelectorAll('[data-q]')]
  const panel = el('div', 'companion__panel')
  panel.hidden = true
  const head = el('div', 'companion__head')
  const asked = el('p', 'companion__asked')
  asked.dir = 'auto'
  const x = el('button', 'icon-btn companion__close')
  x.type = 'button'
  x.setAttribute('aria-label', strip.dataset.close || 'Close')
  x.append(closeGlyph())
  head.append(asked, x)
  const out = el('div', 'ai-out companion__out')
  out.setAttribute('aria-live', 'polite')
  panel.append(head, out)
  const form = strip.querySelector('[data-companion-form]')
  form ? form.before(panel) : strip.append(panel)

  let run = null // the answer being written: aborted when another question is asked or the panel closes
  let openQ = ''
  let seq = 0
  const tell = (open) => document.dispatchEvent(new CustomEvent('dt:companion', { detail: { open } }))
  const mark = (q) => {
    for (const b of chips) {
      const on = !!q && b.dataset.q === q
      b.classList.toggle('is-active', on)
      b.setAttribute('aria-expanded', String(on))
    }
  }
  const openPanel = (q) => {
    openQ = q
    asked.textContent = q
    panel.hidden = false
    mark(q)
    tell(true)
  }
  const shut = () => {
    run?.abort()
    run = null
    seq++
    openQ = ''
    panel.hidden = true
    out.replaceChildren()
    mark('')
    tell(false)
  }
  x.addEventListener('click', shut)

  /** A question about what the talk says (POST /api/ask-video). ready = one of the strip's own questions. */
  async function askVideo(question, ready) {
    run?.abort()
    run = null
    const my = ++seq
    await ensureCss()
    if (my !== seq) return
    const known = ready ? null : knownLimit('ask_video')
    if (known) return out.replaceChildren(limitView(known, question)) // no round trip: the server would say the same
    out.setAttribute('aria-busy', 'true')
    out.replaceChildren(el('p', 'ai-note', tr('thinking')), skeletonLines(3))
    const res = await api('POST', '/api/ask-video', { video_id: videoId, question, lang: LANG, ...(ready ? { ready: true } : {}) }, panel).catch(() => ({ ok: false, status: 0, data: {} }))
    if (my !== seq) return
    out.removeAttribute('aria-busy')
    if (res.ok) {
      noteReply(res.status, res.data, 'ask_video')
      return out.replaceChildren(videoAnswer(res.data))
    }
    const lim = limitOf(res, 'ask_video')
    if (lim) return out.replaceChildren(limitView(lim, question))
    if (checkFailed(res.status, res.data)) return out.replaceChildren(retryNote(() => askVideo(question, ready)))
    out.replaceChildren(el('p', 'ai-note ai-note--soft', errorText(res, 'ask', 'alt_ask')))
  }
  /** A question about the talk's subject: the agent's answer, compact; its follow-ups are answered here too. */
  function askExpert(question) {
    run?.abort()
    seq++
    out.removeAttribute('aria-busy')
    out.replaceChildren()
    run = mount(out, {
      question,
      compact: true,
      tryCached: true,
      onAsk: (q) => {
        openPanel(q)
        askExpert(q)
      },
    })
  }

  for (const b of chips) {
    // the answer's styles start loading when a pointer or a finger reaches a question
    for (const ev of ['pointerenter', 'touchstart', 'focus']) b.addEventListener(ev, () => ensureCss(), { once: true, passive: true })
    b.addEventListener('click', () => {
      const q = b.dataset.q
      if (openQ === q) return shut()
      count('cq')
      openPanel(q)
      if (b.dataset.route === 'video') askVideo(q, true)
      else askExpert(q)
    })
  }
  const input = form?.querySelector('input')
  if (form && input) {
    watchLimit('ask_video', input, form)
    input.addEventListener('focus', () => ensureCss(), { once: true })
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const q = input.value.trim().slice(0, 500)
      if (!q) return
      count('co')
      input.value = ''
      input.blur() // the phone's keyboard goes: the answer is what the visitor looks at now
      openPanel(q)
      askVideo(q, false)
    })
  }
  // shown: once, when the strip first comes into view
  if (window.dtStats?.enabled && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((en) => en.isIntersecting)) return
      io.disconnect()
      count('cs')
    })
    io.observe(strip)
  }
  // the Ask button on this page: the strip comes into view with its first question ready to take
  document.addEventListener('dt:companion-call', () => {
    strip.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' })
    strip.classList.remove('is-called')
    void strip.offsetWidth
    strip.classList.add('is-called')
    setTimeout(() => strip.classList.remove('is-called'), 1600)
    ;(strip.querySelector('[data-q]') || input)?.focus({ preventScroll: true })
  })
}

function initTranslate(sel, videoId) {
  const strip = sel.closest('[data-video-id]')
  const status = el('span', 'ai-sub-status')
  status.setAttribute('aria-live', 'polite')
  ;(sel.closest('label') || sel).after(status)
  let seq = 0

  const announce = (detail) => document.dispatchEvent(new CustomEvent('dt:translation', { detail: { video_id: videoId, ...detail } }))
  const setState = (state, text = '', node = null) => {
    if (strip) strip.dataset.trState = state
    status.replaceChildren(...(text ? [text] : []), ...(node ? [node] : []))
  }

  async function translateTo(lang) {
    const my = ++seq
    if (!lang || lang === 'off') {
      setState('off')
      return announce({ lang: '', lines: null, source: 'off' })
    }
    setState('loading', tr('translating'))
    const res = await api('POST', '/api/translate', { video_id: videoId, lang }, strip || document.body).catch(() => ({ ok: false, status: 0, data: {} }))
    if (my !== seq) return // a newer choice won
    if (res.ok && Array.isArray(res.data.lines)) {
      setState('ready', res.data.partial ? tr('partial') : usageText(res.data.usage))
      announce({ lang: res.data.lang || lang, lines: res.data.lines, source: res.data.source, partial: !!res.data.partial })
    } else if (res.status === 404 && res.data.error === 'no_subtitles') setState('none', tr('no_subs'))
    else {
      setState(res.status === 429 ? 'limit' : 'error', errorText(res, 'translate', 'alt_translate'))
      // the strip's status line is small and, on phones, often under the thumb: a used-up allowance also gets a toast
      if (res.status === 429 && res.data?.error === 'limit') toast(errorText(res, 'translate'), { type: 'error', id: 'ai-limit', timeout: 6000 })
    }
  }

  sel.addEventListener('change', () => translateTo(sel.value))

  // The initial language, once watch.js has the transcript (dt:subs: its language, how many lines, the last start; it may
  // have learnt of a transcript the cached page did not know): if nobody has translated it yet, or a stored translation
  // does not reach the end (a request that stopped, a transcript that grew), offer a button instead of spending quota
  // on page load. What is stored shows meanwhile.
  let offered = false
  const offer = (info) => {
    if (offered || !info || (info.video_id && info.video_id !== videoId)) return
    offered = true
    const orig = canon(info.orig || (info.sub_langs || [])[0] || '')
    const first = sel.value
    if (!first || !orig || canon(first) === orig || (info.sub_langs || []).some((l) => canon(l) === canon(first))) return
    const button = () => {
      const b = el('button', 'ai-btn ai-btn--small', tr('translate_btn'))
      b.type = 'button'
      b.addEventListener('click', () => translateTo(sel.value))
      setState('idle', '', b)
    }
    fetch(`/api/tr/${videoId}/${encodeURIComponent(first)}`)
      .then(async (r) => {
        if (seq) return
        if (r.status !== 200) return button()
        const doc = await r.json().catch(() => null)
        if (!Array.isArray(doc?.lines)) return button()
        // anything stored under tr/ was written by a model, so it carries the AI label; fixtures are local sample data
        announce({ lang: first, lines: doc.lines, source: doc.source === 'fixture' ? 'fixture' : 'ai', partial: !!doc.partial })
        const last = doc.lines.reduce((m, l) => (typeof l?.s === 'number' && l.s > m ? l.s : m), -1)
        if (doc.partial || (typeof info.last_s === 'number' && last < info.last_s)) button()
      })
      .catch(() => {})
  }
  document.addEventListener('dt:subs', (e) => offer(e.detail))
  offer(window.dtSubs)
}

// ---------------------------------------------------------------- /ask chat (POST /api/agent, streamed)
// Conversation in sessionStorage (this tab only). The taste profile comes from state.js (browser-local).
// An answer is a composed result, filled in as the server's events arrive (src/ai/router.ts agentReply):
//   progress steps · headline (one-sentence direct answer) · body with marks ([v:ID] numbered videos, [v:ID@12:34] a
//   moment) · the cited videos as a rail (or, for a comparison, one column per tradition) · follow-up chips.
// Help in a crisis or distress leads the answer, apart from the rest (ai-res--safety). The layout follows the answer's
// kind: watch = the videos lead, path = an ordered list to play. Every section has a placeholder while it is pending, so
// the layout does not jump; the final event re-renders from the server's own result. Old messages in storage (content +
// videos) render the same way without a headline.
// window.DTAnswer.mount(container, {question, lang?, compact?, onState?}) renders one streamed answer anywhere (the
// search page): no composer, no history, no sessionStorage.

const CHAT_KEY = 'dt:chat:v1'
const CHAT_MAX = 24
const SENT_MAX = 9 // messages sent per turn (the server keeps the last 8 + the question)
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches
let msgSeq = 0

/** The stored conversation. A question with no answer after it (the tab closed or reloaded mid-answer) stays as its own
 *  failed turn: marked failed (never sent again as context) and followed by a "stopped" note, so the next question is
 *  never merged with it. */
function loadChat() {
  try {
    const v = JSON.parse(sessionStorage.getItem(CHAT_KEY) || '[]')
    const list = Array.isArray(v) ? v.filter((m) => m && typeof m.content === 'string' && ['user', 'assistant', 'error'].includes(m.role)).slice(-CHAT_MAX) : []
    const out = []
    list.forEach((m, i) => {
      out.push(m)
      const nextRole = list[i + 1]?.role
      if (m.role === 'user' && nextRole !== 'assistant' && nextRole !== 'error') {
        m.failed = true
        out.push({ role: 'error', content: tr('stopped') })
      }
    })
    return out
  } catch {
    return []
  }
}
function saveChat(convo) {
  try {
    sessionStorage.setItem(CHAT_KEY, JSON.stringify(convo.slice(-CHAT_MAX)))
  } catch {
    /* storage blocked or full: the chat still works for this page view */
  }
}

/** {channels:[{id,w}], entities:[{slug,w}], recent:[id]} from state.js, or undefined when there is nothing yet. */
async function tasteProfile() {
  try {
    const { state } = await import('./state.js')
    const r2 = (w) => Math.round(w * 100) / 100
    const channels = state.topSignals('channels', 8).map(([id, w]) => ({ id, w: r2(w) }))
    const entities = state.topSignals('entities', 8).map(([slug, w]) => ({ slug, w: r2(w) }))
    const recent = state.history().slice(0, 10).map((x) => x.id)
    return channels.length || entities.length || recent.length ? { channels, entities, recent } : undefined
  } catch {
    return undefined
  }
}

const fmtDur = (sec) => {
  if (!(sec > 0)) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const ss = String(Math.floor(sec % 60)).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Past-tense line for a finished step (also old stored messages). */
function stepText(st) {
  const a = st.args || {}
  switch (st.tool) {
    case 'search_videos': {
      let t = a.query ? tr('step_search', { q: a.query }) : tr('step_browse')
      if (a.school) t += tr('step_in_school', { s: a.school })
      if (a.since) {
        const d = /^(\d+)\s*d$/i.exec(String(a.since))
        t += d ? tr('step_days', { n: d[1] }) : tr('step_since', { s: a.since })
      }
      return t
    }
    case 'get_channel':
      return tr('step_channel', { h: a.handle || '' })
    case 'list_school':
      return tr('step_school', { s: a.school || a.content || '' })
    case 'explain_term':
      return tr('step_term', { t: a.term || '' })
    case 'recommend':
      return tr('step_recommend')
    case 'learning_path':
      return a.topic ? tr('step_path', { t: a.topic }) : tr('step_path_any')
    case 'compare_traditions':
      return tr('step_compare', { t: a.text_or_topic || '' })
    case 'web_search':
      return a.query ? tr('step_web', { q: a.query }) : tr('step_web_any')
    default:
      return st.tool
  }
}
/** The line for a running step. */
function runningText(st) {
  const a = st.args || {}
  if (st.tool === 'search_videos' && a.query) return tr('step_search_run', { q: a.query })
  if (st.tool === 'web_search' && a.query) return tr('step_web_run', { q: a.query })
  if (st.tool === 'model') return st.writing ? tr('writing') : tr('thinking')
  return stepText(st)
}
/** What a finished step found: "8 found". */
function resultText(st) {
  if (st.error || st.n == null || st.tool === 'model' || !st.n) return ''
  return tr('found_n', { n: st.n })
}

// ---- marks in the answer: [v:ID] -> numbered video chip; [v:ID@12:34] -> the chip with the moment

const MARK_RE = /\[v:([A-Za-z0-9_-]{11})(?:@(\d{1,3}(?::\d{1,2}){1,2}))?\]|\[w:([A-Z])\]/g
/** http(s) links only: a web card's URL comes from the server, this keeps anything else out of an href. */
const safeHref = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '')
/** Groups "[v:a, v:b]" -> single marks; an unfinished mark at the end of a streaming text is cut. */
function normMarks(text, streaming) {
  let t = String(text || '').replace(
    /\[\s*(v:\s*[A-Za-z0-9_-]{11}(?:\s*[,;，、]\s*(?:v:\s*)?[A-Za-z0-9_-]{11})+)\s*\]/g,
    (_m, g) => g.split(/[,;，、]/).map((x) => `[v:${x.replace(/^\s*(v:)?\s*/, '').trim()}]`).join(''),
  )
  if (streaming) t = t.replace(/\[[^\]\n]{0,20}$/, '')
  return t
}

/** One line of text with its marks as chips, appended to `p`. ctx: {num, videos, web} (see markedText). [w:A] = a fact
 *  from the web: a chip that says so and opens its source (the cards under the answer list them all). */
function appendMarked(p, line, ctx) {
  let last = 0
  for (const m of line.matchAll(MARK_RE)) {
    // a no-break space ties the mark to the word before it (a chip never starts a line on its own)
    p.append(line.slice(last, m.index).replace(/[ \t]+$/, '\u00a0'))
    last = m.index + m[0].length
    if (m[3]) {
      const w = ctx.web?.get(m[3])
      const href = safeHref(w?.url)
      if (!href) continue
      const a = el('a', 'ai-wref', `${tr('web_mark')} ${m[3]}`)
      Object.assign(a, { href, target: '_blank', rel: 'noopener noreferrer nofollow' })
      a.title = [w.site, w.title].filter(Boolean).join(' · ')
      p.append(a)
      continue
    }
    const n = ctx.num.get(m[1])
    if (!n) continue
    const a = el('a', 'ai-vref', m[2] ? `${n} · ${m[2]}` : String(n))
    a.href = m[2] ? `/v/${m[1]}#t=${Math.floor(parseTs(m[2]) / 1000)}` : `/v/${m[1]}`
    const v = ctx.videos.get(m[1])
    if (v?.title) a.title = v.title
    p.append(a)
  }
  p.append(line.slice(last))
  return p
}

/** "1. text" lines (a path): their number, for the numbered-line look. */
const NUM_LINE = /^\s*(\d{1,2})[.)、．]\s+(.*)$/

/** Paragraphs with marks as chips. ctx: {num: Map(id -> n), videos: Map(id -> video)}. A paragraph made only of numbered
 *  lines ("1. why watch it [v:ID]") becomes an ordered list. */
function markedText(text, ctx, cls = 'ai-res__p', tag = 'p') {
  const frag = document.createDocumentFragment()
  for (const para of String(text || '').split(/\n{2,}/)) {
    if (!para.trim()) continue
    const lines = para.split('\n').filter((l) => l.trim())
    if (tag === 'p' && lines.length >= 2 && lines.every((l) => NUM_LINE.test(l))) {
      const ol = el('ol', 'ai-res__ol')
      ol.dir = 'auto'
      for (const l of lines) {
        const [, n, rest] = NUM_LINE.exec(l)
        const li = el('li', 'ai-res__li')
        li.append(el('span', 'ai-res__n', n), appendMarked(el('span', 'ai-res__lt'), rest, ctx))
        ol.append(li)
      }
      frag.append(ol)
      continue
    }
    const p = el(tag, cls)
    p.dir = 'auto'
    para.split('\n').forEach((line, li) => {
      if (li) p.append(document.createElement('br'))
      appendMarked(p, line, ctx)
    })
    frag.append(p)
  }
  return frag
}

// ---- cards

/** One video card (rail): numbered when the answer cites it. The title is the viewer's language when one is stored
 *  (titles.js fills in a translation otherwise); restricted talks carry their small flag. */
/** YouTube's WebP copy of one of a video's pictures (lib/format.ts thumbHi / thumbSet). */
const ytSharp = (id, name) => `https://i.ytimg.com/vi_webp/${encodeURIComponent(id)}/${name}.webp`
function videoCard(v, o = {}) {
  const li = el('li', 'ai-vcard')
  const a = el('a', 'ai-vcard__link')
  // a talk that stands for its whole series opens the series (every part, in order, from the first)
  const ser = v.series && typeof v.series.href === 'string' && v.series.href.startsWith('/series/') ? v.series : null
  a.href = ser ? ser.href : `/v/${v.video_id}`
  if (ser) li.classList.add('ai-vcard--series')
  const media = el('span', 'ai-vcard__media')
  const img = el('img', 'ai-vcard__thumb')
  // the sharp WebP files in a srcset (lib/format.ts thumbSet; app.js swaps a missing one back to hqdefault.jpg); a
  // fixture's own picture as it comes
  if (/^fx\d{9}$/.test(v.video_id) && v.thumbnail) Object.assign(img, { src: v.thumbnail })
  else Object.assign(img, { src: ytSharp(v.video_id, 'hq720'), srcset: `${ytSharp(v.video_id, 'mqdefault')} 320w, ${ytSharp(v.video_id, 'hq720')} 1280w`, sizes: '(max-width: 767.98px) 70vw, 300px' })
  Object.assign(img, { alt: '', loading: 'lazy', decoding: 'async', width: 320, height: 180 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  if (o.n) media.append(el('span', 'ai-vcard__num', String(o.n)))
  const dur = fmtDur(v.duration)
  if (dur && !ser) media.append(el('span', 'ai-vcard__dur', dur))
  const text = el('span', 'ai-vcard__text')
  if (ser && ser.n > 1) media.append(el('span', 'ai-vcard__parts', tr('series_parts', { n: ser.n })))
  const title = el('span', 'ai-vcard__title', ser ? ser.title || v.title || v.video_id : v.title || v.video_id)
  title.dir = 'auto'
  if (!ser) title.dataset.trTitle = v.video_id
  // the spoken language leads the line, as on the site's cards: a talk in another language is never a surprise
  const meta = el('span', 'ai-vcard__meta', [spokenLabel(v.orig_lang), v.channel, v.tradition ? tr(`trad_${v.tradition}`) : ''].filter(Boolean).join(' · '))
  meta.dir = 'auto'
  text.append(title, meta)
  if (ser) text.append(el('span', 'ai-vcard__play', `▶ ${tr('play_all')}`))
  if (v.restricted) text.append(el('span', 'ai-vcard__flag', tr('restricted')))
  a.append(media, text)
  li.append(a)
  return li
}
function skelVideo() {
  const li = el('li', 'ai-vcard ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return li
}

// ---- the composed result

function section(cls, title) {
  const box = el('section', `ai-res__sec ${cls}`)
  box.append(el('h3', 'ai-res__kicker', title))
  return box
}

/**
 * The result view for one answer. live = true while the stream runs (placeholders); paint(m) draws a finished message.
 * o.compact = denser, the body clamped with "Read more", rails capped at one row (the search page's panel). Returns the
 * node plus the methods the stream calls.
 */
function resultView(onAsk, live, o = {}) {
  const mid = `m${++msgSeq}`
  const root = el('article', 'ai-res')
  if (o.compact) root.classList.add('ai-res--compact')
  root.dataset.state = live ? 'pending' : 'done'
  const steps = el('ol', 'ai-res__steps')
  steps.setAttribute('aria-live', 'polite')
  const safety = el('p', 'ai-res__safety', tr('help_first'))
  safety.hidden = true
  const head = el('h2', 'ai-res__headline')
  head.dir = 'auto'
  const body = el('div', 'ai-res__body')
  body.id = `${mid}-body`
  // compact (the search page): the body is clamped to about five lines; "Read more" opens it in place. The button shows
  // the moment the text overflows (while it streams), so nothing moves when the answer ends.
  const more = el('button', 'ai-more', tr('read_more'))
  more.type = 'button'
  more.hidden = true
  more.setAttribute('aria-expanded', 'false')
  more.setAttribute('aria-controls', body.id)
  more.addEventListener('click', () => {
    const open = !root.classList.contains('is-open')
    root.classList.toggle('is-open', open)
    more.setAttribute('aria-expanded', String(open))
    more.textContent = open ? tr('read_less') : tr('read_more')
  })
  const checkClamp = () => {
    if (!o.compact || root.classList.contains('is-open')) return
    const over = body.scrollHeight > body.clientHeight + 4
    body.classList.toggle('has-more', over)
    if (over) more.hidden = false
  }
  // a narrower page later (a folding phone closed, a window resized) can clamp text that fitted: check again
  if (o.compact && 'ResizeObserver' in window) new ResizeObserver(() => checkClamp()).observe(body)
  const lib = section('ai-res__lib', tr('lib_title'))
  const rail = el('ol', 'ai-rail')
  lib.append(rail)
  const cmp = el('section', 'ai-compare')
  cmp.setAttribute('aria-label', tr('compared'))
  cmp.hidden = true
  // pages from the web: always apart from the library's talks, and said to be from the web
  const webSec = section('ai-res__web', tr('web_title'))
  const webNote = el('p', 'ai-res__webnote', tr('web_note'))
  const webList = el('ol', 'ai-wlist')
  webSec.append(webNote, webList)
  webSec.hidden = true
  const next = el('div', 'ai-res__next')
  next.setAttribute('role', 'group')
  next.setAttribute('aria-label', tr('next_label'))
  next.hidden = true
  // under the answer: the other talks the lookups found on the question, and the search page for its subject
  const moreSec = section('ai-res__more', tr('more_title'))
  const moreList = el('ol', 'ai-mlist')
  const allLink = el('a', 'ai-res__all')
  moreSec.append(moreList, allLink)
  moreSec.hidden = true
  // Study a subject (/learn): a study request ("系统学《心经》") can be made a course (the server says so: payload.learn)
  const learnLink = el('a', 'btn btn--small ai-res__learn')
  learnLink.hidden = true
  const foot = el('p', 'ai-note ai-nearly ai-res__foot')
  foot.hidden = true
  root.append(steps, safety, head, body, more, learnLink, lib, moreSec, cmp, webSec, next, foot)

  const st = { headline: '', body: '', videos: [], cited: false, cands: [], stepList: [], writing: false, kind: 'answer', compare: null, web: [] }
  if (live) {
    head.append(el('span', 'ai-skel ai-skel--h'), el('span', 'ai-skel ai-skel--h ai-skel--short'))
    body.append(el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
    for (let i = 0; i < 3; i++) rail.append(skelVideo())
  }

  /** Layout by kind: watch = the videos right under the headline. */
  const layout = (kind) => {
    st.kind = ['watch', 'path'].includes(kind) ? kind : 'answer'
    root.dataset.kind = st.kind
    if (st.kind === 'watch') head.after(lib)
    else more.after(lib)
    lib.querySelector('.ai-res__kicker').textContent = st.kind === 'path' ? tr('path_title') : tr('lib_title')
  }

  // numbering: the answer's own cite order among the videos known so far (the server's list once done)
  const ctxFor = (text) => {
    const known = new Map()
    for (const v of [...st.videos, ...st.cands]) if (!known.has(v.video_id)) known.set(v.video_id, v)
    const num = new Map()
    if (st.final) st.videos.forEach((v, i) => st.cited && num.set(v.video_id, i + 1))
    else for (const m of String(text).matchAll(/\[v:([A-Za-z0-9_-]{11})/g)) if (known.has(m[1]) && !num.has(m[1])) num.set(m[1], num.size + 1)
    const web = new Map(st.web.filter((w) => w && w.letter).map((w) => [w.letter, w]))
    return { num, videos: known, web }
  }

  const paintSteps = () => {
    const list = st.stepList.filter((x) => !(st.final && x.tool === 'model'))
    steps.replaceChildren(
      ...list.map((x) => {
        const li = el('li', 'ai-step')
        li.dataset.state = x.state === 'done' ? (x.error ? 'error' : 'done') : 'active'
        li.append(el('span', 'ai-step__dot'))
        const t = el('span', 'ai-step__text', x.state === 'done' ? (x.tool === 'model' ? tr('writing') : stepText(x)) : runningText({ ...x, writing: st.writing }))
        t.dir = 'auto'
        li.append(t)
        const r = x.state === 'done' ? resultText(x) : ''
        if (r) li.append(el('span', 'ai-step__n', r))
        return li
      }),
    )
    steps.hidden = !list.length
  }

  let raf = 0
  const paintText = () => {
    raf = 0
    const streaming = !st.final
    const ctx = ctxFor(`${st.headline}\n${st.body}`)
    if (st.headline) head.replaceChildren(markedText(normMarks(st.headline, streaming), ctx, 'ai-res__hl', 'span'))
    else if (st.final) head.replaceChildren()
    if (st.body) body.replaceChildren(markedText(normMarks(st.body, streaming), ctx))
    else if (st.final) body.replaceChildren()
    head.hidden = st.final && !st.headline
    body.hidden = st.final && !st.body
    if (o.compact) requestAnimationFrame(checkClamp)
  }
  const queueText = () => {
    if (!raf) raf = requestAnimationFrame(paintText)
  }

  const paintRail = () => {
    const shown = new Set()
    const items = []
    const ctx = ctxFor(`${st.headline}\n${st.body}`)
    const add = (v, o2) => {
      if (!v || shown.has(v.video_id) || items.length >= 16) return
      shown.add(v.video_id)
      items.push(videoCard(v, o2))
    }
    if (st.final) st.videos.forEach((v, i) => add(v, { n: st.cited ? i + 1 : 0 }))
    else {
      // cited so far first (numbered), then the candidates the first lookup found
      for (const [id, n] of ctx.num) add(ctx.videos.get(id), { n })
      for (const v of st.cands.slice(0, 4)) add(v, {})
    }
    if (items.length) rail.replaceChildren(...items)
    else if (st.final || st.writing) rail.replaceChildren()
    rail.classList.toggle('ai-rail--few', items.length > 0 && items.length <= 2)
    lib.hidden = (st.final || st.writing) && !items.length
  }

  /** "More in the library": one line per talk (title · spoken language · channel), then "See all N" (the search page).
   *  `all.n` null: the link without a number; `all.n` at the server's cap: "N+". */
  const paintMore = (list, all) => {
    const vids = (Array.isArray(list) ? list : []).filter((v) => v && v.video_id).slice(0, 8)
    moreList.replaceChildren(
      ...vids.map((v) => {
        const li = el('li', 'ai-mitem')
        const a = el('a', 'ai-mitem__link')
        a.href = `/v/${v.video_id}`
        const t = el('span', 'ai-mitem__title', v.title || v.video_id)
        t.dir = 'auto'
        t.dataset.trTitle = v.video_id
        const meta = el('span', 'ai-mitem__meta', [spokenLabel(v.orig_lang), v.channel].filter(Boolean).join(' · '))
        meta.dir = 'auto'
        a.append(t, meta)
        li.append(a)
        return li
      }),
    )
    moreList.hidden = !vids.length
    const href = all && typeof all.href === 'string' && all.href.startsWith('/search?') ? all.href : ''
    const n = all && Number.isFinite(all.n) && all.n > 0 ? all.n : 0
    allLink.hidden = !href
    if (href) {
      allLink.href = href
      const num = n ? new Intl.NumberFormat(LANG).format(n) : ''
      allLink.textContent = `${n ? tr(n >= 5000 ? 'see_all_many' : 'see_all', { n: num }) : tr('search_all')} →`
    }
    moreSec.querySelector('.ai-res__kicker').hidden = !vids.length
    moreSec.hidden = !vids.length && !href
  }

  /** The web's pages as cards: letter, title, site and date; each opens the page in a new tab. */
  const paintWeb = () => {
    const list = st.web.filter((w) => w && safeHref(w.url)).slice(0, 8)
    webSec.hidden = !list.length
    webList.replaceChildren(
      ...list.map((w) => {
        const li = el('li', 'ai-wcard')
        const a = el('a', 'ai-wcard__link')
        Object.assign(a, { href: safeHref(w.url), target: '_blank', rel: 'noopener noreferrer nofollow' })
        a.append(el('span', 'ai-wcard__letter', String(w.letter || '')))
        const text = el('span', 'ai-wcard__text')
        const t = el('span', 'ai-wcard__title', w.title || w.site || '')
        t.dir = 'auto'
        const meta = el('span', 'ai-wcard__meta', [w.site, w.date].filter(Boolean).join(' · '))
        meta.dir = 'auto'
        text.append(t, meta)
        a.append(text)
        li.append(a)
        return li
      }),
    )
  }

  /** A comparison: one column per tradition, in the order the library lists them (no ranking). */
  const paintCompare = () => {
    const groups = Array.isArray(st.compare?.groups) ? st.compare.groups.filter((g) => Array.isArray(g.videos) && g.videos.length) : []
    cmp.hidden = groups.length < 2
    if (cmp.hidden) return cmp.replaceChildren()
    cmp.replaceChildren(
      ...groups.map((g) => {
        const col = el('div', 'ai-compare__col')
        const h = el('h3', 'ai-compare__head', tr(`trad_${g.tradition}`))
        if (g.total) h.append(el('span', 'ai-compare__count', tr('in_videos', { n: g.total })))
        const list = el('ol', 'ai-rail ai-rail--col')
        list.append(...g.videos.slice(0, 4).map((v) => videoCard(v)))
        col.append(h, list)
        return col
      }),
    )
    lib.hidden = true // the columns hold the videos
  }

  const paintNext = (list) => {
    const qs = (Array.isArray(list) ? list : []).filter((q) => typeof q === 'string' && q.trim()).slice(0, 3)
    next.hidden = !qs.length
    next.replaceChildren(
      ...qs.map((q) => {
        const b = el('button', 'ai-chip ai-chip--next')
        b.type = 'button'
        b.append(el('span', 'ai-chip__arrow', '→'), el('span', null, q))
        b.dir = 'auto'
        b.addEventListener('click', () => onAsk?.(q))
        return b
      }),
    )
  }

  return {
    root,
    mid,
    plan(e) {
      layout(e?.form)
      // a path or a watch list: room for more cards
      if (e?.form === 'path' && !st.final) for (let i = rail.childElementCount; i < 4; i++) rail.append(skelVideo())
    },
    step(e) {
      const i = st.stepList.findIndex((x) => x.id === e.id)
      if (i >= 0) st.stepList[i] = { ...st.stepList[i], ...e }
      else st.stepList.push(e)
      paintSteps()
    },
    videos(list) {
      st.cands = Array.isArray(list) ? list : []
      paintRail()
    },
    /** The web's pages, as soon as the web returns: the cards, and the [w:X] chips in the text written so far. */
    web(list) {
      st.web = Array.isArray(list) ? list : []
      paintWeb()
      queueText()
    },
    delta(f, text) {
      if (f === 'headline') st.headline += text
      else st.body += text
      if (!st.writing) {
        st.writing = true
        paintSteps()
        paintRail()
      }
      queueText()
    },
    /** A reply that began like an answer turned into a lookup: what was shown of it goes. */
    reset() {
      st.headline = ''
      st.body = ''
      more.hidden = true
      body.classList.remove('has-more')
      head.replaceChildren(el('span', 'ai-skel ai-skel--h'), el('span', 'ai-skel ai-skel--h ai-skel--short'))
      body.replaceChildren(el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
    },
    /** A finished message (from the stream's last event, or from storage). */
    paint(m) {
      st.final = true
      st.headline = m.headline || ''
      st.body = m.body != null ? m.body : m.headline ? '' : m.content || tr('site_empty')
      st.videos = Array.isArray(m.videos) ? m.videos : []
      st.cited = !!m.cited
      st.compare = m.compare && typeof m.compare === 'object' ? m.compare : null
      st.web = Array.isArray(m.web) && !m.safety ? m.web : []
      st.stepList = (Array.isArray(m.steps) ? m.steps : []).map((x, i) => ({ ...x, id: `s${i}`, state: 'done' }))
      root.dataset.state = 'done'
      // help lines lead this answer: the server put them first, the page makes sure they read that way
      root.classList.toggle('ai-res--safety', !!m.safety)
      if (m.safety) root.dataset.safety = m.safety
      if (m.safety) dispatchEvent(new CustomEvent('dt:calm')) // app.js: the typed examples stop (no cheerful text under it)
      safety.hidden = !m.safety
      if (raf) cancelAnimationFrame(raf)
      layout(m.kind)
      paintSteps()
      paintText()
      paintRail()
      paintCompare()
      paintWeb()
      paintMore(m.safety ? [] : m.more, m.safety ? null : m.all)
      const lh = !m.safety && typeof m.learn === 'string' && m.learn.startsWith('/learn?') ? m.learn : ''
      learnLink.hidden = !lh
      if (lh) {
        learnLink.href = lh
        learnLink.textContent = `${tr('learn_cta')} →`
      }
      // no citation: the search's closest videos, said so
      if (!st.cited && st.videos.length) lib.querySelector('.ai-res__kicker').textContent = tr('site_videos')
      paintNext(m.next)
      foot.hidden = !m.note
      // the notice near the end of the day's answers, with its small ring (ai-limit.js nearlyNote)
      foot.replaceChildren(...(m.note ? nearlyNote(m.note).childNodes : []))
    },
    /** `onRetry`: the browser check failed; the line offers to run it again instead of only saying so. */
    fail(text, onRetry) {
      root.dataset.state = 'done'
      st.final = true
      for (const x of st.stepList) if (x.state !== 'done') x.state = 'done'
      paintSteps()
      head.replaceChildren()
      head.hidden = true
      if (!st.body) body.replaceChildren()
      body.hidden = !st.body
      if (!st.cands.length) lib.hidden = true
      else paintRail()
      root.append(onRetry ? retryNote(onRetry) : el('p', 'ai-note ai-note--soft', text))
    },
  }
}

function chatMessage(m, onAsk, last = false) {
  const li = el('li', `ai-msg ai-msg--${m.role}`)
  if (m.role === 'user') {
    const b = el('div', 'ai-msg__bubble', m.content)
    b.dir = 'auto'
    li.append(b)
    return li
  }
  if (m.role === 'error') {
    // a refused question: the card while the limit holds (the last turn only), else its one line; a failed browser
    // check (the last turn) offers to run it again (initChat handles the button)
    const lim = m.limit && last ? knownLimit('agent') : null
    li.append(lim ? limitView(lim, m.limit.q) : m.retry && last ? retryNote(null) : el('p', 'ai-note ai-note--soft', m.content))
    return li
  }
  const view = resultView(onAsk, false)
  view.paint(m)
  li.append(view.root)
  return li
}

/** POST /api/agent as a stream (Turnstile handled like api()). Returns the fetch Response. */
async function postAgent(body, host, signal) {
  const send = async () => {
    const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
    if (siteKey) headers['cf-turnstile-response'] = await turnstileToken(host, 'agent').catch(() => '')
    return fetch('/api/agent', { method: 'POST', headers, body: JSON.stringify(body), signal })
  }
  let r = await send()
  if (r.status === 403 && !siteKey) {
    const d = await r.clone().json().catch(() => ({}))
    if (/^turnstile_/.test(d.error || '') && d.site_key) {
      siteKey = d.site_key
      r = await send()
    }
  }
  return r
}

/** Read the event stream: each line one JSON event (":" padding ignored). Calls on(ev); resolves when the stream ends. */
async function readEvents(r, on) {
  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buf += dec.decode(value, { stream: true })
    let cut
    while ((cut = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, cut).trim()
      buf = buf.slice(cut + 1)
      if (!line.startsWith('{') && !line.startsWith('data:')) continue
      let ev = null
      try {
        ev = JSON.parse(line.startsWith('data:') ? line.slice(5) : line)
      } catch {
        /* a broken line: skip */
      }
      if (ev) on(ev)
    }
    if (done) break
  }
}

/** One event of the answer stream -> the view (unknown events are ignored). Records the final or error event. */
function applyEvent(view, ev, got) {
  if (ev.t === 'plan') view.plan(ev)
  else if (ev.t === 'step') view.step(ev)
  else if (ev.t === 'videos') view.videos(ev.videos)
  else if (ev.t === 'web') view.web(ev.sources)
  else if (ev.t === 'delta') view.delta(ev.f, ev.text || '')
  else if (ev.t === 'reset') view.reset()
  else if (ev.t === 'done') got.final = ev
  else if (ev.t === 'error') got.error = ev
}

/** The server's result -> a stored message (what the next turn sends back, and what a reload renders). */
function assistantMsg(d) {
  const headline = String(d.headline || '')
  const body = d.body != null ? String(d.body) : String(d.answer || '')
  return {
    role: 'assistant',
    content: [headline, body].filter(Boolean).join('\n\n') || String(d.answer || ''),
    headline,
    body,
    videos: (Array.isArray(d.videos) ? d.videos : []).slice(0, 16),
    steps: (Array.isArray(d.steps) ? d.steps : []).slice(0, 6),
    cited: !!d.cited,
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.safety ? { safety: d.safety } : {}),
    ...(d.compare && typeof d.compare === 'object' ? { compare: d.compare } : {}),
    ...(Array.isArray(d.web) && d.web.length ? { web: d.web.slice(0, 8) } : {}),
    ...(Array.isArray(d.next) && d.next.length ? { next: d.next.slice(0, 3) } : {}),
    ...(Array.isArray(d.more) && d.more.length ? { more: d.more.slice(0, 8) } : {}),
    ...(d.all && typeof d.all === 'object' ? { all: d.all } : {}),
    ...(typeof d.learn === 'string' ? { learn: d.learn } : {}),
    note: usageText(d.usage, true),
  }
}
/** A refused question as a stored turn: its one line (what a reload shows once the limit ends) + what the card needs. */
const limitMsg = (lim, q) => ({
  role: 'error',
  content: limitText(LANG, lim.scope === 'ip' ? 'used_ip' : 'used_site', resetWords(lim.resets_at)),
  limit: { q, scope: lim.scope, resets_at: lim.resets_at },
})

/** Would scrolling to `top` leave the large title half under the clear bar for good (the page too short to take it
 *  under entirely)? */
function titleStuck(top) {
  const title = document.querySelector('.ai-chat__title')
  const bar = document.getElementById('appbar')
  if (!title || !bar) return false
  const r = title.getBoundingClientRect()
  const max = document.documentElement.scrollHeight - innerHeight
  return Math.min(top, max) > r.top + scrollY - bar.offsetHeight && max < r.bottom + scrollY - bar.offsetHeight
}
/** A question just asked goes to the top, below the sticky header (its scroll-margin-top, ai.css); on a page too short
 *  for that, to the page's top instead, where the question is in view anyway. */
function revealQuestion(li) {
  const behavior = reduceMotion() ? 'auto' : 'smooth'
  const want = li.getBoundingClientRect().top + scrollY - (parseFloat(getComputedStyle(li).scrollMarginTop) || 0)
  if (titleStuck(want)) return scrollTo({ top: 0, behavior })
  li.scrollIntoView({ block: 'start', behavior })
}
function initChat(root) {
  const log = root.querySelector('#chat-log')
  const form = root.querySelector('#chat-form')
  const input = form.querySelector('textarea')
  const btn = form.querySelector('button[type="submit"]')
  const intro = root.querySelector('#chat-intro')
  const reset = root.querySelector('[data-chat-reset]')
  let convo = loadChat()
  let busy = false

  const paintChrome = () => {
    const empty = !convo.length
    if (intro) intro.hidden = !empty
    if (reset) reset.hidden = empty
  }
  const autosize = () => {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 168)}px`
  }
  const ask = (q) => send(q)
  log.replaceChildren(...convo.map((m, i) => chatMessage(m, ask, i === convo.length - 1)))
  saveChat(convo) // an unanswered question from before the reload is now its own failed turn
  paintChrome()
  watchLimit('agent', input, root)
  // a reply that ends shorter than the wait (a limit card, an error) can leave the page too short again: the title
  // stays whole
  new ResizeObserver(() => titleStuck(scrollY) && scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' })).observe(log)

  async function send(raw) {
    const text = String(raw || '').trim().slice(0, 500)
    if (!text || busy) return
    const userMsg = { role: 'user', content: text }
    convo.push(userMsg)
    const userLi = chatMessage(userMsg, ask)
    log.append(userLi)
    input.value = ''
    input.dispatchEvent(new Event('input')) // app.js: the typed examples start again in the empty field
    autosize()
    const known = knownLimit('agent')
    if (known) {
      // the free answers are used up and the browser knows it: the card at once, no round trip
      userMsg.failed = true
      const msg = limitMsg(known, text)
      convo.push(msg)
      saveChat(convo)
      paintChrome()
      log.append(chatMessage(msg, ask, true))
      revealQuestion(userLi)
      return
    }
    saveChat(convo)
    busy = true
    btn.disabled = true
    root.classList.add('is-busy')
    paintChrome()
    const li = el('li', 'ai-msg ai-msg--assistant')
    const view = resultView(ask, true)
    li.append(view.root)
    log.append(li)
    revealQuestion(userLi)

    const profile = await tasteProfile()
    const messages = convo
      .filter((m) => (m.role === 'user' && !m.failed) || m.role === 'assistant')
      .slice(-SENT_MAX)
      .map(({ role, content }) => ({ role, content }))
    let msg = null
    let res = null
    try {
      // the check's widget, when it has to be seen, goes in this answer's place (above the composer, in view)
      res = await postAgent({ messages, lang: LANG, stream: true, ...(profile ? { profile } : {}) }, li)
    } catch {
      res = null
    }
    const ct = res?.headers.get('content-type') || ''
    if (res?.ok && res.body && /event-stream/.test(ct)) {
      const got = {}
      await readEvents(res, (ev) => applyEvent(view, ev, got)).catch(() => undefined)
      if (got.final) {
        msg = assistantMsg(got.final)
        noteReply(200, got.final, 'agent') // 0 left: the next question shows the card at once
      } else {
        userMsg.failed = true // not sent again as context
        view.fail(got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'))
        msg = { role: 'error', content: got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'), shown: true }
      }
    } else if (res?.ok) {
      // an older server answered with JSON
      const d = await res.json().catch(() => ({}))
      msg = assistantMsg(d)
      noteReply(200, d, 'agent')
    } else {
      const data = res ? await res.json().catch(() => ({})) : {}
      userMsg.failed = true
      const lim = limitOf({ status: res?.status || 0, data }, 'agent')
      const content = errorText({ ok: false, status: res?.status || 0, data }, 'ask', 'alt_site')
      msg = lim ? limitMsg(lim, text) : checkFailed(res?.status, data) ? { role: 'error', content, retry: text } : { role: 'error', content }
    }
    if (msg.role === 'assistant') view.paint(msg)
    else if (!msg.shown) {
      li.replaceWith(chatMessage(msg, ask, true))
    }
    delete msg.shown
    convo.push(msg)
    saveChat(convo)
    busy = false
    btn.disabled = false
    root.classList.remove('is-busy')
    if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true })
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    send(input.value)
  })
  input.addEventListener('keydown', (e) => {
    // Enter sends, Shift+Enter breaks the line; never while an IME is composing (Chinese / Japanese input)
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      send(input.value)
    }
  })
  input.addEventListener('input', autosize)
  for (const chip of root.querySelectorAll('[data-prompt]')) chip.addEventListener('click', () => send(chip.dataset.prompt))
  // "Try again" after a failed browser check: the failed question and its line go, and the question is sent again
  // (the check runs again first)
  log.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-retry]')
    if (!b || busy) return
    const last = convo.at(-1)
    if (last?.role !== 'error' || !last.retry) return
    const question = last.retry
    convo = convo.slice(0, -1)
    if (convo.at(-1)?.role === 'user' && convo.at(-1).content === question) convo = convo.slice(0, -1)
    saveChat(convo)
    log.lastElementChild?.remove() // the line
    if (log.lastElementChild?.classList.contains('ai-msg--user')) log.lastElementChild.remove() // the question
    paintChrome()
    send(question)
  })
  reset?.addEventListener('click', () => {
    convo = []
    saveChat(convo)
    log.replaceChildren()
    paintChrome()
    input.focus()
  })

  // ?q=: the composer holds the question (the server put it there) and waits for a tap (security audit P2-4: any site
  // could link visitors here and spend their daily answers). It is sent at once only when this site's own Ask button
  // or one of its /ask links brought the visitor here a moment ago (app.js leaves the question in session storage, which
  // another site cannot write). Dropped from the URL either way, so a reload does not ask again.
  const url = new URL(location.href)
  const q = (url.searchParams.get('q') || '').trim().slice(0, 500)
  if (q) {
    url.searchParams.delete('q')
    history.replaceState(null, '', url.pathname + url.search + url.hash)
    let go = null
    try {
      go = JSON.parse(sessionStorage.getItem('dt:ask-go') || 'null')
      sessionStorage.removeItem('dt:ask-go')
    } catch {
      go = null
    }
    if (go && go.q === q && Date.now() - go.at < 60_000) send(q)
    else {
      if (!input.value.trim()) input.value = q
      autosize()
      input.focus({ preventScroll: true })
      try {
        input.setSelectionRange(input.value.length, input.value.length)
      } catch {
        /* not a text control */
      }
    }
  } else {
    autosize()
  }
}


// ---------------------------------------------------------------- one answer anywhere (the search page)

/**
 * window.DTAnswer.mount(container, {question, lang?, compact?, onState?}) -> {abort()}: one streamed answer rendered into
 * `container` (no composer, no history, no sessionStorage). Turnstile is handled as in the chat (the widget lives in the
 * container). onState('start' | 'text' | 'done' | 'limit' | 'error'): the host collapses its panel on error; on limit the
 * container holds the limit card (ai-limit.js; without "See all results": the host is the search page).
 * compact = denser spacing, rails capped at one row. Follow-up chips open /ask?q=… .
 */
function mount(container, opts = {}) {
  // the answer goes on the page once its stylesheet is there (what the container holds stays until then): it never
  // paints unstyled. The request starts at once; events that come first are drawn off the page.
  const css = ensureCss()
  const question = String(opts.question || '').trim().slice(0, 500)
  const lang = typeof opts.lang === 'string' && opts.lang ? opts.lang : LANG
  const onState = typeof opts.onState === 'function' ? opts.onState : () => {}
  const ctrl = new AbortController()
  let again = null // the answer asked again after a failed browser check
  let state = ''
  const set = (s) => {
    if (state === s || state === 'done' || state === 'limit' || state === 'error') return
    state = s
    try {
      onState(s)
    } catch {
      /* the host's callback failed: the answer goes on */
    }
  }
  // a follow-up chip: the host answers it in place (the companion, the Ask sheet), else /ask
  const goAsk =
    typeof opts.onAsk === 'function'
      ? opts.onAsk
      : (q) => {
          location.href = `/ask?q=${encodeURIComponent(q)}`
        }
  // the conversation before this question (the Ask sheet's follow-ups), as the chat sends it
  const history = (Array.isArray(opts.history) ? opts.history : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && !m.failed)
    .map((m) => ({ role: m.role, content: m.content }))
    .slice(-(SENT_MAX - 1))
  const onDone = typeof opts.onDone === 'function' ? opts.onDone : () => {}
  const view = resultView(goAsk, true, { compact: !!opts.compact })
  const wrap = el('div', 'ai-mount')
  // the free answers are used up: the card in place of the answer. Not "See all results" nor the videos: this is the
  // search page, they are right here.
  const showLimit = (lim) => {
    wrap.replaceChildren(limitView(lim, question, { search: false }))
    set('limit')
  }
  // a ready question's answer is usually kept (free, router.ts): asked even when the browser knows today's answers are used
  const known = question && !opts.tryCached ? knownLimit('agent') : null
  if (!known) wrap.append(view.root)
  // on the page at once but hidden (what the container held stays in view), so a Turnstile widget always has a place
  // in the document; shown in place of the rest once the styles are there
  wrap.hidden = true
  container.append(wrap)
  css.then(() => {
    if (ctrl.signal.aborted) return
    wrap.hidden = false
    container.replaceChildren(wrap)
  })
  if (known) {
    showLimit(known) // no round trip: the server would say the same
    return { abort() {} }
  }
  ;(async () => {
    if (!question) return set('error')
    set('start')
    let res = null
    try {
      // the Turnstile widget (when the server asks for one) goes inside the answer, which is put on the page with its styles
      res = await postAgent({ messages: [...history, { role: 'user', content: question }], lang, stream: true }, wrap, ctrl.signal)
    } catch {
      res = null
    }
    if (ctrl.signal.aborted) return
    const ct = res?.headers.get('content-type') || ''
    if (res?.ok && res.body && /event-stream/.test(ct)) {
      const got = {}
      await readEvents(res, (ev) => {
        if (ctrl.signal.aborted) return
        applyEvent(view, ev, got)
        if (ev.t === 'delta') set('text')
      }).catch(() => undefined)
      if (ctrl.signal.aborted) return
      if (got.final) {
        const msg = assistantMsg(got.final)
        view.paint(msg)
        noteReply(200, got.final, 'agent')
        onDone(msg)
        set('done')
      } else {
        view.fail(got.error ? errorText({ status: 502, data: {} }, 'ask', 'alt_site') : tr('stopped'))
        set('error')
      }
    } else if (res?.ok) {
      const d = await res.json().catch(() => ({}))
      const msg = assistantMsg(d)
      view.paint(msg)
      noteReply(200, d, 'agent')
      onDone(msg)
      set('done')
    } else {
      const data = res ? await res.json().catch(() => ({})) : {}
      const lim = limitOf({ status: res?.status || 0, data }, 'agent')
      if (lim) return showLimit(lim)
      if (checkFailed(res?.status, data)) {
        // the browser check did not pass: say so and offer to run it again, in place (state "check": the host keeps
        // the panel open, as for an answer)
        view.fail(checkText(), () => {
          if (!ctrl.signal.aborted) again = mount(container, opts)
        })
        return set('check')
      }
      view.fail(errorText({ ok: false, status: res?.status || 0, data }, 'ask', 'alt_site'))
      set(res?.status === 429 ? 'limit' : 'error')
    }
  })()
  return {
    abort() {
      ctrl.abort()
      again?.abort()
    },
  }
}
/** DTAnswer.toChat(convo): carry a conversation (the Ask sheet's) to /ask, which opens with it (this tab's chat). */
function toChat(convo) {
  const list = (Array.isArray(convo) ? convo : []).filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
  if (list.length) saveChat([...loadChat(), ...list])
  location.href = '/ask'
}
/** DTAnswer.css(): start loading the answer styles (the search page calls it when a chip is about to be used). */
window.DTAnswer = { mount, css: ensureCss, toChat }

// ---------------------------------------------------------------- boot

const panel = document.getElementById('ai-panel')
const sel = document.getElementById('sub-lang')
const chatRoot = document.getElementById('ai-chat')
if (panel || sel || chatRoot) {
  ensureCss()
  import('./titles.js').catch(() => {}) // chat cards carry data-tr-title too; titles.js loads once however it is reached
  const data = watchData()
  const videoId =
    panel?.dataset.videoId || sel?.closest('[data-video-id]')?.dataset.videoId || data.id || /^\/v\/([A-Za-z0-9_-]{11})/.exec(location.pathname)?.[1]
  // the companion (on for this browser: app.js has applied the preview switch) has the field for one's own question
  const companion = document.querySelector('[data-companion]:not([hidden])')
  if (panel && videoId) initPanel(panel, videoId, { ask: !companion })
  if (companion && videoId) initCompanion(companion, videoId)
  if (videoId) seekFromHash()
  if (sel && videoId) initTranslate(sel, videoId)
  if (chatRoot) initChat(chatRoot)
}
