// Web pages as cards: who published it (a readable name, never a CDN host or an IP), whether it is a site we prefer,
// whether it is blocked (excluded.ts), the order of the cards and their letters. A small port of FashionTube's
// src/ai/sources.ts with Buddhist sites in place of fashion outlets.
// Runtime imports: excluded.ts only (pure); tests load it through ../test-setup.mjs.
import { blockedHost } from './excluded'

/** Second-level public suffixes that need three labels for the registrable domain (bbc.co.uk, ddm.org.tw). */
const SLD2 = new Set(
  'co.uk org.uk ac.uk com.au net.au org.au co.jp ne.jp or.jp com.cn net.cn org.cn com.tw org.tw edu.tw com.hk org.hk com.sg org.sg com.my org.my co.kr or.kr com.br com.mx co.nz co.za co.in com.vn org.vn co.th or.th ac.th go.th com.mm org.lk ac.lk'.split(' '),
)

export const isIpHost = (host: string) => (/^\[?[0-9a-f:]+\]?$/i.test(host) && host.includes(':')) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)

/** "www.m.ddm.org.tw" -> "ddm.org.tw"; an IP stays as it is. */
export function registrable(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '')
  if (isIpHost(h)) return h
  const p = h.split('.')
  if (p.length <= 2) return h
  return SLD2.has(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.')
}

/** Hosts that serve other sites' pages: their name says nothing about the publisher. */
const CDN = /(^|\.)(cloudfront\.net|akamaized\.net|akamaihd\.net|edgekey\.net|fastly\.net|azureedge\.net|b-cdn\.net|wp\.com|googleusercontent\.com|amazonaws\.com|ampproject\.org|ampproject\.net|r2\.dev|pages\.dev|workers\.dev)$/i
export const isCdnHost = (host: string) => CDN.test(host)

/** Sites we prefer for Buddhist questions, host suffix -> name. Canon and reference first, then the traditions' own
 *  institutions, then Buddhist media. Other sources add theirs through `prefer` (index.ts preferredHosts). */
export const PREFERRED: Record<string, string> = {
  'suttacentral.net': 'SuttaCentral',
  'accesstoinsight.org': 'Access to Insight',
  'cbeta.org': 'CBETA',
  'dhammatalks.org': 'dhammatalks.org',
  'dhammawheel.com': 'Dhamma Wheel',
  '84000.co': '84000',
  'studybuddhism.com': 'Study Buddhism',
  'buddhanet.net': 'BuddhaNet',
  'plato.stanford.edu': 'Stanford Encyclopedia of Philosophy',
  'britannica.com': 'Britannica',
  'wikipedia.org': 'Wikipedia',
  'lionsroar.com': 'Lion’s Roar',
  'tricycle.org': 'Tricycle',
  'buddhistdoor.net': 'Buddhistdoor Global',
  'plumvillage.org': 'Plum Village',
  'abhayagiri.org': 'Abhayagiri',
  'amaravati.org': 'Amaravati',
  'forestsangha.org': 'Forest Sangha',
  'dharma.org': 'Insight Meditation Society',
  'spiritrock.org': 'Spirit Rock',
  'sfzc.org': 'San Francisco Zen Center',
  'tergar.org': 'Tergar',
  'fpmt.org': 'FPMT',
  'dalailama.com': 'The Office of His Holiness the Dalai Lama',
  'kagyuoffice.org': 'Karmapa (Kagyu Office)',
  'karmapa.org': 'Karmapa',
  'ddm.org.tw': '法鼓山',
  'fgs.org.tw': '佛光山',
  'tzuchi.org': '慈濟',
  'tzuchi.org.tw': '慈濟',
  'ctworld.org': '中台禪寺',
  'ctworld.org.tw': '中台禪寺',
  'pumen.org': 'Pumen',
  'buddhism.org': 'Buddhism.org',
  'hongfa.org': '弘法',
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function suffixMatch(host: string, table: Record<string, string> | Set<string>): string | null {
  const parts = host.split('.')
  for (let i = 0; i < parts.length - 1; i++) {
    const s = parts.slice(i).join('.')
    if (table instanceof Set ? table.has(s) : Object.hasOwn(table, s)) return s
  }
  return null
}

/** The site name a page title ends with ("… | Lion's Roar"), when it looks like a name (short, few words). */
export function titleSite(title: string): string {
  const m = /\s[|\-–—·•:]\s([^|\-–—·•:]{2,32})$/.exec(String(title ?? '').trim())
  if (!m) return ''
  const s = m[1].trim()
  if (s.split(/\s+/).length > 4 || /^(skip to|home|page \d)/i.test(s)) return ''
  return s
}

const nameWords = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w.length >= 3)

export type Publisher = { name: string; host: string; preferred: boolean; blocked: boolean }

/**
 * Who published a page: the preferred-site map (longest host suffix, also for the extra hosts given), then the search
 * result's site name when it names the host, then the registrable domain. A CDN host takes the title's site name; an
 * IP, or a CDN host with no name to show, gives null (the card is dropped).
 */
export function publisherOf(url: string, siteName?: unknown, title?: unknown, extra: Record<string, string> = {}): Publisher | null {
  let host = hostOf(url)
  if (!host) return null
  if (isIpHost(host) || isCdnHost(host)) {
    const fromTitle = titleSite(typeof title === 'string' ? title : '')
    return fromTitle ? { name: fromTitle, host: '', preferred: false, blocked: false } : null
  }
  host = host.replace(/^(www\d?|m|mobile|amp)\./, '')
  const reg = registrable(host)
  const blocked = blockedHost(host)
  const known = suffixMatch(host, PREFERRED) ?? suffixMatch(host, extra)
  const preferred = !blocked && !!known
  if (known) return { name: PREFERRED[known] ?? extra[known], host, preferred, blocked }
  const sn = typeof siteName === 'string' ? siteName.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
  if (sn && !/^https?:|\.[a-z]{2,}$/i.test(sn)) {
    const h = host.replace(/[^a-z0-9]/g, '')
    if (nameWords(sn).some((w) => h.includes(w))) return { name: sn, host, preferred, blocked }
  }
  return { name: reg, host, preferred, blocked }
}

/** Preferred sites first (stable: otherwise the answer's own citation order); blocked ones always dropped (unlike
 *  FashionTube: an excluded group's own site is never shown, even when nothing else is left); at most `max`. Letters
 *  A, B, C… in display order. */
export function orderSources<T extends { url: string; blocked?: boolean; pref?: boolean }>(list: T[], max = 6): (T & { letter: string })[] {
  const open = list.filter((s) => !s.blocked)
  const ranked = open.map((s, i) => ({ s, i })).sort((a, b) => Number(!!b.s.pref) - Number(!!a.s.pref) || a.i - b.i)
  return ranked.slice(0, max).map(({ s }, i) => ({ ...s, letter: String.fromCharCode(65 + i) }))
}

/** "2026-11-05T16:00:00+00:00" -> "2026-11-05"; nothing for missing or impossible dates (more than 2 days ahead). */
export function dateOf(v: unknown, now = Date.now()): string | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined
  const t = Date.parse(v.length === 10 ? `${v}T12:00:00Z` : v)
  if (!Number.isFinite(t) || t > now + 2 * 86_400_000 || t < Date.UTC(1990, 0, 1)) return undefined
  return new Date(t).toISOString().slice(0, 10)
}
