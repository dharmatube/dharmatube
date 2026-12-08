// Whether passes are on for this deployment, and shown to this request (PASSES_OPEN, tiers.ts passGate).
//   "1"        on: the account page's pass card, the limit card's three ways on, /redeem/<code> and /i/<code>
//   "preview"  the same, but shown only to a browser carrying the pass_preview cookie (?pass_preview=1 on any page);
//              everyone else sees the site as it was. Passes already given still apply (only preview browsers could
//              have got one).
//   off        anything else: no pass applies, nothing is shown, the pass routes answer 404. The admin route still works,
//              so codes can be made before opening.
// Passes need accounts (accountsOpen). The cookie is read only on replies that are never cached.
import type { Context } from 'hono'
import type { AppEnv } from '../env'
import { accountsOpen } from '../account/session'
import { passGate, PASS_PREVIEW_COOKIE, type PassGate } from './tiers'

type PassEnv = { PASSES_OPEN?: string; ACCOUNTS_OPEN?: string; USERS?: D1Database }

/** The deployment's switch: 'off' while accounts are closed, whatever PASSES_OPEN says. */
export const passesGate = (env: PassEnv): PassGate => (accountsOpen(env) ? passGate(env.PASSES_OPEN) : 'off')

/** Does a request carry the preview cookie? (`?pass_preview=1` on the request itself counts too, for the first page.) */
export function previewCookie(c: { req: { header(n: string): string | undefined; url: string } }): boolean {
  if (/(?:^|;\s*)pass_preview=1(?:;|$)/.test(c.req.header('cookie') ?? '')) return true
  try {
    return new URL(c.req.url).searchParams.get(PASS_PREVIEW_COOKIE) === '1'
  } catch {
    return false
  }
}

/** Shown to this request: on, or preview with the cookie. */
export function passesVisible(c: Context<AppEnv> | { env: PassEnv; req: { header(n: string): string | undefined; url: string } }): boolean {
  const g = passesGate(c.env as PassEnv)
  return g === 'on' || (g === 'preview' && previewCookie(c))
}

/** The edge cache's key part for pages that describe passes (the privacy page): '' while off. */
export const passesTag = (env: PassEnv) => (passesGate(env) === 'off' ? '' : '1')
