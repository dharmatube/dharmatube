// Python string semantics the ported pipeline rules depend on (rules.ts, label.ts). Where JavaScript differs, results
// differ: str.strip() and re's \s use Python's whitespace set, slices count code points, str.isalnum() is any letter or
// number, unicodedata.combining() is non-zero only for marks with a combining class, casefold() folds ß and final σ.
// Pure module, no imports: node's test runner loads it directly.

/** Python str.isspace() / re \s (str patterns): adds \x1c-\x1f and \x85 to JS's set and has no ﻿. */
export const WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const WS_RUN = new RegExp(`[${WS}]+`, 'g')
const WS_LEAD = new RegExp(`^[${WS}]+`)
const WS_TRAIL = new RegExp(`[${WS}]+$`)

export const strip = (s: string) => s.replace(WS_LEAD, '').replace(WS_TRAIL, '')
export const rstrip = (s: string) => s.replace(WS_TRAIL, '')
/** re.sub(r"\s+", " ", s) */
export const squash = (s: string) => s.replace(WS_RUN, ' ')
/** str.split() without arguments */
export const splitWs = (s: string) => strip(s).split(WS_RUN).filter(Boolean)

/** str.strip(chars) */
export function stripChars(s: string, chars: string): string {
  const a = Array.from(s)
  let i = 0
  let j = a.length
  while (i < j && chars.includes(a[i])) i++
  while (j > i && chars.includes(a[j - 1])) j--
  return i === 0 && j === a.length ? s : a.slice(i, j).join('')
}

/** len(s) in code points */
export const cpLen = (s: string) => (/[\ud800-\udbff]/.test(s) ? Array.from(s).length : s.length)
/** s[:n] in code points */
export function cpSlice(s: string, n: number): string {
  if (s.length <= n) return s
  const a = Array.from(s)
  return a.length <= n ? s : a.slice(0, n).join('')
}

/** str.splitlines() */
export function splitlines(s: string): string[] {
  if (!s) return []
  const parts = s.split(/\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** str.isalnum() for one character: a letter or a number of any script. */
export const isAlnum = (ch: string) => /^[\p{L}\p{N}]$/u.test(ch)
/** unicodedata.category(ch) starts with "M" */
export const isMark = (ch: string) => /^\p{M}$/u.test(ch)
/** unicodedata.combining(ch) != 0: canonical reordering moves the mark past one of class 1 (U+0334) or 240 (U+0345). */
export function combining(ch: string): boolean {
  if (!isMark(ch)) return false
  const reorders = (s: string) => s.normalize('NFD') !== s
  return reorders('a' + ch + '̴') || reorders('aͅ' + ch)
}

/** str.casefold() for the scripts the library has: lower() plus the folds lower() does not do. */
export const casefold = (s: string) => s.toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ').replace(/ſ/g, 's').replace(/ﬅ|ﬆ/g, 'st')

/** str(x) for JSON values, as Python prints them (only compared with enum words or put in messages). */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return 'None'
  if (v === true) return 'True'
  if (v === false) return 'False'
  if (typeof v === 'string') return v
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v)
  return JSON.stringify(v)
}

/** Python's int(v) where the pipeline calls it inside try/except: null where Python raises. Booleans are ints. */
export function pyInt(v: unknown): number | null {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v === 'string') {
    const t = strip(v)
    return /^[+-]?\d+(?:_\d+)*$/.test(t) ? Number(t.replace(/_/g, '')) : null
  }
  return null
}

/** str.isdigit() on a stripped string (label_videos: v.strip().isdigit()) */
export const isDigits = (s: string) => /^\p{Nd}+$/u.test(s)

/** json.dumps(obj, ensure_ascii=False) with Python's default separators ", " and ": " (dicts and lists of strings). */
export function pyJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(pyJson).join(', ') + ']'
  if (v && typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => JSON.stringify(k) + ': ' + pyJson(x)).join(', ') + '}'
  if (v === true) return 'true'
  if (v === false) return 'false'
  if (v === null || v === undefined) return 'null'
  return JSON.stringify(v)
}
