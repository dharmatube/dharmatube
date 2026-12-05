import type { MiddlewareHandler } from 'hono'

/**
 * One address per page: a path that ends in "/" (/about/, /t/P/) answers 301 with the same path without it, the query
 * kept. GET and HEAD only (a POST to /mcp/ is left alone). The new address is built on this request's origin and its
 * path starts with exactly one "/", so "//other.host/" can never become a redirect to another site.
 */
export const trailingSlash: MiddlewareHandler = async (c, next) => {
  const method = c.req.method
  if (method !== 'GET' && method !== 'HEAD') return next()
  const url = new URL(c.req.url)
  if (url.pathname.length <= 1 || !url.pathname.endsWith('/')) return next()
  const path = `/${url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')}`
  return c.redirect(url.origin + path + url.search, 301)
}

/** A channel's page: /c/@handle, or /c/<channel id> when it has no handle. */
export const channelHref = (handle: string | null | undefined, id: string) =>
  handle ? `/c/@${encodeURIComponent(handle.replace(/^@/, ''))}` : `/c/${encodeURIComponent(id)}`

/** A teacher's, text's, topic's or practice's page. */
export const entityHref = (e: { type: string; slug: string }) => `/${e.type}/${encodeURIComponent(e.slug)}`
