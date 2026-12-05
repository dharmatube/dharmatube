// What a video "means" for vector search: the text we embed and the metadata we filter on.
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

/** English names of the schools and content types (pipeline/taxonomy.py is the source; kept here so this file has no imports). */
export const SCHOOL_NAMES: Record<string, string> = {
  'thai-forest': 'Thai Forest',
  'thai-lao': 'Thailand & Laos',
  myanmar: 'Myanmar: Insight & Abhidhamma',
  'sri-lanka': 'Sri Lanka',
  cambodia: 'Cambodia',
  'south-asia': 'Bangladesh & India',
  'theravada-global': 'Theravada worldwide',
  insight: 'Western Insight',
  chan: 'Chinese Chan',
  'pure-land': 'Chinese Pure Land',
  'chinese-doctrinal': 'Tiantai, Huayan, Yogācāra & Vinaya',
  humanistic: 'Humanistic Buddhism',
  'japanese-zen': 'Japanese Zen',
  'japanese-pure-land': 'Jōdo & Shin',
  'shingon-tendai': 'Shingon, Tendai & Nara schools',
  nichiren: 'Nichiren',
  korean: 'Korean Buddhism',
  won: 'Won Buddhism',
  'plum-village': 'Plum Village',
  vietnamese: 'Vietnamese Buddhism',
  nyingma: 'Nyingma',
  kagyu: 'Kagyu',
  sakya: 'Sakya',
  gelug: 'Gelug',
  'jonang-rime': 'Jonang & Rimé',
  bon: 'Bön',
  himalaya: 'Nepal & Himalaya',
  navayana: 'Navayana',
  'new-regions': 'Emerging regions',
  secular: 'Secular Dharma',
  cross: 'Across traditions',
}
export const CONTENT_NAMES: Record<string, string> = {
  teaching: 'Teachings',
  meditation: 'Guided meditation',
  canon: 'Texts & translation',
  academic: 'Scholarship',
  science: 'Mind science',
  media: 'Media',
  talk: 'Films, interviews & podcasts',
  chant: 'Chanting',
  art: 'Art & pilgrimage',
  beginner: 'Beginners & children',
  care: 'End-of-life care & chaplaincy',
}

export const DESC_CHARS = 300
export const MAX_EMBED_CHARS = 2000

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Drops unpaired UTF-16 surrogates. slice() counts code units, so a cut through an emoji leaves half of it, and the
 * embedding model answers "3043: Internal server error" for a text that contains one, failing its whole batch
 * (FashionTube 11-13: one such description failed its batch of 32 on every run and held up the queue).
 */
export const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')

/**
 * Description boilerplate out, meaning in: URLs, e-mails, @handles and timestamp tables go; "#vipassana"
 * becomes "vipassana"; lines that are only calls to action / social links / credits-with-links are dropped.
 * Then the first `max` characters, cut at a word boundary when one is near.
 */
export function cleanDescription(desc: string | null | undefined, max = DESC_CHARS): string {
  if (!desc) return ''
  const lines = desc
    .normalize('NFKC')
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
        .replace(/\S+@\S+\.\w+/g, ' ')
        .replace(/(^|\s)@[\w.-]+/g, ' ')
        .replace(/#(\p{L}[\p{L}\p{N}_]*)/gu, '$1')
        .replace(/^\s*\(?\d{1,2}:\d{2}(?::\d{2})?\)?\s*[-–—:]?\s*/, ''),
    )
    .map(squash)
    .filter((l) => l.length > 1)
    // calls to action and link labels left over once the links are gone ("Follow us on Instagram:", "Shop now")
    .filter((l) => !/^(subscribe|follow|like|share|shop|buy|donate|download|listen|watch more|stream|instagram|facebook|tiktok|twitter|x|threads|pinterest|website|site|newsletter|credits?|music|订阅|訂閱|关注|購買|购买)\b.{0,50}$/iu.test(l))
    .filter((l) => !(l.length < 40 && /[:：]$/.test(l)))
  let out = squash(lines.join(' '))
  if (out.length > max) {
    const cut = wellFormed(out.slice(0, max))
    const sp = cut.lastIndexOf(' ')
    out = sp > max * 0.7 ? cut.slice(0, sp) : cut
  }
  return out
}

export type EmbedSource = {
  title: string | null
  title_zh?: string | null
  title_en?: string | null
  /** translated titles from video_i18n */
  translations?: string[]
  channel_name: string | null
  school: string | null
  content?: string | null
  tradition?: string | null
  teachers?: string[]
  texts?: string[]
  topics?: string[]
  practices?: string[]
  summary_en?: string | null
  summary_zh?: string | null
  description?: string | null
}

const names = (label: string, list: string[] | undefined) => {
  const clean = [...new Set((list ?? []).map(squash).filter(Boolean))]
  return clean.length ? `${label}: ${clean.join(', ')}` : ''
}

/**
 * One text per line: title and its translations, teachers, texts, topics, practices, channel, school, content type, tradition, summary, then the
 * first 300 chars of the description. The names come first because they carry the meaning across languages: a query in Thai
 * can land on a Burmese talk because the English and Chinese names sit in the same vector.
 */
export function buildEmbedText(v: EmbedSource): string {
  const parts: string[] = []
  const title = squash(v.title ?? '')
  if (title) parts.push(title)
  const others = [v.title_en, v.title_zh, ...(v.translations ?? [])].map((t) => squash(t ?? '')).filter((t) => t && t !== title)
  if (others.length) parts.push([...new Set(others)].join(' | '))
  for (const line of [names('Teachers', v.teachers), names('Texts', v.texts), names('Topics', v.topics), names('Practices', v.practices)]) if (line) parts.push(line)
  const ch = squash(v.channel_name ?? '')
  if (ch) parts.push(`Channel: ${ch}`)
  if (v.school && SCHOOL_NAMES[v.school]) parts.push(`School: ${SCHOOL_NAMES[v.school]}`)
  if (v.content && v.content !== 'teaching' && CONTENT_NAMES[v.content]) parts.push(`Type: ${CONTENT_NAMES[v.content]}`)
  if (v.tradition) parts.push(`Tradition: ${v.tradition}`)
  const summary = squash(v.summary_en || v.summary_zh || '')
  if (summary) parts.push(summary)
  const zh = squash(v.summary_en && v.summary_zh ? v.summary_zh : '')
  if (zh) parts.push(zh)
  const desc = cleanDescription(v.description)
  if (desc && !title.includes(desc)) parts.push(desc)
  return wellFormed(parts.join('\n').slice(0, MAX_EMBED_CHARS))
}

/** ISO date -> sortable number YYYYMMDD (what Vectorize metadata stores as published_at); 0 if unknown. */
export function pubNum(iso: string | null | undefined): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? Number(m[1] + m[2] + m[3]) : 0
}

/** YYYYMMDD -> "YYYY-MM-DD" (for SQL comparisons on the ISO column). */
export const numToIso = (n: number) => {
  const s = String(n).padStart(8, '0')
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
}

/**
 * The agent's "since": "2026-10-27", "7d", "2w", "3m", "1y", "week", "month", "year" (and 本周/本月/今年).
 * Returns YYYYMMDD or null when it cannot be read. `now` in ms (tests pass a fixed clock).
 */
export function sinceNum(since: unknown, now = Date.now()): number | null {
  if (typeof since !== 'string' && typeof since !== 'number') return null
  const s = String(since).trim().toLowerCase()
  if (!s) return null
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (iso) return Number(iso[1] + iso[2].padStart(2, '0') + iso[3].padStart(2, '0'))
  if (/^\d{4}$/.test(s)) return Number(s + '0101')
  const DAY = 86_400_000
  const words: Record<string, number> = { week: 7, 'this week': 7, 本周: 7, 这周: 7, month: 30, 'this month': 30, 本月: 30, 这个月: 30, year: 365, 'this year': 365, 今年: 365, today: 1, 今天: 1 }
  let days = words[s] ?? null
  const rel = /^(\d{1,4})\s*(d|day|days|w|wk|week|weeks|m|mo|month|months|y|yr|year|years|天|周|个月|月|年)$/.exec(s)
  if (rel) {
    const n = Number(rel[1])
    const u = rel[2]
    days = /^(d|day|days|天)$/.test(u) ? n : /^(w|wk|week|weeks|周)$/.test(u) ? n * 7 : /^(m|mo|month|months|个月|月)$/.test(u) ? n * 30 : n * 365
  }
  if (days == null || days <= 0) return null
  const d = new Date(now - days * DAY)
  return Number(d.toISOString().slice(0, 10).replace(/-/g, ''))
}

const metaLang = (v: string | null | undefined) => {
  const raw = String(v ?? '').trim()
  // the channel's language keeps zh and zh-Hant apart (same rule as text.ts canonLang, which this file cannot import)
  if (/^zh[-_](?:.*[-_])?(?:hant|tw|hk|mo)\b/i.test(raw)) return 'zh-Hant'
  const base = raw.toLowerCase().replace(/[-_].*$/, '')
  return /^[a-z]{2,3}$/.test(base) ? base : base === 'multi' ? 'multi' : 'und'
}

/** Vectorize metadata for a video. Indexed properties (scripts/provision.sh): channel_id, school, content, published_at, lang, tradition, orig_lang. */
export function embedMeta(v: { channel_id: string; school: string | null; content?: string | null; published_at: string | null; channel_language?: string | null; tradition?: string | null; orig_lang?: string | null }) {
  return {
    channel_id: v.channel_id,
    school: v.school ?? '',
    content: v.content ?? '',
    published_at: pubNum(v.published_at),
    lang: metaLang(v.channel_language),
    tradition: v.tradition ?? '',
    orig_lang: v.orig_lang ?? '',
  }
}
