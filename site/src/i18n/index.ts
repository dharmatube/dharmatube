import en from './en.json'
import es from './es.json'
import ja from './ja.json'
import ko from './ko.json'
import th from './th.json'
import vi from './vi.json'
import zhHant from './zh-Hant.json'
import zh from './zh.json'

/** First UI languages. Codes are exact: zh = Simplified, zh-Hant = Traditional. Missing strings fall back to en. */
export const LANGS = [
  { code: 'zh', label: '简体中文' },
  { code: 'zh-Hant', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'es', label: 'Español' },
] as const

export type Lang = (typeof LANGS)[number]['code']
export type Dict = Record<string, string>
export type T = (key: string, vars?: Record<string, string | number>) => string

const CODES = new Set<string>(LANGS.map((l) => l.code))
const DICTS: Record<Lang, Dict> = { en, zh, 'zh-Hant': zhHant, ja, ko, vi, th, es }
const RTL = new Set<Lang>([])

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && CODES.has(v)
export const dirOf = (lang: Lang): 'ltr' | 'rtl' => (RTL.has(lang) ? 'rtl' : 'ltr')

export function dictFor(lang: Lang): Dict {
  return { ...(en as Dict), ...DICTS[lang] }
}

export function makeT(lang: Lang): T {
  const d = dictFor(lang)
  const own: Dict = DICTS[lang]
  return (key, vars) => {
    // "<key>.one" is the singular, where a language has one. Looked up in the language's own strings only,
    // so a language without plurals never falls back to the English singular.
    const one = vars && String(vars.n) === '1' ? own[`${key}.one`] : undefined
    let s = one ?? d[key] ?? key
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
    return s
  }
}

/** Simplified (zh) or Traditional (zh-Hant) Chinese UI. */
export const isChinese = (lang: string | null | undefined): lang is 'zh' | 'zh-Hant' => lang === 'zh' || lang === 'zh-Hant'

/** BCP 47 tag for <html lang> and hreflang: zh -> zh-Hans; the other codes are valid tags already. :lang(zh) rules in
 *  app.css still match zh-Hans (a prefix match). */
export const htmlLang = (lang: Lang): string => (lang === 'zh' ? 'zh-Hans' : lang)

/** Any language tag (any case, "-" or "_") -> the UI language it means, or null when it is not one of LANGS.
 *  Chinese is script and region aware: Hant, TW, HK, MO (and Cantonese, yue) -> zh-Hant; Hans, CN, SG, MY and bare zh
 *  -> zh. Other languages by their primary subtag (es-MX -> es, vi-VN -> vi). */
export function matchLang(tag: unknown): Lang | null {
  if (typeof tag !== 'string') return null
  const parts = tag.trim().toLowerCase().replace(/_/g, '-').split('-')
  const primary = parts[0]
  if (primary === 'zh') {
    if (parts.includes('hant')) return 'zh-Hant'
    if (parts.includes('hans')) return 'zh'
    return parts.some((p) => p === 'tw' || p === 'hk' || p === 'mo') ? 'zh-Hant' : 'zh'
  }
  if (primary === 'yue') return 'zh-Hant'
  return isLang(primary) ? primary : null
}

/** Accept-Language -> the most preferred UI language, or null. q=0 means "not this one". */
export function acceptLang(accept: string | null | undefined): Lang | null {
  if (!accept) return null
  const prefs = accept
    .split(',')
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(';')
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
      const w = q ? Number(q.slice(2)) : 1
      return { tag: tag.trim(), q: Number.isFinite(w) ? w : 0, i }
    })
    .filter((p) => p.tag && p.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
  for (const p of prefs) {
    const lang = matchLang(p.tag)
    if (lang) return lang
  }
  return null
}

/** ?lang= beats cookie beats Accept-Language beats en. The query and the cookie may name aliases (zh-TW, zh-Hans). */
export function pickLang(query?: string | null, cookie?: string | null, accept?: string | null): Lang {
  return matchLang(query) ?? matchLang(cookie) ?? acceptLang(accept) ?? 'en'
}
