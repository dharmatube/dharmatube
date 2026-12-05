// Who is asking: the session cookie -> sessions (by the hash of its id) -> users (by id). Two primary-key reads on the
// accounts database (USERS), and only when the request carries our cookie: a visitor who never signed in costs nothing.
// Read once per request (kept on the context). Pages never call this: page HTML is the same for everyone (index.tsx edge
// cache); only /api/me, the account routes and the AI quota (ai/guard.ts, signed-in limit) do, and their answers are private, no-store.
import type { Context } from 'hono'
import type { AppEnv } from '../env'
import { readSessionId, sessionEnd, sessionHash, sessionLive, TOUCH_MS } from './auth'
import { deleteSession, sessionByHash, touchSession, userById, type Session, type User } from './db'

/** `renewed` = this request moved the session's end forward (to that time): /api/me sends the cookie again with it. */
export type Account = { user: User; session: Session; hash: string; renewed?: number }
type C = Context<AppEnv>

const LOOPBACK = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/
/** wrangler dev on this machine: plain http and a loopback client. In production every request comes over https from a
 *  real address (Cloudflare sets cf-connecting-ip; a client cannot make it loopback). */
export function isLocalDev(c: { req: { url: string; header(n: string): string | undefined } }): boolean {
  return new URL(c.req.url).protocol === 'http:' && LOOPBACK.test(c.req.header('cf-connecting-ip') ?? '')
}
export const isSecure = (c: { req: { url: string } }) => new URL(c.req.url).protocol === 'https:'

/** The accounts database, or null when this deployment has none (the binding missing: accounts are off). */
export const usersDb = (c: C): D1Database | null => (c.env as { USERS?: D1Database }).USERS ?? null

/** Are accounts open to visitors? Needs the switch (ACCOUNTS_OPEN "1") and the database. While they are not, no page
 *  shows an entry to them and /account answers 404: a sign-in form that cannot send its code is worse than none. */
export const accountsOpen = (env: { ACCOUNTS_OPEN?: string; USERS?: D1Database }): boolean => (env.ACCOUNTS_OPEN ?? '').trim() === '1' && !!env.USERS

/** The signed-in person, or null. Nobody is signed in while accounts are closed (accountsOpen), so nothing counts per
 *  account and no account data is read. Ended sessions (90 days unused, or 180 days after the sign-in) are deleted; a
 *  live one is moved forward at most once a day. */
export async function currentAccount(c: C): Promise<Account | null> {
  const memo = c.get('account')
  if (memo !== undefined) return memo
  const db = accountsOpen(c.env) ? usersDb(c) : null
  const id = db ? readSessionId(c.req.header('cookie'), isSecure(c)) : null
  let out: Account | null = null
  if (db && id) {
    try {
      const hash = await sessionHash(id)
      const s = await sessionByHash(db, hash)
      const now = Date.now()
      if (s && sessionLive(s, now)) {
        const user = await userById(db, s.user_id)
        if (user) {
          out = { user, session: s, hash }
          if (now - s.last_seen > TOUCH_MS) {
            const end = sessionEnd(s.created_at, now)
            out.renewed = end
            const write = touchSession(db, hash, now, end).catch((err) => console.error('session touch', String(err).slice(0, 120)))
            try {
              c.executionCtx.waitUntil(write)
            } catch {
              await write
            }
          }
        }
      } else if (s) {
        const gone = deleteSession(db, hash).catch(() => undefined)
        try {
          c.executionCtx.waitUntil(gone)
        } catch {
          await gone
        }
      }
    } catch (err) {
      // the accounts database failing must never break a page or an answer: the caller is treated as signed out
      console.error('session read', String(err).slice(0, 160))
      out = null
    }
  }
  c.set('account', out)
  return out
}
