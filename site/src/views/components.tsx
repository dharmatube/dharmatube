import type { Child } from 'hono/jsx'
import type { Lang, T } from '../i18n'
import { type Channel, type Entity, localized, sameTitle, type Series, type TaxStats, TRADITIONS, type VideoCard, type VideoI18n } from '../lib/db'
import { typeFromContent, VIDEO_TYPES, withParam } from '../lib/ctype'
import { avatarSrc, compact, duration, MAX_PAGE, relTime, schoolsOf, spokenName, thumbHi, thumbSet, THUMB_SIZES, type ThumbSizes } from '../lib/format'
import { coverFor, type NameCard } from '../lib/home-names'

/** i18n: stored title and summary translations for the cards on this page, by video id (absent for zh and en). */
export type V = { lang: Lang; t: T; i18n?: Map<string, VideoI18n> }

// a channel's and an entity's address (lib/paths.ts: the sitemap builds them too)
import { channelHref, entityHref } from '../lib/paths'
export { channelHref, entityHref }

/** Traditions as navigation, in display order; `pan` (across traditions) has a page but no nav item of its own. */
export const NAV_TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular'] as const

// ------------------------------------------------------------------ icons (24 grid, 1.8 stroke, SF-like)

const Svg = ({ children, size = 24, cls = '' }: { children: Child; size?: number; cls?: string }) => (
  <svg class={`icon ${cls}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    {children}
  </svg>
)
export const Icon = {
  menu: () => <Svg><path d="M4 7h16M4 12h16M4 17h16" /></Svg>,
  home: () => <Svg><path d="M4 10.6 12 4l8 6.6V19a1.5 1.5 0 0 1-1.5 1.5H15v-5.5H9v5.5H5.5A1.5 1.5 0 0 1 4 19Z" /></Svg>,
  /** an open book */
  book: () => (
    <Svg>
      <path d="M12 6.6C10.2 5 7.6 4.5 4 4.8a.8.8 0 0 0-.75.8v12.2c0 .5.4.85.9.8 3.4-.25 5.9.25 7.85 1.9 1.95-1.65 4.45-2.15 7.85-1.9.5.05.9-.3.9-.8V5.6a.8.8 0 0 0-.75-.8c-3.6-.3-6.2.2-8 1.8Z" />
      <path d="M12 6.6v13.9" />
    </Svg>
  ),
  /** a person */
  teacher: () => (
    <Svg>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M4.8 20c.5-3.9 3.5-6 7.2-6s6.7 2.1 7.2 6" />
    </Svg>
  ),
  /** a speech balloon: subjects people talk about */
  topic: () => (
    <Svg>
      <path d="M5.5 4.5h13A2 2 0 0 1 20.5 6.5v8.2a2 2 0 0 1-2 2h-7.3L7 20v-3.3H5.5a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2Z" />
      <path d="M8 9h8M8 12.6h5" />
    </Svg>
  ),
  /** an eight-spoked dharma wheel, the symbol every tradition shares */
  tradition: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="2.2" />
      <path d="M12 3.5v6.3M12 14.2v6.3M3.5 12h6.3M14.2 12h6.3M6 6l4.4 4.4M13.6 13.6 18 18M18 6l-4.4 4.4M10.4 13.6 6 18" />
    </Svg>
  ),
  foryou: () => (
    <Svg>
      <path d="M11 3.5 12.9 8.6 18 10.5l-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9Z" />
      <path d="M18 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z" />
    </Svg>
  ),
  later: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Svg>
  ),
  history: () => (
    <Svg>
      <path d="M4 12a8 8 0 1 0 2.4-5.7" />
      <path d="M4 4.5v4h4" />
      <path d="M12 8v4.3l2.8 1.7" />
    </Svg>
  ),
  search: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.6 15.6 4.6 4.6" />
    </Svg>
  ),
  more: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M8 12h.01M12 12h.01M16 12h.01" stroke-width="2.4" />
    </Svg>
  ),
  info: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8h.01" />
    </Svg>
  ),
  help: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.7 9.6a2.4 2.4 0 1 1 3.3 2.2c-.6.3-1 .8-1 1.5v.3M12 16.6h.01" />
    </Svg>
  ),
  globe: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.3 3.4 5.2 3.4 8.5s-1 6.2-3.4 8.5c-2.4-2.3-3.4-5.2-3.4-8.5s1-6.2 3.4-8.5Z" />
    </Svg>
  ),
  chevLeft: () => <Svg size={20} cls="icon--dir"><path d="M14.5 6 8.5 12l6 6" /></Svg>,
  chevRight: () => <Svg size={20} cls="icon--dir"><path d="m9.5 6 6 6-6 6" /></Svg>,
  chevUp: () => <Svg><path d="m6 14.5 6-6 6 6" /></Svg>,
  chevDown: () => <Svg><path d="m6 9.5 6 6 6-6" /></Svg>,
  close: () => <Svg size={20}><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></Svg>,
  /** the subtitle band's "translation only": a screen with two caption lines, the upper one short */
  captions: () => (
    <Svg size={20}>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="M7.5 12.5h5M7.5 15.5h9" />
    </Svg>
  ),
  /** cinema mode: four corners out (enter) and in (exit); the button shows one or the other */
  expand: () => (
    <Svg size={20} cls="icon--enter">
      <path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" />
    </Svg>
  ),
  shrink: () => (
    <Svg size={20} cls="icon--exit">
      <path d="M9 4.5V9H4.5M19.5 9H15V4.5M15 19.5V15h4.5M4.5 15H9v4.5" />
    </Svg>
  ),
  sliders: () => (
    <Svg size={20}>
      <path d="M4 7h9M18 7h2M4 17h3M11 17h9" />
      <circle cx="15.5" cy="7" r="2.2" />
      <circle cx="8.8" cy="17" r="2.2" />
    </Svg>
  ),
  external: () => (
    <Svg size={18}>
      <path d="M14 5h5v5M19 5l-8 8" />
      <path d="M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 18V7.5A1.5 1.5 0 0 1 6.5 6H10" />
    </Svg>
  ),
  check: () => <Svg size={20}><path d="m5.5 12.5 4 4 9-9.5" /></Svg>,
  /** the account: a person in a circle (the teacher icon is a bare person) */
  account: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="10" r="2.9" />
      <path d="M6.6 18.2c1.1-2.2 3-3.4 5.4-3.4s4.3 1.2 5.4 3.4" />
    </Svg>
  ),
  /** follow: a plus */
  plus: () => <Svg size={20}><path d="M12 5.5v13M5.5 12h13" /></Svg>,
  /** a course: steps, the first ones ticked (/learn) */
  learn: () => (
    <Svg>
      <path d="m4 6.5 1.6 1.6L8.5 5M4 12.5l1.6 1.6 2.9-3.1M11.5 6.5h8.5M11.5 12.5h8.5M11.5 18.5h8.5" />
      <circle cx="6" cy="18.5" r="1.6" />
    </Svg>
  ),
  /** Language: a Han character and an "A" (the translate glyph) */
  translate: () => (
    <Svg>
      <path d="M7.5 3v2.4M3.5 5.5h8M10.2 8.4c-.9 3.4-3 6-6.6 7.6M4.9 8.4c1.1 3.3 3.3 5.9 6.7 7.5" />
      <path d="m12.8 20.6 4.4-9.6 4.4 9.6M14.4 17.2h5.6" />
    </Svg>
  ),
  /** AI / Ask: one large four-point star and two small ones */
  sparkle: ({ size = 20 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z" />
      <path d="M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2ZM17 14.5c.2 1.4.9 2.1 2.3 2.3-1.4.2-2.1.9-2.3 2.3-.2-1.4-.9-2.1-2.3-2.3 1.4-.2 2.1-.9 2.3-2.3Z" />
    </Svg>
  ),
  /** live: a dot with broadcast arcs */
  live: () => (
    <Svg>
      <circle cx="12" cy="12" r="2.2" />
      <path d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.3 5.3a9.5 9.5 0 0 0 0 13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4" />
    </Svg>
  ),
  /** an empty tray: nothing here (the default icon of an empty state) */
  empty: () => (
    <Svg>
      <path d="M4 13.5h4.2l1.3 2.5h5l1.3-2.5H20" />
      <path d="M6.4 5.5h11.2l2.4 8V18a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18v-4.5Z" />
    </Svg>
  ),
  /** the rail's letter index: a list with a leading mark */
  index: () => (
    <Svg>
      <path d="M9 6.5h11M9 12h11M9 17.5h11" />
      <path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" stroke-width="2.4" />
    </Svg>
  ),
}

// ------------------------------------------------------------------ names across languages

/** Keys in entities.names that are not page languages but source languages, and the BCP 47 tag for each. */
const NAME_LANG: Record<string, string> = { skt: 'sa-Latn', pali: 'pi-Latn', wylie: 'bo-Latn' }
/** Order after the viewer's own name: the source language first, then the rest. Wylie stays out: it is a transliteration. */
const NAME_ORDER = ['skt', 'pali', 'bo', 'zh', 'zh-Hant', 'en', 'ja', 'ko', 'vi', 'th', 'my', 'si', 'km', 'lo', 'hi', 'ne', 'mn', 'es']

export type NameItem = { key: string; text: string; lang?: string }

const nameMap = (e: Pick<Entity, 'name' | 'names'>): Record<string, string> => {
  if (!e.names) return {}
  try {
    return JSON.parse(e.names) as Record<string, string>
  } catch {
    return {}
  }
}

/** The name to show in the viewer's language, with the lang tag of what it actually is. zh-Hant falls back to zh only
 *  as a last step before the stored name, and then says so through its lang attribute. */
export function nameOf(e: Pick<Entity, 'name' | 'names'>, lang: Lang): NameItem {
  const m = nameMap(e)
  if (m[lang]) return { key: lang, text: m[lang], lang }
  if (lang === 'zh-Hant' && m.zh) return { key: 'zh', text: m.zh, lang: 'zh' }
  const stored = Object.entries(m).find(([, v]) => v === e.name)
  return { key: stored?.[0] ?? '', text: stored ? e.name : unslug(e), lang: stored ? (NAME_LANG[stored[0]] ?? stored[0]) : undefined }
}

/** An entity the glossary does not know has its slug as its name ("the-thirty-seven-practices-of-a-bodhisattva",
 *  "abhidharma"): show it as words, capitalised (every word for a teacher). Anything else is shown as stored. */
function unslug(e: Pick<Entity, 'name'> & { type?: string }): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.name)) return e.name
  const words = e.name.split('-')
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
  return (e.type === 'teacher' ? words.map(cap) : [cap(words[0]), ...words.slice(1)]).join(' ')
}

/** Every other name this entity goes by. Chinese shows once: the viewer's own form, or Simplified for everyone else. */
export function otherNames(e: Pick<Entity, 'name' | 'names'>, lang: Lang): NameItem[] {
  const m = nameMap(e)
  const primary = nameOf(e, lang)
  const seen = new Set([primary.text.trim().toLowerCase()])
  const keys = [...NAME_ORDER, ...Object.keys(m).filter((k) => k !== 'wylie' && !NAME_ORDER.includes(k))]
  const out: NameItem[] = []
  for (const key of keys) {
    const text = m[key]?.trim()
    if (!text || key === primary.key) continue
    if (key === 'zh-Hant' && lang !== 'zh-Hant') continue
    if (key === 'zh' && lang === 'zh-Hant') continue
    const norm = text.toLowerCase()
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push({ key, text, lang: NAME_LANG[key] ?? key })
  }
  return out
}

const NameLabelKey = (key: string) => `names.${key}`

/** The other names as one running line, each in its own script and tagged with its language. */
export const NameFlow = ({ e, lang, t, limit, size }: { e: Pick<Entity, 'name' | 'names'>; lang: Lang; t: T; limit?: number; size?: 'l' | 's' }) => {
  const all = otherNames(e, lang)
  const items = limit ? all.slice(0, limit) : all
  if (!items.length) return null
  return (
    <p class={size === 'l' ? 'names names--l' : 'names'}>
      {items.map((n) => {
        const label = t(NameLabelKey(n.key))
        return (
          <span class="names__item" lang={n.lang} title={label === NameLabelKey(n.key) ? undefined : label}>
            {n.text}
          </span>
        )
      })}
    </p>
  )
}

/** A teacher's name in their own script, by school (the glossary's schools and the channels' taxonomy). */
const SCRIPT_OF_SCHOOL: Record<string, string> = {
  nyingma: 'bo', kagyu: 'bo', gelug: 'bo', sakya: 'bo', rime: 'bo', jonang: 'bo', 'jonang-rime': 'bo', bon: 'bo', himalaya: 'bo',
  'thai-forest': 'th', 'thai-lao': 'th', mahasi: 'my', myanmar: 'my', 'sri-lanka': 'si', cambodia: 'km',
  chan: 'zh', 'pure-land': 'zh', humanistic: 'zh', huayan: 'zh', tiantai: 'zh', sanlun: 'zh', 'chinese-doctrinal': 'zh',
  soto: 'ja', rinzai: 'ja', tendai: 'ja', shingon: 'ja', shin: 'ja', nichiren: 'ja', 'japanese-zen': 'ja', 'japanese-pure-land': 'ja', 'shingon-tendai': 'ja',
  seon: 'ko', korean: 'ko', won: 'ko',
  thien: 'vi', 'truc-lam': 'vi', 'plum-village': 'vi', vietnamese: 'vi',
}
/** A text's or a term's source language, by its tradition: Pali for Theravada, Tibetan then Sanskrit for Vajrayana,
 *  Sanskrit then Chinese (a text first written in Chinese) for the rest. */
const SOURCE_KEYS: Record<string, string[]> = { theravada: ['pali', 'skt'], vajrayana: ['bo', 'skt'], mahayana: ['skt', 'zh'] }
const SOURCE_DEFAULT = ['skt', 'pali', 'bo', 'zh']

/** The one other name worth a line under an entity's name: the name in its original language (a text's or a term's
 *  source language, a teacher's own script), when it differs from the name shown; else null. The many-scripts line
 *  (NameFlow) is left to the search page's entity card: on hero, index and /texts pages one line is enough
 *  (2026-12-04: stacked names in other scripts break the tone). */
export function originalName(e: Pick<Entity, 'type' | 'name' | 'names' | 'tradition' | 'school'>, lang: Lang): NameItem | null {
  const others = new Map(otherNames(e, lang).map((n) => [n.key, n]))
  const keys =
    e.type === 'teacher'
      ? [SCRIPT_OF_SCHOOL[e.school ?? ''] ?? (e.tradition === 'vajrayana' ? 'bo' : '')]
      : (SOURCE_KEYS[e.tradition ?? ''] ?? SOURCE_DEFAULT)
  for (const k of keys) {
    const n = others.get(k)
    if (n) return n
  }
  return null
}

/** originalName() as one line, tagged with its language (hover names the language). */
export const OriginalName = ({ e, lang, t, size }: { e: Pick<Entity, 'type' | 'name' | 'names' | 'tradition' | 'school'>; lang: Lang; t: T; size?: 'l' }) => {
  const n = originalName(e, lang)
  if (!n) return null
  const label = t(NameLabelKey(n.key))
  return (
    <p class={size === 'l' ? 'names names--l names--one' : 'names names--one'}>
      <span class="names__item" lang={n.lang} title={label === NameLabelKey(n.key) ? undefined : label}>
        {n.text}
      </span>
    </p>
  )
}

/** Plain one-line gloss in the viewer's language. Only Chinese and English exist in the data; the lang tag tells which. */
export function glossOf(e: Pick<Entity, 'gloss_zh' | 'gloss_en'>, lang: Lang): { text: string; lang: string } | null {
  const zh = e.gloss_zh?.trim()
  const en = e.gloss_en?.trim()
  if ((lang === 'zh' || lang === 'zh-Hant') && zh) return { text: zh, lang: 'zh' }
  if (en) return { text: en, lang: 'en' }
  if (zh) return { text: zh, lang: 'zh' }
  return null
}

// ------------------------------------------------------------------ watch later

export const LaterButton = ({ id, t, label = false }: { id: string; t: T; label?: boolean }) => (
  <button
    class={label ? 'later-btn later-btn--label' : 'later-btn'}
    type="button"
    data-later={id}
    aria-pressed="false"
    aria-label={t('video.later_add')}
    title={t('video.later_add')}
    data-label-add={t('video.later_add')}
    data-label-remove={t('video.later_remove')}
  >
    <span class="later-btn__icon later-btn__icon--off">
      <Icon.later />
    </span>
    <span class="later-btn__icon later-btn__icon--on">
      <Icon.check />
    </span>
    {label && <span class="later-btn__text">{t('video.later_add')}</span>}
  </button>
)

// ------------------------------------------------------------------ follow (a teacher, a tradition, a series)
// The same for everyone (pages are edge-cached): public/app.js marks it pressed from the browser's own list (state.js
// follows), which an account keeps on every device (public/sync.js). key = "teacher:<slug>" | "tradition:<slug>" |
// "series:<id>" (account/sync.ts FOLLOW_KEY).

export const FollowButton = ({ k, t }: { k: string; t: T }) => (
  <button class="btn btn--small follow-btn" type="button" data-follow={k} aria-pressed="false" data-label-add={t('follow.add')} data-label-remove={t('follow.remove')}>
    <span class="follow-btn__icon follow-btn__icon--off">
      <Icon.plus />
    </span>
    <span class="follow-btn__icon follow-btn__icon--on">
      <Icon.check />
    </span>
    <span class="follow-btn__text">{t('follow.add')}</span>
  </button>
)

// ------------------------------------------------------------------ avatar

export const Avatar = ({ name, src, size = 40 }: { name: string | null; src?: string | null; size?: number }) =>
  src ? (
    <img class="avatar" src={avatarSrc(src, size)} alt="" width={size} height={size} loading="lazy" decoding="async" referrerpolicy="no-referrer" style={`--avatar-size:${size}px`} />
  ) : (
    <span class="avatar avatar--letter" style={`--avatar-size:${size}px`} aria-hidden="true">
      {[...(name ?? '?').trim()][0]?.toUpperCase()}
    </span>
  )

// ------------------------------------------------------------------ video title in the viewer's language

/** summaryAi: the summary shown was written by a model at run time (video_i18n: generated or translated), not a label. */
/** fallback: the title shown is the English (or Chinese) label standing in until the browser's translation arrives;
 *  `orig` then goes on the element as data-tr-orig, so the translation's tooltip names the real original. */
export type TitleInfo = { title: string; orig: string; same: boolean; titleLang?: string; origLang?: string; summary: string | null; summaryLang?: string; summaryAi: boolean; fallback: boolean }

/** Translated title first; the original is `orig`, in the language the talk is spoken in. */
export function titleInfo(v: VideoCard, lang: Lang, i18n?: Map<string, VideoI18n>): TitleInfo {
  const loc = localized(v, lang, i18n)
  const orig = (v.title ?? '').trim()
  // the "AI translation" mark and the "Original title" line only for a title that differs from the original
  const same = !orig || sameTitle(loc.title ?? orig, orig)
  const title = same ? orig || (loc.title ?? '').trim() : (loc.title ?? orig).trim()
  const origLang = v.orig_lang ?? undefined
  const stored = i18n?.get(v.video_id)?.summary
  const own = lang === 'zh' ? v.summary_zh : lang === 'en' ? v.summary_en : null // the label in this language
  const fromStore = !!loc.summary && !own && !!stored
  const summaryLang = !loc.summary ? undefined : own || fromStore ? lang : v.summary_en ? 'en' : 'zh'
  const titleLang = same ? origLang : (loc.fallback ?? lang)
  return { title, orig, same, titleLang, origLang, summary: loc.summary ?? null, summaryLang, summaryAi: fromStore, fallback: !same && !!loc.fallback }
}

/** The original title under a title that is not it (an AI translation, or an AI label standing in), with a visible AI
 *  mark: the title above is not YouTube's (API Services policies III.E.4.h; on a touch screen a tooltip is not seen).
 *  Hidden when the title shown is the original; app.js shows it when titles.js puts a translation in later. */
export const OrigLine = ({ x, t }: { x: TitleInfo; t: T }) => (
  <p class="card__orig" hidden={x.same}>
    <span class="ai-tag ai-tag--orig" title={t('video.ai_tr_note')}>
      {t('video.ai_tr')}
    </span>
    <span class="card__orig-text" lang={x.origLang}>
      {x.orig}
    </span>
  </p>
)

/** A talk's own line under its title: spoken language, then what kind of talk. */
export const SpokenLabel = ({ v, lang, t }: V & { v: VideoCard }) => (v.orig_lang ? <span class="spoken">{t('video.spoken', { lang: spokenName(v.orig_lang, lang, t) })}</span> : null)

// ------------------------------------------------------------------ video card (YouTube anatomy)

/** Bottom-right thumbnail badge: duration, or LIVE / UPCOMING for streams (YouTube's convention). */
const ThumbBadge = ({ v, t }: { v: VideoCard; t: T }) => {
  if (v.live_status === 'live')
    return (
      <span class="card__dur card__dur--live">
        <span class="card__live-dot" aria-hidden="true"></span>
        {t('live.badge')}
      </span>
    )
  if (v.live_status === 'upcoming') return <span class="card__dur card__dur--upcoming">{t('live.badge_upcoming')}</span>
  const dur = duration(v.duration_sec)
  return dur ? <span class="card__dur">{dur}</span> : null
}

/** Streams carry a time (public/app.js rewrites upcoming ones in the viewer's time zone). Ordinary talks do not:
 *  a teaching from 2012 is not worse for its age, and the watch page has the date. */
const WhenLine = ({ v, lang, t }: V & { v: VideoCard }) => {
  if (v.live_status === 'upcoming') {
    const at = v.scheduled_start ?? v.published_at
    return (
      <time class="countdown" data-countdown datetime={at ?? undefined}>
        {at && Date.parse(at) > Date.now() ? t('live.starts', { when: relTime(at, lang) }) : t('live.starting')}
      </time>
    )
  }
  if (v.live_status === 'archive') return <span>{t('live.streamed', { when: relTime(v.published_at, lang) })}</span>
  return null
}

const RestrictedFlag = ({ v, t }: { v: VideoCard; t: T }) => (v.restricted ? <span class="flag" title={t('video.restricted_note')}>{t('video.restricted_flag')}</span> : null)

/** How a card's picture loads. 'first': the page's first picture, usually its largest paint: at once and before the
 *  other pictures (fetchpriority high). 'eager': the rest of the first row: at once, normal priority. Anything else
 *  waits until it is near the screen (lazy). */
export type ThumbLoad = 'first' | 'eager' | undefined
/** Cards of a lead grid that load at once: a desktop row (3 across at 1440 px) or the first two or three on a phone. */
export const EAGER_CARDS = 3
/** The loading attributes of the i-th picture of a grid. `lead`: true = the page's first grid (its first picture
 *  first); 'row' = a first row in view while something else is the page's main picture (related videos beside the
 *  player). */
export type Lead = boolean | 'row' | undefined
export const thumbLoad = (lead: Lead, i: number): ThumbLoad => (!lead || i >= EAGER_CARDS ? undefined : i === 0 && lead === true ? 'first' : 'eager')

/** A 16:9 picture from YouTube: the sharp WebP files in a srcset with the container's sizes (lib/format.ts). */
export const Thumb = ({ id, sizes, load, width = 480, height = 270, cls }: { id: string; sizes: ThumbSizes; load?: ThumbLoad | 'lazy'; width?: number; height?: number; cls?: string }) => {
  const set = thumbSet(id)
  const eager = load === 'first' || load === 'eager'
  return (
    <img
      class={cls}
      src={thumbHi(id)}
      srcset={set}
      sizes={set ? THUMB_SIZES[sizes] : undefined}
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      fetchpriority={load === 'first' ? 'high' : undefined}
      decoding="async"
      width={String(width)}
      height={String(height)}
    />
  )
}

/** sizes: the container the card sits in (lib/format.ts THUMB_SIZES; default the plain grid). */
export const VideoCardView = ({ v, lang, t, i18n, load, sizes = 'grid' }: V & { v: VideoCard; load?: ThumbLoad; sizes?: ThumbSizes }) => {
  const href = `/v/${v.video_id}`
  const ch = channelHref(v.channel_handle, v.channel_id)
  const x = titleInfo(v, lang, i18n)
  return (
    <article class="card" data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id} data-live={v.live_status && v.live_status !== 'none' ? v.live_status : undefined}>
      <a class="card__thumb" href={href} tabindex={-1} aria-hidden="true">
        <Thumb id={v.video_id} sizes={sizes} load={load} />
        <ThumbBadge v={v} t={t} />
      </a>
      <div class="card__body">
        <a class="card__avatar" href={ch} tabindex={-1} aria-hidden="true">
          <Avatar name={v.channel_name} src={v.channel_thumbnail} size={36} />
        </a>
        <div class="card__text">
          <h3 class="card__title" dir="auto">
            <a class="card__link" href={href} lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
              {x.title}
            </a>
          </h3>
          <OrigLine x={x} t={t} />
          <div class="card__meta">
            <a class="card__channel" href={ch} lang={v.orig_lang ?? undefined} dir="auto">
              {v.channel_name}
            </a>
            <span class="card__sub">
              <SpokenLabel v={v} lang={lang} t={t} />
              {v.content_type && v.content_type !== 'other' && <span>{t(`ct.${v.content_type}`)}</span>}
              <WhenLine v={v} lang={lang} t={t} />
              <RestrictedFlag v={v} t={t} />
            </span>
          </div>
        </div>
        <LaterButton id={v.video_id} t={t} />
      </div>
    </article>
  )
}

/** One talk as a line of text with a small thumbnail: the hero pages and series lists read like a table of contents. */
export const TalkRow = ({ v, lang, t, i18n, part }: V & { v: VideoCard; part?: number | null }) => {
  const x = titleInfo(v, lang, i18n)
  const href = `/v/${v.video_id}`
  return (
    <article class="talk" data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id}>
      {part != null && (
        <span class="talk__part" aria-hidden="true">
          {part}
        </span>
      )}
      <a class="talk__thumb" href={href} tabindex={-1} aria-hidden="true">
        <Thumb id={v.video_id} sizes="talk" width={160} height={90} />
        <ThumbBadge v={v} t={t} />
      </a>
      <div class="talk__text">
        <h4 class="talk__title">
          <a class="talk__link" href={href} lang={x.titleLang} data-tr-title={v.video_id} data-tr-orig={x.fallback ? x.orig : undefined}>
            {x.title}
          </a>
        </h4>
        <OrigLine x={x} t={t} />
        <p class="talk__meta">
          <a class="talk__channel" href={channelHref(v.channel_handle, v.channel_id)} lang={v.orig_lang ?? undefined}>
            {v.channel_name}
          </a>
          <SpokenLabel v={v} lang={lang} t={t} />
          {v.content_type && v.content_type !== 'other' && <span>{t(`ct.${v.content_type}`)}</span>}
          <RestrictedFlag v={v} t={t} />
        </p>
      </div>
      <LaterButton id={v.video_id} t={t} />
    </article>
  )
}

/** shelf: a home section (6 cards; CSS shows 4 on phones). lead: the page's first grid: its first row loads at once,
 *  its first picture first (thumbLoad). */
export const VideoGrid = ({ videos, lang, t, i18n, compact: isCompact, list, shelf, lead }: V & { videos: VideoCard[]; compact?: boolean; list?: boolean; shelf?: boolean; lead?: Lead }) => (
  <div class={isCompact ? 'video-grid video-grid--compact' : list ? 'video-grid video-grid--list' : shelf ? 'video-grid video-grid--shelf' : 'video-grid'} data-nav-list>
    {videos.map((v, i) => (
      <VideoCardView v={v} lang={lang} t={t} i18n={i18n} load={thumbLoad(lead, i)} sizes={isCompact ? 'compact' : list ? 'list' : 'grid'} />
    ))}
  </div>
)

/** Prev/next buttons for a horizontal scroller (hover devices only; touch scrolls natively). */
export const ScrollArrow = ({ dir, t }: { dir: 1 | -1; t: T }) => (
  <button class={`scroller__arrow scroller__arrow--${dir < 0 ? 'prev' : 'next'}`} type="button" data-scroll-step={dir} aria-label={t(dir < 0 ? 'nav.scroll_prev' : 'nav.scroll_next')} tabindex={-1}>
    {dir < 0 ? <Icon.chevLeft /> : <Icon.chevRight />}
  </button>
)

/** One horizontal row; the children decide what a column looks like. */
export const Scroller = ({ t, cls, children }: { t: T; cls?: string; children: Child }) => (
  <div class="scroller scroller--shelf" data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class={`shelf ${cls ?? ''}`} data-scroll-track>
      {children}
    </div>
    <ScrollArrow dir={1} t={t} />
  </div>
)

// ------------------------------------------------------------------ chips row (YouTube filter chips -> traditions)

export const ChipsBar = ({ active, t }: { active: string; t: T }) => (
  <nav class="scroller chips-bar" aria-label={t('nav.browse')} data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="chips-bar__track" data-scroll-track>
      <a class={active === 'all' ? 'chip is-active' : 'chip'} href="/" aria-current={active === 'all' ? 'page' : undefined}>
        {t('nav.all')}
      </a>
      <a class={active === 'live' ? 'chip chip--live is-active' : 'chip chip--live'} href="/live" aria-current={active === 'live' ? 'page' : undefined}>
        <span class="chip__live-dot" aria-hidden="true"></span>
        {t('nav.live')}
      </a>
      {NAV_TRADITIONS.map((x) => (
        <a class={active === `tradition:${x}` ? 'chip is-active' : 'chip'} href={`/tradition/${x}`} aria-current={active === `tradition:${x}` ? 'page' : undefined}>
          {t(`tradition.${x}`)}
        </a>
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </nav>
)

/** /browse, home and search: schools grouped under the five traditions (channel counts), then the per-video content
 *  types (video counts, the cron's: lib/db countTypes; none shown until it has run). Schools with no channels are left
 *  out; 综合 (no single school) is a count, not a page. */
export const TaxonomyChips = ({ stats, types, lang, t }: V & { stats: TaxStats; types?: Record<string, number> | null }) => {
  const n = (x: { channels: number }) => x.channels.toLocaleString(lang)
  return (
    <div class="tax">
      <h3 class="tax__title">{t('browse.schools')}</h3>
      {TRADITIONS.map((trad) => {
        const schools = schoolsOf(trad).filter((s) => stats.school[s])
        const general = stats.general[trad]
        if (!schools.length && !general) return null
        return (
          <div class="tax__group">
            <a class="tax__head" href={`/tradition/${trad}`}>
              {t(`tradition.${trad}`)}
            </a>
            <div class="chips">
              {schools.map((s) => (
                <a class="chip" href={`/s/${s}`}>
                  {t(`school.${s}`)}
                  <span class="chip__count">{n(stats.school[s])}</span>
                </a>
              ))}
              {general && (
                <span class="chip chip--static">
                  {t('school.general')}
                  <span class="chip__count">{n(general)}</span>
                </span>
              )}
            </div>
          </div>
        )
      })}
      <h3 class="tax__title" id="types">
        {t('browse.contents')}
      </h3>
      <div class="chips">
        {VIDEO_TYPES.filter((x) => !types || types[x]).map((x) => (
          <a class="chip" href={`/c/${x}`}>
            {t(`ctp.${x}`)}
            {types?.[x] != null && <span class="chip__count">{compact(types[x], lang)}</span>}
          </a>
        ))}
      </div>
    </div>
  )
}

/** A channel's school; NULL = no single school within its tradition (综合 / General). */
export const schoolLabel = (school: string | null | undefined, t: T) => t(school ? `school.${school}` : 'school.general')

/** Channel cards: the school pill (综合 links to the tradition page) and, unless it is plain teaching, the content pill.
 *  The layer only orders lists; it is never shown. */
export const TaxPills = ({ ch, t }: { ch: Pick<Channel, 'school' | 'content' | 'tradition'>; t: T }) => (
  <>
    {(ch.school || ch.tradition) && (
      <a class="pill pill--small" href={ch.school ? `/s/${ch.school}` : `/tradition/${ch.tradition}`}>
        {schoolLabel(ch.school, t)}
      </a>
    )}
    {ch.content && ch.content !== 'teaching' && (
      <a class="pill pill--small pill--content" href={`/c/${typeFromContent(ch.content) ?? ch.content}`}>
        {t(`content.${ch.content}`)}
      </a>
    )}
  </>
)

// ------------------------------------------------------------------ channels

/** A sect or school in the viewer's language; an unknown slug shows as written rather than as a raw key. */
export const categoryLabel = (slug: string | null | undefined, t: T): string | null => {
  if (!slug) return null
  const key = `category.${slug}`
  const s = t(key)
  return s === key ? slug.replace(/-/g, ' ') : s
}

export const ChannelRow = ({ ch, lang, t }: V & { ch: Channel }) => (
  <article class="channel-row" data-nav-item>
    <Avatar name={ch.name} src={ch.api_thumbnail} size={48} />
    <div class="channel-row__body">
      <a class="channel-row__name" href={channelHref(ch.handle, ch.channel_id)} lang={ch.language ?? undefined} dir="auto">
        {ch.name}
      </a>
      <div class="channel-row__meta">
        <TaxPills ch={ch} t={t} />
        {ch.kind === 'archive' && <span>{t('channel.unofficial')}</span>}
        {ch.language && <span>{spokenName(ch.language.split('-')[0], lang, t)}</span>}
        {ch.site_videos > 0 && <span>{t('channel.indexed', { n: compact(ch.site_videos, lang) })}</span>}
      </div>
    </div>
  </article>
)

// ------------------------------------------------------------------ entities

export const EntityChips = ({ entities, lang, t, showType = true, counts }: { entities: Entity[]; lang: Lang; t: T; showType?: boolean; counts?: boolean }) => (
  <div class="chips">
    {entities.map((e) => {
      const n = nameOf(e, lang)
      return (
        <a class="chip chip--entity" href={entityHref(e)}>
          {showType && <span class="chip__type">{t(`entity.${e.type}`)}</span>}
          <span class="chip__name" lang={n.lang}>
            {n.text}
          </span>
          {counts && <span class="chip__count">{e.count}</span>}
        </a>
      );
    })}
  </div>
)

/** One name tile (lib/home-names.ts): a cover taken from one of the name's talks (the one this reader's language group
 *  got), the name in the visitor's language on one line, and its count. Nothing else: no names in other scripts. */
export const NameTile = ({ e, lang, t }: { e: NameCard; lang: Lang; t: T }) => {
  const n = nameOf(e, lang)
  // subjects are stored in lower case ("meditation", "loving-kindness"): a tile starts them with a capital
  const text = e.type === 'topic' || e.type === 'practice' ? n.text.charAt(0).toLocaleUpperCase(n.lang ?? lang) + n.text.slice(1) : n.text
  return (
    <a class="tile tile--name" href={entityHref(e)} data-nav-item>
      <span class="tile__img">
        <Thumb id={coverFor(e, lang)} sizes="tiles" />
      </span>
      <span class="tile__text">
        <span class="tile__name" lang={n.lang} dir="auto">
          {text}
        </span>
        <span class="tile__count">{t('entity.videos', { n: e.count.toLocaleString(lang) })}</span>
      </span>
    </a>
  )
}

/** A home name shelf: name tiles in one row that scrolls sideways, as many across as fit (app.css .scroller--tiles). */
export const NameTiles = ({ names, lang, t }: { names: NameCard[]; lang: Lang; t: T }) => (
  <div class="scroller scroller--tiles" data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="tiles tiles--row" data-scroll-track data-nav-list>
      {names.map((e) => (
        <NameTile e={e} lang={lang} t={t} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </div>
)

/** "Theravada 12 / Mahayana 18": how one subject spreads across traditions, in the order of TRADITIONS. */
export const TraditionCounts = ({ rows, t, lang, base }: { rows: { tradition: string; count: number }[]; t: T; lang: Lang; base?: string }) => (
  <dl class="tcounts">
    {rows.map((r) => (
      <div class="tcounts__row">
        <dt>{base ? <a href={`${base}#t-${r.tradition}`}>{t(`tradition.${r.tradition}`)}</a> : t(`tradition.${r.tradition}`)}</dt>
        <dd>{r.count.toLocaleString(lang)}</dd>
      </div>
    ))}
  </dl>
)

/** The type-only column of /texts' cross-tradition shelf: a name, its name in the original language, and who teaches it. */
export const SubjectColumn = ({ e, rows, lang, t }: { e: Entity; rows: { tradition: string; count: number }[]; lang: Lang; t: T }) => {
  const n = nameOf(e, lang)
  return (
    <article class="subject" data-nav-item>
      <h3 class="subject__name">
        <a class="subject__link" href={entityHref(e)} lang={n.lang}>
          {n.text}
        </a>
      </h3>
      <OriginalName e={e} lang={lang} t={t} />
      <TraditionCounts rows={rows} t={t} lang={lang} />
    </article>
  )
}

/** One row of an index page. */
export const EntityRow = ({ e, lang, t, gloss }: { e: Entity; lang: Lang; t: T; gloss?: boolean }) => {
  const n = nameOf(e, lang)
  const g = gloss ? glossOf(e, lang) : null
  return (
    <li class="erow" data-nav-item>
      <a class="erow__link" href={entityHref(e)} lang={n.lang}>
        {n.text}
      </a>
      {g ? (
        <p class="erow__gloss" lang={g.lang}>
          {g.text}
        </p>
      ) : (
        <OriginalName e={e} lang={lang} t={t} />
      )}
      <p class="erow__facts">
        {e.years && <span>{e.years}</span>}
        <span>{t('entity.videos', { n: e.count.toLocaleString(lang) })}</span>
        {e.n_traditions > 1 && <span>{t('entity.n_traditions', { n: e.n_traditions })}</span>}
      </p>
    </li>
  )
}

// ------------------------------------------------------------------ series

/** duration() for a whole course, in hours and minutes. */
export const totalTime = (sec: number | null | undefined, t: T): string => {
  if (!sec) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  return h ? t('series.hours', { h, m }) : t('series.minutes', { m })
}

export const SeriesCard = ({ s, lang, t }: V & { s: Series }) => (
  <article class="series-card" data-nav-item>
    <a class="series-card__thumb" href={`/series/${encodeURIComponent(s.series_id)}`} tabindex={-1} aria-hidden="true">
      {s.cover_video_id && <Thumb id={s.cover_video_id} sizes="series" />}
      <span class="card__dur">{t('series.n_parts', { n: s.n_videos })}</span>
    </a>
    <h3 class="series-card__title">
      <a href={`/series/${encodeURIComponent(s.series_id)}`} lang={s.orig_lang ?? undefined}>
        {s.title}
      </a>
    </h3>
    <p class="series-card__meta">
      <span lang={s.orig_lang ?? undefined}>{s.channel_name}</span>
      {s.orig_lang && <span class="spoken">{t('video.spoken', { lang: spokenName(s.orig_lang, lang, t) })}</span>}
      {s.total_sec ? <span>{totalTime(s.total_sec, t)}</span> : null}
    </p>
  </article>
)

// ------------------------------------------------------------------ page parts

export const Section = ({ title, href, more, lede, children, id, cls }: { title: Child; href?: string; more?: string; lede?: string; children?: Child; id?: string; cls?: string }) => (
  <section class={cls ? `section ${cls}` : 'section'} id={id}>
    <div class="section__head">
      <div>
        <h2 class="section__title">{title}</h2>
        {lede && <p class="section__lede">{lede}</p>}
      </div>
      {href && more && (
        <a class="section__more" href={href}>
          {more}
        </a>
      )}
    </div>
    {children}
  </section>
)

/** iOS-style large title block. kicker = plain line above, meta = line below. */
export const PageHead = ({ title, kicker, meta, titleLang, children }: { title: Child; kicker?: Child; meta?: Child; titleLang?: string; children?: Child }) => (
  <div class="page-head">
    {kicker && <p class="page-head__kicker">{kicker}</p>}
    <h1 class="page-head__title" lang={titleLang}>
      {title}
    </h1>
    {meta && <p class="page-head__meta">{meta}</p>}
    {children}
  </div>
)

/** Put JSX (links) where a translated string has {name} placeholders; unknown names stay as text. */
export const rich = (s: string, parts: Record<string, Child>): Child[] =>
  s.split(/(\{[a-z_]+\})/).map((seg) => {
    const m = /^\{([a-z_]+)\}$/.exec(seg)
    return m && m[1] in parts ? parts[m[1]] : seg
  })

/** Segmented control (links). The navigation's name is its choices ("Relevance / Newest"), so every one on a page is
 *  told apart without a string of its own. */
export const Segmented = ({ items }: { items: { href: string; label: string; active: boolean }[] }) => (
  <nav class="segmented" aria-label={items.map((it) => it.label).join(' / ')}>
    {items.map((it) => (
      <a class={it.active ? 'segmented__item is-active' : 'segmented__item'} href={it.href} aria-current={it.active ? 'page' : undefined}>
        {it.label}
      </a>
    ))}
  </nav>
)

/** Filter chips as links. Not a form: every state has its own URL and works without JavaScript.
 *  `group`: one toggle group (anatomy after coss ui's Segmented Control / Toggle Group): the row is a labelled nav, the
 *  current item a static pill (aria-current), and with JavaScript the group is one tab stop whose items the arrow keys,
 *  Home and End move between (app.js); without it every item is a tab stop. `follow`: links crawlers may follow (the
 *  type line's own pages), otherwise nofollow (filtered views, robots.txt). */
export const FilterRow = ({
  label,
  items,
  t,
  group,
  follow,
  cls,
}: {
  label: string
  items: { href: string; label: string; count?: number | string; lang?: string; active: boolean }[]
  t: T
  group?: boolean
  follow?: boolean
  cls?: string
}) => (
  <div class={cls ? `filter-row ${cls}` : 'filter-row'}>
    <span class="filter-row__label" aria-hidden={group ? 'true' : undefined}>
      {label}
    </span>
    <nav class="scroller filter-row__scroller" aria-label={label} data-scroll>
      <ScrollArrow dir={-1} t={t} />
      <div class="filter-row__track" data-scroll-track data-roving={group ? '' : undefined}>
        {items.map((it) => (
          <a
            class={it.active ? 'chip chip--filter is-active' : 'chip chip--filter'}
            href={it.href}
            rel={follow ? undefined : 'nofollow'}
            aria-current={it.active ? 'page' : undefined}
          >
            <span lang={it.lang}>{it.label}</span>
            {it.count != null && <span class="chip__count">{it.count}</span>}
          </a>
        ))}
      </div>
      <ScrollArrow dir={1} t={t} />
    </nav>
  </div>
)

/** One chip of a filter row in the search page's pattern: a link; the active one carries a close mark and removes itself. */
const FilterChip = ({ on, href, label, count, follow, t }: { on: boolean; href: string; label: string; count?: string; follow?: boolean; t: T }) => (
  <a class={on ? 'chip is-active' : 'chip'} href={href} rel={follow ? undefined : 'nofollow'} aria-current={on ? 'true' : undefined} aria-label={on ? t('search.filter_remove', { name: label }) : undefined}>
    {label}
    {count != null && <span class="chip__count">{count}</span>}
    {on && !follow && <Icon.close />}
  </a>
)

/**
 * The ?type= filter of a list page, in the search page's filter pattern: one row of chips that scrolls when it does not
 * fit; a tap on a type keeps the page's other parameters and starts again at page 1 (lib/ctype withParam); a tap on the
 * active one removes it. Only the types a page knows it has, when it knows. No counts: a count per type within a
 * tradition, school, language, channel or subject would have to be counted per request.
 */
export const TypeFilter = ({ t, current, active, types }: { t: T; current: string; active?: string; types?: readonly string[] }) => (
  <nav class="scroller sr-bar sr-bar--type" aria-label={t('type.filter')} data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="sr-bar__track" data-scroll-track>
      {VIDEO_TYPES.filter((x) => x === active || !types || types.includes(x)).map((x) => (
        <FilterChip on={x === active} href={withParam(current, 'type', x === active ? null : x)} label={t(`ctp.${x}`)} t={t} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </nav>
)

/** The content-type line's own switcher (/c/<type>): every type as a page, with the cron's video counts, in the same row
 *  pattern (links crawlers may follow). */
export const TypeLine = ({ t, lang, active, counts }: { t: T; lang: Lang; active: string; counts?: Record<string, number> | null }) => (
  <nav class="scroller sr-bar sr-bar--type" aria-label={t('browse.contents')} data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="sr-bar__track" data-scroll-track>
      {VIDEO_TYPES.filter((x) => x === active || !counts || counts[x]).map((x) => (
        <FilterChip on={x === active} href={`/c/${x}`} label={t(`ctp.${x}`)} count={counts?.[x] != null ? compact(counts[x], lang) : undefined} follow t={t} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </nav>
)

/** Earlier/later pages of a ranked list; `next` only when the page was full and is not the deepest page (`max`,
 *  lib/format.ts MAX_PAGE). */
export const Pager = ({ base, page, hasNext: full, t, max = MAX_PAGE }: { base: string; page: number; hasNext: boolean; t: T; max?: number }) => {
  const hasNext = full && page < max
  if (page <= 1 && !hasNext) return null
  const href = (p: number) => {
    const u = new URL(base, 'http://x')
    if (p <= 1) u.searchParams.delete('page')
    else u.searchParams.set('page', String(p))
    return u.pathname + u.search
  }
  return (
    <nav class="pager" aria-label={`${t('pager.prev')} / ${t('pager.next')}`}>
      {page > 1 ? (
        <a class="btn" rel="prev" href={href(page - 1)}>
          <Icon.chevLeft /> {t('pager.prev')}
        </a>
      ) : (
        <span />
      )}
      {hasNext && (
        <a class="btn" rel="next" href={href(page + 1)}>
          {t('pager.next')} <Icon.chevRight />
        </a>
      )}
    </nav>
  )
}

/** Empty state: one plain line (`.empty`), then a next step when there is one (a button or link).
 *  `help` follows the title in the same line. `id` / `hidden` let a script show it (local.js, the browser-only lists).
 *  A bare child is the title. (`icon` and `compact` are accepted and ignored: no picture is drawn.) */
/** An empty state: its icon, its title on a line of its own (in bold when there is help under it), the help (finding
 *  F13: title and help ran together as one sentence and the icon was never drawn). */
export const Empty = (p: { children?: Child; title?: Child; help?: Child; icon?: () => Child; action?: Child; compact?: boolean; id?: string; hidden?: boolean }) => {
  const body = (
    <p class={p.compact ? 'empty empty--compact' : 'empty'}>
      {p.icon && <span class="empty__icon" aria-hidden="true">{p.icon()}</span>}
      {p.help ? <strong class="empty__title">{p.title ?? p.children}</strong> : (p.title ?? p.children)}
      {p.help && <span class="empty__help">{p.help}</span>}
    </p>
  )
  return p.action || p.id ? (
    <div class="sr-empty" id={p.id} hidden={p.hidden}>
      {body}
      {p.action && <div class="sr-empty__actions">{p.action}</div>}
    </div>
  ) : (
    body
  )
}

// ------------------------------------------------------------------ AI entry: "Ask" chips

/** The AI sparkle, stroked with the warm-to-violet gradient (#ai-grad, defined once per page in layout.tsx). */
export const AiSpark = ({ size = 16 }: { size?: number }) => (
  <svg class="ai-spark" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="url(#ai-grad)" stroke-width="1.9" stroke-linejoin="round">
    <path d="M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z" />
    <path d="M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2Z" />
  </svg>
)

/** "Ask" chips: questions for the AI built from the query or the page's name. Each is a link to /ask?q= (works without
 *  JavaScript); on /search, public/search.js opens the answer in place instead (data-ask). */
export const AskRow = ({ asks, t, inline = false }: { asks: string[]; t: T; inline?: boolean }) =>
  asks.length ? (
    <div class="ask-row" role="group" aria-label={t('search.ask_label')}>
      <span class="ask-row__label">
        <AiSpark size={16} />
        {t('search.ask_label')}
      </span>
      <div class="ask-row__chips">
        {asks.map((a) => (
          <a class="ask-chip" href={`/ask?q=${encodeURIComponent(a)}`} data-ask={inline ? a : undefined}>
            {a}
          </a>
        ))}
      </div>
    </div>
  ) : null
