// Every query of the pass system, on the accounts database (USERS; tables in migrations-users/0002_passes.sql). Each goes
// by a primary key or an index (plans checked in passes.test.mjs); the one exception is the admin list, which reads the
// codes table itself (a few hundred rows at most, LIMIT 200, admin only). Statements are parameter-bound; no pattern is
// built from anything a visitor sends.
import { MAX_BATCH, newInviteCode, newPassCode, REFERRAL, TIERS, type CodeKind, type PassRow } from './tiers'

export type CodeRow = {
  code: string
  kind: CodeKind
  label: string | null
  org_name: string | null
  days: number
  max_redemptions: number
  created_at: number
  expires_at: number | null
  revoked_at: number | null
}
export type InviteRow = { user_id: string; code: string; joined: number; created_at: number }

const DAY_MS = 86_400_000

export const PASS_SQL = {
  // the live passes of one person (ai/guard.ts, on each AI request of a signed-in person while passes are not off)
  livePasses:
    'SELECT p.source, p.tier, p.starts_at, p.ends_at, c.org_name FROM passes p LEFT JOIN pass_codes c ON c.code = p.source WHERE p.user_id = ?1 AND p.ends_at > ?2 AND c.revoked_at IS NULL LIMIT 20',
  userPasses: 'SELECT p.source, p.tier, p.starts_at, p.ends_at, p.created_at, c.org_name, c.kind, c.revoked_at FROM passes p LEFT JOIN pass_codes c ON c.code = p.source WHERE p.user_id = ?1 LIMIT 100',
  hasPass: 'SELECT 1 AS x FROM passes WHERE user_id = ?1 AND source = ?2',

  codeByCode: 'SELECT * FROM pass_codes WHERE code = ?1',
  codeMembers: 'SELECT COUNT(*) AS n FROM passes WHERE source = ?1',
  // one statement, so concurrent redemptions are counted one after another on D1's one primary: a pass is made only while
  // the code is live and has room; nothing happens when the person already holds one from it
  redeem:
    'INSERT INTO passes (user_id, source, tier, starts_at, ends_at, created_at) SELECT ?1, c.code, c.kind, ?3, ?3 + c.days * 86400000, ?3 FROM pass_codes c WHERE c.code = ?2 AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?3) AND (SELECT COUNT(*) FROM passes m WHERE m.source = c.code) < c.max_redemptions ON CONFLICT(user_id, source) DO NOTHING',
  insertCode:
    'INSERT INTO pass_codes (code, kind, label, org_name, days, max_redemptions, created_at, expires_at, revoked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL) ON CONFLICT(code) DO NOTHING',
  revokeCode: 'UPDATE pass_codes SET revoked_at = ?2 WHERE code = ?1 AND revoked_at IS NULL',
  endPassesOf: 'UPDATE passes SET ends_at = ?2 WHERE source = ?1 AND ends_at > ?2',
  extendCode: 'UPDATE pass_codes SET expires_at = CASE WHEN expires_at IS NULL THEN NULL ELSE MAX(expires_at, ?3) + ?2 END WHERE code = ?1 AND revoked_at IS NULL',
  extendPassesOf: 'UPDATE passes SET ends_at = MAX(ends_at, ?3) + ?2 WHERE source = ?1',
  // the admin list: the codes table itself, newest first (LIMIT), each with its members and use by index
  listCodes:
    'SELECT c.*, (SELECT COUNT(*) FROM passes p WHERE p.source = c.code) AS members, (SELECT COUNT(*) FROM passes p WHERE p.source = c.code AND p.ends_at > ?1) AS active, (SELECT n FROM pass_usage u WHERE u.source = c.code AND u.day = ?2) AS today_n, (SELECT tokens FROM pass_usage u WHERE u.source = c.code AND u.day = ?2) AS today_tokens, (SELECT SUM(n) FROM pass_usage u WHERE u.source = c.code) AS total_n, (SELECT SUM(tokens) FROM pass_usage u WHERE u.source = c.code) AS total_tokens FROM pass_codes c ORDER BY c.created_at DESC LIMIT ?3',
  usageOf: 'SELECT SUM(n) AS n, SUM(tokens) AS tokens FROM pass_usage WHERE source = ?1',
  usageOfDay: 'SELECT n, tokens FROM pass_usage WHERE source = ?1 AND day = ?2',
  addUsage:
    'INSERT INTO pass_usage (source, day, n, tokens) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(source, day) DO UPDATE SET n = pass_usage.n + excluded.n, tokens = pass_usage.tokens + excluded.tokens',

  inviteOf: 'SELECT * FROM invites WHERE user_id = ?1',
  inviteByCode: 'SELECT * FROM invites WHERE code = ?1',
  insertInvite: 'INSERT INTO invites (user_id, code, joined, created_at) VALUES (?1, ?2, 0, ?3) ON CONFLICT DO NOTHING',
  // a friend counted: only while the inviter is under the cap (the reply says whether it was)
  countJoin: 'UPDATE invites SET joined = joined + 1 WHERE user_id = ?1 AND joined < ?2 RETURNING joined',
  uncountJoin: 'UPDATE invites SET joined = joined - 1 WHERE user_id = ?1 AND joined > 0',
  referralOf: 'SELECT inviter_id, created_at FROM referrals WHERE invitee_id = ?1',
  insertReferral: 'INSERT INTO referrals (invitee_id, inviter_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(invitee_id) DO NOTHING',
  referralsBy: 'SELECT created_at FROM referrals WHERE inviter_id = ?1 LIMIT 1000',
  // trial days: a new row, or the days added after what is left (an ended row starts again from now)
  addTrial:
    "INSERT INTO passes (user_id, source, tier, starts_at, ends_at, created_at) VALUES (?1, 'ref', 'trial', ?2, ?2 + ?3, ?2) ON CONFLICT(user_id, source) DO UPDATE SET starts_at = CASE WHEN passes.ends_at < ?2 THEN ?2 ELSE passes.starts_at END, ends_at = MAX(passes.ends_at, ?2) + ?3",

  // the account's deletion (account/db.ts deleteUser runs these with its own)
  deletePasses: 'DELETE FROM passes WHERE user_id = ?1',
  deleteInvite: 'DELETE FROM invites WHERE user_id = ?1',
  deleteReferralAsInvitee: 'DELETE FROM referrals WHERE invitee_id = ?1',
  deleteReferralsAsInviter: 'DELETE FROM referrals WHERE inviter_id = ?1',

  // the daily digest (lib/digest.ts): by index ranges
  activeByTier: 'SELECT tier, COUNT(DISTINCT user_id) AS n FROM passes WHERE ends_at > ?1 GROUP BY tier',
  redeemedBetween: "SELECT COUNT(*) AS n FROM passes WHERE created_at >= ?1 AND created_at < ?2 AND source <> 'ref'",
} as const

export const livePasses = async (db: D1Database, userId: string, now = Date.now()) => (await db.prepare(PASS_SQL.livePasses).bind(userId, now).all<PassRow>()).results ?? []
export type UserPass = PassRow & { created_at: number; kind: CodeKind | null; revoked_at: number | null }
export const userPasses = async (db: D1Database, userId: string) => (await db.prepare(PASS_SQL.userPasses).bind(userId).all<UserPass>()).results ?? []

export const codeRow = (db: D1Database, code: string) => db.prepare(PASS_SQL.codeByCode).bind(code).first<CodeRow>()
export const codeMembers = async (db: D1Database, code: string) => Number((await db.prepare(PASS_SQL.codeMembers).bind(code).first<{ n: number }>())?.n ?? 0)

export type RedeemResult = { ok: true; already: boolean; row: CodeRow } | { ok: false; reason: 'unknown' | 'ended' | 'full' }

/** A pass from this code for this person: made in one statement (the code live, with room), or the reason it is not. */
export async function redeemCode(db: D1Database, userId: string, code: string, now = Date.now()): Promise<RedeemResult> {
  const row = await codeRow(db, code)
  if (!row) return { ok: false, reason: 'unknown' }
  if (await db.prepare(PASS_SQL.hasPass).bind(userId, code).first()) return { ok: true, already: true, row }
  if (row.revoked_at != null || (row.expires_at != null && row.expires_at <= now)) return { ok: false, reason: 'ended' }
  const r = await db.prepare(PASS_SQL.redeem).bind(userId, code, now).run()
  if (Number(r.meta?.changes ?? 0) === 1) return { ok: true, already: false, row }
  // nothing made: a click a moment ago made it (already), or the code filled up or ended in between
  if (await db.prepare(PASS_SQL.hasPass).bind(userId, code).first()) return { ok: true, already: true, row }
  const again = await codeRow(db, code)
  if (!again || again.revoked_at != null || (again.expires_at != null && again.expires_at <= now)) return { ok: false, reason: 'ended' }
  return { ok: false, reason: 'full' }
}

/** This person's invitation, made the first time it is asked for (a new random code; a collision draws again). */
export async function inviteFor(db: D1Database, userId: string, now = Date.now()): Promise<InviteRow> {
  const have = await db.prepare(PASS_SQL.inviteOf).bind(userId).first<InviteRow>()
  if (have) return have
  for (let i = 0; i < 5; i++) {
    const code = newInviteCode()
    // an invitation never takes a code the operator made (a vanity code may be 8 letters too)
    if (await codeRow(db, code)) continue
    await db.prepare(PASS_SQL.insertInvite).bind(userId, code, now).run()
    const got = await db.prepare(PASS_SQL.inviteOf).bind(userId).first<InviteRow>()
    if (got) return got
  }
  throw new Error('invite code: no free code after 5 draws')
}
export const inviteByCode = (db: D1Database, code: string) => db.prepare(PASS_SQL.inviteByCode).bind(code).first<InviteRow>()
export const referralOf = (db: D1Database, userId: string) => db.prepare(PASS_SQL.referralOf).bind(userId).first<{ inviter_id: string; created_at: number }>()
export async function referralsBy(db: D1Database, userId: string): Promise<number[]> {
  return ((await db.prepare(PASS_SQL.referralsBy).bind(userId).all<{ created_at: number }>()).results ?? []).map((r) => r.created_at)
}

export type JoinResult = { ok: true; joined: number } | { ok: false; reason: 'full' | 'used' }
/**
 * A friend joins through an invitation (the checks of who may are in router.tsx): the inviter's count goes up only while
 * under the cap (one statement), the friend's referral row is made only once (its primary key), then both get the
 * trial days in one batch.
 */
export async function acceptInvite(db: D1Database, invite: InviteRow, inviteeId: string, now = Date.now()): Promise<JoinResult> {
  const counted = await db.prepare(PASS_SQL.countJoin).bind(invite.user_id, REFERRAL.inviterCap).first<{ joined: number }>()
  if (!counted) return { ok: false, reason: 'full' }
  const ins = await db.prepare(PASS_SQL.insertReferral).bind(inviteeId, invite.user_id, now).run()
  if (Number(ins.meta?.changes ?? 0) !== 1) {
    await db.prepare(PASS_SQL.uncountJoin).bind(invite.user_id).run()
    return { ok: false, reason: 'used' }
  }
  const ms = REFERRAL.daysEach * DAY_MS
  await db.batch([db.prepare(PASS_SQL.addTrial).bind(invite.user_id, now, ms), db.prepare(PASS_SQL.addTrial).bind(inviteeId, now, ms)])
  return { ok: true, joined: Number(counted.joined) }
}

/** One answer given on a pass, added to its source's day (n 0 when the answer failed: its tokens still count). */
export const addUsage = (db: D1Database, source: string, day: string, n: number, tokens: number) => db.prepare(PASS_SQL.addUsage).bind(source, day, n, Math.max(0, Math.ceil(tokens))).run()

/** The pass system's rows of one person, deleted with the account (account/db.ts deleteUser). */
export const deleteStatements = (db: D1Database, userId: string) => [
  db.prepare(PASS_SQL.deletePasses).bind(userId),
  db.prepare(PASS_SQL.deleteInvite).bind(userId),
  db.prepare(PASS_SQL.deleteReferralAsInvitee).bind(userId),
  db.prepare(PASS_SQL.deleteReferralsAsInviter).bind(userId),
]

// ---------------------------------------------------------------- admin

export type NewCode = { kind: CodeKind; label: string | null; org_name: string | null; days: number; max: number; expires_at: number | null }
/** Codes made: `vanity` for one code of that exact text (null when taken), else `count` new random codes. */
export async function createCodes(db: D1Database, spec: NewCode, o: { vanity?: string | null; count?: number }, now = Date.now()): Promise<CodeRow[] | null> {
  const make = (code: string) => db.prepare(PASS_SQL.insertCode).bind(code, spec.kind, spec.label, spec.org_name, spec.days, spec.max, now, spec.expires_at)
  if (o.vanity) {
    // a vanity code must not be someone's invitation either
    if (await inviteByCode(db, o.vanity)) return null
    const r = await make(o.vanity).run()
    return Number(r.meta?.changes ?? 0) === 1 ? [(await codeRow(db, o.vanity))!] : null
  }
  const n = Math.max(1, Math.min(MAX_BATCH, o.count ?? 1))
  const codes = new Set<string>()
  while (codes.size < n) codes.add(newPassCode())
  const res = await db.batch([...codes].map(make))
  const made = [...codes].filter((_, i) => Number(res[i]?.meta?.changes ?? 0) === 1)
  return (await Promise.all(made.map((c) => codeRow(db, c)))).filter((x): x is CodeRow => !!x)
}

export type ListedCode = CodeRow & { members: number; active: number; today_n: number | null; today_tokens: number | null; total_n: number | null; total_tokens: number | null }
export async function listCodes(db: D1Database, day: string, now = Date.now(), limit = MAX_BATCH): Promise<ListedCode[]> {
  return (await db.prepare(PASS_SQL.listCodes).bind(now, day, limit).all<ListedCode>()).results ?? []
}

/** Revoke: the code cannot be used again and its passes end now. Returns whether the code was live, and the passes ended. */
export async function revokeCode(db: D1Database, code: string, now = Date.now()): Promise<{ revoked: boolean; ended: number }> {
  const [a, b] = await db.batch([db.prepare(PASS_SQL.revokeCode).bind(code, now), db.prepare(PASS_SQL.endPassesOf).bind(code, now)])
  return { revoked: Number(a?.meta?.changes ?? 0) === 1, ended: Number(b?.meta?.changes ?? 0) }
}

/** Extend: `days` more for every pass from the code (an ended one from today), and for the code's own end if it has one. */
export async function extendCode(db: D1Database, code: string, days: number, now = Date.now()): Promise<{ extended: number }> {
  const ms = days * DAY_MS
  const [, b] = await db.batch([db.prepare(PASS_SQL.extendCode).bind(code, ms, now), db.prepare(PASS_SQL.extendPassesOf).bind(code, ms, now)])
  return { extended: Number(b?.meta?.changes ?? 0) }
}

/** The digest's figures: people with a live pass at `to`, by tier, and codes used in [from, to). */
export async function digestFigures(db: D1Database, from: number, to: number) {
  const [byTier, redeemed] = await Promise.all([
    db.prepare(PASS_SQL.activeByTier).bind(to).all<{ tier: string; n: number }>(),
    db.prepare(PASS_SQL.redeemedBetween).bind(from, to).first<{ n: number }>(),
  ])
  const tiers: Record<string, number> = { trial: 0, friend: 0, org: 0 }
  for (const r of byTier.results ?? []) if (Object.hasOwn(TIERS, r.tier)) tiers[r.tier] = Number(r.n) || 0
  return { tiers, redeemed: Number(redeemed?.n ?? 0) || 0 }
}
