import type { MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../env'
import { dirOf, makeT, matchLang, pickLang } from '../i18n'

/** Language: ?lang= (also remembered in a cookie), then cookie, then Accept-Language, then en.
 *  ?lang=<code> is the address of a language version (lib/params langAddress), kept at the edge like any page. The
 *  cookie is set on the answer after the edge cache has stored its copy (this middleware runs outside it), so the stored
 *  copy never carries anyone's Set-Cookie, and a copy served from the edge still remembers the choice. */
export const langMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const q = c.req.query('lang')
  const had = getCookie(c, 'lang')
  const lang = pickLang(q, had, c.req.header('accept-language'))
  const chosen = matchLang(q) // ?lang=zh-TW is remembered as zh-Hant
  c.set('lang', lang)
  c.set('dir', dirOf(lang))
  c.set('t', makeT(lang))
  await next()
  // Secure over https (every production request; launch audit 12-04): the cookie never travels on a plain-http request
  if (chosen && chosen !== had) setCookie(c, 'lang', chosen, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'Lax', secure: new URL(c.req.url).protocol === 'https:' })
  c.header('Vary', 'Cookie, Accept-Language', { append: true })
}
