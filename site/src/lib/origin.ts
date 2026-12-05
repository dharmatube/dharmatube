// The site's one public address: SITE_ORIGIN (wrangler.jsonc vars), e.g. "https://dharmatube.tv". Every absolute URL
// the site writes (canonical, hreflang, og:url, og:image, JSON-LD, robots.txt, the sitemap, the health probe) comes
// from here, so a new domain is one line in wrangler.jsonc.
//   siteOrigin(env)        "https://dharmatube.tv" (scheme + host, no slash), or "" when unset
//   canonicalHost(env)     "dharmatube.tv", or "" when unset
//   publicOrigin(env, url) the origin to write into pages for this request: SITE_ORIGIN, except in local development
//                          (wrangler dev, tests on localhost or a private address), which writes its own origin
//   KEEP_ON_ANY_HOST       paths that are never redirected to the canonical host (lib/https.ts): /admin/* and /api/*.
//                          Scripts (pipeline/backup_r2.py, subs_publish.py, site/scripts/*) call those on whichever host
//                          they are given, the workers.dev address included, and a 301 would turn a POST into a GET.
// The workers.dev address (and www.) keeps answering: GET/HEAD of a page there is a 301 to the same path and query here.

/** A private or loopback address (wrangler dev, tests, a phone on Tailscale looking at wrangler dev). */
export const LOCAL_HOST =
  /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1|0\.0\.0\.0|.+\.localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/i

export const isLocalHost = (hostname: string) => LOCAL_HOST.test(hostname)

type OriginEnv = { SITE_ORIGIN?: string }

/** SITE_ORIGIN normalized to scheme + host ("" when unset or not a URL). */
export function siteOrigin(env: OriginEnv): string {
  const raw = (env.SITE_ORIGIN ?? '').trim()
  if (!raw) return ''
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`)
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return ''
  }
}

export const canonicalHost = (env: OriginEnv) => {
  const o = siteOrigin(env)
  return o ? new URL(o).hostname : ''
}

/** The origin written into this request's pages: SITE_ORIGIN, or the request's own in local development / when unset. */
export function publicOrigin(env: OriginEnv, url: URL | string): string {
  const u = typeof url === 'string' ? new URL(url) : url
  if (isLocalHost(u.hostname)) return u.origin
  return siteOrigin(env) || u.origin
}

/** Never redirected to the canonical host: the admin and JSON routes that scripts and old pages call. */
export const KEEP_ON_ANY_HOST = /^\/(?:admin|api)(?:\/|$)/

/** Hostnames a Turnstile token may name during the switch: the request's own, the canonical host and its www. */
export function turnstileHosts(env: OriginEnv, requestHost: string): Set<string> {
  const out = new Set([requestHost.toLowerCase()])
  const h = canonicalHost(env)
  if (h) {
    out.add(h)
    out.add(`www.${h}`)
  }
  return out
}
