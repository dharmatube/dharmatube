// Sign-in without a password: an email with a 6-digit code and a one-tap link (src/account/router.tsx routes).
//
//   start   a code and a link token are drawn; only their HMACs (AUTH_SECRET, the address and a per-code salt) are kept,
//           in the accounts database (auth_codes, one row per address, migrations-users/0001), for 10 minutes. A new code
//           replaces the old one. Limits per address (5 an hour, 10 a day) and per IP (20 an hour). Nothing about whether
//           the address has an account is read, so the reply is the same either way.
//   verify  a try is counted first, in one statement (tries + 1 while tries < 5 and the code is live, RETURNING the
//           digests), and only the returned row is compared, in constant time: each code gets at most 5 comparisons,
//           however many requests arrive at once. Right: the row is deleted, and the sign-in goes on only if that delete
//           removed it (a code is used once). Per IP: 60 tries an hour, 10 new accounts a day.
//   limits  counters in auth_limits: one upsert per count that returns the new value (atomic on D1's one primary), so they
//           hold under a burst. Expired codes and counters are deleted by the cron (sweepAuth).
//   session an opaque random id (32 bytes) in a cookie (__Host-dt_s: HttpOnly, Secure, SameSite=Lax, Path=/); only its
//           SHA-256 is stored (sessions.id_hash). A new id at every sign-in; the browser's old one is ended. A session
//           lasts 90 days from its last use and never more than 180 days from the sign-in.
//
// Never logged: the code, the link, the cookie, the address.
import { hmacHex, randomCode, randomToken, sameString, sha256hex } from './crypto'

export const CODE_TTL_S = 600
export const MAX_TRIES = 5
export const SESSION_DAYS = 90
export const SESSION_MS = SESSION_DAYS * 86_400_000
/** however often it is used, a session ends this long after the sign-in */
export const SESSION_MAX_MS = 180 * 86_400_000
/** last_seen / expires_at are moved at most once a day per session (one write a day per signed-in browser at most). */
export const TOUCH_MS = 86_400_000

export const LIMITS = {
  startPerEmailHour: 5,
  startPerEmailDay: 10,
  startPerIpHour: 20,
  verifyPerIpHour: 60,
  newUsersPerIpDay: 10,
  savesPerUserMinute: 20,
  /** sign-in mails a day for the whole site (UTC day; var AUTH_MAIL_DAILY_MAX): a script with solved Turnstile tokens
   *  cannot burn the sender's reputation (FashionTube's launch review 2026-11-21, D5; ported 2026-11-29) */
  mailsPerDay: 2000,
}

/** A normalized address (trimmed, lower-cased) or null. Deliberately plain: one @, a dot in the domain, no spaces. */
export function normEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  if (e.length < 6 || e.length > 254) return null
  if (!/^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/.test(e)) return null
  if (!/\.[a-z]{2,}$/.test(e) && !/\.xn--[a-z0-9-]+$/.test(e)) return null
  return e
}
/** A code as typed: digits only ("123 456", "123-456" accepted), exactly 6. */
export const normCode = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\s-]/g, '') : '').match(/^\d{6}$/)?.[0] ?? null

export const emailKey = async (email: string) => (await sha256hex(`email:${email}`)).slice(0, 40)

/** The HMAC key: the AUTH_SECRET secret; without it (local dev) a fixed key, which still never stores a code in clear. */
const DEV_HMAC_KEY = 'dharmatube-dev-only-not-a-real-key'
const keyOf = (configured: string | undefined) => (configured && configured.length >= 16 ? configured : DEV_HMAC_KEY)
const mac = (secret: string | undefined, salt: string, email: string, what: 'code' | 'link', v: string) => hmacHex(keyOf(secret), `${what}\n${salt}\n${email}\n${v}`)

// ---------------------------------------------------------------- the statements (plans checked in the tests)

export const AUTH_SQL = {
  putCode:
    'INSERT INTO auth_codes (email_hash, h, k, s, lang, exp, tries, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7) ON CONFLICT(email_hash) DO UPDATE SET h = excluded.h, k = excluded.k, s = excluded.s, lang = excluded.lang, exp = excluded.exp, tries = 0, created_at = excluded.created_at',
  // the try is counted before the comparison, and only a live code with tries left comes back
  takeTry: 'UPDATE auth_codes SET tries = tries + 1 WHERE email_hash = ?1 AND tries < ?2 AND exp > ?3 RETURNING h, k, s',
  // used once: the sign-in goes on only when this removed the row
  useCode: 'DELETE FROM auth_codes WHERE email_hash = ?1 AND h = ?2',
  bump:
    'INSERT INTO auth_limits (key, n, win, exp) VALUES (?1, 1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN auth_limits.win = excluded.win THEN auth_limits.n + 1 ELSE 1 END, win = excluded.win, exp = excluded.exp RETURNING n',
  sweepCodes: 'DELETE FROM auth_codes WHERE email_hash IN (SELECT email_hash FROM auth_codes WHERE exp < ?1 LIMIT 500)',
  sweepLimits: 'DELETE FROM auth_limits WHERE key IN (SELECT key FROM auth_limits WHERE exp < ?1 LIMIT 500)',
} as const
/** Rows one sweep statement deletes at most (the LIMIT in sweepCodes / sweepLimits). */
export const SWEEP_BATCH = 500
/** Sweep batches one cron run sends at most: a table whose batch came back full is swept again, up to this. 5,000 rows
 *  a run, 1.44 million a day, against 144,000 with one batch (FashionTube's sweep 2026-11-25: above about 6,000 visitor keys an hour,
 *  IP-keyed counters outlived what the privacy page says). */
export const SWEEP_MAX_BATCHES = 10

// ---------------------------------------------------------------- counters

const HOUR = 3_600_000
const DAY = 86_400_000
const MINUTE = 60_000

export type Count = { key: string; windowMs: number; max: number }
export type Over = { over: true; retryAfterS: number } | { over: false }

/** Counts once in each window (fixed windows, UTC) and says whether any count went past its limit. One round trip. */
export async function take(db: D1Database, counts: Count[], now = Date.now()): Promise<Over> {
  const stmts = counts.map((x) => {
    const win = Math.floor(now / x.windowMs)
    return db.prepare(AUTH_SQL.bump).bind(x.key, win, (win + 1) * x.windowMs)
  })
  const res = await db.batch<{ n: number }>(stmts)
  let retry = 0
  counts.forEach((x, i) => {
    const n = Number(res[i]?.results?.[0]?.n ?? Infinity)
    if (n > x.max) retry = Math.max(retry, Math.ceil(((Math.floor(now / x.windowMs) + 1) * x.windowMs - now) / 1000))
  })
  return retry > 0 ? { over: true, retryAfterS: retry } : { over: false }
}

export type StartLimit = { scope: 'email' | 'ip' | 'site'; retryAfterS: number }

/** Counts one code request: per IP first (a flood from one place never touches an address's allowance), then per
 *  address per hour and per day, then the site's mails of the day (only requests that would send one count there).
 *  Returns the limit that was hit, or null. */
export async function takeStart(db: D1Database, ek: string, ip: string, now = Date.now(), mailsPerDay = LIMITS.mailsPerDay): Promise<StartLimit | null> {
  const byIp = await take(db, [{ key: `s:i:h:${ip}`, windowMs: HOUR, max: LIMITS.startPerIpHour }], now)
  if (byIp.over) return { scope: 'ip', retryAfterS: byIp.retryAfterS }
  const byAddress = await take(
    db,
    [
      { key: `s:e:h:${ek}`, windowMs: HOUR, max: LIMITS.startPerEmailHour },
      { key: `s:e:d:${ek}`, windowMs: DAY, max: LIMITS.startPerEmailDay },
    ],
    now,
  )
  if (byAddress.over) return { scope: 'email', retryAfterS: byAddress.retryAfterS }
  const site = await take(db, [{ key: 's:all:d', windowMs: DAY, max: mailsPerDay }], now)
  return site.over ? { scope: 'site', retryAfterS: site.retryAfterS } : null
}

/** Counts one verify attempt per IP; over the limit = refused before anything is compared. */
export const takeVerify = (db: D1Database, ip: string, now = Date.now()) => take(db, [{ key: `v:i:h:${ip}`, windowMs: HOUR, max: LIMITS.verifyPerIpHour }], now)

/** Counts one new account per IP (only when the address had none). */
export const takeNewUser = (db: D1Database, ip: string, now = Date.now()) => take(db, [{ key: `n:i:d:${ip}`, windowMs: DAY, max: LIMITS.newUsersPerIpDay }], now)

/** Counts one save of the lists per account. */
export const takeSave = (db: D1Database, userId: string, now = Date.now()) => take(db, [{ key: `w:u:m:${userId}`, windowMs: MINUTE, max: LIMITS.savesPerUserMinute }], now)

/** The cron: expired codes and counters by their exp index, SWEEP_BATCH of each per batch; a table whose batch deleted a
 *  full SWEEP_BATCH is swept again, at most SWEEP_MAX_BATCHES batches a run (one batch when nothing is behind). Returns
 *  the rows deleted and the batches sent. */
export async function sweepAuth(db: D1Database, now = Date.now()): Promise<{ codes: number; limits: number; batches: number }> {
  const out = { codes: 0, limits: 0, batches: 0 }
  let codes = true
  let limits = true
  while ((codes || limits) && out.batches < SWEEP_MAX_BATCHES) {
    const kinds = [...(codes ? (['codes'] as const) : []), ...(limits ? (['limits'] as const) : [])]
    const res = await db.batch(kinds.map((k) => db.prepare(k === 'codes' ? AUTH_SQL.sweepCodes : AUTH_SQL.sweepLimits).bind(now)))
    out.batches++
    kinds.forEach((k, i) => {
      const n = Number(res[i]?.meta?.changes ?? 0) || 0
      out[k] += n
      if (n >= SWEEP_BATCH) return
      if (k === 'codes') codes = false
      else limits = false
    })
  }
  return out
}

// ---------------------------------------------------------------- codes

/** A fresh code and link token for this address, stored as HMACs (replacing any earlier one, its tries back to 0). */
export async function issueCode(db: D1Database, secret: string | undefined, email: string, lang: string, now = Date.now()) {
  const code = randomCode()
  const link = randomToken(24)
  const s = randomToken(12)
  const exp = now + CODE_TTL_S * 1000
  const [h, k] = await Promise.all([mac(secret, s, email, 'code', code), mac(secret, s, email, 'link', link)])
  await db.prepare(AUTH_SQL.putCode).bind(await emailKey(email), h, k, s, lang, exp, now).run()
  return { code, link, exp }
}

export type CheckResult = 'ok' | 'invalid'

/**
 * Checks a code (or a link token) for this address. The try is counted first (atomic); no live code with tries left:
 * 'invalid', with nothing compared. Right: the row is deleted, and 'ok' only if this request deleted it. Wrong, expired,
 * burned or already used: 'invalid', the same answer every time.
 */
export async function checkCode(db: D1Database, secret: string | undefined, email: string, given: { code?: string | null; link?: string | null }, now = Date.now()): Promise<CheckResult> {
  const ek = await emailKey(email)
  const rec = await db.prepare(AUTH_SQL.takeTry).bind(ek, MAX_TRIES, now).first<{ h: string; k: string; s: string }>()
  if (!rec || typeof rec.h !== 'string') return 'invalid'
  const code = given.code ? await mac(secret, rec.s, email, 'code', given.code) : ''
  const link = given.link && /^[A-Za-z0-9_-]{20,64}$/.test(given.link) ? await mac(secret, rec.s, email, 'link', given.link) : ''
  // both comparisons always run, each over two 64-character digests
  const okCode = sameString(code || '0'.repeat(64), rec.h) && !!code
  const okLink = sameString(link || '0'.repeat(64), rec.k) && !!link
  if (!okCode && !okLink) return 'invalid'
  const del = await db.prepare(AUTH_SQL.useCode).bind(ek, rec.h).run()
  return Number((del as { meta?: { changes?: number } }).meta?.changes ?? 0) === 1 ? 'ok' : 'invalid'
}

// ---------------------------------------------------------------- sessions

export const newSessionId = () => randomToken(32)
export const sessionHash = (id: string) => sha256hex(`session:${id}`)

/** When a session used now ends: 90 days on, but never past 180 days from its sign-in. */
export const sessionEnd = (createdAt: number, now = Date.now()) => Math.min(now + SESSION_MS, createdAt + SESSION_MAX_MS)
/** A session is live while both its sliding end and its absolute end are ahead. */
export const sessionLive = (s: { created_at: number; expires_at: number }, now = Date.now()) => s.expires_at > now && s.created_at + SESSION_MAX_MS > now
export const newUserId = () => `u_${randomToken(16)}`

/** __Host- needs Secure, Path=/ and no Domain: no subdomain and no plain-http page can set or overwrite it. On plain http
 *  (wrangler dev only: production is https) the cookie is dt_s, without Secure. */
export const cookieName = (secure: boolean) => (secure ? '__Host-dt_s' : 'dt_s')
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{43}$/

export function sessionCookie(id: string, secure: boolean, maxAgeS = SESSION_DAYS * 86400) {
  return `${cookieName(secure)}=${id}; Path=/; Max-Age=${maxAgeS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
}
export const clearCookie = (secure: boolean) => `${cookieName(secure)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`

/** The session id from a Cookie header (only the cookie for this scheme; anything not shaped like our ids is ignored). */
export function readSessionId(cookieHeader: string | null | undefined, secure: boolean): string | null {
  if (!cookieHeader) return null
  const name = cookieName(secure)
  for (const part of cookieHeader.split(';')) {
    const i = part.indexOf('=')
    if (i < 0 || part.slice(0, i).trim() !== name) continue
    const v = part.slice(i + 1).trim()
    if (SESSION_ID_RE.test(v)) return v
  }
  return null
}
