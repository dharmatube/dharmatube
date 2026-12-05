// Study a subject (/learn): the pure part. No imports and only erasable TypeScript, so `node --test src/learn/*.test.mjs` runs it
// directly. Ported in spirit from FashionTube's /lab (src/lab/logic.ts there: parseQuestion, pickSyllabus,
// packSyllabus, mockLine), cut down to the one shape DharmaTube needs, a course:
//   parseLearn     a request ("我想系统学《心经》", "study the Heart Sutra systematically, 20 min a day") -> the topic words
//                  left, minutes a day, beginner, and whether it is a study request at all (isStudyRequest: the ask
//                  page offers a course for those)
//   scoreSeries    a series of the library (series table) as the course's spine: its title names the subject, most of
//                  its parts are on it, the asker's language, a size a course can hold
//   planCourse     ranked candidates (+ the spine's parts, in part order) -> 5–20 steps: an introduction or two, the
//                  series whole and in order (its first parts when it is longer than a course), then a talk from another
//                  teacher or tradition marked as another way of teaching it; without a spine: beginner, core, deeper by
//                  the labels' level, any short series among the candidates kept together in part order
//   packDays       the steps -> days of N minutes; a talk longer than a day runs over several days (resume plumbing)
//   fallbackNote   the step's line when no model writes it: built only from its stage, series part and labels
//   mergeSteps     two progress maps (this browser's, the account's): every step once, the newer change wins
// Ranking never uses YouTube view or like counts (YouTube Developer Policies III.E.4): only the retrieval's relevance
// order, the labels (level, essence via rank_score, content type), language and series structure.

export type Stage = 'intro' | 'core' | 'deeper' | 'other'
export const STAGES: Stage[] = ['intro', 'core', 'deeper', 'other']

// ---------------------------------------------------------------- the request

/** "系统学", "从头学", "入门到深入", "study … systematically" … in the eight UI languages: a request for a course. */
const STUDY =
  /系统(?:地|的)?(?:学|學|了解|修学|研读|讲)|系統(?:地|的)?(?:學|学|了解|修學|研讀)|从头(?:开始)?学|從頭(?:開始)?學|从零(?:开始)?学|從零(?:開始)?學|入门到(?:深入|进阶|精通)|入門到(?:深入|進階|精通)|由浅入深|由淺入深|循序渐进|循序漸進|一步步(?:地)?学|一步步(?:地)?學|完整(?:地)?学|完整(?:地)?學|学习路线|學習路線|修学次第|修學次第|系统课程|系統課程|\bsystematic(?:ally)?\b|\bstep[- ]by[- ]step\b|\bfrom (?:the )?(?:beginning|scratch|the start|zero)\b|\b(?:a )?(?:course|curriculum|syllabus|study plan) (?:on|in|of|about|for)\b|\bbeginner to advanced\b|\bin depth\b|\bthoroughly\b|体系的に|順を追って|一から学|基礎から学|체계적으로|처음부터|차근차근|có hệ thống|một cách bài bản|từ đầu|từ cơ bản đến nâng cao|อย่างเป็นระบบ|ตั้งแต่เริ่มต้น|ตั้งแต่พื้นฐาน|de forma sistemática|sistemáticamente|desde cero|paso a paso|de principio a fin/i

/** A study request (the ask page then offers to make it a course). */
export const isStudyRequest = (q: string) => STUDY.test(String(q ?? '').normalize('NFKC').slice(0, 500))

const MINUTES = /(\d{1,3})\s*(?:-\s*)?(?:min(?:ute|uto)?s?\.?(?![a-z])|分钟|分鐘|分(?![析钟鐘别別])|분|phút|นาที)/i
const HOURS = /(\d{1,2}(?:\.\d)?)\s*(?:h\b|hrs?\b|hours?\b|horas?\b|小时|小時|時間|시간|giờ|ชั่วโมง)/i
const BEGINNER = /零基础|零基礎|从零|從零|从头|從頭|入门|入門|\bfrom (?:the )?(?:beginning|scratch|zero)\b|新手|初学|初學|小白|\bbeginners?\b|\bnewcomers?\b|\bnew to\b|\bbasics\b|初心者|入門者|초보|입문|người mới|mới bắt đầu|มือใหม่|ผู้เริ่มต้น|principiantes?|desde cero/i

const WHOLE_WAY = /入[门門]到|由浅入深|由淺入深|beginner to advanced|from beginner|基礎から|입문부터|từ cơ bản đến nâng cao|de principio a fin/i

/** Words that frame the request but are not its topic (removed before the topic is looked up). */
const FILLER: RegExp[] = [
  // phrases first (a word list below would break them up)
  /体系的に|順を追って|一から|基礎から|学びたい|学ぶ|勉強したい|勉強|について|初心者|毎日/g,
  /체계적으로|처음부터|차근차근|배우고 싶어요|배우고|싶어요|공부|초보|하루|매일/g,
  /\b(?:tôi muốn|muốn|học|tìm hiểu|có hệ thống|một cách bài bản|từ đầu|từ cơ bản đến nâng cao|cho người mới|người mới|mới bắt đầu|mỗi ngày|phút|về)\b/gi,
  /อยากเรียน|เรียน|อย่างเป็นระบบ|ตั้งแต่เริ่มต้น|ตั้งแต่พื้นฐาน|มือใหม่|ผู้เริ่มต้น|วันละ|นาที|เรื่อง/g,
  /\b(?:quiero|estudiar|aprender|de forma sistemática|sistemáticamente|desde cero|paso a paso|de principio a fin|curso|minutos|al día|cada día)\b/gi,
  /\b(?:a day|per day|every day|each day|daily|step[- ]by[- ]step|from (?:the )?(?:beginning|scratch|the start|zero)|beginner to advanced|in depth|study plan|go through|help me|give me|make me|i would like|i'd like|i want|i am|i'm)\b/gi,
  /\b(?:i|want|would|like|please|build|a|an|the|to|me|my|how|do|can|should|start|begin|starting|with|study|studying|learn|learning|understand|explore|systematic(?:ally)?|course|curriculum|syllabus|plan|path|thoroughly|properly|deeply|beginners?|newcomers?|new|basics|for|of|on|about|in|minutes?|mins?|hours?|day)\b/gi,
  /\b(?:sobre|el|la|los|las|de|del|para|principiantes?)\b/gi,
  /我(?:想|要|打算|希望)?|想要|请|請|帮我|幫我|给我|給我|安排|一下|一个|一個|一套|课程|課程|计划|計畫|計劃|路线|路線|次第|怎么|怎麼|如何|开始|開始|应该|應該|从哪|從哪/g,
  /系统(?:地|的)?|系統(?:地|的)?|从头|從頭|从零|從零|零基础|零基礎|入门到(?:深入|进阶|精通)|入門到(?:深入|進階|精通)|入门|入門|由浅入深|由淺入深|循序渐进|循序漸進|一步步(?:地)?|完整(?:地)?|深入|新手|初学者?|初學者?|小白/g,
  /修学|修學|学习|學習|研读|研讀|了解|学|學|看|听|聽/g,
  /每天|每日|天天|每周|每週|分钟|分鐘|小时|小時|的/g,
  /(?<=[\p{Script=Han}\p{Script=Katakana}])[をのにで](?=[\p{Script=Han}\p{Script=Katakana}\s]|$)/gu,
  /(?<=[가-힣])(?:을|를|의)(?=\s|$)/g,
]

export type Parsed = {
  /** the request with its framing removed: the topic words (search text, glossary lookup) */
  topic: string
  /** minutes a day (10–120), when the request says */
  minutes: number | null
  beginner: boolean
  study: boolean
}

const clampN = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export function parseLearn(raw: string): Parsed {
  const q = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 300)
  let minutes: number | null = null
  const mm = MINUTES.exec(q)
  const hh = mm ? null : HOURS.exec(q)
  if (mm) minutes = Number(mm[1])
  else if (hh) minutes = Math.round(Number(hh[1]) * 60)
  if (minutes != null) minutes = clampN(minutes, 10, 120)
  let rest = q.replace(new RegExp(MINUTES.source, 'gi'), ' ').replace(new RegExp(HOURS.source, 'gi'), ' ').replace(/\d+/g, ' ')
  // a title in book marks or quotes is the topic, whatever is around it
  const quoted = /[《「『“"]([^》」』”"]{1,60})[》」』”"]/.exec(rest)
  if (quoted) rest = quoted[1]
  else for (const re of FILLER) rest = rest.replace(re, ' ')
  const topic = rest
    .replace(/[?？!！.,，。:：;；()（）"“”'‘’、·|/\\《》「」『』~～]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // "入门到深入", "beginner to advanced": the whole way, not a beginner's course
  return { topic: topic || q, minutes, beginner: BEGINNER.test(q) && !WHOLE_WAY.test(q), study: STUDY.test(q) }
}

/** The request as a cache key: case, width and spacing folded. */
export const normRequest = (q: string) => String(q ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 300)

// ---------------------------------------------------------------- candidates

/** What the planner reads of a video (a subset of ai/retrieve VideoRow, plus what build.ts adds). */
export type Cand = {
  video_id: string
  title: string | null
  channel_id: string
  channel_name: string | null
  orig_lang: string | null
  tradition: string | null
  level: number | null
  duration_sec: number | null
  content_type: string | null
  series_id?: string | null
  series_part?: number | null
  restricted?: number | null
  live_status?: string | null
  /** the asker can follow it: spoken in their language, or subtitles in it (lib/reader-first understands) */
  own?: boolean
  /** its title names the subject (false: it is only tagged with it, or found by meaning): introductions and the
   *  other ways of teaching it must name it */
  onTitle?: boolean
}

export type SeriesInfo = {
  id: string
  title: string
  n: number
  channel_id: string
  channel_name?: string | null
  orig_lang: string | null
  tradition: string | null
  rank_score: number
  /** parts among the subject's videos (tagged with it, or found by the search) */
  hits: number
  /** the series title names the subject */
  titleTie: boolean
  /** spoken in the asker's language */
  own: boolean
  /** the title also names another text ("心经与大念处经"): about more than the subject */
  shared?: boolean
}

/** A series' fitness as the spine of a course (higher is better; null = not a spine). Needs at least 3 parts and either
 *  a title on the subject or most of its parts on it; a daily show of hundreds of parts is no course. */
export function scoreSeries(s: SeriesInfo): number | null {
  if (s.n < 3 || s.n > 400) return null
  const coverage = Math.min(1, s.hits / Math.min(s.n, 20))
  if (!s.titleTie && (s.hits < 3 || coverage < 0.5)) return null
  // a series the course holds whole beats one it can only start
  const size = s.n <= SPINE_MAX ? (s.n >= 4 ? 1.5 : 0.3) : s.n <= 30 ? 0.8 : s.n <= 60 ? 0.4 : -1
  return (s.titleTie ? (s.shared ? 1 : 3) : 0) + 2 * coverage + (s.own ? 2.5 : 0) + size + Math.min(2, Math.max(0, s.rank_score) / 200)
}

/** The spines worth a closer look, best first (at most `n`). */
export function rankSpines(list: SeriesInfo[], n = 3): SeriesInfo[] {
  return list
    .map((s) => ({ s, v: scoreSeries(s) }))
    .filter((x): x is { s: SeriesInfo; v: number } => x.v != null)
    .sort((a, b) => b.v - a.v)
    .slice(0, n)
    .map((x) => x.s)
}

/** The best spine among the series, or null. `fit`: how whole each one's run of parts is on the site (partsFit). */
export function pickSpine(list: SeriesInfo[], fit?: Map<string, number>): SeriesInfo | null {
  let best: { s: SeriesInfo; v: number } | null = null
  for (const s of list) {
    const base = scoreSeries(s)
    if (base == null) continue
    const v = base + 3 * (fit?.get(s.id) ?? 0.5)
    if (!best || v > best.v) best = { s, v }
  }
  return best?.s ?? null
}

/** Below this partsFit a series is no spine (the course is then planned by level). */
export const MIN_FIT = 0.25

/** Many parts share a number (more than a third: halves "12 上 / 12 下" are fine): several courses filed as one series.
 *  Their order is then the upload order, not the part numbers. */
export function mixedParts(parts: { part?: number | null }[]): boolean {
  const numbered = parts.map((x) => x.part).filter((x): x is number => typeof x === 'number' && x > 0)
  return numbered.length >= 4 && 1 - new Set(numbered).size / numbered.length > 0.34
}

/** How well a series' run of parts on the site serves as a course (about 0–1): parts 1, 2, 3 … with none missing is
 *  whole; one that starts in the middle (part 23 of a lecture series) or has gaps (parts 5–8 never reached the
 *  library) much less; unnumbered parts 0.5. For a beginner, a series of advanced talks only (level 2) counts less. */
export function partsFit(parts: { part?: number | null; level?: number | null }[], beginner = false): number {
  const numbered = parts.map((x) => x.part).filter((x): x is number => typeof x === 'number' && x > 0)
  const p = [...new Set(numbered)].sort((a, b) => a - b)
  let whole = p.length < 2 ? 0.5 : (p.length / (p[p.length - 1] - p[0] + 1)) * (p[0] === 1 ? 1 : 0.2)
  // many parts share a number: several courses filed as one series ("(一) 01", "(二) 1-1"), not one run
  if (mixedParts(parts)) whole *= 0.4
  const head = parts.slice(0, SPINE_MAX)
  const hard = head.length ? head.filter((x) => (x.level ?? 1) >= 2).length / head.length : 0
  return whole - (beginner ? 0.8 * hard : 0)
}

// ---------------------------------------------------------------- the plan

export const COURSE_MAX = 20
export const COURSE_MIN = 5
/** Without a spine, talks the asker cannot follow fill a course only up to this many steps. */
export const FOREIGN_UNTIL = 8
/** Parts of the spine a course holds (the rest of the series is linked: "N parts in all"). */
export const SPINE_MAX = 16
/** The shortest talk a course takes (a 2-minute clip is not a lesson), and the longest (a 5-hour retreat day). */
export const MIN_SEC = 240
export const MAX_SEC = 4 * 3600

export type Step = { id: string; stage: Stage; series_id?: string; part?: number }
export type Plan = { steps: Step[]; spine: { id: string; n: number; shown: number } | null; thin: boolean }

const playable = (r: Cand) => !r.restricted && r.live_status !== 'live' && r.live_status !== 'upcoming'
const lessonLength = (r: Cand) => (r.duration_sec ?? 0) >= MIN_SEC && (r.duration_sec ?? 0) <= MAX_SEC
const titleKey = (s: string | null) =>
  (s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
/** Learning order by the labels: level 0 first; unknown sits with the foundations. Level 3 never gets here. */
const levelOf = (r: Cand) => (r.level == null ? 1 : r.level)

/**
 * The course's steps, in order. `ranked`: relevant candidates, best first (the caller has dropped restricted, excluded
 * and off-topic ones; they are checked again here). `spine`: a series and its parts (part order) when one fits.
 *   With a spine: up to 2 introductions (level 0, the asker's language first, not from the spine), the spine's first
 *   SPINE_MAX parts in part order, then up to 1–3 talks that go further or teach it in another tradition or by another
 *   teacher ("other": another way of teaching it, never ranked against the spine).
 *   Without one: beginner, core, deeper by level, at most 2 talks per channel (a short series among the candidates
 *   counts once and is kept together, whole, in part order), 5–12 steps when the library has them.
 * Fewer right videos beat a full list: nothing is padded (thin = fewer than 3).
 */
export function planCourse(ranked: Cand[], o: { beginner: boolean; spine?: { info: SeriesInfo; parts: Cand[] } | null; max?: number }): Plan {
  const max = Math.min(COURSE_MAX, o.max ?? COURSE_MAX)
  const pool = ranked.filter((r) => playable(r) && lessonLength(r) && levelOf(r) <= 2)
  const used = new Set<string>()
  const titles = new Set<string>()
  const steps: Step[] = []
  const take = (r: Cand, stage: Stage, extra: Partial<Step> = {}) => {
    used.add(r.video_id)
    titles.add(titleKey(r.title))
    steps.push({ id: r.video_id, stage, ...extra })
  }
  const fresh = (r: Cand) => !used.has(r.video_id) && !titles.has(titleKey(r.title))
  // the asker's language leads inside each group (a stable sort: relevance order otherwise)
  const ownFirst = (list: Cand[]) => list.map((r, i) => ({ r, i })).sort((a, b) => Number(!!b.r.own) - Number(!!a.r.own) || a.i - b.i).map((x) => x.r)

  if (o.spine && o.spine.parts.length) {
    const sp = o.spine
    const parts = sp.parts.filter((r) => playable(r) && (r.duration_sec ?? 0) > 0).slice(0, Math.min(SPINE_MAX, max - 1))
    const inSpine = new Set(sp.parts.map((r) => r.video_id))
    const others = pool.filter((r) => !inSpine.has(r.video_id) && r.series_id !== sp.info.id)
    const nIntro = parts.length >= 12 ? 1 : 2
    const named = others.filter((r) => r.onTitle !== false)
    // an introduction the asker cannot follow is no introduction (unless the series itself is in another language)
    const intros = ownFirst(named.filter((r) => levelOf(r) === 0 && r.channel_id !== sp.info.channel_id && (r.own || !sp.info.own))).slice(0, nIntro)
    // a spine that starts at the very beginning needs less of an introduction when the request is not a beginner's
    for (const r of o.beginner ? intros : intros.slice(0, 1)) take(r, 'intro')
    parts.forEach((r, i) => {
      used.add(r.video_id)
      steps.push({ id: r.video_id, stage: 'core', series_id: sp.info.id, part: r.series_part ?? i + 1 })
    })
    // after the series: another teacher or tradition on the same subject (marked as another way of teaching it), and,
    // when the series is short, a few more that go further
    const room = max - steps.length
    const otherTrad = ownFirst(named.filter((r) => fresh(r) && r.channel_id !== sp.info.channel_id && levelOf(r) >= 1 && r.tradition && sp.info.tradition && r.tradition !== sp.info.tradition))
    const otherTeacher = ownFirst(named.filter((r) => fresh(r) && r.channel_id !== sp.info.channel_id && levelOf(r) >= 1))
    const other = otherTrad[0] ?? otherTeacher[0]
    const more = parts.length < 8 ? Math.min(room - 1, 8 - parts.length) : 0
    if (more > 0) {
      const perChannel = new Map<string, number>()
      for (const r of [...named].sort((a, b) => levelOf(a) - levelOf(b))) {
        if (steps.length >= max - 1 || steps.filter((s) => s.stage === 'deeper').length >= more) break
        if (!fresh(r) || r === other || levelOf(r) < 1) continue
        const n = perChannel.get(r.channel_id) ?? 0
        if (n >= 2) continue
        perChannel.set(r.channel_id, n + 1)
        take(r, 'deeper')
      }
    }
    if (other && fresh(other) && steps.length < max) take(other, 'other')
    return { steps, spine: { id: sp.info.id, n: sp.info.n, shown: parts.length }, thin: steps.length < 3 }
  }

  // no spine: by level, short series kept together
  const bySeries = new Map<string, Cand[]>()
  for (const r of pool) if (r.series_id) bySeries.set(r.series_id, [...(bySeries.get(r.series_id) ?? []), r])
  type Unit = { rows: Cand[]; level: number; i: number; own: boolean; named: boolean; channel: string }
  const units: Unit[] = []
  const inUnit = new Set<string>()
  pool.forEach((r, i) => {
    if (inUnit.has(r.video_id)) return
    const group = r.series_id ? (bySeries.get(r.series_id) ?? [r]) : [r]
    const rows = group.length >= 2 && group.length <= 6 ? [...group].sort((a, b) => (a.series_part ?? 0) - (b.series_part ?? 0)) : [r]
    for (const x of rows) inUnit.add(x.video_id)
    units.push({ rows, level: Math.min(...rows.map(levelOf)), i, own: rows.some((x) => !!x.own), named: rows.some((x) => x.onTitle !== false), channel: r.channel_id })
  })
  const target = Math.min(max, 12)
  const quota: Record<number, number> = o.beginner ? { 0: 4, 1: 6, 2: 2 } : { 0: 2, 1: 7, 2: 3 }
  const perChannel = new Map<string, number>()
  const chosen: Unit[] = []
  const tryUnit = (u: Unit, ignoreQuota: boolean) => {
    if (chosen.includes(u) || chosen.reduce((a, x) => a + x.rows.length, 0) + u.rows.length > target) return
    if (!u.rows.every(fresh)) return
    if ((perChannel.get(u.channel) ?? 0) >= 2) return
    if (!ignoreQuota && chosen.filter((x) => x.level === u.level).length >= (quota[u.level] ?? 0)) return
    chosen.push(u)
    perChannel.set(u.channel, (perChannel.get(u.channel) ?? 0) + 1)
    for (const r of u.rows) titles.add(titleKey(r.title))
  }
  // the asker's language first, then talks that name the subject, then relevance
  const order = [...units].sort((a, b) => Number(b.own) - Number(a.own) || Number(b.named) - Number(a.named) || a.i - b.i)
  const size = () => chosen.reduce((a, x) => a + x.rows.length, 0)
  // talks the asker can follow first; others only while the course is short of FOREIGN_UNTIL, then any to COURSE_MIN
  for (const u of order) if (u.own) tryUnit(u, false)
  for (const u of order) if (!u.own && size() < FOREIGN_UNTIL) tryUnit(u, false)
  for (const u of order) if (size() < COURSE_MIN) tryUnit(u, true)
  titles.clear()
  chosen.sort((a, b) => a.level - b.level || Number(b.own) - Number(a.own) || a.i - b.i)
  for (const u of chosen) {
    const stage: Stage = u.level === 0 ? 'intro' : u.level === 1 ? 'core' : 'deeper'
    u.rows.forEach((r, i) => {
      used.add(r.video_id)
      steps.push({ id: r.video_id, stage, ...(u.rows.length > 1 && r.series_id ? { series_id: r.series_id, part: r.series_part ?? i + 1 } : {}) })
    })
  }
  return { steps, spine: null, thin: steps.length < 3 }
}

// ---------------------------------------------------------------- pace

export type DayPart = { i: number; from: number; to: number; of?: [number, number] }
export type Day = { n: number; parts: DayPart[]; sec: number }

/**
 * Days of `minutes` (a 15 % margin): steps in order, a second step on the same day only when it fits; a talk up to 1.5
 * days' time has a day of its own, a longer one runs over several days (from / to: seconds into it; `of`: which of how
 * many days it takes). Days are numbered from 1; weeks are 7 days.
 */
export function packDays(durs: number[], minutes: number): Day[] {
  const budget = Math.max(10, minutes) * 60
  const fit = budget * 1.15
  const days: Day[] = []
  durs.forEach((raw, i) => {
    const dur = Math.max(60, raw || 0)
    const last = days[days.length - 1]
    // a talk up to half again a day's time gets a day of its own; a longer one runs over several days
    if (dur > budget * 1.5) {
      const n = Math.ceil(dur / budget)
      const span = dur / n
      for (let k = 0; k < n; k++) days.push({ n: days.length + 1, parts: [{ i, from: Math.round(k * span), to: Math.round((k + 1) * span), of: [k + 1, n] }], sec: Math.round(span) })
      return
    }
    if (last && !last.parts.some((p) => p.of) && last.sec + dur <= fit) {
      last.parts.push({ i, from: 0, to: dur })
      last.sec += dur
      return
    }
    days.push({ n: days.length + 1, parts: [{ i, from: 0, to: dur }], sec: dur })
  })
  return days
}

export const weeksOf = (days: Day[]) => {
  const out: Day[][] = []
  for (let i = 0; i < days.length; i += 7) out.push(days.slice(i, i + 7))
  return out
}

// ---------------------------------------------------------------- the line without a model

export type NoteKey = 'intro' | 'part' | 'part_first' | 'core' | 'deeper' | 'other' | 'other_trad'

/** Which fixed line a step gets when no model writes one (learn.note.<key> in every UI language). */
export function noteKey(step: Step, prev: Step | null, row: Pick<Cand, 'tradition'> | null, spineTradition: string | null): NoteKey {
  if (step.stage === 'intro') return 'intro'
  if (step.series_id) return prev?.series_id === step.series_id ? 'part' : 'part_first'
  if (step.stage === 'other') return row?.tradition && spineTradition && row.tradition !== spineTradition ? 'other_trad' : 'other'
  return step.stage === 'deeper' ? 'deeper' : 'core'
}

// ---------------------------------------------------------------- progress

/** One step's progress: s = 'done' | 'started', t = when it last changed (ms). */
export type StepState = { s: 'done' | 'started'; t: number }
export type Progress = Record<string, Record<string, StepState>>

/** Two progress maps (course id -> video id -> state) as one: every step once, the newer change wins (a step marked
 *  "not done" later stays not done); equal times keep "done". Merging the same maps twice changes nothing. */
export function mergeSteps(a: Progress, b: Progress): Progress {
  const out: Progress = {}
  for (const src of [a, b]) {
    for (const [course, steps] of Object.entries(src ?? {})) {
      if (!steps || typeof steps !== 'object') continue
      const into = (out[course] ??= {})
      for (const [id, st] of Object.entries(steps)) {
        if (!st || (st.s !== 'done' && st.s !== 'started')) continue
        const t = Number(st.t) || 0
        const cur = into[id]
        if (!cur || t > cur.t || (t === cur.t && st.s === 'done')) into[id] = { s: st.s, t }
      }
    }
  }
  return out
}

/** Done steps of a course, and the first step not done (the one "continue" opens), by index; -1 when all are done. */
export function progressOf(ids: string[], steps: Record<string, StepState> | undefined): { done: number; next: number } {
  let done = 0
  let next = -1
  ids.forEach((id, i) => {
    if (steps?.[id]?.s === 'done') done++
    else if (next < 0) next = i
  })
  return { done, next }
}

/** Watched far enough to count as done (history pos / dur from the watch page, or seconds watched in all). */
export const watchedEnough = (h: { pos?: number; dur?: number; sec?: number } | null | undefined, ratio = 0.9) =>
  !!h && (h.dur ?? 0) > 0 && ((h.pos ?? 0) / h.dur! >= ratio || (h.sec ?? 0) >= ratio * h.dur!)
