// What search engines and link previews read about a page: its canonical address, its share image, and its structured
// data (schema.org JSON-LD). Pure functions; layout.tsx puts them in the head, index.tsx fills them per page.
import { SITE_NAME } from './brand'
import { jsonForScript, thumb } from './format'
import { canonicalPath, DEFAULT_LANG, langAddress } from './params'

// ---------------------------------------------------------------- canonical address

/** origin + path + only the parameters the page reads, each as its route parses it, in a fixed order (lib/params.ts
 *  pageParams: a default value, or one the page ignores, is dropped), then ?lang= for the language the page is in when
 *  that is not English (lib/params langAddress: each language version has its own address, finding F1). Everything
 *  else (?c= on a Short, tracking parameters, a ?lang= that names no interface language) is left out. The edge-cache key
 *  is built from the same canonicalPath plus the resolved language (index.tsx), so two URLs share a stored page exactly
 *  when their route reads the same values in the same language. */
export function canonicalUrl(origin: string, here: string, lang: string = DEFAULT_LANG): string {
  return origin + langAddress(canonicalPath(here), lang)
}

/** The hreflang alternates of a page: one per interface language (its BCP 47 tag -> that version's address) and
 *  x-default, the bare address, where a visitor's own language is chosen for them (cookie, then Accept-Language). */
export function langAlternates(origin: string, here: string, langs: readonly { code: string; tag: string }[]): { hreflang: string; href: string }[] {
  const path = canonicalPath(here)
  return [...langs.map((l) => ({ hreflang: l.tag, href: origin + langAddress(path, l.code) })), { hreflang: 'x-default', href: origin + path }]
}

// ---------------------------------------------------------------- share image

export type ShareImage = { url: string; width: number; height: number; alt?: string }

/** YouTube's thumbnail files by name, and their sizes. */
const YT_SIZES: Record<string, [number, number]> = { maxresdefault: [1280, 720], sddefault: [640, 480], hqdefault: [480, 360], mqdefault: [320, 180] }
const YT_THUMB = /^https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\/([a-z]+)\.(?:jpg|webp)(?:\?[A-Za-z0-9=&_.-]*)?$/

/** A video's link-preview image: the stored thumbnail (the API's best size, e.g. maxresdefault) when it is one of
 *  YouTube's own files for this video, whose size is known; otherwise hqdefault, which every video has. */
export function videoShareImage(id: string, stored: string | null | undefined, alt?: string): ShareImage {
  const m = stored ? YT_THUMB.exec(stored) : null
  const size = m && m[1] === id ? YT_SIZES[m[2]] : undefined
  if (stored && size) return { url: stored, width: size[0], height: size[1], alt }
  return { url: thumb(id), width: 480, height: 360, alt }
}

/** A channel page's link-preview image: the channel's own picture from YouTube's image host, at 800 px (the stored copy's
 *  size; the `-c` in its options keeps it square); none for any other address (the page keeps the share card).
 *  (FashionTube 5d9aefc.) */
export function channelShareImage(stored: string | null | undefined, alt?: string): ShareImage | undefined {
  const m = stored ? /^(https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^=\s"<>]+=s)\d+((?:-[a-z0-9]+)*)$/.exec(stored) : null
  return m ? { url: `${m[1]}800${m[2]}`, width: 800, height: 800, alt } : undefined
}

// ---------------------------------------------------------------- structured data (schema.org JSON-LD)

/** ISO 8601 duration ("PT1H9M28S") from seconds; undefined when unknown. */
export function isoDuration(sec: number | null | undefined): string | undefined {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return undefined
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${r || (!h && !m) ? `${r}S` : ''}`
}

/** The JSON-LD block's text: one graph, escaped for the HTML it sits in (no "</script", "<!--" or U+2028 survives:
 *  jsonForScript writes every "<" as a JSON unicode escape). A data block is not run as script, so the CSP needs nothing
 *  for it. */
export function jsonLdText(nodes: object[]): string {
  return jsonForScript({ '@context': 'https://schema.org', '@graph': nodes })
}

export type VideoLdInput = {
  url: string // the page's canonical address
  id: string
  title: string | null
  description?: string
  published: string | null
  durationSec: number | null
  thumbnails: string[]
  channel: { name: string | null; url: string }
}

export function videoLd(v: VideoLdInput): object {
  const name = v.title ?? v.id
  return {
    '@type': 'VideoObject',
    '@id': `${v.url}#video`,
    url: v.url,
    name,
    description: v.description || name,
    thumbnailUrl: [...new Set(v.thumbnails)],
    ...(v.published ? { uploadDate: v.published } : {}),
    ...(isoDuration(v.durationSec) ? { duration: isoDuration(v.durationSec) } : {}),
    embedUrl: `https://www.youtube.com/embed/${v.id}`,
    ...(v.channel.name ? { author: { '@type': 'Organization', name: v.channel.name, url: v.channel.url } } : {}),
  }
}

export function breadcrumbLd(items: { name: string; url: string }[]): object {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: it.url })),
  }
}

/** A channel page (/c/@handle): the collection of the channel's talks here, part of the site, with the channel's
 *  picture and its YouTube address, and breadcrumbs. From the channel row the page reads anyway. (FashionTube 5d9aefc.) */
export function channelLd(origin: string, url: string, ch: { name: string; description?: string; image?: string; youtube: string }): object[] {
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#page`,
      url,
      name: ch.name,
      ...(ch.description ? { description: ch.description } : {}),
      ...(ch.image ? { image: ch.image } : {}),
      relatedLink: ch.youtube,
      isPartOf: { '@id': `${origin}/#website` },
    },
    breadcrumbLd([{ name: SITE_NAME, url: `${origin}/` }, { name: ch.name, url }]),
  ]
}

/** What an entity page is about, as schema.org has it: a teacher is a Person, a text a CreativeWork, a subject or a
 *  practice a DefinedTerm. */
const ENTITY_ABOUT: Record<string, string> = { teacher: 'Person', text: 'CreativeWork', topic: 'DefinedTerm', practice: 'DefinedTerm' }
/** Where an entity page sits: its index page's path and the type's name in the reader's language (breadcrumbs). */
const ENTITY_INDEX: Record<string, string> = { teacher: '/teachers', text: '/texts', topic: '/topics', practice: '/topics' }

/** A teacher's, text's, subject's or practice's page: the collection of talks about it, what it is about (with its
 *  name in the original language as alternateName, and the teacher's years), and breadcrumbs through its index page. */
export function entityLd(
  origin: string,
  url: string,
  e: { name: string; type: string; description?: string; alternateName?: string; index: string },
): object[] {
  const about = ENTITY_ABOUT[e.type] ?? 'Thing'
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#page`,
      url,
      name: e.name,
      ...(e.description ? { description: e.description } : {}),
      about: { '@type': about, name: e.name, ...(e.alternateName ? { alternateName: e.alternateName } : {}) },
      isPartOf: { '@id': `${origin}/#website` },
    },
    breadcrumbLd([
      { name: SITE_NAME, url: `${origin}/` },
      { name: e.index, url: `${origin}${ENTITY_INDEX[e.type] ?? '/'}` },
      { name: e.name, url },
    ]),
  ]
}

/** The home page: the site with its search (a search box in results), and the organisation behind it. */
export function homeLd(origin: string, description: string, email?: string): object[] {
  return [
    {
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      url: `${origin}/`,
      name: SITE_NAME,
      description,
      publisher: { '@id': `${origin}/#organization` },
      potentialAction: {
        '@type': 'SearchAction',
        target: { '@type': 'EntryPoint', urlTemplate: `${origin}/search?q={search_term_string}` },
        'query-input': 'required name=search_term_string',
      },
    },
    {
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: SITE_NAME,
      url: `${origin}/`,
      logo: `${origin}/brand/icon-512.png`,
      ...(email ? { email } : {}),
    },
  ]
}
