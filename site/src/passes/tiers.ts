// Passes: the one table. Every number of the pass system is here (answers a day, days, caps, the budget's default), so a
// change is made in one place; wrangler.jsonc holds only the switch (PASSES_OPEN) and the budget (PASS_DAILY_TOKEN_BUDGET).
// Nothing is sold: a pass comes from a code the site's operator hands out or from an invitation.
//
//   tier     answers a day   lasts                     how it is given
//   free           5         -                         everyone, as before (signed in: AI_SIGNED_IN_FACTOR x, i.e. 10)
//   trial         20         7 days per invitation     a friend joins through your link: you and the friend, 7 days
//                            (the inviter's stack, the first 10 friends count)
//   friend        50         365 days                  a gift code from the operator, one account per code by default
//   org          100         365 days                  one code for a monastery or organisation, up to 300 members
//
// "Answers a day" is written against the free allowance of 5 (FREE_DAILY) and applies to each per-person AI limit in
// proportion: the curator (POST /api/agent, the /ask chat; /learn's one model call per new course counts here too, as it
// always has), POST /api/ask and "Ask about this video" (POST /api/ask-video) each get tier.daily x their own
// AI_LIMIT_<EP>_IP / 5 a day, never less than a signed-in free person gets. With the launch vars (5 each) that is 20, 50
// or 100 of each. Translations, summaries and titles keep their own per-visitor limits (they are not answers).
// A pass is counted on the account only (ai:<ET day>:<ep>:p:<user id>), not on the network: a monastery's members on one
// connection do not share one allowance. Pass holders spend from their own daily token budget, PASS_DAILY_TOKEN_BUDGET,
// not from AI_DAILY_TOKEN_BUDGET or the AI_LIMIT_<EP>_GLOBAL caps; when it is spent they have the free allowance (counted
// as for anyone signed in) for the rest of the ET day, and are told so.

export type Tier = 'free' | 'trial' | 'friend' | 'org'
export type CodeKind = 'friend' | 'org'

export type TierSpec = {
  /** order: the highest live tier applies */
  rank: number
  /** answers a day, against FREE_DAILY (see the header) */
  daily: number
  /** how long a pass lasts from the day it is given (0 = not a pass) */
  days: number
  /** codes of this kind: accounts per code unless the operator sets another number when creating it */
  maxRedemptions: number
}

export const TIERS: Record<Tier, TierSpec> = {
  free: { rank: 0, daily: 5, days: 0, maxRedemptions: 0 },
  trial: { rank: 1, daily: 20, days: 7, maxRedemptions: 0 },
  friend: { rank: 2, daily: 50, days: 365, maxRedemptions: 1 },
  org: { rank: 3, daily: 100, days: 365, maxRedemptions: 300 },
}

/** The free allowance the tiers' "answers a day" are written against (AI_LIMIT_ASK_IP and its kin at launch). */
export const FREE_DAILY = 5

/** Invitations. */
export const REFERRAL = {
  /** days of the trial tier for the friend who joins, and for the inviter per friend counted */
  daysEach: TIERS.trial.days,
  /** friends counted per inviter, ever (later ones still join, without the pass for either) */
  inviterCap: 10,
  /** invitations accepted per IP address (its /64 for IPv6) per day */
  perIpDay: 3,
  /** an invitation can be accepted this long after the account was made ("a new account") */
  newAccountMs: 24 * 3600_000,
}

/** Tokens a day (input + output) for everyone on a pass together, unless PASS_DAILY_TOKEN_BUDGET says otherwise.
 *  At most ~$1.17 a day on the configured model (see wrangler.jsonc). */
export const DEFAULT_PASS_TOKEN_BUDGET = 3_000_000

/** Codes created in one batch at most, and the admin list's length. */
export const MAX_BATCH = 200
export const MAX_DAYS = 3650
export const MAX_REDEMPTIONS = 100_000

/** The AI endpoints a pass raises (ai/guard.ts Endpoint names). */
export const PASS_ENDPOINTS = new Set(['agent', 'ask', 'ask_video'])

export const isTier = (v: unknown): v is Tier => typeof v === 'string' && Object.hasOwn(TIERS, v)
export const isCodeKind = (v: unknown): v is CodeKind => v === 'friend' || v === 'org'

/** A pass's daily limit on an endpoint: tier.daily x (the endpoint's free per-visitor limit / FREE_DAILY), rounded,
 *  never below `floor` (what the same person gets signed in without a pass). */
export function tierLimit(tier: Tier, epFree: number, floor = 0): number {
  return Math.max(floor, Math.round((TIERS[tier].daily * epFree) / FREE_DAILY))
}

// ---------------------------------------------------------------- the switch

export type PassGate = 'on' | 'preview' | 'off'
/** PASSES_OPEN: "1" on, "preview" = only for a browser that opened a page with ?pass_preview=1, anything else off. */
export function passGate(v: string | undefined | null): PassGate {
  const s = String(v ?? '').trim().toLowerCase()
  return s === '1' ? 'on' : s === 'preview' ? 'preview' : 'off'
}
/** The preview's cookie (public/app.js sets it from ?pass_preview=1; ?pass_preview=0 clears it). Read only on answers
 *  that are never cached (the pass routes, /api/me, the AI endpoints' limit replies). */
export const PASS_PREVIEW_COOKIE = 'pass_preview'

// ---------------------------------------------------------------- the highest live pass

export type PassRow = { source: string; tier: string; starts_at: number; ends_at: number; org_name: string | null }
/** The pass that applies among a person's live ones: the highest tier, then the one that lasts longest. */
export function pickPass<T extends PassRow>(rows: T[], now = Date.now()): (T & { tier: Exclude<Tier, 'free'> }) | null {
  let best: T | null = null
  for (const r of rows) {
    if (!isTier(r.tier) || r.tier === 'free' || !(r.ends_at > now)) continue
    if (!best || TIERS[r.tier as Tier].rank > TIERS[best.tier as Tier].rank || (r.tier === best.tier && r.ends_at > best.ends_at)) best = r
  }
  return best as (T & { tier: Exclude<Tier, 'free'> }) | null
}

// ---------------------------------------------------------------- codes

/** Code letters: no 0/O, 1/I/L (read aloud or copied by hand without doubt). */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const PREFIX = 'DT'

/** n uniform letters of CODE_ALPHABET (rejection sampling: no bias). */
export function randomLetters(n: number): string {
  const len = CODE_ALPHABET.length
  const max = Math.floor(256 / len) * len
  let out = ''
  const buf = new Uint8Array(n * 2)
  while (out.length < n) {
    crypto.getRandomValues(buf)
    for (const b of buf) if (b < max && out.length < n) out += CODE_ALPHABET[b % len]
  }
  return out
}
/** A new gift or organisation code, normalized: DT + 8 letters (shown DT-XXXX-XXXX). */
export const newPassCode = () => PREFIX + randomLetters(8)
/** A new invitation code, normalized: 8 letters (shown XXXX-XXXX). */
export const newInviteCode = () => randomLetters(8)

/** What someone typed or pasted (a code in any case, with dashes or spaces, or a whole /redeem/ or /i/ link) as a
 *  normalized code: A-Z and 0-9 only, 4 to 24 of them; null when it cannot be one. */
export function normCode(v: unknown): string | null {
  if (typeof v !== 'string') return null
  let s = v.trim()
  if (s.length > 200) return null
  const link = /\/(?:redeem|i)\/([^/?#\s]+)/i.exec(s)
  if (link) s = decodeURIComponent(link[1])
  s = s.normalize('NFKC').toUpperCase().replace(/[\s\-_.·]/g, '')
  return /^[A-Z0-9]{4,24}$/.test(s) ? s : null
}
/** A vanity code for an organisation as the operator gives it ("EXAMPLE", "Example-Hall"): normalized, 4 to 24 letters
 *  and digits, and not the shape of a generated code (so it never collides with one). */
export function vanityCode(v: unknown): string | null {
  const c = normCode(v)
  if (!c || /^DT[A-Z0-9]{8}$/.test(c)) return null
  return c
}
/** How a code is shown: DT-XXXX-XXXX for a generated one, XXXX-XXXX for an invitation, a vanity code as it is. */
export function showCode(code: string): string {
  if (/^DT[A-Z0-9]{8}$/.test(code)) return `DT-${code.slice(2, 6)}-${code.slice(6)}`
  if (/^[A-Z0-9]{8}$/.test(code) && [...code].every((ch) => CODE_ALPHABET.includes(ch))) return `${code.slice(0, 4)}-${code.slice(4)}`
  return code
}
/** The other forms a typed code may be stored under: someone who typed only the 8 letters of a DT- code. */
export const codeCandidates = (code: string): string[] => (/^[A-Z0-9]{8}$/.test(code) ? [code, PREFIX + code] : [code])

// ---------------------------------------------------------------- invitations: the same person twice

/** An address as one person: lower case, a +tag dropped (any domain), and for Gmail the dots too
 *  (A.da+x@googlemail.com = ada@gmail.com). Used only to compare inviter and invitee; never stored. */
export function personEmail(email: string): string {
  const e = email.trim().toLowerCase()
  const at = e.lastIndexOf('@')
  if (at < 1) return e
  let local = e.slice(0, at).replace(/\+.*$/, '')
  let domain = e.slice(at + 1)
  if (domain === 'googlemail.com') domain = 'gmail.com'
  if (domain === 'gmail.com') local = local.replace(/\./g, '')
  return `${local}@${domain}`
}

/** Whole days left until `endsAt` (rounded up: a pass ending later today has 1 day left). */
export const daysLeft = (endsAt: number, now = Date.now()) => Math.max(0, Math.ceil((endsAt - now) / 86_400_000))
