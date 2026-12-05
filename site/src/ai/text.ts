// Pure text helpers for the AI layer: language codes, timestamps, token estimates, subtitle chunking, transcript
// sampling, citation parsing, the quotation guard, moments, keyword extraction. No imports and only erasable TypeScript, so node can
// run the tests directly: `node src/ai/text.test.mjs`.

export type Line = { s: number; d?: number; t: string }

/**
 * A language tag -> the code this site uses. zh and zh-Hant are different languages everywhere: zh-TW, zh-HK and zh-MO are
 * zh-Hant, zh-CN and zh-SG are zh, and en-US is en. Compare languages with this, never by splitting on "-".
 */
export function canonLang(tag: string | null | undefined): string {
  const s = String(tag ?? '').trim().replace(/_/g, '-')
  if (!s) return ''
  if (/^zh(-.*)?-(hant|tw|hk|mo)(-.*)?$/i.test(s)) return 'zh-Hant'
  if (/^zh(-|$)/i.test(s)) return 'zh'
  return s.toLowerCase().replace(/-.*$/, '')
}

/** Same filter as public/watch.js, so line indexes match the transcript list on the page. */
export function cleanLines(raw: unknown): Line[] {
  const arr = Array.isArray(raw) ? raw : []
  return arr
    .filter((l) => l && typeof l.s === 'number')
    .map((l) => ({ s: l.s, d: typeof l.d === 'number' ? l.d : undefined, t: typeof l.t === 'string' ? l.t : String(l.t ?? '') }))
}

/** 754000 -> "12:34", 3723000 -> "1:02:03" */
export function fmtTs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** "12:34" / "1:02:03" -> ms; null if malformed. */
export function parseTs(label: string): number | null {
  const parts = label.trim().split(':').map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => Number.isNaN(n))) return null
  if (parts.slice(1).some((n) => n > 59)) return null
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]]
  return ((h * 60 + m) * 60 + s) * 1000
}

const CJK_CHARS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g
// Thai, Lao, Tibetan, Burmese, Khmer, Sinhala, Devanagari: tokenizers break these into very short pieces
const ABUGIDA_CHARS = /[\u0900-\u097f\u0d80-\u0dff\u0e00-\u0eff\u0f00-\u0fff\u1000-\u109f\u1780-\u17ff]/g

/** Rough token count: ~1 token per CJK/Hangul char, ~2 chars per token in Thai, Burmese and the like, ~4 otherwise. */
export function estTokens(s: string): number {
  const cjk = s.match(CJK_CHARS)?.length ?? 0
  const abugida = s.match(ABUGIDA_CHARS)?.length ?? 0
  return Math.ceil(cjk * 1.1 + abugida * 0.5 + (s.length - cjk - abugida) / 4)
}

export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Index of the last line that started at or before ms (-1 before the first line). */
export function findIdx(lines: Line[], ms: number): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].s <= ms) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/** ["a","b"] -> "[1] a\n[2] b" (numbers are local to the chunk). */
export function numberLines(texts: string[]): string {
  return texts.map((t, i) => `[${i + 1}] ${oneLine(t)}`).join('\n')
}

// A model writing Thai or Burmese may number its lines ๑ ๒ ๓ or ၁ ၂ ၃; one writing CJK may use ［１］ or 【1】.
const DIGIT_ZEROS = [0x0660, 0x06f0, 0x0966, 0x0de6, 0x0e50, 0x0ed0, 0x0f20, 0x1040, 0x17e0, 0xff10]
const asciiDigits = (s: string) =>
  s.replace(/\p{Nd}/gu, (d) => {
    const c = d.codePointAt(0)!
    const z = DIGIT_ZEROS.find((zero) => c >= zero && c <= zero + 9)
    return z == null ? d : String(c - z)
  })
const NUMBERED = /^(?:[\[［【〔(（]\s*(\p{Nd}{1,4})\s*[\]］】〕)）]|(\p{Nd}{1,4})[.):：．、])\s*(.*)$/u

/**
 * Parse "[n] text" lines back into an array of n slots (null = missing). Accepts "[n]", "n." "n)" "n:", any digit script and
 * full-width brackets. Unnumbered lines continue the previous numbered line (the model wrapped it); duplicate or
 * out-of-range numbers are dropped.
 */
export function parseNumbered(text: string, n: number): (string | null)[] {
  const out: (string | null)[] = new Array(n).fill(null)
  let last = -1
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('```')) continue
    const m = NUMBERED.exec(line)
    if (m) {
      const k = Number(asciiDigits(m[1] ?? m[2])) - 1
      if (k >= 0 && k < n && out[k] == null) {
        out[k] = m[3].trim()
        last = k
      }
      continue // duplicate or out-of-range numbers are dropped, not glued onto a line
    }
    if (last >= 0 && out[last] != null) out[last] = `${out[last]} ${line}`.trim()
  }
  return out
}

/**
 * Transcript for a prompt: "[m:ss] text" per line, trimmed to ~budget tokens.
 * Over budget: the opening (headShare of the budget) plus evenly spaced blocks of consecutive lines
 * across the rest, in order, with "…" where lines were skipped.
 */
export function transcriptForPrompt(
  lines: Line[],
  budget = 6000,
  headShare = 0.4,
  block = 6,
): { text: string; tokens: number; sampled: boolean } {
  const rows = lines.map((l) => `[${fmtTs(l.s)}] ${oneLine(l.t)}`)
  const cost = rows.map((r) => estTokens(r) + 1)
  const total = cost.reduce((a, b) => a + b, 0)
  if (total <= budget) return { text: rows.join('\n'), tokens: total, sampled: false }
  const keep = new Uint8Array(rows.length)
  let used = 0
  let i = 0
  while (i < rows.length && used + cost[i] <= budget * headShare) {
    keep[i] = 1
    used += cost[i]
    i++
  }
  const rest = rows.length - i
  if (rest > 0) {
    const restCost = total - used
    const blockCost = Math.max(1, (restCost / rest) * block)
    const nBlocks = Math.max(1, Math.floor((budget - used) / blockCost))
    const step = rest / nBlocks
    outer: for (let b = 0; b < nBlocks; b++) {
      const start = Math.max(i, i + Math.floor(b * step + (step - block) / 2))
      for (let j = start; j < Math.min(rows.length, start + block); j++) {
        if (keep[j]) continue
        if (used + cost[j] > budget) break outer
        keep[j] = 1
        used += cost[j]
      }
    }
  }
  const out: string[] = []
  let prev = -1
  for (let j = 0; j < rows.length; j++) {
    if (!keep[j]) continue
    if (prev >= 0 && j !== prev + 1) out.push('…')
    out.push(rows[j])
    prev = j
  }
  if (prev !== rows.length - 1) out.push('…')
  return { text: out.join('\n'), tokens: used, sampled: true }
}

/** [12:34], [1:02:03], also ranges [12:34-13:00] (the start is used). */
export const TS_CITE_RE = /\[(\d{1,3}(?::\d{1,2}){1,2})(?:\s*[-–~]\s*\d{1,3}(?::\d{1,2}){1,2})?\]/g

export type Cite = { t_ms: number; ref: string; label: string; text: string; i: number }

/**
 * Timestamps the model cited -> transcript lines. A cite snaps to the line that starts within that
 * second (the transcript was shown with truncated seconds), else to the line playing at that time.
 * Cites past the end of the transcript are dropped. Order of first appearance, deduped by line.
 */
export function parseCitations(answer: string, lines: Line[], max = 12): Cite[] {
  const out: Cite[] = []
  if (!lines.length) return out
  const last = lines[lines.length - 1]
  const end = last.s + (last.d ?? 0) + 5000
  const seen = new Set<number>()
  for (const m of answer.matchAll(TS_CITE_RE)) {
    const ms = parseTs(m[1])
    if (ms == null || ms > end) continue
    let lo = 0
    let hi = lines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (lines[mid].s < ms) lo = mid + 1
      else hi = mid
    }
    const i = lo < lines.length && lines[lo].s < ms + 1000 ? lo : Math.max(0, findIdx(lines, ms))
    if (seen.has(i)) continue
    seen.add(i)
    out.push({ t_ms: lines[i].s, ref: m[1], label: fmtTs(lines[i].s), text: oneLine(lines[i].t).slice(0, 200), i })
    if (out.length >= max) break
  }
  return out
}

const STAMP = '\\d{1,3}(?::\\d{1,2}){1,2}'
const VID_REF = `v:\\s*[A-Za-z0-9_-]{11}(?:@${STAMP})?`
const VID_GROUP_RE = new RegExp(`\\[\\s*(${VID_REF}(?:\\s*[,;，、]\\s*(?:${VID_REF}|[A-Za-z0-9_-]{11}(?:@${STAMP})?))*)\\s*\\]`, 'g')

/**
 * Video citations "[v:ID]" and "[v:ID@12:34]" (also "[v:ID1, v:ID2]"). Keeps only ids in `allowed` and normalizes every group
 * to "[v:ID][v:ID@12:34]"; unknown ids leave the text. With `moments` ("ID@12:34"), a timestamp no tool showed is dropped and
 * the citation stays on the video: a timestamp is a claim about where something is said, so it has to come from the data.
 * Returns ids in order of first cite.
 */
export function parseVideoCites(answer: string, allowed: Set<string>, moments?: Set<string>): { answer: string; ids: string[] } {
  const ids: string[] = []
  const text = answer.replace(VID_GROUP_RE, (_m, group: string) => {
    const found = group.split(/[,;，、]/).map((p) => p.replace(/^\s*(v:)?\s*/, '').trim())
    const out: string[] = []
    for (const ref of found) {
      const [id, stamp] = ref.split('@')
      if (!allowed.has(id)) continue
      if (!ids.includes(id)) ids.push(id)
      out.push(stamp && (!moments || moments.has(`${id}@${stamp}`)) ? `[v:${id}@${stamp}]` : `[v:${id}]`)
    }
    return out.join('')
  })
  return { answer: text.replace(/[ \t]+([.,;:!?。，；：！？])/g, '$1'), ids }
}

// ---------------------------------------------------------------- nobody's words but their own

const quoteKey = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const QUOTE_RE = /[“"「『«„‘]([^”"」』»“„]{4,}?)[”"」』»’]/g
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Myanmar}]/u

/** Long enough to be someone's words rather than a term in quotes: 「空性」 stays, a whole sentence does not. */
const looksLikeSpeech = (q: string) => (HAS_CJK.test(q) ? quoteKey(q).length >= 8 : q.trim().split(/\s+/).length >= 4)

/** Sentences of one paragraph, spaces kept. A sentence ends at terminal punctuation, or at a closing quote right after it. */
function splitSentences(para: string): string[] {
  const out: string[] = []
  const closes = (c: string | undefined) => !!c && /[”」』»"]/.test(c)
  const ends = (c: string | undefined) => !!c && /[.!?。！？။]/.test(c)
  let start = 0
  let inQuote = false
  for (let i = 0; i < para.length; i++) {
    const ch = para[i]
    let closedHere = false
    if (ch === '"') {
      closedHere = inQuote
      inQuote = !inQuote
    } else if (/[“「『«„]/.test(ch)) inQuote = true
    else if (/[”」』»]/.test(ch)) {
      closedHere = inQuote
      inQuote = false
    }
    const next = para[i + 1]
    const asciiStop = ch === '.' || ch === '!' || ch === '?'
    // a sentence can carry on after a closing quote: 「…。」と言った, “Is it?”, he asked
    const carriesOn = !!next && /[とっ,，、;；:：\p{Ll}]/u.test(next === ' ' ? (para[i + 2] ?? '') : next)
    const endsHere = closedHere ? ends(para[i - 1]) && !carriesOn : !inQuote && ends(ch) && !ends(next) && !closes(next) && (!asciiStop || !next || /\s/.test(next))
    if (!endsHere) continue
    let j = i + 1
    while (j < para.length && /\s/.test(para[j])) j++
    out.push(para.slice(start, j))
    start = j
    i = j - 1
  }
  if (start < para.length) out.push(para.slice(start))
  return out
}

/**
 * Removes every sentence holding a quotation that the tools did not show. The model is told not to put words in a teacher's
 * mouth; this is the part that does not depend on it listening. Terms in quotes and video titles pass, because they are short
 * or appear in `evidence` (tool results, transcript, the viewer's own words). Returns what is left and how many sentences went.
 */
export function guardQuotes(answer: string, evidence: string): { answer: string; removed: number } {
  const known = quoteKey(evidence)
  const invented = (sentence: string) => {
    for (const m of sentence.matchAll(QUOTE_RE)) {
      if (looksLikeSpeech(m[1]) && !known.includes(quoteKey(m[1]))) return true
    }
    return false
  }
  return dropSentences(answer, invented)
}

const SUBTITLE_WORDS = /subtit|caption|字幕|자막|phu de|คำบรรยายใต้ภาพ|ซับไตเติ้ล|legenda|sous-titr|untertitel|teks terjemahan/
/** Does this text talk about subtitles or captions (any of the 12 languages; accents ignored)? */
export const mentionsSubtitles = (s: string) =>
  SUBTITLE_WORDS.test(String(s ?? '').normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC').toLowerCase())

/** Removes every sentence `bad` says yes to, paragraph by paragraph. Returns what is left and how many sentences went.
 *  Used for invented quotations (guardQuotes) and for help lines a model wrote itself (agent.ts, safety.ts helpTalk). */
export function dropSentences(answer: string, bad: (sentence: string) => boolean): { answer: string; removed: number } {
  let removed = 0
  const lines: string[] = []
  for (const para of answer.split('\n')) {
    let here = 0
    const kept = splitSentences(para)
      .filter((p) => {
        if (!bad(p)) return true
        here++
        return false
      })
      .join('')
      .trim()
    removed += here
    // a list item whose text went leaves no bare "2." behind (audit 2026-11-26 F7)
    if (here && LIST_MARK_ONLY.test(kept)) continue
    lines.push(kept)
  }
  const out = lines.join('\n')
  return { answer: (removed ? renumberLists(out) : out).replace(/\n{3,}/g, '\n\n').trim(), removed }
}

const LIST_MARK_ONLY = /^(?:\d{1,3}\s*[.)、．]|[-•*・])?$/
const LIST_ITEM = /^(\s*)(\d{1,3})(\s*[.)、．]\s)/

/** Numbered lines counted again from 1 in each list (a list ends at a line that is not numbered and not blank). */
export function renumberLists(text: string): string {
  let n = 0
  return text
    .split('\n')
    .map((line) => {
      const m = LIST_ITEM.exec(line)
      if (!m) {
        if (line.trim()) n = 0
        return line
      }
      n++
      return `${m[1]}${n}${m[3]}${line.slice(m[0].length)}`
    })
    .join('\n')
}

// ---------------------------------------------------------------- moments inside a video

const matchable = (s: string) => s.normalize('NFKC').toLowerCase()

export type Moment = { ms: number; label: string; text: string }

/** Up to `max` transcript lines containing any needle, in time order, at least 30 s apart. */
export function findMoments(lines: Line[], needles: string[], max = 2): Moment[] {
  const ns = [...new Set(needles.map(matchable).filter((n) => n.length >= 2))].slice(0, 16)
  if (!ns.length) return []
  const out: Moment[] = []
  let lastMs = -Infinity
  for (const l of lines) {
    if (l.s - lastMs < 30_000) continue
    const t = matchable(l.t)
    if (!ns.some((n) => t.includes(n))) continue
    out.push({ ms: l.s, label: fmtTs(l.s), text: oneLine(l.t).slice(0, 120) })
    lastMs = l.s
    if (out.length >= max) break
  }
  return out
}

/** Chapter lines in a description ("12:34 Emptiness") as moments, keeping only those that contain a needle. */
export function chapterMoments(description: string | null | undefined, needles: string[], max = 2): Moment[] {
  if (!description) return []
  const ns = needles.map(matchable).filter((n) => n.length >= 2)
  const out: Moment[] = []
  for (const raw of description.split(/\r?\n/)) {
    const m = /^\s*\(?(\d{1,3}(?::\d{2}){1,2})\)?\s*[-–—:]?\s*(\S.*)$/.exec(raw)
    if (!m) continue
    const ms = parseTs(m[1])
    if (ms == null || !ns.some((n) => matchable(m[2]).includes(n))) continue
    out.push({ ms, label: fmtTs(ms), text: oneLine(m[2]).slice(0, 120) })
    if (out.length >= max) break
  }
  return out
}

/** Light cleanup of model output (we render plain text). */
export function plainText(s: string): string {
  return s
    .replace(/\r/g, '')
    .replace(/^```[a-z]*\n?|```$/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------------------------------------------------------------- keywords (site-wide ask, no LLM)

const STOP = new Set(
  (
    // en
    'a an the and or but if of to in on at by for with from into about over under than then this that these those it its ' +
    'is are was were be been being am do does did done have has had having can could should would will shall may might must ' +
    'i me my we our you your he him his she her they them their what which who whom whose when where why how whats ' +
    'there here any some all most more much many very just also only not no yes so such as like please tell show give ' +
    'explain describe know want need find get make looking see watch talk talks talking say said says ' +
    'video videos clip clips channel channels youtube dharmatube something anything thing things one ones ' +
    'best good great recommend recommendations recommended difference between vs versus teach teaches teaching begin start beginner mean means ' +
    // fr
    'le la les un une des du de et ou est sont que qui quoi quel quelle quels quelles comment pourquoi pour dans sur avec ' +
    'ce cet cette ces au aux en par pas plus ne se sa son ses leur leurs est-ce qu vidéo vidéos ' +
    // es
    'el los las del y o es son que qué quien quién como cómo cual cuál cuales por para con sin una uno unos unas al lo ' +
    'dónde donde cuándo debe debo empezar significa enseñan vídeo vídeos ' +
    // vi
    'là gì của và có không cho với trong một những các này đó như thế nào tôi bạn ở đâu nên bắt đầu ý nghĩa dạy về ' +
    // de
    'der die das den dem des und oder ist sind wie was wer warum ein eine einen einem einer von mit für im in zu zum zur auf'
  ).split(/\s+/),
)

const ZH_STOP = [
  '为什么', '怎么样', '是什么', '有哪些', '有什么', '介绍一下', '什么', '怎么', '怎样', '如何', '哪些', '哪个', '哪里', '可以', '一下',
  '介绍', '关于', '视频', '影片', '一些', '这个', '那个', '这些', '那些', '还有', '以及', '没有', '知道', '告诉', '推荐', '区别',
  '應該', '应该', '什麼', '怎麼', '為什麼', '關於', '這個', '哪裡', '开始', '開始', '新手', '入门', '入門', '意思', '不同', '传承', '傳承',
  '的', '了', '吗', '呢', '吧', '啊', '呀', '是', '在', '和', '与', '及', '或', '我', '你', '他', '她', '它', '们', '想', '要', '能',
  '很', '讲', '请', '谁', '哪', '这', '那', '就', '都', '也', '还', '被', '把', '给',
]
const ZH_SPLIT = new RegExp(ZH_STOP.sort((a, b) => b.length - a.length).join('|'), 'g')
const KO_PARTICLE = /(에서|에게|으로|이란|에대해|대해서|대해|은|는|이|가|을|를|의|에|로|와|과|도|만|란)$/
const KO_STOP = new Set(['무엇', '뭐', '어떻게', '왜', '알려줘', '알려주세요', '설명', '영상', '관련', '추천', '어디서', '시작해야', '무슨', '뜻인가요'])
const SPACELESS = /[\u0e00-\u0e7f\u0e80-\u0eff\u1000-\u109f\u1780-\u17ff]/
const TH_STOP = new Set(['คือ', 'อะไร', 'อย่างไร', 'ยังไง', 'ไหม', 'ที่ไหน', 'ควร', 'เริ่ม', 'จาก', 'และ', 'ของ', 'ใน', 'ที่', 'ว่า', 'มี', 'ได้', 'ให้', 'แต่ละ', 'สอน', 'หมายความ', 'ความหมาย', 'มือใหม่', 'ต้น', 'เรื่อง', 'คลิป', 'วิดีโอ'])

const HAN_KANA = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const HANGUL = /[\uac00-\ud7af]/

/**
 * 2–4 search keywords from a question, by heuristics only: drop stopwords (en/fr/es/vi/de), split Chinese runs on function
 * words and Japanese runs on hiragana, strip Korean particles, segment Thai and Burmese, then prefer longer / capitalized /
 * numeric terms (names, sutta numbers). Order of appearance kept.
 */
export function extractKeywords(question: string, max = 4): string[] {
  const src = question.normalize('NFKC').slice(0, 500)
  const cands: { k: string; score: number; pos: number }[] = []
  const add = (k: string, score: number, pos: number) => {
    if (!cands.some((c) => c.k === k)) cands.push({ k, score, pos })
  }
  // \p{M} too: Thai, Burmese and Tibetan words are full of combining marks, and ปัญญา must not fall apart at them
  for (const m of src.matchAll(/[\p{L}\p{N}\p{M}]+(?:[-&][\p{L}\p{N}\p{M}]+)*/gu)) {
    const tok = m[0]
    const pos = m.index ?? 0
    if (SPACELESS.test(tok) && typeof Intl.Segmenter === 'function') {
      // no spaces between words in Thai or Burmese: let the dictionary find them
      for (const seg of new Intl.Segmenter(/[\u1000-\u109f]/.test(tok) ? 'my' : 'th', { granularity: 'word' }).segment(tok)) {
        if (seg.isWordLike && seg.segment.length >= 2 && !TH_STOP.has(seg.segment)) add(seg.segment, 4 + Math.min(seg.segment.length, 6), pos + seg.index)
      }
      continue
    }
    if (HAN_KANA.test(tok)) {
      // Latin inside a CJK run ("Nagarjuna的空性") is split off by the char classes below
      for (const lat of tok.matchAll(/[A-Za-z0-9][A-Za-z0-9-]*/g)) {
        const w = lat[0].toLowerCase()
        if (w.length >= 2 && !STOP.has(w)) add(w, Math.min(w.length, 10) + (/[A-Z]/.test(lat[0]) ? 3 : 0) + (/\d/.test(w) ? 2 : 0), pos + (lat.index ?? 0))
      }
      const han = tok.replace(/[A-Za-z0-9-]+/g, ' ')
      for (const run of han.split(/[\u3040-\u309f\s]+/)) {
        for (const seg of run.split(ZH_SPLIT)) if (seg.length >= 2) add(seg, 4 + Math.min(seg.length, 6), pos + src.slice(pos).indexOf(seg))
      }
      continue
    }
    if (HANGUL.test(tok)) {
      let w = tok
      const stripped = w.replace(KO_PARTICLE, '')
      if (stripped.length >= 2) w = stripped
      if (w.length >= 2 && !KO_STOP.has(w)) add(w, 4 + Math.min(w.length, 6), pos)
      continue
    }
    for (const part of tok.split(/['’]/)) {
      const w = part.toLowerCase()
      if (w.length < 2 && !/\d/.test(w)) continue
      if (STOP.has(w)) continue
      add(w, Math.min(w.length, 10) + (/^[A-Z]/.test(part) ? 3 : 0) + (/\d/.test(w) ? 2 : 0), pos)
    }
  }
  return cands
    .sort((a, b) => b.score - a.score || a.pos - b.pos)
    .slice(0, max)
    .sort((a, b) => a.pos - b.pos)
    .map((c) => c.k)
}
