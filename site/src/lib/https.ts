// https only: plain http goes to https with a 308 (method and body kept), and every https answer carries
// Strict-Transport-Security for a year, so a network in the middle cannot serve the site over http.
// Not for local development: wrangler dev serves plain http and tests use localhost.
// SITE_ORIGIN (the site's one address, lib/origin.ts): GET and HEAD on any other host that reaches the Worker (its
// workers.dev address, www.) answer 301 to the same path and query there, so the site is never served as a second origin
// with its own cache and itself as canonical. /admin/* and /api/* are left on every host (scripts call them on the
// workers.dev address; KEEP_ON_ANY_HOST), and so are other methods. "" or unset = off; local development is never
// redirected.
import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../env'
import { canonicalHost, KEEP_ON_ANY_HOST, LOCAL_HOST } from './origin'
export const HSTS = 'max-age=31536000'

export const httpsOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const u = new URL(c.req.url)
  const local = LOCAL_HOST.test(u.hostname)
  if (u.protocol === 'http:' && !local) {
    u.protocol = 'https:'
    return c.redirect(u.toString(), 308)
  }
  const canonical = canonicalHost(c.env)
  if (canonical && !local && u.hostname !== canonical && (c.req.method === 'GET' || c.req.method === 'HEAD') && !KEEP_ON_ANY_HOST.test(u.pathname)) {
    // the path is set on the canonical origin, never resolved against it: "//other.host/x" (a path that starts with two
    // slashes) resolved as a relative URL is another host, which made www. and the workers.dev address an open redirect
    // (launch audit 12-04; FashionTube's 4f5c2b5)
    const to = new URL(`https://${canonical}`)
    to.pathname = u.pathname
    to.search = u.search
    const res = c.redirect(to.toString(), 301)
    // www. is served over https too: it says so as well (the apex's HSTS does not cover www.; launch audit 12-04)
    if (u.protocol === 'https:') res.headers.set('Strict-Transport-Security', HSTS)
    return res
  }
  await next()
  if (u.protocol !== 'https:') return
  try {
    c.res.headers.set('Strict-Transport-Security', HSTS)
  } catch {
    // a response whose headers cannot change (passed through as it came): a copy that can
    c.res = new Response(c.res.body, c.res)
    c.res.headers.set('Strict-Transport-Security', HSTS)
  }
}
