// robots.txt, served by the Worker (it was a static file) so that its Sitemap line names SITE_ORIGIN (lib/origin.ts):
// the line must be an absolute address.
import { SITE_NAME } from './brand'

const RULES = `# ${SITE_NAME}. Pages worth indexing: home, traditions, schools and content types (/c/<type>), teachers, texts, topics,
# practices, languages, series, channels, videos, about. Paged lists (?page=) stay open, and so does ?lang=<code>: it is
# the address of each interface language's version of a page (the pages say so with hreflang alternates).
# Not worth a crawler's time, and costly to compute: search results, answers, personal pages, and filtered views
# (?spoken= and ?tradition= on entity, language and search pages, ?type= on every list, ?view= on school pages, sorted
# and dated views). Those pages also say noindex, for a crawler that fetches them anyway.
User-agent: *
Disallow: /search
Disallow: /ask
Disallow: /api/
Disallow: /admin/
Disallow: /foryou
Disallow: /later
Disallow: /history
Disallow: /*?*spoken=
Disallow: /*?*tradition=
Disallow: /*?*view=
Disallow: /*?*type=
Disallow: /*?*sort=
Disallow: /*?*date=
Disallow: /*?*len=

# Link-index crawlers for SEO tools: they send no visitors.
User-agent: AhrefsBot
User-agent: SemrushBot
User-agent: MJ12bot
User-agent: DotBot
User-agent: DataForSeoBot
User-agent: Barkrowler
User-agent: BLEXBot
Disallow: /`

export const robotsTxt = (origin: string) => `${RULES}\n\nSitemap: ${origin}/sitemap.xml\n`
