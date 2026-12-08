// The curator's tools. Each takes loose model-written args (normalized here), reads D1 / the vector index / the glossary, records
// every video it shows in ctx.seen (the only ids the answer may cite) and every moment in ctx.moments (the only timestamps it may
// cite), and returns compact text for the model plus the ids in display order.
//   search_videos      {query, tradition?, lang?, level?, school?, content?, channel?, since?, k}  hybrid or FTS, ranked by essence
//   get_channel        {handle}                  channel card + latest talks
//   list_school        {school | content, k}     one school's or content type's leading channels + best videos
//   explain_term       {term}                    the glossary's definition and renderings + 3 supporting videos
//   recommend          {k}                       similar to recent views + favored channels/topics; else the best of each tradition
//   learning_path      {topic?, tradition?, lang?}  5–10 videos by level, beginner first, nothing restricted; no topic: the best beginner talks of each tradition
//   compare_traditions {text_or_topic}           one text or topic, grouped by tradition (lib/db entityByTradition)
//   web_search         {query, url?}             an outside source (sources/: the live web today), only when ctx.sources offers
//                                                it (key set, under the daily cap, not in distress); once per question; its facts
//                                                carry [w:X] marks and come back as cites, apart from the videos
// Restricted videos (practice that needs empowerment or transmission) never reach the curator, whatever is asked: searches
// filter them and load() drops any that a list brings in (decided 2026-11-26; the audit's F6 found the fence open
// exactly when someone asked how to do the practice).
// Every list is in the viewer's order (lib/reader-first.ts, forReader): the best talks they can follow (spoken in their language,
// or with subtitles in it) lead, marked for the model, then talks with a stored transcript (translated when opened); the rest
// keep their rank.
import type { Lang } from '../i18n'
import * as q from '../lib/db'
import { spokenScanPlan } from '../lib/ctype'
import { hasTranscript, howUnderstood, readerFirst, transcriptKeys, understands } from '../lib/reader-first'
import { CONTENTS, duration, SCHOOLS } from '../lib/format'
import { cleanDescription, CONTENT_NAMES, SCHOOL_NAMES, sinceNum } from './embed-text'
import { lookupEntry, renderingOf, spellingsOf, type GlossaryEntry } from './glossary'
import { diversify, interleave, ownFirst, PATH_MAX_LEVEL, pathStage, rerankByEssence } from './rank'
import { hydrate, passesFilters, seriesCards, type Filters, type SearchOut, type SeriesCard, type VideoRow } from './retrieve'
import { anchorsOf, isRelevant, THIN_LIBRARY } from './ask-terms'
import { loadLines } from './store'
import { chapterMoments, extractKeywords, findMoments, oneLine, type Moment } from './text'
import type { Usage, VectorIndex } from './vector'
import { helpTalk, phoneNumbersIn } from './safety'
import { dropSentences as dropTextSentences } from './text'
import { SOURCES } from './sources/index'
import type { SourceAnswer, SourceCite, SourceHook } from './sources/types'

export type Profile = { channels: { id: string; w: number }[]; entities: { slug: string; w: number }[]; recent: string[] }

export type CompareGroup = { tradition: string; total: number; ids: string[] }
export type Compare = { subject: string; slug: string | null; groups: CompareGroup[] }

export type ToolCtx = {
  db: D1Database
  index: VectorIndex
  lang: Lang
  profile: Profile | null
  /** every video shown to the model this turn (and in the history): the allowed citations */
  seen: Map<string, VideoRow>
  /** every "ID@m:ss" a tool showed: the allowed timestamps */
  moments: Set<string>
  usage: Usage
  now: number
  /** R2 with subtitles, for finding moments; without it only description chapters are used */
  subs?: R2Bucket
  /** videos no tool may show this turn (agent.ts: in distress, talks on death and dying): dropped as rows are loaded */
  exclude?: (r: VideoRow) => boolean
  /** set by compare_traditions, so the page can lay the groups out side by side */
  compare?: Compare
  /** outside sources open for this request, by tool name (sources/index.ts sourceHooks); absent or empty = none offered */
  sources?: Map<string, SourceHook>
  /** the language the question is written in (safety.ts answerLang; agent.ts sets it), when it differs from the UI's:
   *  the viewer's own language for the second search and the reader-first order. Absent: the UI language. */
  askLang?: string
  /** talks shown as their whole series (collapseSeries): video id -> the series, for the model's line and the card */
  series?: Map<string, SeriesCard>
}
/** cites / source: what an outside source brought (its cards, its tokens), for the answer and the budget */
export type ToolOut = { text: string; ids: string[]; cites?: SourceCite[]; source?: SourceAnswer }
type Args = Record<string, unknown>
type Tool = { normalize(a: Args): Args; run(a: Args, ctx: ToolCtx): Promise<ToolOut> }

const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/

// ---------------------------------------------------------------- arg helpers

const str = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? oneLine(String(v)).slice(0, max) : '')
const int = (v: unknown, def: number, min: number, max: number) => {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def
}
// Chinese names (pipeline/taxonomy.py) and a few common words, for models that write names instead of slugs.
const SCHOOL_WORDS: Record<string, string> = {
  泰国森林传承: 'thai-forest', 森林传承: 'thai-forest', 泰国与老挝: 'thai-lao', 缅甸内观与阿毗达摩: 'myanmar', 缅甸: 'myanmar', 斯里兰卡: 'sri-lanka',
  柬埔寨: 'cambodia', 孟加拉与印度南传: 'south-asia', 各地南传: 'theravada-global', 西方内观: 'insight', 内观: 'insight',
  汉传禅: 'chan', 禅: 'chan', 汉传净土: 'pure-land', 净土: 'pure-land', 教下与律: 'chinese-doctrinal', 天台: 'chinese-doctrinal', 华严: 'chinese-doctrinal',
  人间佛教与综合道场: 'humanistic', 人间佛教: 'humanistic', 日本禅: 'japanese-zen', zen: 'japanese-zen', 曹洞: 'japanese-zen', 临济: 'japanese-zen',
  日本净土与真宗: 'japanese-pure-land', 真宗: 'japanese-pure-land', '真言、天台与奈良诸宗': 'shingon-tendai', 真言: 'shingon-tendai', 日莲系: 'nichiren', 日莲: 'nichiren',
  韩国佛教: 'korean', 圆佛教: 'won', 梅村: 'plum-village', 越南佛教: 'vietnamese', 宁玛: 'nyingma', 寧瑪: 'nyingma', 噶举: 'kagyu', 噶舉: 'kagyu',
  萨迦: 'sakya', 薩迦: 'sakya', 格鲁: 'gelug', 格魯: 'gelug', 觉囊与利美: 'jonang-rime', 觉囊: 'jonang-rime', 利美: 'jonang-rime', 苯教: 'bon',
  尼泊尔与喜马拉雅: 'himalaya', 新乘佛教: 'navayana', 新兴地区: 'new-regions', 世俗佛法: 'secular', 跨传承: 'cross',
}
const CONTENT_WORDS: Record<string, string> = {
  开示与讲经: 'teaching', 开示: 'teaching', talks: 'teaching', 禅修指引: 'meditation', 禅修: 'meditation', guided: 'meditation', 'guided-meditation': 'meditation',
  经典与翻译: 'canon', 经典: 'canon', 翻译: 'canon', texts: 'canon', 学术与佛学院: 'academic', 学术: 'academic', scholarship: 'academic',
  身心科学: 'science', 媒体与电视台: 'media', 媒体: 'media', '纪录片、访谈与播客': 'talk', 纪录片: 'talk', 访谈: 'talk', 播客: 'talk',
  documentary: 'talk', interview: 'talk', podcast: 'talk', 诵经与梵呗: 'chant', 诵经: 'chant', 梵呗: 'chant', chanting: 'chant',
  艺术与朝圣: 'art', 艺术: 'art', 朝圣: 'art', pilgrimage: 'art', 入门与少儿: 'beginner', 少儿: 'beginner', children: 'beginner',
  临终关怀与宗教师: 'care', 临终关怀: 'care', chaplaincy: 'care', hospice: 'care',
}

/** One school or content slug from a slug, a slug with spaces, its English name or a Chinese name; '' when unknown. */
function slugOf(v: string, slugs: readonly string[], names: Record<string, string>, words: Record<string, string>): string {
  const s = v.trim().replace(/^(?:school|content|type|content type)\s*[:=]?\s+/i, '')
  const low = s.toLowerCase()
  const k = low.replace(/[\s_]+/g, '-')
  if (!k) return ''
  if (slugs.includes(k)) return k
  const named = slugs.find((x) => names[x]?.toLowerCase() === low)
  if (named) return named
  return words[s] ?? words[low] ?? words[s.replace(/[派宗]$/, '')] ?? ''
}
/** "gelug", "Gelug", ["kagyu","sakya"], "kagyu, sakya", "格鲁派" -> slugs; unknown values dropped, at most 6. */
function slugsOf(v: unknown, slugs: readonly string[], names: Record<string, string>, words: Record<string, string>): string[] {
  const items = Array.isArray(v) ? v.map((x) => str(x, 60)) : [str(v, 120)]
  const out: string[] = []
  for (const item of items) {
    const whole = slugOf(item, slugs, names, words)
    if (whole) out.push(whole)
    else for (const part of item.split(/[,;/|+，、]+/)) {
      const x = slugOf(part, slugs, names, words)
      if (x) out.push(x)
    }
  }
  return [...new Set(out)].slice(0, 6)
}
const SCHOOL_SLUGS = Object.keys(SCHOOLS)
const schoolsOf = (v: unknown) => slugsOf(v, SCHOOL_SLUGS, SCHOOL_NAMES, SCHOOL_WORDS)
const contentsOf = (v: unknown) => slugsOf(v, CONTENTS, CONTENT_NAMES, CONTENT_WORDS)
const clean = (o: Args) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null && !(Array.isArray(v) && !v.length)))

const TRADITION_WORDS: [RegExp, string][] = [
  [/theravad|南传|南傳|上座部|上座|テーラワーダ|上座仏教|남방|상좌부|테라와다|nam tông|nguyên thủy|เถรวาท|teravada/i, 'theravada'],
  [/vajrayan|tibetan|藏传|藏傳|金刚乘|金剛乘|密宗|チベット|金剛乗|티베트|금강승|mật tông|kim cương thừa|tây tạng|วัชรยาน|ทิเบต|vajrayana|tibetano/i, 'vajrayana'],
  [/mahayan|大乘|汉传|漢傳|大乗|대승|đại thừa|bắc tông|มหายาน|mahayana/i, 'mahayana'],
  [/secular|世俗|世俗化|세속|thế tục|ฆราวาส/i, 'secular'],
  [/^pan$|cross|跨传承|跨傳承/i, 'pan'],
]
export function traditionOf(v: unknown): string {
  const s = str(v, 40)
  if (!s) return ''
  if (q.isTradition(s.toLowerCase())) return s.toLowerCase()
  return TRADITION_WORDS.find(([re]) => re.test(s))?.[1] ?? ''
}

// orig_lang holds the primary subtag of what is SPOKEN (pipeline/export_d1.py): spoken Chinese has no script, so both zh UI
// languages look for "zh" here. Spelled out on purpose; everything about written languages keeps them apart.
const SPOKEN_OF_UI: Record<string, string> = { zh: 'zh', 'zh-Hant': 'zh', en: 'en', ja: 'ja', ko: 'ko', vi: 'vi', th: 'th', es: 'es' }
const SPOKEN_WORDS: [RegExp, string][] = [
  [/^(?:mine|my own( language)?|my language|in my language|我的语言|我的語言|母语|母語|自分の言語|내 언어|ngôn ngữ của tôi|ภาษาของฉัน|mi idioma)$/i, 'mine'],
  [/burmese|myanmar|缅甸|緬甸|ビルマ|ミャンマー|버마|미얀마|miến|พม่า|birmano/i, 'my'],
  [/thai|泰语|泰語|タイ語|태국어|thái|ไทย|tailand/i, 'th'],
  [/tibetan|藏语|藏語|チベット語|티베트어|tạng|ทิเบต|tibetano/i, 'bo'],
  [/sinhal|僧伽罗|斯里兰卡语|シンハラ|싱할라|สิงหล|cingal/i, 'si'],
  [/khmer|cambodian|柬埔寨|高棉|クメール|크메르|khơ me|เขมร|jemer/i, 'km'],
  [/vietnam|越南|ベトナム|베트남|việt|เวียดนาม/i, 'vi'],
  [/korean|韩语|韓語|韓国語|한국어|hàn|เกาหลี|coreano/i, 'ko'],
  [/japanese|日语|日語|日本語|일본어|nhật|ญี่ปุ่น|japon/i, 'ja'],
  [/chinese|mandarin|cantonese|中文|汉语|漢語|普通话|國語|粤语|粵語|中国語|중국어|trung|จีน|chino/i, 'zh'],
  [/english|英语|英語|영어|tiếng anh|อังกฤษ|ingl[eé]s/i, 'en'],
  [/spanish|西班牙|スペイン語|스페인어|tây ban nha|สเปน|espa[nñ]ol/i, 'es'],
]
/** A spoken language from what the model wrote: a code, a language name, or "mine". '' when it cannot be read. */
export function spokenLangOf(v: unknown, ui: string): string {
  const s = str(v, 40).trim()
  if (!s) return ''
  const named = SPOKEN_WORDS.find(([re]) => re.test(s))?.[1]
  if (named === 'mine') return SPOKEN_OF_UI[ui] ?? ''
  if (named) return named
  const code = s.toLowerCase()
  if (SPOKEN_OF_UI[s]) return SPOKEN_OF_UI[s]
  return /^[a-z]{2,3}$/.test(code) ? code : ''
}

/** "beginner", "入门", 0, "1": the most advanced level to show. */
function maxLevelOf(v: unknown): number | undefined {
  if (v == null || v === '') return undefined
  if (typeof v === 'number') return Math.min(3, Math.max(0, Math.round(v)))
  const s = String(v).trim().toLowerCase()
  if (/^\d$/.test(s)) return Math.min(3, Number(s))
  if (/begin|new|入门|入門|新手|初学|初學|初心者|入門|초보|입문|mới|ผู้เริ่มต้น|มือใหม่|principiante/.test(s)) return 1
  return undefined
}

// ---------------------------------------------------------------- formatting for the model

const shortDate = (iso: string | null) => (iso ? iso.slice(0, 10) : '')
/** How the viewer can follow a talk (lib/reader-first.ts howUnderstood), as the model reads it. */
const FOLLOW: Record<string, string> = { spoken: "in the viewer's language", subtitles: "subtitles in the viewer's language" }
const LEVEL_WORD = ['beginner', 'foundation', 'advanced', 'needs a teacher']

function blurb(v: VideoRow, lang: Lang): string {
  // zh and zh-Hant read the Chinese summary, others the English one; the model writes the answer in the right language anyway
  const zhFirst = lang === 'zh' || lang === 'zh-Hant'
  const s = (zhFirst ? (v.summary_zh ?? v.summary_en) : (v.summary_en ?? v.summary_zh)) ?? null
  return s ? oneLine(s).slice(0, 240) : cleanDescription(v.description, 160)
}

/** "[v:ID] Title — Channel (@h) · theravada · spoken th · level 1 beginner · 12:34 · teaching" + an indented summary line. */
export function videoLine(v: VideoRow, lang: Lang, tag?: string, moments?: Moment[]): string {
  const live = v.live_status === 'live' ? 'LIVE now' : v.live_status === 'upcoming' ? `upcoming stream ${shortDate(v.scheduled_start) || ''}`.trim() : ''
  const meta = [
    v.tradition ?? '',
    v.orig_lang ? `spoken ${v.orig_lang}` : '',
    FOLLOW[howUnderstood(v, lang) ?? ''] ?? '',
    v.level != null ? `level ${v.level} ${LEVEL_WORD[v.level] ?? ''}`.trim() : '',
    live || shortDate(v.published_at),
    live ? '' : duration(v.duration_sec),
    v.content_type ?? '',
    v.restricted ? 'RESTRICTED: needs empowerment or transmission' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const en = v.title_en && v.title_en !== v.title ? ` (${oneLine(v.title_en).slice(0, 100)})` : ''
  const head = `[v:${v.video_id}] ${oneLine(v.title ?? '(untitled)').slice(0, 140)}${en} — ${oneLine(v.channel_name ?? '')}${v.channel_handle ? ` (${v.channel_handle})` : ''}${meta ? ` · ${meta}` : ''}${tag ? ` · ${tag}` : ''}`
  const rows = [head]
  const b = blurb(v, lang)
  if (b) rows.push(`   ${b}`)
  for (const m of moments ?? []) rows.push(`   moment [v:${v.video_id}@${m.label}]: ${m.text}`)
  return rows.join('\n')
}

/** The model's word for a talk that stands for its series (the card plays the whole series). */
const seriesTag = (c: SeriesCard) => `whole series "${oneLine(c.title).slice(0, 80)}", ${c.n} parts: cite this id for the whole series`

function show(ctx: ToolCtx, rows: VideoRow[], tags?: Map<string, string>, moments?: Map<string, Moment[]>): string {
  for (const r of rows) ctx.seen.set(r.video_id, r)
  for (const [id, list] of moments ?? []) for (const m of list) ctx.moments.add(`${id}@${m.label}`)
  return rows
    .map((r) => {
      const ser = ctx.series?.get(r.video_id)
      const tag = [tags?.get(r.video_id), ser ? seriesTag(ser) : ''].filter(Boolean).join(' · ')
      return videoLine(r, ctx.lang, tag || undefined, moments?.get(r.video_id))
    })
    .join('\n')
}

/**
 * A ranked list with each series once (audit 11-29 fix 3: answers gave "part 3 of 6" and "#9" as single talks): the
 * best-ranked part of a series stands for it and its other parts leave the list, so their places go to other talks.
 * The parts that stand for a series are recorded in ctx.series (the model is told; the card says "N parts · play
 * all"). Only series that can be one card (retrieve.ts seriesCards); one D1 statement for the first `reach` rows.
 */
export async function collapseSeries(ctx: ToolCtx, list: VideoRow[], reach = 48): Promise<VideoRow[]> {
  const head = list.slice(0, reach)
  const cards = await seriesCards(ctx.db, head.map((r) => r.series_id ?? '').filter(Boolean))
  if (!cards.size) return list
  ctx.series ??= new Map()
  const taken = new Set<string>()
  const out: VideoRow[] = []
  for (const r of list) {
    const c = r.series_id ? cards.get(r.series_id) : undefined
    if (c) {
      if (taken.has(c.id)) continue
      taken.add(c.id)
      ctx.series.set(r.video_id, c)
    }
    out.push(r)
  }
  return out
}

const ordered = (ids: string[], rows: Map<string, VideoRow>) => ids.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r)

/** The rows for these ids, without restricted videos and the ones this turn excludes (ctx.exclude): every tool loads its
 *  videos here, so neither ever reaches the model, the citations or the cards. */
async function load(ctx: ToolCtx, ids: string[]): Promise<Map<string, VideoRow>> {
  const rows = await hydrate(ctx.db, ids)
  for (const [id, r] of rows) if (r.restricted || ctx.exclude?.(r)) rows.delete(id)
  return rows
}

export function rerank(ids: string[], rows: Map<string, VideoRow>, profile: Profile | null): VideoRow[] {
  return rerankByEssence(ids, rows, new Map((profile?.channels ?? []).map((c) => [c.id, c.w])))
}

/** A ranked list in the viewer's order (lib/reader-first.ts): the best `top` (6) talks they can follow lead, at most
 *  `perChannel` of a channel (diversify's cap, so it keeps them), the rest keep their rank. Run before a list is cut.
 *  6, not 3 (audit 11-29): with lists of 12 and more, three understood talks in front left the rest to chance. */
export const READER_TOP = 6
export const forReader = <T extends VideoRow | q.VideoCard>(list: T[], lang: string, o: { top?: number; perChannel?: number } = {}): T[] =>
  readerFirst(list, { understood: (r) => understands(r, lang), translatable: hasTranscript, key: (r) => r.channel_id, top: o.top ?? READER_TOP, perKey: o.perChannel ?? 2 })

/** The spoken language a viewer of this UI language follows (videos.orig_lang), '' when none is known. */
export const ownSpoken = (ui: string) => SPOKEN_OF_UI[ui] ?? ''

/** The viewer's own language, searched apart (audit 11-29 fix 1): the plain search ranks short foreign titles first
 *  (a Japanese question on the Heart Sutra got no Japanese talk among 8, with 5,854 in the library). Not when the
 *  search already names a language or a channel. The same keyword statement returns both lists (retrieve.ts AskOpts
 *  own); a second, bounded one only when the first window holds too few in their language. */
function ownLangOf(f: Filters, ctx: ToolCtx): string {
  if (f.origLang || f.channelId) return ''
  return ownSpoken(readerLang(ctx))
}
/** Whose language the lists lead with: the question's, else the UI's. */
const readerLang = (ctx: ToolCtx) => ctx.askLang ?? ctx.lang

/** Two ranked lists (the viewer's own language, everything) as one: three of every four places for their language
 *  (rank.ts ownFirst). */
const mergeOwn = (own: VideoRow[], all: VideoRow[]) => ownFirst(own, all, (r) => r.video_id)

/** Where in these videos the subject comes up: subtitles of the first few, chapter lines of all. Never fails the tool. */
async function momentsFor(ctx: ToolCtx, rows: VideoRow[], needles: string[]): Promise<Map<string, Moment[]>> {
  const out = new Map<string, Moment[]>()
  const ns = [...new Set(needles.map((n) => n.trim()).filter((n) => [...n].length >= 2))].slice(0, 16)
  if (!ns.length) return out
  await Promise.all(
    rows.map(async (r, i) => {
      let found: Moment[] = []
      const track = transcriptKeys(r)[0]
      if (ctx.subs && track && i < 3) {
        const lines = await loadLines(ctx.subs, r.video_id, track).catch(() => null)
        if (lines) found = findMoments(lines, ns)
      }
      if (!found.length) found = chapterMoments(r.description, ns)
      // a stamp past the end of the video is not a moment in it
      const dur = (r.duration_sec ?? 0) * 1000
      found = found.filter((m) => !dur || m.ms <= dur)
      if (found.length) out.set(r.video_id, found)
    }),
  )
  return out
}

/** What to look for in a transcript: the query's keywords, plus the same term in other languages. */
function needlesOf(query: string): string[] {
  const entry = lookupEntry(query)
  return [...extractKeywords(query, 4), ...(entry ? spellingsOf(entry) : [])]
}

async function resolveChannel(db: D1Database, s: string): Promise<q.Channel | null> {
  const t = s.trim()
  if (!t) return null
  if (CHANNEL_ID_RE.test(t)) return q.channelById(db, t)
  if (t.startsWith('@')) return q.channelByHandle(db, t)
  if (/^[\w.-]{3,40}$/.test(t)) {
    const h = await q.channelByHandle(db, t)
    if (h) return h
  }
  return (await q.searchChannels(db, t, undefined, 1))[0] ?? null
}

function filtersOf(a: Args, ctx: ToolCtx): Filters {
  const f: Filters = {}
  const schools = schoolsOf(a.school ?? a.schools)
  if (schools.length) f.schools = schools
  const contents = contentsOf(a.content ?? a.contents)
  if (contents.length) f.contents = contents
  const since = sinceNum(a.since, ctx.now)
  if (since) f.since = since
  const tradition = traditionOf(a.tradition)
  if (tradition) f.tradition = tradition
  const spoken = spokenLangOf(a.lang, ctx.lang)
  if (spoken) f.origLang = spoken
  const maxLevel = maxLevelOf(a.level)
  if (maxLevel != null) f.maxLevel = maxLevel
  // nothing restricted, whatever the question or the model asks for
  f.noRestricted = true
  return f
}

/** A glossary entry -> the library's entity for it: the matching type for texts and teachers, the busiest type for terms. */
async function entityFor(db: D1Database, e: GlossaryEntry | null, term: string): Promise<q.Entity | null> {
  if (e) {
    const direct = e.kind === 'text' ? await q.entity(db, 'text', e.slug) : e.kind === 'teacher' ? await q.entity(db, 'teacher', e.slug) : await q.entityBySlug(db, e.slug)
    if (direct) return direct
  }
  return (await q.searchEntities(db, term, 1))[0] ?? null
}

// ---------------------------------------------------------------- relevance (fix 5)

/** The check a list goes through before the model sees it: on the question by its meaning score or by naming the
 *  subject (ask-terms.ts isRelevant). null when the question gives nothing to check against. */
export function relevanceGate(query: string, res: Pick<SearchOut, 'scores' | 'floor'>): ((r: VideoRow) => boolean) | null {
  const a = anchorsOf(query)
  if (!a.phrases.length && !a.words.length) return null
  return (r) => isRelevant(r, a, res.scores?.[r.video_id], res.floor)
}

/** What the model is told when fewer than THIN_LIBRARY talks are on the question. */
const thinNote = (n: number) =>
  `the library is thin on exactly this: ${n === 0 ? 'no talk' : n === 1 ? 'only 1 talk' : `only ${n} talks`} found on it. Say so plainly; do not present other talks as being on it, and do not fill the gap from your own knowledge`

// ---------------------------------------------------------------- tools

/** Videos a search shows the model: 12 by default, 16 at most (8 and 12 before the 11-29 audit: answers cited ~6 of a
 *  library that had thousands). The seed search before the first model call asks for SEED_K (agent.ts). */
export const SEARCH_K = 12
export const SEARCH_K_MAX = 16
/** A learning path's length. */
export const PATH_K = 10

const search_videos: Tool = {
  normalize: (a) =>
    clean({
      query: str(a.query ?? a.q ?? a.topic ?? a.text, 200),
      tradition: traditionOf(a.tradition),
      lang: str(a.lang ?? a.language ?? a.spoken_lang, 30),
      level: a.level ?? (a.beginner === true ? 'beginner' : ''),
      school: schoolsOf(a.school ?? a.schools).join(','),
      content: contentsOf(a.content ?? a.contents).join(','),
      channel: str(a.channel ?? a.handle, 100),
      since: str(a.since ?? a.after, 20),
      k: int(a.k ?? a.limit ?? a.n, SEARCH_K, 1, SEARCH_K_MAX),
    }),
  async run(a, ctx) {
    const query = String(a.query ?? '')
    const k = Number(a.k ?? SEARCH_K)
    const f = filtersOf(a, ctx)
    const notes: string[] = []
    if (a.channel) {
      const ch = await resolveChannel(ctx.db, String(a.channel))
      if (ch) f.channelId = ch.channel_id
      else notes.push(`channel "${a.channel}" is not in the library, so all channels were searched`)
    }
    if (!query && !f.schools && !f.contents && !f.channelId && !f.since && !f.tradition && !f.origLang) return { text: 'ERROR: give a query or at least one filter (tradition, lang, school, content, channel, since).', ids: [] }
    const own = query ? ownLangOf(f, ctx) : ''
    const res = await ctx.index.search(query, f, k, ctx.usage, { lang: readerLang(ctx), ...(own ? { own } : {}) })
    if (res.note === 'filters_only') notes.push('no keyword matches; these are the best videos under the filters')
    const mineIds = res.note ? [] : (res.own ?? [])
    const rows = await load(ctx, [...res.ids, ...mineIds])
    const perChannel = f.channelId ? k : 2
    const ranked = (ids: string[]) => rerank(ids, rows, ctx.profile).filter((r) => passesFilters(r, f))
    const merged = mineIds.length ? mergeOwn(ranked(mineIds), ranked(res.ids)) : ranked(res.ids)
    // only the talks on the question go on (fix 5): the rest are not padding
    // (not in distress: talks that help, on hard times or grief, do not name what the viewer wrote; agent.ts ctx.exclude)
    const gate = query && !res.note && !ctx.exclude ? relevanceGate(query, res) : null
    const onTopic = gate ? merged.filter(gate) : merged
    if (gate && onTopic.length < THIN_LIBRARY) notes.push(thinNote(onTopic.length))
    const kept = await collapseSeries(ctx, forReader(onTopic, readerLang(ctx), { perChannel }), k * 3)
    const picked = diversify(kept, (r) => r.channel_id, perChannel, k)
    const moments = query ? await momentsFor(ctx, picked, needlesOf(query)) : undefined
    const head = `${picked.length} videos (${ctx.index.kind === 'vectorize' ? 'semantic + keyword' : 'keyword'} search, best first${gate ? ', only those on the question' : ''})${notes.length ? `; note: ${notes.join('; ')}` : ''}`
    return { text: picked.length ? `${head}\n${show(ctx, picked, undefined, moments)}` : `0 videos found.${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`, ids: picked.map((r) => r.video_id) }
  },
}

const get_channel: Tool = {
  normalize: (a) => clean({ handle: str(a.handle ?? a.channel ?? a.name ?? a.query, 100) }),
  async run(a, ctx) {
    const ch = await resolveChannel(ctx.db, String(a.handle ?? ''))
    if (!ch) return { text: `No channel "${a.handle}" in the library.`, ids: [] }
    const cards = await q.channelBest(ctx.db, ch.channel_id, 6)
    const rows = await load(ctx, cards.map((c) => c.video_id))
    const list = ordered(cards.map((c) => c.video_id), rows)
    const facts = [
      `${ch.name ?? ch.handle} (${ch.handle ?? ch.channel_id})`,
      ch.tradition ?? '',
      ch.category ?? '',
      ch.school ? `school ${SCHOOL_NAMES[ch.school] ?? ch.school}` : `school General (${ch.tradition ?? 'pan'})`,
      ch.content && ch.content !== 'teaching' ? `type ${CONTENT_NAMES[ch.content] ?? ch.content}` : '',
      ch.band_rank === 0 ? 'featured' : ch.band_rank === 1 ? 'included' : 'candidate',
      ch.kind ?? '',
      [ch.language, ch.region].filter(Boolean).join('/'),
      ch.site_videos ? `${ch.site_videos} videos here` : '',
    ].filter(Boolean)
    const why = ch.why ? `\nWhy it is in the library (editor note): ${oneLine(ch.why).slice(0, 200)}` : ''
    return { text: `Channel: ${facts.join(' · ')}${why}\nBest talks:\n${list.length ? show(ctx, list) : '(none yet)'}`, ids: list.map((r) => r.video_id) }
  },
}

const list_school: Tool = {
  normalize: (a) => {
    // exactly one: a school wins; a content slug written into "school" is still understood
    const school = schoolsOf(a.school ?? a.name ?? a.shelf)[0] ?? ''
    const content = school ? '' : (contentsOf(a.content ?? a.type ?? a.school ?? a.name)[0] ?? '')
    return clean({ school, content, k: int(a.k ?? a.limit, 8, 1, 12) })
  },
  async run(a, ctx) {
    const school = String(a.school ?? '')
    const content = String(a.content ?? '')
    if (!SCHOOL_SLUGS.includes(school) && !CONTENTS.includes(content)) return { text: `ERROR: give one school (${SCHOOL_SLUGS.join(', ')}) or one content type (${CONTENTS.join(', ')}).`, ids: [] }
    const k = Number(a.k ?? 8)
    const [channels, cards] = await Promise.all([
      school ? q.channelsOf(ctx.db, 'school', school, 6) : q.channelsOf(ctx.db, 'content', content, 6),
      q.ranked(ctx.db, { ...(school ? { school } : { content }), limit: k * 2, perChannel: 1 }),
    ])
    const rows = await load(ctx, cards.map((c) => c.video_id))
    const vids = diversify(forReader(ordered(cards.map((c) => c.video_id), rows), ctx.lang), (r) => r.channel_id, 2, k)
    const chs = channels.map((c) => `${c.name ?? c.handle} (${c.handle ?? c.channel_id})`).join(', ')
    const head = school ? `School ${SCHOOL_NAMES[school]} (${SCHOOLS[school]})` : `Content type ${CONTENT_NAMES[content]}`
    return {
      text: `${head}. Leading channels: ${chs || '(none)'}.\nBest videos:\n${vids.length ? show(ctx, vids) : '(none yet)'}`,
      ids: vids.map((r) => r.video_id),
    }
  },
}

const explain_term: Tool = {
  normalize: (a) => clean({ term: str(a.term ?? a.query ?? a.topic ?? a.word, 120) }),
  async run(a, ctx) {
    const term = String(a.term ?? '')
    if (!term) return { text: 'ERROR: term is required.', ids: [] }
    const entry = lookupEntry(term)
    const ent = await entityFor(ctx.db, entry, term).catch(() => null)
    const [cards, traditions] = await Promise.all([
      ent ? q.entityVideos(ctx.db, ent.type, ent.slug, { limit: 12, perChannel: 1 }).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
      ent ? q.entityTraditions(ctx.db, ent.type, ent.slug).catch(() => []) : Promise.resolve([]),
    ])
    let ids = cards.map((c) => c.video_id)
    if (ids.length < 3) {
      const more = await ctx.index.search(term, { noRestricted: true }, 6, ctx.usage)
      ids = [...new Set([...ids, ...more.ids])]
    }
    const rows = await load(ctx, ids)
    const allowed = { noRestricted: true }
    const vids = diversify(forReader(rerank(ids, rows, ctx.profile).filter((r) => passesFilters(r, allowed)), ctx.lang, { perChannel: 1 }), (r) => r.channel_id, 1, 3)
    const moments = await momentsFor(ctx, vids, needlesOf(term))
    const facts: string[] = []
    if (entry) {
      const names = [entry.skt && `Sanskrit ${entry.skt}`, entry.pali && `Pali ${entry.pali}`, renderingOf(entry, 'en') && `English ${renderingOf(entry, 'en')}`, renderingOf(entry, 'zh') && `Chinese ${renderingOf(entry, 'zh')}`, renderingOf(entry, ctx.lang) && `in the viewer's language ${renderingOf(entry, ctx.lang)}`].filter(Boolean)
      facts.push(`Glossary entry "${entry.slug}" (${entry.kind}): ${names.join(', ')}.`)
      const gloss = ctx.lang === 'zh' || ctx.lang === 'zh-Hant' ? entry.gloss_zh || entry.gloss_en : entry.gloss_en || entry.gloss_zh
      if (gloss) facts.push(`Glossary definition: ${gloss}`)
    } else facts.push('Not in the glossary.')
    if (ent?.note) facts.push(`How traditions word it (editor note, Chinese): ${oneLine(ent.note).slice(0, 300)}`)
    if (ent) facts.push(`In the library: ${ent.count} videos (page /${ent.type}/${ent.slug})${traditions.length ? `, by tradition: ${traditions.map((t) => `${t.tradition} ${t.count}`).join(', ')}` : ''}.`)
    const how = entry
      ? 'Give the glossary\'s definition in one or two plain sentences and say it is the glossary\'s. Add nothing of your own. Then point to the videos, with [v:ID].'
      : 'This term is not in the glossary, so do not define it yourself. Say so and point to the videos, with [v:ID].'
    return { text: `Term: ${term}.\n${facts.join('\n')}\nSupporting videos:\n${vids.length ? show(ctx, vids, undefined, moments) : '(none found)'}\n${how}`, ids: vids.map((r) => r.video_id) }
  },
}

const recommend: Tool = {
  normalize: (a) => clean({ k: int(a.k ?? a.limit ?? a.n, 6, 1, 12) }),
  async run(a, ctx) {
    const k = Number(a.k ?? 6)
    const p = ctx.profile
    if (!p || (!p.channels.length && !p.entities.length && !p.recent.length)) {
      // twice as many as shown (the same reads, a longer LIMIT), so the viewer's order has some to choose from
      const cards = forReader(await q.essentials(ctx.db, k * 2, 1), ctx.lang).slice(0, k)
      const rows = await load(ctx, cards.map((c) => c.video_id))
      const list = ordered(cards.map((c) => c.video_id), rows)
      return { text: `No history yet (the viewer has not watched anything here). The best of each tradition instead:\n${show(ctx, list)}`, ids: list.map((r) => r.video_id) }
    }
    const recent = p.recent.slice(0, 5)
    const [similar, liked] = await Promise.all([
      recent.length ? ctx.index.similar(recent, {}, k * 2).catch(() => [] as string[]) : Promise.resolve([] as string[]),
      p.channels.length || p.entities.length
        ? q.forYou(ctx.db, new Map(p.channels.map((c) => [c.id, c.w])), new Map(p.entities.map((e) => [e.slug, e.w])), k * 3).then((cards) => cards.map((c) => c.video_id))
        : Promise.resolve([] as string[]),
    ])
    const watched = new Set(p.recent)
    const ids = interleave(similar, liked).filter((id) => !watched.has(id))
    const rows = await load(ctx, ids)
    const list = diversify(forReader(ordered(ids, rows).filter((r) => !r.restricted), ctx.lang), (r) => r.channel_id, 2, k)
    const sim = new Set(similar)
    const tags = new Map(list.map((r) => [r.video_id, sim.has(r.video_id) ? 'like what they watched' : 'from a channel or topic they like']))
    return {
      text: list.length ? `Picked for this viewer:\n${show(ctx, list, tags)}` : 'Nothing new to recommend from their history yet.',
      ids: list.map((r) => r.video_id),
    }
  },
}

const COMPARE_TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan']
/** learning_path without a topic: candidates per tradition for its 2 places (the viewer's order picks among them). */
const PATH_TRADITION_CANDIDATES = 12
const STAGE = ['start here: for newcomers', 'foundation: some background helps', 'going deeper']

const learning_path: Tool = {
  normalize: (a) => clean({ topic: str(a.topic ?? a.query ?? a.term ?? a.subject, 160), tradition: traditionOf(a.tradition), lang: str(a.lang ?? a.language, 30) }),
  async run(a, ctx) {
    const topic = String(a.topic ?? '')
    const f: Filters = { maxLevel: PATH_MAX_LEVEL, noRestricted: true }
    const tradition = traditionOf(a.tradition)
    if (tradition) f.tradition = tradition
    const spoken = spokenLangOf(a.lang, ctx.lang)
    if (spoken) f.origLang = spoken
    let ids: string[] = []
    let ownIds: string[] = []
    let pathScores: Pick<SearchOut, 'scores' | 'floor'> = {}
    if (topic) {
      const ent = await entityFor(ctx.db, lookupEntry(topic), topic).catch(() => null)
      const fromEntity = ent ? await q.entityVideos(ctx.db, ent.type, ent.slug, { limit: 24, perChannel: 2, tradition: f.tradition, origLang: f.origLang }).catch(() => [] as q.VideoCard[]) : []
      const own = ownLangOf(f, ctx)
      const [res, ownEntity] = await Promise.all([
        ctx.index.search(topic, f, PATH_K, ctx.usage, { lang: readerLang(ctx), ...(own ? { own } : {}) }),
        own && ent ? q.entityVideos(ctx.db, ent.type, ent.slug, { limit: 16, perChannel: 2, tradition: f.tradition, origLang: own }).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
      ])
      pathScores = res
      ids = [...new Set([...fromEntity.map((c) => c.video_id), ...(res.note ? [] : res.ids)])]
      ownIds = [...new Set([...ownEntity.map((c) => c.video_id), ...(res.note ? [] : (res.own ?? []))])]
    }
    let rows = await load(ctx, [...ids, ...ownIds])
    // a path has only talks on its topic (fix 5: the audit's 四念处 path ended on three that were not)
    const gate = topic && !ctx.exclude ? relevanceGate(topic, pathScores) : null
    const rankedOf = (list: string[]) => rerank(list, rows, ctx.profile).filter((r) => passesFilters(r, f) && (!gate || gate(r)))
    let ranked = diversify(await collapseSeries(ctx, forReader(ownIds.length ? mergeOwn(rankedOf(ownIds), rankedOf(ids)) : rankedOf(ids), readerLang(ctx))), (r) => r.channel_id, 2, PATH_K)
    // "where do I begin?" has no topic, and a thin topic should not be a dead end: the best beginner talks of each tradition
    const general = ranked.length < 3
    if (general) {
      const traditions = tradition ? [tradition] : COMPARE_TRADITIONS
      // each tradition's best few (one per channel), more than it gets to show, so the viewer's order can take the ones they
      // can follow: the same reads (ranked() scans its 1,500-row candidate window whatever the LIMIT), a longer LIMIT
      const per = tradition ? 8 : 2
      // with a spoken language, a bounded read of the smaller of its range and the tradition's (lib/ctype spokenScanPlan;
      // the sizes are the exporter's, in meta)
      const sizes = spoken ? await Promise.all([q.traditionStats(ctx.db), q.languageStats(ctx.db)]).catch(() => null) : null
      const scan = (t: string) => (sizes ? spokenScanPlan({ own: sizes[0][t]?.videos, spoken: sizes[1].find((l) => l.lang === spoken)?.videos }) : undefined)
      const lists = await Promise.all(traditions.map((t) => q.ranked(ctx.db, { tradition: t, origLang: spoken || undefined, scan: scan(t), maxLevel: 1, limit: tradition ? 8 : PATH_TRADITION_CANDIDATES, perChannel: 1, maxPerChannel: 1 }).catch(() => [] as q.VideoCard[])))
      const more = lists.flatMap((l) => forReader(l, ctx.lang, { top: Math.min(per, 3) }).slice(0, per)).map((c) => c.video_id)
      ids = [...new Set([...ranked.map((r) => r.video_id), ...more])]
      rows = await load(ctx, ids)
      ownIds = []
      ranked = diversify(forReader(ids.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r && passesFilters(r, f)), ctx.lang), (r) => r.channel_id, 2, PATH_K)
    }
    // beginner first, within the talks the viewer can follow that lead the list (forReader) and within the rest
    const byStage = (list: VideoRow[]) => list.map((r, i) => ({ r, i })).sort((x, y) => pathStage(x.r.level) - pathStage(y.r.level) || x.i - y.i).map((x) => x.r)
    let led = 0
    while (led < Math.min(READER_TOP, ranked.length) && understands(ranked[led], ctx.lang)) led++
    const path = [...byStage(ranked.slice(0, led)), ...byStage(ranked.slice(led))]
    if (!path.length) return { text: `Nothing suitable${topic ? ` for a path on "${topic}"` : ''}. Say that the library is thin here and suggest a shelf or tradition to browse.`, ids: [] }
    const tags = new Map(path.map((r) => [r.video_id, STAGE[pathStage(r.level)] ?? 'going deeper']))
    const lead = general
      ? `${topic ? `The library is thin on "${topic}". ` : ''}General starting points, the best beginner talks of each tradition, nothing restricted. Do not suggest one tradition over another: the viewer chooses.`
      : `Learning path for "${topic}" (${path.length} videos, beginner first, nothing restricted, in this order):`
    return {
      text: `${lead}\n${show(ctx, path, tags)}\nWrite these as numbered lines in this order: one line on what each video covers, from its title and summary, then [v:ID]. If they want to go beyond this, suggest a teacher.`,
      ids: path.map((r) => r.video_id),
    }
  },
}

const compare_traditions: Tool = {
  normalize: (a) => clean({ text_or_topic: str(a.text_or_topic ?? a.topic ?? a.text ?? a.query ?? a.term, 160) }),
  async run(a, ctx) {
    const subject = String(a.text_or_topic ?? '')
    if (!subject) return { text: 'ERROR: text_or_topic is required.', ids: [] }
    const entry = lookupEntry(subject)
    const ent = await entityFor(ctx.db, entry, subject).catch(() => null)
    const noRestricted: Filters = { noRestricted: true }
    let groups: { tradition: string; total: number; ids: string[] }[] = []
    if (ent) {
      const found = await q.entityByTradition(ctx.db, ent.type, ent.slug, 6, 1).catch(() => [] as q.TraditionGroup[])
      groups = found.map((g) => ({ tradition: g.tradition, total: g.total, ids: g.videos.map((v) => v.video_id) }))
    }
    // not tagged yet, or only in one place: ask each tradition by keyword
    if (groups.length < 2) {
      const searched = await Promise.all(
        COMPARE_TRADITIONS.map(async (tradition) => {
          const r = await ctx.index.search(subject, { ...noRestricted, tradition }, 4, ctx.usage).catch(() => ({ ids: [] as string[], note: undefined }))
          return { tradition, total: r.note ? 0 : r.ids.length, ids: r.note ? [] : r.ids }
        }),
      )
      const have = new Set(groups.map((g) => g.tradition))
      groups = [...groups, ...searched.filter((g) => g.ids.length && !have.has(g.tradition))]
    }
    const rows = await load(ctx, groups.flatMap((g) => g.ids))
    const needles = needlesOf(subject)
    const sections: string[] = []
    const out: CompareGroup[] = []
    for (const g of groups) {
      const vids = diversify(forReader(rerank(g.ids, rows, ctx.profile).filter((r) => passesFilters(r, noRestricted)), ctx.lang, { perChannel: 1 }), (r) => r.channel_id, 1, 3)
      if (!vids.length) continue
      const moments = await momentsFor(ctx, vids, needles)
      sections.push(`== ${g.tradition} (${g.total} videos on this) ==\n${show(ctx, vids, undefined, moments)}`)
      out.push({ tradition: g.tradition, total: g.total, ids: vids.map((r) => r.video_id) })
    }
    const name = (entry && renderingOf(entry, ctx.lang)) || ent?.name || subject
    ctx.compare = { subject: name, slug: ent?.slug ?? null, groups: out }
    const ids = out.flatMap((g) => g.ids)
    if (out.length < 2) {
      return {
        text: `Subject: ${name}. Only ${out.length} tradition(s) in the library have videos on this:\n${sections.join('\n') || '(none)'}\nSay plainly that the library cannot show a comparison on this yet. Do not fill the gap from your own knowledge.`,
        ids,
      }
    }
    return {
      text: `Subject: ${name}. As each tradition teaches it:\n${sections.join('\n')}\nLay these side by side: one line per tradition, saying what its video covers from the title and summary only, with [v:ID]. Do not rank them, do not say which is right, do not merge them into one view, and add no doctrine of your own.`,
      ids,
    }
  },
}

// ---------------------------------------------------------------- outside sources (sources/): the web today

export const SOURCE_OFF = 'This source is unavailable right now. Answer from the library alone; if the question needs current facts (dates, schedules, who leads a place now, news), say plainly that you could not check them today.'

/** A sentence a web page brought that the curator must not pass on: a help line or a phone-like number (help lines
 *  are the site's to give: safety.ts), so contact details go by the official website instead. */
const unsafeWebSentence = (s: string) => helpTalk(s) || phoneNumbersIn(s).length > 0

/** One outside source as a tool: asks its hook (at most once), filters the text, returns it with its marks and cites. */
function sourceTool(tool: string): Tool {
  const src = SOURCES.find((s) => s.tool === tool)!
  return {
    normalize: (a) => clean(src.normalize(a) as Args),
    async run(a, ctx) {
      const hook = ctx.sources?.get(tool)
      if (!hook) return { text: SOURCE_OFF, ids: [] }
      const r = await hook.ask({ query: String(a.query ?? ''), ...(a.url ? { url: String(a.url) } : {}) })
      if (!r) return { text: 'This source was already asked once for this question (the limit). Answer now with what you have.', ids: [] }
      if (!r.ok) return { text: SOURCE_OFF, ids: [], source: r }
      const marked = dropTextSentences(r.marked || r.text, unsafeWebSentence).answer.trim()
      if (!marked) return { text: SOURCE_OFF, ids: [], source: r }
      const cites = r.cites
      const letters = cites.map((c) => c.letter).filter(Boolean)
      return {
        text: [
          `Web answer (live web search, today, New York time${letters.length ? `; sources ${letters.join(', ')}` : ''}):`,
          marked,
          cites.length ? `Sources: ${cites.map((c) => `[w:${c.letter}] ${c.site}${c.date ? ` (${c.date})` : ''}: ${c.title}`).join('; ')}` : '',
          'These are facts from the web, not library videos and not teachings. In the final answer put the [w:X] mark right after every fact that comes from the web (no other web citation, no URLs, no source list: the viewer sees the sources as cards, marked as from the web). Keep library videos as [v:ID]. Do not recommend a teacher, centre or event because the web mentions it; for teachings, still point to library videos.',
        ]
          .filter(Boolean)
          .join('\n'),
        ids: [],
        cites,
        source: r,
      }
    },
  }
}

export const TOOLS: Record<string, Tool> = {
  search_videos,
  get_channel,
  list_school,
  explain_term,
  recommend,
  learning_path,
  compare_traditions,
  ...Object.fromEntries(SOURCES.map((s) => [s.tool, sourceTool(s.tool)])),
}
export const TOOL_NAMES = new Set(Object.keys(TOOLS))
/** the tools that are outside sources (asked of ctx.sources) */
export const SOURCE_TOOLS = new Set(SOURCES.map((s) => s.tool))

// ---------------------------------------------------------------- profile (browser-local history)

/** Validate the client's profile: ≤16 channels, ≤16 entities, ≤20 recent ids, weights in (0, 100]. */
export function sanitizeProfile(raw: unknown): Profile | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const arr = (v: unknown) => (Array.isArray(v) ? v : [])
  const w = (v: unknown) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.min(100, n) : 1
  }
  const channels = arr(o.channels)
    .map((c): Record<string, unknown> => (c && typeof c === 'object' ? (c as Record<string, unknown>) : { id: c }))
    .filter((c) => typeof c.id === 'string' && CHANNEL_ID_RE.test(c.id))
    .slice(0, 16)
    .map((c) => ({ id: c.id as string, w: w(c.w) }))
  const entities = arr(o.entities)
    .map((e): Record<string, unknown> => (e && typeof e === 'object' ? (e as Record<string, unknown>) : { slug: e }))
    .filter((e) => typeof e.slug === 'string' && e.slug.length > 0 && e.slug.length <= 80)
    .slice(0, 16)
    .map((e) => ({ slug: e.slug as string, w: w(e.w) }))
  const recent = [...new Set(arr(o.recent).filter((id): id is string => typeof id === 'string' && VIDEO_ID_RE.test(id)))].slice(0, 20)
  return channels.length || entities.length || recent.length ? { channels, entities, recent } : null
}
