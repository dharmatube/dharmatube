// When the free AI answers run out: a tier, not a wall. Shared by ai.js (/ask, the search page's answer, "Ask about
// this video") and app.js (the header's Ask button). No side effects on import.
//   memory   localStorage dt:ai-limit:v1 = {<bucket>: {scope: "ip"|"site", limit, resets_at, until}}: a 429 {error:
//            "limit"} from the server, or an answer whose usage says 0 left, is kept until it no longer holds, so the next
//            question shows the card at once instead of asking the server again. Buckets are the server's endpoints
//            (ai/guard.ts): "agent" (/api/agent), "ask_video", "translate", "summary"; "site" = the day's token budget for
//            everyone, which stops every bucket. Per person ("ip") for IP_RECHECK_MS at a time, site-wide for
//            SITE_RECHECK_MS at a time, never past resets_at (midnight ET): a limit may be raised during the day. A tab
//            without storage keeps it in memory.
//   card     limitCard(): one line (used up, more at {time} ({rel}) in the viewer's own time zone), then the closest
//            videos in the library for the refused question (value first) with "See all results" (/search, no limit).
//   counts   The notice near the end of the day is "almost used up", not "N left". The ways on (passes, below) say
//            plainly what each gives ("you both get 7 days of 20 answers a day"), and a pass's own limit its number.
//   ways     waysOn(): under a person's own limit, while passes are shown (src/passes/): sign in, invite a friend, a code.
//   videos   searchVideos(q): the first cards of GET /search?q= (the page "See all results" opens: edge-cached HTML,
//            its data in KV for 10 minutes; no model call, nothing new for D1 to run).
//   strings  LIMIT_S, the 8 UI languages (English is the source). All text goes in via textContent.

export const LIMIT_KEY = 'dt:ai-limit:v1'
export const SITE_RECHECK_MS = 15 * 60 * 1000
/** A per-person limit is remembered this long at a time, then the server is asked again: the limit may have been raised,
 *  the visitor may be on another network, and an answer someone already got is free. */
export const IP_RECHECK_MS = 30 * 60 * 1000
export const LIMIT_EVENT = 'dt:ai-limit'
const BUCKETS = new Set(['agent', 'ask_video', 'translate', 'summary', 'site'])

export const LIMIT_S = {
  en: {
    used_ip: 'You have used today’s free answers. More at {time} ({rel}).',
    used_site: 'Today’s AI answers are used up for everyone. More at {time} ({rel}).',
    lib: 'From the library',
    see_all: 'See all results',
    state_ip: 'You have used today’s free answers. More at {time}. Search still works.',
    state_site: 'Today’s AI answers are used up for everyone. More at {time}. Search still works.',
    ph_ip: 'More free answers at {time}',
    ph_site: 'More AI answers at {time}',
    last: 'That was your last AI answer today. More at {time}.',
    nearly: 'Today’s AI answers are almost used up · more at {time}',
    pass_used: 'You have used today’s {n} answers on your pass. More at {time} ({rel}).',
    paused_used: 'Answers on passes are paused for today across the site, and today’s free answers are used too. More at {time} ({rel}).',
    paused_note: 'Answers on passes are paused for today across the site; you have the free answers until {time}.',
    state_pass: 'You have used today’s answers on your pass. More at {time}. Search still works.',
    ph_pass: 'More answers at {time}',
    w_signin: 'Sign in: {n} answers a day',
    w_invite: 'Invite a friend: you both get {days} days of {n} answers a day',
    w_copy: 'Copy link',
    w_copied: 'Copied',
    w_share: 'Share',
    w_code: 'Have a code?',
    w_use: 'Use',
    w_ok: 'Done: {n} answers a day. Ask again.',
    w_err_format: 'That doesn’t look like a code (DT-ABCD-EFGH).',
    w_err_unknown: 'We couldn’t find that code.',
    w_err_ended: 'This code can’t be used any more.',
    w_err_retry: 'That didn’t work. Try again in a moment.',
  },
  zh: {
    used_ip: '今天的免费回答已用完，{time}（{rel}）恢复。',
    used_site: '今天全站的 AI 回答已用完，{time}（{rel}）恢复。',
    lib: '库里的视频',
    see_all: '查看全部结果',
    state_ip: '今天的免费回答已用完，{time} 恢复。搜索照常可用。',
    state_site: '今天全站的 AI 回答已用完，{time} 恢复。搜索照常可用。',
    ph_ip: '{time} 恢复免费回答',
    ph_site: '{time} 恢复 AI 回答',
    last: '这是你今天最后一次 AI 回答，{time} 恢复。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢复',
    pass_used: '今天卡上的 {n} 次回答已用完，{time}（{rel}）恢复。',
    paused_used: '今天全站卡上的回答已经用完，今天的免费回答也用完了，{time}（{rel}）恢复。',
    paused_note: '今天全站卡上的回答已经用完，{time} 之前你用的是免费回答。',
    state_pass: '今天卡上的回答已用完，{time} 恢复。搜索照常可用。',
    ph_pass: '{time} 恢复回答',
    w_signin: '登录：每天 {n} 次回答',
    w_invite: '邀请朋友：你们各得 {days} 天、每天 {n} 次回答',
    w_copy: '复制链接',
    w_copied: '已复制',
    w_share: '分享',
    w_code: '有兑换码？',
    w_use: '兑换',
    w_ok: '好了：每天 {n} 次回答。再问一次吧。',
    w_err_format: '这不像兑换码（DT-ABCD-EFGH）。',
    w_err_unknown: '没找到这个兑换码。',
    w_err_ended: '这个兑换码已经不能用了。',
    w_err_retry: '没成功，稍后再试。',
  },
  'zh-Hant': {
    used_ip: '今天的免費回答已用完，{time}（{rel}）恢復。',
    used_site: '今天全站的 AI 回答已用完，{time}（{rel}）恢復。',
    lib: '庫裡的影片',
    see_all: '查看全部結果',
    state_ip: '今天的免費回答已用完，{time} 恢復。搜尋照常可用。',
    state_site: '今天全站的 AI 回答已用完，{time} 恢復。搜尋照常可用。',
    ph_ip: '{time} 恢復免費回答',
    ph_site: '{time} 恢復 AI 回答',
    last: '這是你今天最後一次 AI 回答，{time} 恢復。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢復',
    pass_used: '今天卡上的 {n} 次回答已用完，{time}（{rel}）恢復。',
    paused_used: '今天全站卡上的回答已經用完，今天的免費回答也用完了，{time}（{rel}）恢復。',
    paused_note: '今天全站卡上的回答已經用完，{time} 之前你用的是免費回答。',
    state_pass: '今天卡上的回答已用完，{time} 恢復。搜尋照常可用。',
    ph_pass: '{time} 恢復回答',
    w_signin: '登入：每天 {n} 次回答',
    w_invite: '邀請朋友：你們各得 {days} 天、每天 {n} 次回答',
    w_copy: '複製連結',
    w_copied: '已複製',
    w_share: '分享',
    w_code: '有兌換碼？',
    w_use: '兌換',
    w_ok: '好了：每天 {n} 次回答。再問一次吧。',
    w_err_format: '這不像兌換碼（DT-ABCD-EFGH）。',
    w_err_unknown: '沒找到這個兌換碼。',
    w_err_ended: '這個兌換碼已經不能用了。',
    w_err_retry: '沒成功，稍後再試。',
  },
  ja: {
    used_ip: '本日の無料の回答を使い切りました。{time}（{rel}）に戻ります。',
    used_site: '本日の AI 回答は全体で上限に達しました。{time}（{rel}）に戻ります。',
    lib: 'ライブラリから',
    see_all: 'すべての結果を見る',
    state_ip: '本日の無料の回答を使い切りました。{time} に戻ります。検索はそのまま使えます。',
    state_site: '本日の AI 回答は全体で上限に達しました。{time} に戻ります。検索はそのまま使えます。',
    ph_ip: '{time} に無料の回答が戻ります',
    ph_site: '{time} に AI 回答が戻ります',
    last: '本日最後の AI 回答でした。{time} に戻ります。',
    nearly: '本日の AI 回答はもうすぐ上限です · {time} に戻ります',
    pass_used: '本日のパスの {n} 回の回答を使い切りました。{time}（{rel}）に戻ります。',
    paused_used: '本日はサイト全体でパスの回答が上限に達し、本日の無料の回答も使い切りました。{time}（{rel}）に戻ります。',
    paused_note: '本日はサイト全体でパスの回答が上限に達しました。{time} までは無料の回答です。',
    state_pass: '本日のパスの回答を使い切りました。{time} に戻ります。検索はそのまま使えます。',
    ph_pass: '{time} に回答が戻ります',
    w_signin: 'ログイン：1日 {n} 回の回答',
    w_invite: '友人を招待：お二人とも {days} 日間、1日 {n} 回の回答',
    w_copy: 'リンクをコピー',
    w_copied: 'コピーしました',
    w_share: '共有',
    w_code: 'コードをお持ちですか？',
    w_use: '使う',
    w_ok: '完了：1日 {n} 回の回答。もう一度どうぞ。',
    w_err_format: 'コードの形ではないようです（DT-ABCD-EFGH）。',
    w_err_unknown: 'そのコードは見つかりませんでした。',
    w_err_ended: 'このコードはもう使えません。',
    w_err_retry: 'うまくいきませんでした。少ししてからお試しください。',
  },
  ko: {
    used_ip: '오늘 무료 답변을 모두 사용했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    used_site: '오늘 AI 답변이 전체 한도에 도달했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    lib: '라이브러리에서',
    see_all: '전체 결과 보기',
    state_ip: '오늘 무료 답변을 모두 사용했습니다. {time}에 다시 쓸 수 있습니다. 검색은 계속 됩니다.',
    state_site: '오늘 AI 답변이 전체 한도에 도달했습니다. {time}에 다시 쓸 수 있습니다. 검색은 계속 됩니다.',
    ph_ip: '{time}에 무료 답변이 다시 열립니다',
    ph_site: '{time}에 AI 답변이 다시 열립니다',
    last: '오늘의 마지막 AI 답변이었습니다. {time}에 다시 쓸 수 있습니다.',
    nearly: '오늘 AI 답변이 거의 다 찼습니다 · {time}에 다시 열립니다',
    pass_used: '오늘 패스의 답변 {n}회를 모두 사용했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    paused_used: '오늘은 사이트 전체에서 패스 답변이 모두 사용되었고, 오늘의 무료 답변도 모두 사용했습니다. {time}({rel})에 다시 쓸 수 있습니다.',
    paused_note: '오늘은 사이트 전체에서 패스 답변이 모두 사용되어, {time}까지는 무료 답변을 이용합니다.',
    state_pass: '오늘 패스의 답변을 모두 사용했습니다. {time}에 다시 쓸 수 있습니다. 검색은 계속 됩니다.',
    ph_pass: '{time}에 답변이 다시 열립니다',
    w_signin: '로그인: 하루 {n}회 답변',
    w_invite: '친구 초대: 두 분 모두 {days}일 동안 하루 {n}회 답변',
    w_copy: '링크 복사',
    w_copied: '복사됨',
    w_share: '공유',
    w_code: '코드가 있으신가요?',
    w_use: '사용',
    w_ok: '완료: 하루 {n}회 답변. 다시 질문해 보세요.',
    w_err_format: '코드 형식이 아닌 것 같습니다 (DT-ABCD-EFGH).',
    w_err_unknown: '해당 코드를 찾지 못했습니다.',
    w_err_ended: '이 코드는 더 이상 쓸 수 없습니다.',
    w_err_retry: '잘 되지 않았습니다. 잠시 후 다시 시도해 주세요.',
  },
  vi: {
    used_ip: 'Bạn đã dùng hết lượt trả lời miễn phí hôm nay. Có lại lúc {time} ({rel}).',
    used_site: 'Lượt trả lời AI hôm nay đã hết cho mọi người. Có lại lúc {time} ({rel}).',
    lib: 'Trong thư viện',
    see_all: 'Xem tất cả kết quả',
    state_ip: 'Bạn đã dùng hết lượt trả lời miễn phí hôm nay. Có lại lúc {time}. Tìm kiếm vẫn dùng được.',
    state_site: 'Lượt trả lời AI hôm nay đã hết cho mọi người. Có lại lúc {time}. Tìm kiếm vẫn dùng được.',
    ph_ip: 'Có lại lượt miễn phí lúc {time}',
    ph_site: 'Có lại lượt AI lúc {time}',
    last: 'Đó là câu trả lời AI cuối cùng của bạn hôm nay. Có lại lúc {time}.',
    nearly: 'Lượt trả lời AI hôm nay sắp hết · có lại lúc {time}',
    pass_used: 'Bạn đã dùng hết {n} lượt trả lời theo thẻ hôm nay. Có lại lúc {time} ({rel}).',
    paused_used: 'Hôm nay lượt trả lời theo thẻ đã hết trên toàn trang, và lượt miễn phí hôm nay cũng đã dùng hết. Có lại lúc {time} ({rel}).',
    paused_note: 'Hôm nay lượt trả lời theo thẻ đã hết trên toàn trang; đến {time} bạn dùng lượt miễn phí.',
    state_pass: 'Bạn đã dùng hết lượt trả lời theo thẻ hôm nay. Có lại lúc {time}. Tìm kiếm vẫn dùng được.',
    ph_pass: 'Có lại lượt trả lời lúc {time}',
    w_signin: 'Đăng nhập: {n} lượt trả lời mỗi ngày',
    w_invite: 'Mời bạn bè: cả hai có {days} ngày, {n} lượt trả lời mỗi ngày',
    w_copy: 'Sao chép liên kết',
    w_copied: 'Đã sao chép',
    w_share: 'Chia sẻ',
    w_code: 'Bạn có mã?',
    w_use: 'Dùng',
    w_ok: 'Xong: {n} lượt trả lời mỗi ngày. Hãy hỏi lại.',
    w_err_format: 'Có vẻ đây không phải là mã (DT-ABCD-EFGH).',
    w_err_unknown: 'Không tìm thấy mã này.',
    w_err_ended: 'Mã này không dùng được nữa.',
    w_err_retry: 'Chưa được. Hãy thử lại sau giây lát.',
  },
  th: {
    used_ip: 'คุณใช้คำตอบฟรีของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} ({rel})',
    used_site: 'คำตอบ AI ของวันนี้หมดแล้วสำหรับทุกคน ใช้ได้อีกครั้งเวลา {time} ({rel})',
    lib: 'จากคลังวิดีโอ',
    see_all: 'ดูผลทั้งหมด',
    state_ip: 'คุณใช้คำตอบฟรีของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} การค้นหายังใช้ได้ตามปกติ',
    state_site: 'คำตอบ AI ของวันนี้หมดแล้วสำหรับทุกคน ใช้ได้อีกครั้งเวลา {time} การค้นหายังใช้ได้ตามปกติ',
    ph_ip: 'คำตอบฟรีกลับมาเวลา {time}',
    ph_site: 'คำตอบ AI กลับมาเวลา {time}',
    last: 'นี่คือคำตอบ AI ครั้งสุดท้ายของคุณวันนี้ ใช้ได้อีกครั้งเวลา {time}',
    nearly: 'คำตอบ AI ของวันนี้ใกล้หมดแล้ว · กลับมาเวลา {time}',
    pass_used: 'คุณใช้คำตอบตามบัตร {n} ครั้งของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} ({rel})',
    paused_used: 'วันนี้คำตอบตามบัตรหมดแล้วทั้งเว็บไซต์ และคำตอบฟรีของวันนี้ก็ใช้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} ({rel})',
    paused_note: 'วันนี้คำตอบตามบัตรหมดแล้วทั้งเว็บไซต์ จนถึงเวลา {time} คุณใช้คำตอบฟรี',
    state_pass: 'คุณใช้คำตอบตามบัตรของวันนี้หมดแล้ว ใช้ได้อีกครั้งเวลา {time} การค้นหายังใช้ได้ตามปกติ',
    ph_pass: 'คำตอบกลับมาเวลา {time}',
    w_signin: 'เข้าสู่ระบบ: วันละ {n} คำตอบ',
    w_invite: 'ชวนเพื่อน: ทั้งคู่ได้วันละ {n} คำตอบ เป็นเวลา {days} วัน',
    w_copy: 'คัดลอกลิงก์',
    w_copied: 'คัดลอกแล้ว',
    w_share: 'แชร์',
    w_code: 'มีรหัสไหม',
    w_use: 'ใช้',
    w_ok: 'เรียบร้อย: วันละ {n} คำตอบ ถามอีกครั้งได้เลย',
    w_err_format: 'ดูไม่เหมือนรหัส (DT-ABCD-EFGH)',
    w_err_unknown: 'ไม่พบรหัสนี้',
    w_err_ended: 'รหัสนี้ใช้ไม่ได้แล้ว',
    w_err_retry: 'ไม่สำเร็จ ลองอีกครั้งในอีกสักครู่',
  },
  es: {
    used_ip: 'Has usado las respuestas gratuitas de hoy. Más a las {time} ({rel}).',
    used_site: 'Las respuestas de IA de hoy se han agotado para todos. Más a las {time} ({rel}).',
    lib: 'De la biblioteca',
    see_all: 'Ver todos los resultados',
    state_ip: 'Has usado las respuestas gratuitas de hoy. Más a las {time}. La búsqueda sigue funcionando.',
    state_site: 'Las respuestas de IA de hoy se han agotado para todos. Más a las {time}. La búsqueda sigue funcionando.',
    ph_ip: 'Más respuestas gratuitas a las {time}',
    ph_site: 'Más respuestas de IA a las {time}',
    last: 'Esa fue tu última respuesta de IA de hoy. Más a las {time}.',
    nearly: 'Las respuestas de IA de hoy casi se han agotado · más a las {time}',
    pass_used: 'Has usado las {n} respuestas de hoy de tu pase. Más a las {time} ({rel}).',
    paused_used: 'Por hoy se han agotado en todo el sitio las respuestas de los pases, y también tus respuestas gratuitas de hoy. Más a las {time} ({rel}).',
    paused_note: 'Por hoy se han agotado en todo el sitio las respuestas de los pases; hasta las {time} tienes las respuestas gratuitas.',
    state_pass: 'Has usado las respuestas de hoy de tu pase. Más a las {time}. La búsqueda sigue funcionando.',
    ph_pass: 'Más respuestas a las {time}',
    w_signin: 'Inicia sesión: {n} respuestas al día',
    w_invite: 'Invita a un amigo: los dos tenéis {days} días de {n} respuestas al día',
    w_copy: 'Copiar enlace',
    w_copied: 'Copiado',
    w_share: 'Compartir',
    w_code: '¿Tienes un código?',
    w_use: 'Usar',
    w_ok: 'Listo: {n} respuestas al día. Pregunta de nuevo.',
    w_err_format: 'Eso no parece un código (DT-ABCD-EFGH).',
    w_err_unknown: 'No encontramos ese código.',
    w_err_ended: 'Este código ya no se puede usar.',
    w_err_retry: 'No ha funcionado. Inténtalo de nuevo en un momento.',
  },
}

/** Keys from before 2026-11-20 that a script loaded earlier may still ask for. */
const OLD_KEYS = { one_left: 'nearly' }

/** A string of the table in the page's language (English when a key or language is missing). */
export function lt(lang, k, vars) {
  if (Object.hasOwn(OLD_KEYS, k)) k = OLD_KEYS[k]
  let s = (LIMIT_S[lang] || LIMIT_S.en)[k] ?? LIMIT_S.en[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}

/** The key of one of a limit's texts: which = "used" (the card's line), "state" (the header's Ask button) or "ph" (the
 *  ask box's placeholder); for everyone's limit or the person's own. */
export function limitKey(lim, which) {
  if (!lim || lim.scope !== 'ip') return `${which}_site`
  // a pass's own limit (src/passes/): "today's answers on your pass"; its budget paused, the free allowance's words, but
  // the card says why (paused_used)
  if (lim.pass && !lim.pass.paused) return which === 'used' ? 'pass_used' : `${which}_pass`
  if (lim.pass && lim.pass.paused && which === 'used') return 'paused_used'
  return `${which}_ip`
}

/** {time, rel, date} for a reset instant in the viewer's own time zone ("12:00 AM", "in 9 hours", "December 1"). */
export function resetWords(iso, lang, now = Date.now()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return { time: '', rel: '', date: '' }
  let time = ''
  try {
    time = at.toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
  } catch {
    time = at.toLocaleTimeString()
  }
  let date = ''
  try {
    date = at.toLocaleDateString(lang, { month: 'long', day: 'numeric' })
  } catch {
    date = at.toDateString()
  }
  const mins = Math.max(1, Math.round((at.getTime() - now) / 60000))
  let rel = ''
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
  } catch {
    rel = `${Math.round(mins / 60)} h`
  }
  return { time, rel, date }
}


// ---------------------------------------------------------------- memory

/**
 * What a reply says about the limit, as {key, entry} to remember, or null.
 *   429 {error: "limit", scope: "ip"|"global"|"budget", limit, resets_at} -> per person ("ip") for IP_RECHECK_MS at most;
 *   "global" (this endpoint, everyone) and "budget" (every endpoint, everyone, key "site") for SITE_RECHECK_MS at most.
 *   200 with usage {limit, remaining: 0, resets_at} -> that was the last one today: per person, as above.
 */
export function limitFromReply(status, data, bucket, now = Date.now()) {
  if (!BUCKETS.has(bucket) || !data || typeof data !== 'object') return null
  if (status === 429 && data.error === 'limit') {
    const resets = Date.parse(data.resets_at)
    const at = Number.isFinite(resets) && resets > now ? resets : now + SITE_RECHECK_MS
    const limit = typeof data.limit === 'number' ? data.limit : null
    const resets_at = new Date(at).toISOString()
    if (data.scope === 'ip') {
      // ways: the ways on the card offers (passes shown: sign in, invite, a code); pass: the limit is a pass's
      const extra = { ...(passFacts(data.pass) ? { pass: passFacts(data.pass) } : {}), ...(wayFacts(data.ways) ? { ways: wayFacts(data.ways) } : {}) }
      const entry = { scope: 'ip', limit, resets_at, until: Math.min(at, now + IP_RECHECK_MS), ...extra }
      return { key: bucket, entry }
    }
    const entry = { scope: 'site', limit: null, resets_at, until: Math.min(at, now + SITE_RECHECK_MS) }
    return { key: data.scope === 'budget' ? 'site' : bucket, entry }
  }
  const u = data.usage
  if (status >= 200 && status < 300 && u && u.remaining === 0 && typeof u.limit === 'number' && u.limit > 0) {
    const at = Date.parse(u.resets_at)
    if (Number.isFinite(at) && at > now) {
      // the last answer of the day carries what the card will need: whose limit it is (a pass's) and the ways on
      const pass = typeof u.tier === 'string' ? passFacts({ tier: u.tier, paused: u.paused === true }) : null
      const ways = wayFacts(u.ways)
      const entry = { scope: 'ip', limit: u.limit, resets_at: new Date(at).toISOString(), until: Math.min(at, now + IP_RECHECK_MS), ...(pass ? { pass } : {}), ...(ways ? { ways } : {}) }
      return { key: bucket, entry }
    }
  }
  return null
}

/** What a 429 says about a pass ({tier, via?, paused?}), checked, or null. */
function passFacts(p) {
  if (!p || typeof p !== 'object' || typeof p.tier !== 'string') return null
  return { tier: p.tier.slice(0, 12), ...(typeof p.via === 'string' ? { via: p.via.slice(0, 80) } : {}), ...(p.paused === true ? { paused: true } : {}) }
}
/** What a 429 says about the ways on ({signed_in, daily: {signin, trial}, days}), checked, or null. */
function wayFacts(w) {
  if (!w || typeof w !== 'object') return null
  const num = (v, d) => (typeof v === 'number' && v > 0 && v < 10000 ? v : d)
  return { signed_in: w.signed_in === true, daily: { signin: num(w.daily?.signin, 10), trial: num(w.daily?.trial, 20) }, days: num(w.days, 7) }
}

/** Forget every remembered limit (a pass was just given: the next question asks the server again). */
export function forgetLimits() {
  writeStore({})
  announce()
}

/** The limit that holds for this bucket now (its own, else the site-wide one), or null. */
export function activeLimit(store, bucket, now = Date.now()) {
  if (!store || typeof store !== 'object') return null
  for (const k of [bucket, 'site']) {
    const e = store[k]
    if (e && typeof e === 'object' && typeof e.until === 'number' && e.until > now && (e.scope === 'ip' || e.scope === 'site')) return e
  }
  return null
}

/** The store without entries that ended (and without anything malformed). */
export function pruneStore(store, now = Date.now()) {
  const out = {}
  if (!store || typeof store !== 'object') return out
  for (const [k, e] of Object.entries(store)) if (BUCKETS.has(k) && activeLimit({ [k]: e }, k, now)) out[k] = e
  return out
}

let memory = {} // a tab without localStorage (private mode, blocked): the same rules for this page view
const readStore = () => {
  try {
    const raw = localStorage.getItem(LIMIT_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return memory
  }
}
const writeStore = (store) => {
  memory = store
  try {
    if (Object.keys(store).length) localStorage.setItem(LIMIT_KEY, JSON.stringify(store))
    else localStorage.removeItem(LIMIT_KEY)
  } catch {
    /* storage blocked: memory only */
  }
}
const announce = () => {
  try {
    document.dispatchEvent(new CustomEvent(LIMIT_EVENT))
  } catch {
    /* no document (tests) */
  }
}

/** The limit that holds for this bucket now, or null. */
export function knownLimit(bucket) {
  return activeLimit(readStore(), bucket)
}

/**
 * Note what a reply says: a limit (429, or 0 left) is remembered; an answer that went through with some left clears
 * this bucket's entry (a limit that no longer holds: midnight passed, another network). Returns the entry kept, or null.
 */
export function noteReply(status, data, bucket) {
  const store = pruneStore(readStore())
  const hit = limitFromReply(status, data, bucket)
  if (hit) {
    store[hit.key] = hit.entry
    writeStore(store)
    announce()
    return hit.entry
  }
  const u = data && data.usage
  if (status >= 200 && status < 300 && u && typeof u.remaining === 'number' && u.remaining > 0 && (store[bucket] || store.site)) {
    delete store[bucket]
    delete store.site // an answer went through: the day's budget is not used up
    writeStore(store)
    announce()
  }
  return null
}

/** "left" (≤ 20% of the day's allowance left, at least the last one: the answer surfaces say "almost used up", key
 *  `nearly`, never how many) or "last" (0 left: "that was the last"). */
export function usageKind(usage) {
  if (!usage || typeof usage.remaining !== 'number' || typeof usage.limit !== 'number' || usage.limit <= 0) return ''
  if (usage.remaining <= 0) return 'last'
  return usage.remaining <= Math.max(1, Math.floor(usage.limit * 0.2)) ? 'left' : ''
}

// ---------------------------------------------------------------- the library's closest videos (GET /search)

/** The first long-video cards of a parsed /search page: [{video_id, title, channel, dur}]. */
export function searchPageCards(doc, n = 4) {
  const out = []
  for (const card of doc.querySelectorAll('.sr-videos article.card[data-video-id]')) {
    const id = card.getAttribute('data-video-id') || ''
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || out.some((v) => v.video_id === id)) continue
    out.push({
      video_id: id,
      title: (card.querySelector('.card__link')?.textContent || '').trim(),
      channel: (card.querySelector('.card__channel')?.textContent || '').trim(),
      dur: (card.querySelector('.card__dur')?.textContent || '').trim(),
    })
    if (out.length >= n) break
  }
  return out
}

/** The library's closest videos for a question: the top of the search page "See all results" opens. [] on failure. */
export async function searchVideos(q, n = 4, timeoutMs = 8000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(searchHref(q), { signal: ctrl.signal, headers: { accept: 'text/html' } })
    if (!r.ok) return []
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html')
    return searchPageCards(doc, n)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
export const searchHref = (q) => `/search?q=${encodeURIComponent(String(q || '').trim().slice(0, 200))}`

// ---------------------------------------------------------------- the card

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(paths, cls) {
  const s = document.createElementNS(SVG_NS, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('width', '20')
  s.setAttribute('height', '20')
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', '1.8')
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', cls)
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    s.append(p)
  }
  return s
}
const clockIcon = () => icon(['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z', 'M12 7.5V12l3 2'], 'ai-limit__icon')
const pauseIcon = () => icon(['M9.5 7v10', 'M14.5 7v10'], 'ai-limit__icon')
const searchIcon = () => icon(['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'm15.3 15.3 4.7 4.7'], 'ai-limit__go-i')
const chevIcon = () => icon(['m9.5 6 6 6-6 6'], 'ai-limit__chev')

function videoCard(v) {
  const li = el('li', 'ai-vcard')
  const a = el('a', 'ai-vcard__link')
  a.href = `/v/${v.video_id}`
  const media = el('span', 'ai-vcard__media')
  const img = el('img', 'ai-vcard__thumb')
  // the sharp WebP files in a srcset (lib/format.ts thumbSet; app.js swaps a missing one back to hqdefault.jpg)
  const sharp = (name) => `https://i.ytimg.com/vi_webp/${encodeURIComponent(v.video_id)}/${name}.webp`
  Object.assign(img, { src: sharp('hq720'), srcset: `${sharp('mqdefault')} 320w, ${sharp('hq720')} 1280w`, sizes: '(max-width: 767.98px) 70vw, 300px', alt: '', loading: 'lazy', decoding: 'async', width: 320, height: 180 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  if (v.dur) media.append(el('span', 'ai-vcard__dur', v.dur))
  const text = el('span', 'ai-vcard__text')
  const title = el('span', 'ai-vcard__title', v.title || v.video_id)
  title.dir = 'auto'
  const meta = el('span', 'ai-vcard__meta', v.channel || '')
  meta.dir = 'auto'
  text.append(title, meta)
  a.append(media, text)
  li.append(a)
  return li
}
function skelCard() {
  const li = el('li', 'ai-vcard ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return li
}


/**
 * The card for a refused question. o = {lang, scope: "ip"|"site", resets_at, q, search: show "See all results" and the
 * closest videos (false on the search page itself, where both are already there), extra: one more line (the watch page's
 * transcript note), videos: [{video_id, title, channel, dur}] already known (skips the fetch)}. A remembered limit
 * (limitFromReply's entry) can be spread into o.
 *
 * Value first: (1) when answers come back (a closed ring: today's are used); (2) the library's closest videos for the
 * question, with "See all results" beside them. Everyone's limit (the day's budget) has a grey ring with a pause sign:
 * it is not the person's own limit.
 */
export function limitCard(o) {
  const lang = o.lang || 'en'
  const site = o.scope !== 'ip'
  const q = String(o.q || '').trim()
  const card = el('section', 'ai-limit')
  card.dataset.scope = site ? 'site' : 'ip'
  const head = el('div', 'ai-limit__head')
  const badge = el('span', 'ai-limit__badge')
  badge.append(site ? pauseIcon() : clockIcon())
  head.append(badge, el('p', 'ai-limit__text', lt(lang, limitKey(o, 'used'), { ...resetWords(o.resets_at, lang), n: o.limit ?? '' })))
  card.append(head)
  if (o.extra) card.append(el('p', 'ai-limit__extra', o.extra))
  const ways = waysOn(o, lang, card)
  if (ways) card.append(ways)
  if (o.search && q) {
    const lib = el('div', 'ai-limit__lib')
    const top = el('div', 'ai-limit__lib-head')
    const all = el('a', 'ai-limit__all')
    all.href = searchHref(q)
    all.append(searchIcon(), el('span', '', lt(lang, 'see_all')), chevIcon())
    top.append(el('h3', 'ai-limit__kicker', lt(lang, 'lib')), all)
    const rail = el('ol', 'ai-limit__rail')
    lib.append(top, rail)
    card.append(lib)
    const fill = (list) => {
      // nothing close in the library: "See all results" stays, on its own
      if (!list.length) return void (rail.remove(), top.firstChild?.remove(), lib.classList.add('is-empty'))
      rail.replaceChildren(...list.map(videoCard))
    }
    if (Array.isArray(o.videos)) fill(o.videos)
    else {
      for (let i = 0; i < 3; i++) rail.append(skelCard())
      lib.setAttribute('aria-busy', 'true')
      searchVideos(q).then((list) => {
        lib.removeAttribute('aria-busy')
        fill(list)
      })
    }
  }
  return card
}

// ---------------------------------------------------------------- the ways on (src/passes/, while passes are shown)
// Under a person's own limit: sign in (signed out), invite a friend (both get a few days of more answers: copy the link or
// the share sheet), or a code. A pass holder at the pass's limit sees the invitation and the code (not at the highest
// tier); with the pass holders' budget paused for the day, nothing more can be had today, so no ways are offered.
// Signed out, the invitation and the code go through signing in (the code is kept: /redeem/<code>, pass-page.js).

const personIcon = () => icon(['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4.5 20a7.5 7.5 0 0 1 15 0'], 'ai-limit__way-i')
const friendsIcon = () => icon(['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M2.5 20a6.5 6.5 0 0 1 13 0', 'M16 4.5a3.5 3.5 0 0 1 0 6.5', 'M18 14.2a6.5 6.5 0 0 1 3.5 5.8'], 'ai-limit__way-i')
const keyIcon = () => icon(['M8.5 15.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M12 11.5h8.5', 'M17.5 11.5v3', 'M20.5 11.5v2'], 'ai-limit__way-i')

/** Signed in: what the server said, or this browser's own note (account.js) when it signed in since. */
function signedInNow(o) {
  if (o.ways && o.ways.signed_in) return true
  try {
    return !!localStorage.getItem('dt:acct:v1')
  } catch {
    return false
  }
}
const nextHref = () => {
  const p = location.pathname
  return /^\/[a-z][a-z0-9/_-]*$/i.test(p) ? `/account?next=${encodeURIComponent(p)}` : '/account'
}

export function waysOn(o, lang, card) {
  if (o.scope !== 'ip' || (o.pass && o.pass.paused) || (!o.ways && !o.pass)) return null
  const w = o.ways || { signed_in: true, daily: { trial: 20 }, days: 7 }
  const signedIn = !!o.pass || signedInNow(o)
  const box = el('div', 'ai-limit__ways')
  const row = (iconEl, text, href) => {
    const a = el(href ? 'a' : 'div', `ai-limit__way${href ? ' ai-limit__row' : ''}`)
    if (href) a.href = href
    a.append(iconEl, el('span', 'ai-limit__way-t', text))
    if (href) a.append(chevIcon())
    return a
  }
  if (!signedIn) {
    box.append(row(personIcon(), lt(lang, 'w_signin', { n: w.daily.signin }), nextHref()))
    box.append(row(friendsIcon(), lt(lang, 'w_invite', { days: w.days, n: w.daily.trial }), nextHref()))
  } else {
    // the invitation: its link is fetched now, so a tap can copy it at once (the clipboard wants the tap's own moment)
    const inv = row(friendsIcon(), lt(lang, 'w_invite', { days: w.days, n: w.daily.trial }))
    inv.classList.add('ai-limit__way--invite')
    const acts = el('span', 'ai-limit__way-acts')
    const copy = el('button', 'btn btn--small', lt(lang, 'w_copy'))
    copy.type = 'button'
    copy.disabled = true
    const share = el('button', 'btn btn--small btn--quiet', lt(lang, 'w_share'))
    share.type = 'button'
    share.hidden = true
    acts.append(copy, share)
    inv.append(acts)
    box.append(inv)
    import('./passes.js')
      .then(async (P) => {
        const res = await P.fetchPass()
        if (!res.ok || !res.data.invite) return inv.remove()
        const url = res.data.invite.url
        copy.disabled = false
        share.hidden = !P.canShare()
        copy.addEventListener('click', async () => {
          if (await P.copyText(url)) {
            copy.textContent = lt(lang, 'w_copied')
            setTimeout(() => (copy.textContent = lt(lang, 'w_copy')), 2000)
          }
        })
        share.addEventListener('click', () => P.shareLink(url, lt(lang, 'w_invite', { days: w.days, n: w.daily.trial })))
      })
      .catch(() => inv.remove())
  }
  // a code (not for the highest tier: nothing above it)
  if (!(o.pass && o.pass.tier === 'org')) box.append(codeWay(o, lang, signedIn, card))
  return box
}

function codeWay(o, lang, signedIn, card) {
  const wrap = el('div', 'ai-limit__way ai-limit__way--code')
  const open = el('button', 'ai-limit__row ai-limit__code-open')
  open.type = 'button'
  open.setAttribute('aria-expanded', 'false')
  open.append(keyIcon(), el('span', 'ai-limit__way-t', lt(lang, 'w_code')), chevIcon())
  const form = el('form', 'ai-limit__code')
  form.hidden = true
  form.noValidate = true
  const input = el('input', 'input ai-limit__code-input')
  Object.assign(input, { type: 'text', name: 'code', autocomplete: 'off', spellcheck: false, maxLength: 200, placeholder: 'DT-XXXX-XXXX' })
  input.setAttribute('autocapitalize', 'characters')
  input.setAttribute('aria-label', lt(lang, 'w_code'))
  input.dir = 'ltr'
  const use = el('button', 'btn btn--small btn--primary', lt(lang, 'w_use'))
  use.type = 'submit'
  form.append(input, use)
  const status = el('p', 'ai-limit__way-status')
  status.setAttribute('role', 'status')
  open.addEventListener('click', () => {
    const show = form.hidden
    form.hidden = !show
    open.setAttribute('aria-expanded', String(show))
    if (show) input.focus()
  })
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const P = await import('./passes.js')
    const raw = input.value.trim()
    if (!raw) return input.focus()
    // signed out: the code's own page keeps it through signing in, then uses it
    if (!signedIn) return location.assign(`/redeem/${encodeURIComponent(raw.replace(/\s+/g, ''))}`)
    use.disabled = true
    status.textContent = ''
    const res = await P.redeem(raw)
    use.disabled = false
    if (!res.ok) {
      const err = res.data && res.data.error
      status.dataset.kind = 'error'
      status.textContent = lt(lang, err === 'code_format' ? 'w_err_format' : err === 'code_unknown' ? 'w_err_unknown' : /^(code_ended|code_full|invite_)/.test(err || '') ? 'w_err_ended' : 'w_err_retry')
      return
    }
    status.dataset.kind = 'ok'
    status.textContent = lt(lang, 'w_ok', { n: res.data.daily || '' })
    form.hidden = true
    open.hidden = true
    card.dataset.unlocked = ''
    forgetLimits() // the next question goes to the server, which now counts the pass
  })
  wrap.append(open, form, status)
  return wrap
}

/** The notice once 80% of today's answers are used ("almost used up · more at …") or after the last one ("That was
 *  your last AI answer today"), as a small line with a nearly closed ring; text = the line (ai.js usageText). */
export function nearlyNote(text, cls = '') {
  const p = el('p', `ai-note ai-nearly${cls ? ` ${cls}` : ''}`)
  const ring = el('span', 'ai-nearly__ring')
  ring.setAttribute('aria-hidden', 'true')
  p.append(ring, el('span', 'ai-nearly__text', text))
  return p
}


// ---------------------------------------------------------------- the header's Ask button (every page, from app.js)

/** Marks the header's search-or-ask field while the free answers are used up: a quieter Ask button that says why (it
 *  still opens /ask, where the card shows at once). Clears the mark once the limit ends. */
export function paintAskButtons(lang) {
  const lim = knownLimit('agent')
  for (const form of document.querySelectorAll('.search-form')) {
    const btn = form.querySelector('.search-form__ask')
    if (!btn) continue
    let desc = btn.querySelector('[data-ai-limit-desc]')
    if (!lim) {
      delete form.dataset.aiLimit
      desc?.remove()
      if (btn.dataset.titleWas != null) {
        btn.title = btn.dataset.titleWas
        delete btn.dataset.titleWas
      }
      continue
    }
    const text = lt(lang, limitKey(lim, 'state'), resetWords(lim.resets_at, lang))
    form.dataset.aiLimit = lim.scope
    if (btn.dataset.titleWas == null) btn.dataset.titleWas = btn.title || ''
    btn.title = text
    if (!desc) {
      desc = el('span', 'visually-hidden')
      desc.dataset.aiLimitDesc = ''
      btn.append(desc)
    }
    desc.textContent = ` ${text}`
  }
  return lim
}
