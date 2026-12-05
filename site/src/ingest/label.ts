// Labels for new uploads, with the pipeline's v2 batch prompt and its validation, ported line by line:
//   pipeline/label_videos.py   build_slots (the inputs of one video), clean_description, declared_hint, fmt_duration,
//                              validate_label (summaries=False, as label_batch.py stores v2), _clean_list, norm_orig_lang
//   pipeline/label_batch.py    build_request (channel lines, shared description lines, glossary lines, one JSON line
//                              per video), parse_reply, expand (short keys -> v1 field names), store_reply's checks
// The prompt text itself is generated from pipeline/prompts/label_v2.md (rules-data.ts). A video the Worker labels has
// no transcript (subtitles are not fetched here), as most videos had none when the library was labelled.
// Pure module: node's test runner loads it directly.
import { casefold, cpLen, cpSlice, isDigits, pyJson, rstrip, squash, strip, WS } from './py'
import { glossHints, glossResolve, R, scriptOverrides, type Hint } from './rules'

export const PROMPT_VERSION = 'v2'
export const PER_REQUEST = 10 // label_batch.PER_REQUEST
export const MAX_OUT_PER_VIDEO = 400 // label_batch.MAX_OUT_PER_VIDEO: a reply cut short only loses its last videos
const GLOSSARY_MAX = 40
const DESC_CHARS = 1500
const GLOSSARY_HINT_CHARS = 800
const GLOSSARY_HINTS = 12
const MAX_LIST = 10
const TITLE_MAX_CHARS = 200
const SCORE_FIELDS = ['dharma_relevance', 'evergreen', 'quality', 'essence', 'level'] as const
export const LIST_FIELDS = ['teachers', 'texts', 'topics', 'practices'] as const
const LABEL_KEYS = ['content_type', 'is_commercial', ...SCORE_FIELDS, 'restricted', 'orig_lang', 'title_zh', 'title_en', 'summary_en', 'summary_zh', ...LIST_FIELDS]
const SHORT: Record<string, string> = { ct: 'content_type', dr: 'dharma_relevance', ev: 'evergreen', q: 'quality', es: 'essence', lv: 'level', ol: 'orig_lang',
  tz: 'title_zh', te: 'title_en', tc: 'teachers', tx: 'texts', tp: 'topics', pr: 'practices', sr: 'series', sp: 'series_part', cm: 'is_commercial', rs: 'restricted' }

// ---------------------------------------------------------------- inputs (label_videos.build_slots)

/** One video and its channel, as D1 and videos.list give them. */
export type LabelInput = {
  video_id: string
  channel_id: string
  title: string | null
  description: string | null
  published_at: string | null
  duration_sec: number | null
  default_language: string | null
  default_audio_language: string | null
  channel: { name: string | null; school: string | null; content: string | null; tradition: string | null; category: string | null; band: string | null; region: string | null; language: string | null }
}

const URL_RE = new RegExp(`https?://(?:www\\.)?([^/${WS}?#]+)[^${WS}]*`, 'g')
const BLANKS_RE = new RegExp(`\\n[${WS}]*\\n[${WS}]*\\n+`, 'g')
/** label_videos.clean_description: URLs -> [domain], spaces squashed, blank runs -> one blank line, 1500 chars. */
export function cleanDescription(d: string | null): string {
  let s = (d ?? '').replace(URL_RE, (_, dom: string) => `[${dom}]`)
  s = s.replace(/[ \t]+/g, ' ')
  s = strip(s.replace(BLANKS_RE, '\n\n'))
  if (cpLen(s) > DESC_CHARS) s = rstrip(cpSlice(s, DESC_CHARS)) + ' …'
  return s || '(none)'
}

/** label_videos.fmt_duration */
export function fmtDuration(sec: number | null | undefined): string {
  if (!sec) return '?'
  const s0 = Math.trunc(sec)
  const h = Math.floor(s0 / 3600)
  const m = Math.floor((s0 % 3600) / 60)
  const s = s0 % 60
  const p2 = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${p2(m)}:${p2(s)}` : `${m}:${p2(s)}`
}

/** label_videos.declared_hint: the declared language, unless the title's script contradicts a Latin one. */
export function declaredHint(defaultAudio: string | null, defaultLang: string | null, title: string | null, desc: string | null): [string | null, string | null] {
  const declared = defaultAudio || defaultLang
  const over = scriptOverrides(declared, title, desc)
  return over ? [null, over] : [declared, null]
}

export type Slots = { vid: string; channel_id: string; slots: Record<string, string>; hints: Hint[]; meta: Record<string, unknown> }

/** label_videos.build_slots for a video without a transcript. */
export function buildSlots(v: LabelInput): Slots {
  const r = R()
  const ch = v.channel
  const [declared, over] = declaredHint(v.default_audio_language, v.default_language, v.title, v.description)
  const desc = cleanDescription(v.description)
  const band = ch.band || '?'
  const hints = glossHints(`${v.title ?? ''} ${cpSlice(desc, GLOSSARY_HINT_CHARS)}`, GLOSSARY_HINTS)
  const school = ch.school && Object.hasOwn(r.school_names, ch.school) ? r.school_names[ch.school] : 'general (no single school)'
  const contentKey = ch.content || 'teaching'
  const meta: Record<string, unknown> = { orig_lang: null, transcript_lang: null, desc_chars: cpLen(desc) }
  if (over) meta.declared_lang_dropped = v.default_audio_language || v.default_language
  return {
    vid: v.video_id,
    channel_id: v.channel_id,
    hints,
    meta,
    slots: {
      channel_name: ch.name || '?',
      school_name: school,
      content_name: Object.hasOwn(r.content_names, contentKey) ? r.content_names[contentKey] : contentKey,
      tradition: ch.tradition || '?',
      category: ch.category || '?',
      band: Object.hasOwn(r.band_en, band) ? `${band}/${r.band_en[band]}` : band,
      region: ch.region || '?',
      language: ch.language || '?',
      published: (v.published_at || '?').slice(0, 10),
      duration: fmtDuration(v.duration_sec),
      declared_lang: declared || 'not set',
      title: strip(squash(v.title ?? '')) || '(untitled)',
      description: desc,
    },
  }
}

// ---------------------------------------------------------------- requests (label_batch.build_request)

/** label_batch.shared_desc_lines: description lines every video of a channel in this request has (written once). */
function sharedDescLines(parts: Slots[]): Map<string, string[]> {
  const by = new Map<string, string[][]>()
  for (const s of parts) {
    const d = s.slots.description
    const key = s.channel_id || s.slots.channel_name
    const lines = d !== '(none)' ? d.split('\n').map(strip).filter((x) => cpLen(x) >= 4) : []
    by.set(key, [...(by.get(key) ?? []), lines])
  }
  const out = new Map<string, string[]>()
  for (const [key, descs] of by) {
    if (descs.length < 2) continue
    const rest = descs.slice(1).map((d) => new Set(d))
    const common = new Set(descs[0].filter((x) => rest.every((r) => r.has(x))))
    out.set(key, [...new Set(descs[0])].filter((x) => common.has(x)))
  }
  return out
}

const glossaryLine = (h: Hint) => `${h.kind} ${h.slug} = ${h.zh || '?'} / ${h.en || '?'}`
const render = (tpl: string, slots: Record<string, string | number>) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(slots[k]))

export type LabelRequest = { system: string; user: string; max_tokens: number; video_ids: string[]; est_in: number }

/** One request for up to PER_REQUEST videos, as label_batch.build_request writes it. */
export function buildRequest(parts: Slots[], maxOut = MAX_OUT_PER_VIDEO): LabelRequest {
  const r = R()
  const chans = new Map<string, number>()
  const chanLines: string[] = []
  const gl = new Map<string, Hint>()
  const vlines: string[] = []
  const shared = sharedDescLines(parts)
  parts.forEach((s, idx) => {
    const sl = s.slots
    const key = s.channel_id || sl.channel_name
    if (!chans.has(key)) {
      chans.set(key, chans.size + 1)
      chanLines.push(`c${chans.get(key)}: ${sl.channel_name} | tradition ${sl.tradition} | school ${sl.school_name} (${sl.category}) | channel type ${sl.content_name} | band ${sl.band} | region ${sl.region} | lang ${sl.language}`)
      if (shared.get(key)?.length) chanLines.push('  in every description below: ' + shared.get(key)!.join(' / '))
    }
    for (const h of s.hints) if (!gl.has(`${h.kind}\0${h.slug}`)) gl.set(`${h.kind}\0${h.slug}`, h)
    const o: Record<string, unknown> = { n: idx + 1, c: chans.get(key), pub: sl.published, dur: sl.duration }
    if (sl.declared_lang !== 'not set') o.al = sl.declared_lang
    o.title = sl.title
    let desc = sl.description !== '(none)' ? sl.description : ''
    if (shared.get(key)?.length) {
      const drop = new Set(shared.get(key))
      desc = strip(desc.split('\n').filter((x) => !drop.has(strip(x))).join('\n').replace(/\n{3,}/g, '\n\n'))
    }
    if (desc) o.desc = desc
    vlines.push(JSON.stringify(o))
  })
  const glossary = [...gl.values()].slice(0, GLOSSARY_MAX).map(glossaryLine).join('\n') || '(none)'
  const user = render(r.prompt_user, { channels: chanLines.join('\n'), glossary, count: parts.length, videos: vlines.join('\n') })
  return { system: r.prompt_system, user, max_tokens: parts.length * maxOut, video_ids: parts.map((s) => s.vid), est_in: estTokensScript(r.prompt_system + user) }
}

const CJK_RE = /[぀-ヿ㐀-鿿가-힯豈-﫿]/u
const cjkCount = (s: string) => Array.from(s).filter((ch) => CJK_RE.test(ch)).length
/** label_videos.est_tokens_script: CJK ~1 token a character, other non-Latin ~0.5, the rest characters / 4. */
export function estTokensScript(s: string): number {
  const a = Array.from(s)
  const cjk = a.filter((ch) => CJK_RE.test(ch)).length
  const other = a.filter((ch) => ch.codePointAt(0)! > 0x24f).length - cjk
  return Math.ceil((a.length - cjk - other) / 4 + cjk + other * 0.5)
}

// ---------------------------------------------------------------- replies (label_batch.parse_reply)

/** The end (exclusive) of the JSON value that starts at `j` with { or [, or -1 when it never closes. */
function jsonEnd(t: string, j: number): number {
  let depth = 0
  let inStr = false
  for (let i = j; i < t.length; i++) {
    const c = t[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

const replyNum = (v: unknown): number | null => {
  if (typeof v === 'boolean') return null
  if (typeof v === 'number') return Number.isInteger(v) ? v : null
  return typeof v === 'string' && isDigits(strip(v)) ? Number(strip(v)) : null
}

/** Every complete JSON object with an "n" in the reply, wherever it sits (array, lines, code fence, pretty printed, cut
 *  off by the output limit). Returns objects by n and the unparseable fragments by n (null = no n found). */
export function parseReply(text: string): { got: Map<number, Record<string, unknown>>; bad: Map<number | null, string[]> } {
  const got = new Map<number, Record<string, unknown>>()
  const bad = new Map<number | null, string[]>()
  const take = (o: unknown) => {
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      const n = replyNum((o as Record<string, unknown>).n)
      if (n !== null) {
        if (!got.has(n)) got.set(n, o as Record<string, unknown>)
      } else for (const v of Object.values(o)) take(v)
    } else if (Array.isArray(o)) for (const x of o) take(x)
  }
  const t = text || ''
  let i = 0
  for (;;) {
    const j = t.indexOf('{', i)
    if (j < 0) break
    const end = jsonEnd(t, j)
    let o: unknown
    let ok = false
    if (end > 0) {
      try {
        o = JSON.parse(t.slice(j, end))
        ok = true
      } catch {
        ok = false
      }
    }
    if (!ok) {
      const k = t.indexOf('{', j + 1)
      let frag = strip(t.slice(j, k >= 0 ? k : t.length))
      frag = frag.replace(/[,[\]` \n]+$/, '')
      const m = /"n"\s*:\s*"?(\d+)/.exec(frag)
      const key = m ? Number(m[1]) : null
      bad.set(key, [...(bad.get(key) ?? []), cpSlice(frag, 2000)])
      if (k < 0) break
      i = k
      continue
    }
    take(o)
    i = end
  }
  return { got, bad }
}

const flag = (v: unknown): unknown => {
  if (v === null || v === undefined || v === 0 || v === false || v === '' || v === '0' || v === 'false') return false
  if (v === 1 || v === true || v === '1' || v === 'true') return true
  return v // anything else: validateLabel reports it
}
const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)

/** label_batch.expand: short keys -> v1 field names, defaults for left-out keys. [full, errors, copied titles] */
export function expand(obj: Record<string, unknown>, title: string): [Record<string, unknown>, string[], string[]] {
  const full: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (Object.hasOwn(SHORT, k) && !isEmpty(v)) full[SHORT[k]] = v
  full.is_commercial = flag(obj.cm)
  full.restricted = flag(obj.rs)
  for (const k of LIST_FIELDS) if (!(k in full)) full[k] = []
  if (!('series' in full)) full.series = null
  if (!('series_part' in full)) full.series_part = null
  const errs: string[] = []
  const copied: string[] = []
  const t = strip(squash(title || ''))
  const letters = Array.from(t).filter((ch) => /^\p{L}$/u.test(ch))
  if (!('title_zh' in full)) {
    if (/[぀-ヿ가-힯]/.test(t)) errs.push('tz left out but the title is Japanese or Korean')
    full.title_zh = t
    copied.push('title_zh')
  }
  if (!('title_en' in full)) {
    if (letters.length && letters.filter((ch) => ch.codePointAt(0)! > 0x24f).length > 0.3 * letters.length) errs.push('te left out but the title is not English')
    full.title_en = t
    copied.push('title_en')
  }
  return [full, errs, copied]
}

// ---------------------------------------------------------------- validation (label_videos.validate_label, summaries=False)

const LANG_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/
/** label_videos.norm_orig_lang */
export function normOrigLang(v: unknown): string | null {
  if (typeof v !== 'string' || !LANG_RE.test(strip(v))) return null
  return strip(v).toLowerCase().split(/[-_]/, 1)[0]
}
const pyRepr = (v: unknown) => (typeof v === 'string' ? `'${v}'` : v === null || v === undefined ? 'None' : v === true ? 'True' : v === false ? 'False' : JSON.stringify(v))

/** label_videos._clean_list */
function cleanList(val: unknown[], fn?: (x: string) => string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const x0 of val) {
    if (typeof x0 !== 'string') continue
    let x = strip(squash(x0))
    x = x.replace(/^[.,;]+/, '').replace(/[.,;]+$/, '')
    if (!x) continue
    if (fn) x = fn(x)
    const k = casefold(x)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(x)
    }
  }
  return out.slice(0, MAX_LIST)
}

export type Label = Record<string, unknown>

/** label_videos.validate_label with summaries=False: [label or null, errors, notes {unknown_entities?}]. */
export function validateLabel(obj: unknown): [Label | null, string[], Record<string, unknown>] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [null, ['reply is not a JSON object'], {}]
  const o = obj as Record<string, unknown>
  const r = R()
  const errs: string[] = []
  const notes: Record<string, unknown> = {}
  const missing = LABEL_KEYS.filter((k) => !(k in o) && !k.startsWith('summary_'))
  if (missing.length) errs.push('missing keys: ' + missing.join(', '))
  const bad = (k: string, msg: string) => {
    if (k in o) errs.push(msg)
  }
  const asBool = (k: string) => {
    let v = o[k]
    if (typeof v === 'string' && ['true', 'false'].includes(strip(v).toLowerCase())) v = strip(v).toLowerCase() === 'true'
    if (typeof v !== 'boolean') bad(k, `${k} must be true or false, got ${pyRepr(o[k])}`)
    return v
  }
  const out: Label = {}
  let ct = o.content_type
  if (typeof ct === 'string') {
    ct = strip(ct).toLowerCase().replace(new RegExp(`[${WS}_]+`, 'g'), '-')
    ct = Object.hasOwn(r.content_type_aliases, ct as string) ? r.content_type_aliases[ct as string] : ct
  }
  if (!r.content_types.includes(ct as string)) bad('content_type', `content_type must be one of ${r.content_types.join('|')}, got ${pyRepr(o.content_type)}`)
  out.content_type = ct ?? null
  out.is_commercial = asBool('is_commercial') ?? null
  for (const k of SCORE_FIELDS) {
    let v = o[k]
    if (typeof v === 'string' && /^\d+$/.test(strip(v))) v = Number(strip(v))
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 3) bad(k, `${k} must be an integer 0-3, got ${pyRepr(o[k])}`)
    out[k] = v ?? null
  }
  out.restricted = asBool('restricted') ?? null
  const ol = normOrigLang(o.orig_lang)
  if (ol === null) bad('orig_lang', `orig_lang must be an ISO language code, got ${pyRepr(o.orig_lang)}`)
  out.orig_lang = ol
  for (const k of ['title_zh', 'title_en']) {
    let v = o[k]
    if (typeof v === 'string') v = strip(squash(v))
    if (typeof v !== 'string' || !v) bad(k, `${k} must be a non-empty string`)
    else if (cpLen(v) > TITLE_MAX_CHARS) errs.push(`${k} has ${cpLen(v)} characters, max ${TITLE_MAX_CHARS}`)
    out[k] = v ?? null
  }
  if (typeof out.title_zh === 'string' && out.title_zh && cjkCount(out.title_zh) === 0) errs.push('title_zh must be written in Simplified Chinese')
  out.summary_en = null
  out.summary_zh = null
  const unknown: Record<string, string[]> = {}
  for (const k of LIST_FIELDS) {
    let v = o[k]
    if (v === null || v === undefined) v = []
    if (!Array.isArray(v)) {
      errs.push(`${k} must be a JSON array of strings`)
      v = []
    }
    const unk: string[] = []
    const list = cleanList(v as unknown[], (x) => {
      const slug = glossResolve(k, x)
      if (slug) return slug
      unk.push(x)
      return x
    })
    out[k] = list
    const miss = [...new Set(unk)].filter((u) => list.includes(u))
    if (miss.length) unknown[k] = miss
  }
  if (Object.keys(unknown).length) notes.unknown_entities = unknown
  let series = o.series
  if (typeof series === 'string') series = strip(squash(series))
  if (series === '' || series === null || series === undefined) series = null
  else if (typeof series !== 'string') errs.push(`series must be a string or null, got ${pyRepr(series)}`)
  else if (cpLen(series) > TITLE_MAX_CHARS) errs.push(`series has ${cpLen(series)} characters, max ${TITLE_MAX_CHARS}`)
  out.series = series
  let part = o.series_part
  if (typeof part === 'string' && /^\d+$/.test(strip(part))) part = Number(strip(part))
  if (part === '' || part === null || part === undefined || part === 0 || typeof part === 'boolean') part = null
  else if (typeof part !== 'number' || !Number.isInteger(part) || part < 0) errs.push(`series_part must be a positive integer or null, got ${pyRepr(part)}`)
  out.series_part = series ? part : null
  return [errs.length ? null : out, errs, notes]
}

/** One video of a reply: [label or null, error, input_meta extras]. label_batch.store_reply's per-video checks. */
export function checkReplyObject(obj: Record<string, unknown> | undefined, title: string, frags: string[] | undefined, finish: string): { label: Label | null; error: string | null; raw: string; notes: Record<string, unknown>; copied: string[] } {
  if (!obj) {
    return frags?.length
      ? { label: null, error: `reply object is not valid JSON (stop=${finish || 'None'})`, raw: frags.join(' | '), notes: {}, copied: [] }
      : { label: null, error: `missing in reply (stop=${finish || 'None'})`, raw: '', notes: {}, copied: [] }
  }
  const [full, errs, copied] = expand(obj, title)
  const [label, verrs, notes] = validateLabel(full)
  const all = [...errs, ...verrs]
  return { label: all.length ? null : label, error: all.length ? all.join('; ') : null, raw: JSON.stringify(obj), notes, copied }
}

/** json.dumps(label, ensure_ascii=False): the labels.json text the pipeline stores. */
export const labelJson = (label: Label) => pyJson(label)
