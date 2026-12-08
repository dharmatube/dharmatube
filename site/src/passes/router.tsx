// Passes and invitations: the routes (mounted from index.tsx with app.route('/', passesRouter(render)); the admin route
// from ai/router.ts, which holds the admin check). The numbers are in tiers.ts; the queries in db.ts; the switch in
// gate.ts. Every route but the admin one answers 404 while passes are not shown to the request (gate.ts passesVisible).
//
//   GET  /api/me/pass          the signed-in person's pass: {tier, via?, ends_at?, days_left?, daily, pass_daily?, today, resets_at,
//                              paused, free, tiers, invite: {code, show, url, joined, cap, days, daily}, can_join}
//   POST /api/me/redeem        {code} (a code, or a whole /redeem/ or /i/ link) -> {ok, kind: "pass"|"invite", tier, via?,
//                              ends_at, already?} · 400 code_format · 404 code_unknown · 410 code_ended|code_full ·
//                              409 invite_self|invite_used|invite_not_new|invite_full · 429 too_many · 401 signed_out
//   GET  /api/pass/peek?code=  what a code gives, before signing in: {kind: "friend"|"org"|"invite", via?, days, daily}
//                              · 400 · 404 · 410 (per IP 60 an hour)
//   GET  /redeem/<code>        the page of a gift or organisation code, signed out too (it keeps the code through
//   GET  /i/<code>             sign-in, public/pass-page.js) · the page of an invitation
//   POST /admin/passes         bearer ADMIN_TOKEN: {action: create|list|revoke|extend, ...} (passesAdmin below)
//
// Invitations (tiers.ts REFERRAL): accepted by an account made in the last 24 hours that has not joined through one
// before; not the inviter's own (same account, or the same address once a +tag and Gmail's dots are set aside); the
// inviter's first 10 friends count (each: 7 days for both); 3 accepted per IP per day. Codes: one pass per account and
// code; a code's accounts are counted in the same statement that makes the pass.
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../env'
import { clientIp, limitsFor, nextEtMidnight, signedInLimit } from '../ai/guard'
import { aiEnv, numVar } from '../ai/types'
import { take } from '../account/auth'
import { userById } from '../account/db'
import { ACCOUNT_CSS, jsonBody, MAX_BODY, priv, retryAfter, sameOrigin, signedIn, type RenderPage } from '../account/router'
import { currentAccount, usersDb } from '../account/session'
import { etDay } from '../lib/format'
import { publicOrigin } from '../lib/origin'
import { acceptInvite, codeMembers, codeRow, createCodes, extendCode, inviteByCode, inviteFor, listCodes, livePasses, PASS_SQL, redeemCode, referralOf, revokeCode, type CodeRow } from './db'
import { passesVisible } from './gate'
import { codeCandidates, daysLeft, DEFAULT_PASS_TOKEN_BUDGET, isCodeKind, MAX_BATCH, MAX_DAYS, MAX_REDEMPTIONS, normCode, PASS_PREVIEW_COOKIE as PASS_PREVIEW, personEmail, pickPass, REFERRAL, showCode, tierLimit, TIERS, vanityCode, type Tier } from './tiers'
import { PassPage } from './views'

type C = Context<AppEnv>
const HOUR = 3_600_000
const DAY = 86_400_000

/** The answer endpoints a person sees counts for: the curator (Ask) and questions about a talk. */
const SHOWN = ['agent', 'ask_video'] as const

/** 404 unless passes are shown to this request. */
const hidden = (c: C) => {
  if (passesVisible(c)) return null
  priv(c)
  return c.json({ error: 'not_found' }, 404)
}

/** Free and tier limits of the answer endpoints shown, for this deployment's vars. */
function limitsNow(c: C) {
  const env = aiEnv(c)
  const free = Object.fromEntries(SHOWN.map((ep) => [ep, signedInLimit(env, limitsFor(env, ep).ip)])) as Record<(typeof SHOWN)[number], number>
  const of = (tier: Tier) => Object.fromEntries(SHOWN.map((ep) => [ep, tier === 'free' ? free[ep] : tierLimit(tier, limitsFor(env, ep).ip, free[ep])])) as Record<(typeof SHOWN)[number], number>
  return { free, of }
}

/** What a code gives, as a page and the peek say it: kind, the organisation's name, days, answers a day (Ask). */
const codeFacts = (c: C, row: CodeRow) => ({ kind: row.kind, ...(row.org_name ? { via: row.org_name } : {}), days: row.days, daily: limitsNow(c).of(row.kind).agent })
const inviteFacts = (c: C) => ({ kind: 'invite' as const, days: REFERRAL.daysEach, daily: limitsNow(c).of('trial').agent })

export function passesRouter(render: RenderPage) {
  const r = new Hono<AppEnv>()
  r.use('/api/me/redeem', sameOrigin)

  // ---------------------------------------------------------------- the person's pass (account page, limit card)
  r.get('/api/me/pass', async (c) => {
    const no = hidden(c)
    if (no) return no
    const a = await signedIn(c)
    if (a instanceof Response) return a
    const env = aiEnv(c)
    const db = usersDb(c)!
    const now = Date.now()
    const day = etDay()
    const uid = a.user.id
    const [rows, invite, ref, spent] = await Promise.all([livePasses(db, uid, now), inviteFor(db, uid, now), referralOf(db, uid), env.RL.get(`ai:${day}:pass:tokens`).catch(() => null)])
    const pass = pickPass(rows, now)
    const paused = !!pass && (Number(spent ?? 0) || 0) >= numVar(env.PASS_DAILY_TOKEN_BUDGET, DEFAULT_PASS_TOKEN_BUDGET)
    const L = limitsNow(c)
    const onPass = pass && !paused
    const daily = onPass ? L.of(pass.tier) : L.free
    const counts = await Promise.all(SHOWN.map((ep) => env.RL.get(`ai:${day}:${ep}:${onPass ? 'p' : 'u'}:${uid}`).catch(() => null)))
    const today = Object.fromEntries(SHOWN.map((ep, i) => [ep, Math.min(daily[ep], Number(counts[i] ?? 0) || 0)]))
    const origin = publicOrigin(env, c.req.url)
    return c.json({
      tier: pass?.tier ?? 'free',
      ...(pass?.org_name ? { via: pass.org_name } : {}),
      ...(pass ? { ends_at: new Date(pass.ends_at).toISOString(), days_left: daysLeft(pass.ends_at, now) } : {}),
      daily,
      // the pass's own allowance (daily is what applies today: the free one while paused)
      ...(pass ? { pass_daily: L.of(pass.tier) } : {}),
      today,
      resets_at: nextEtMidnight().toISOString(),
      paused,
      free: L.free,
      tiers: { trial: L.of('trial').agent, friend: L.of('friend').agent, org: L.of('org').agent },
      passes: rows.filter((x) => x.ends_at > now).map((x) => ({ tier: x.tier, ...(x.org_name ? { via: x.org_name } : {}), ends_at: new Date(x.ends_at).toISOString(), from: x.source === 'ref' ? 'invite' : 'code' })),
      invite: { code: invite.code, show: showCode(invite.code), url: `${origin}/i/${invite.code}`, joined: invite.joined, cap: REFERRAL.inviterCap, days: REFERRAL.daysEach, daily: L.of('trial').agent },
      can_join: !ref && now - a.user.created_at < REFERRAL.newAccountMs,
    })
  })

  // ---------------------------------------------------------------- use a code (or accept an invitation)
  r.post('/api/me/redeem', async (c) => {
    const no = hidden(c)
    if (no) return no
    const a = await signedIn(c)
    if (a instanceof Response) return a
    const db = usersDb(c)!
    const body = await jsonBody(c, MAX_BODY)
    const code = normCode(body?.code)
    if (!code) return c.json({ error: 'code_format' }, 400)
    const now = Date.now()
    const uid = a.user.id
    const ip = clientIp(c)
    // tries per account and per network: codes cannot be guessed by trying many
    const lim = await take(db, [{ key: `pr:u:h:${uid}`, windowMs: HOUR, max: 20 }, { key: `pr:i:h:${ip}`, windowMs: HOUR, max: 40 }], now)
    if (lim.over) {
      retryAfter(c, lim.retryAfterS)
      return c.json({ error: 'too_many', retry_after_s: lim.retryAfterS }, 429)
    }
    const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ evt: 'pass', step: 'redeem', ...o }))
    // a code the operator made
    for (const cand of codeCandidates(code)) {
      const res = await redeemCode(db, uid, cand, now)
      if (res.ok) {
        const mine = pickPass((await livePasses(db, uid, now)).filter((x) => x.source === cand), now)
        log({ kind: res.row.kind, ok: true, already: res.already })
        return c.json({ ok: true, kind: 'pass', tier: res.row.kind, ...(res.row.org_name ? { via: res.row.org_name } : {}), ...(mine ? { ends_at: new Date(mine.ends_at).toISOString() } : {}), daily: limitsNow(c).of(res.row.kind).agent, ...(res.already ? { already: true } : {}) })
      }
      if (res.reason !== 'unknown') {
        log({ ok: false, reason: res.reason })
        return c.json({ error: `code_${res.reason}` }, 410)
      }
    }
    // an invitation
    const invite = await inviteByCode(db, code)
    if (!invite) {
      log({ ok: false, reason: 'unknown' })
      return c.json({ error: 'code_unknown' }, 404)
    }
    const inviter = invite.user_id === uid ? a.user : await userById(db, invite.user_id)
    if (!inviter) return c.json({ error: 'code_unknown' }, 404)
    if (inviter.id === uid || personEmail(inviter.email) === personEmail(a.user.email)) return c.json({ error: 'invite_self' }, 409)
    if (await referralOf(db, uid)) return c.json({ error: 'invite_used' }, 409)
    if (now - a.user.created_at > REFERRAL.newAccountMs) return c.json({ error: 'invite_not_new' }, 409)
    const perIp = await take(db, [{ key: `r:i:d:${ip}`, windowMs: DAY, max: REFERRAL.perIpDay }], now)
    if (perIp.over) {
      retryAfter(c, perIp.retryAfterS)
      return c.json({ error: 'too_many', scope: 'invite', retry_after_s: perIp.retryAfterS }, 429)
    }
    const res = await acceptInvite(db, invite, uid, now)
    log({ kind: 'invite', ok: res.ok, ...(res.ok ? {} : { reason: res.reason }) })
    if (!res.ok) return c.json({ error: res.reason === 'full' ? 'invite_full' : 'invite_used' }, 409)
    const mine = pickPass((await livePasses(db, uid, now)).filter((x) => x.source === 'ref'), now)
    return c.json({ ok: true, kind: 'invite', tier: 'trial', days: REFERRAL.daysEach, daily: limitsNow(c).of('trial').agent, ...(mine ? { ends_at: new Date(mine.ends_at).toISOString() } : {}) })
  })

  // ---------------------------------------------------------------- what a code gives (signed out too)
  r.get('/api/pass/peek', async (c) => {
    const no = hidden(c)
    if (no) return no
    priv(c)
    const db = usersDb(c)
    if (!db) return c.json({ error: 'accounts_off' }, 503)
    const code = normCode(c.req.query('code'))
    if (!code) return c.json({ error: 'code_format' }, 400)
    const lim = await take(db, [{ key: `pk:i:h:${clientIp(c)}`, windowMs: HOUR, max: 60 }])
    if (lim.over) {
      retryAfter(c, lim.retryAfterS)
      return c.json({ error: 'too_many', retry_after_s: lim.retryAfterS }, 429)
    }
    const now = Date.now()
    for (const cand of codeCandidates(code)) {
      const row = await codeRow(db, cand)
      if (!row) continue
      if (row.revoked_at != null || (row.expires_at != null && row.expires_at <= now)) return c.json({ error: 'code_ended' }, 410)
      if ((await codeMembers(db, cand)) >= row.max_redemptions) {
        // full, unless this person is one of its members (opening their own link again)
        const who = await currentAccount(c)
        const mine = who ? (await livePasses(db, who.user.id, now)).some((x) => x.source === cand) : false
        if (!mine) return c.json({ error: 'code_full' }, 410)
      }
      return c.json({ ...codeFacts(c, row), code: showCode(cand) })
    }
    if (await inviteByCode(db, code)) return c.json({ ...inviteFacts(c), code: showCode(code) })
    return c.json({ error: 'code_unknown' }, 404)
  })

  // ---------------------------------------------------------------- the pages behind the links
  const page = (kind: 'code' | 'invite') => async (c: C) => {
    const t = c.get('t')
    c.header('Cache-Control', 'no-store')
    if (!passesVisible(c)) {
      c.status(404)
      return render(c, { page: 'notfound', title: t('notfound.title'), canonical: false, noindex: true, children: <p class="muted">{t('notfound.title')}</p> }, 404)
    }
    // the preview opened by its link: the browser keeps it for the API calls the page makes
    if (new URL(c.req.url).searchParams.get(PASS_PREVIEW) === '1') c.header('Set-Cookie', `${PASS_PREVIEW}=1; Path=/; Max-Age=${30 * 86400}; SameSite=Lax`)
    const code = normCode(c.req.param('code')) ?? ''
    return render(c, {
      page: 'pass',
      nav: 'account',
      title: t(kind === 'invite' ? 'pass.page.invite_title' : 'pass.page.title'),
      noindex: true,
      canonical: false,
      head: <link rel="stylesheet" href={ACCOUNT_CSS} />,
      scripts: ['/pass-page.js'],
      children: <PassPage t={t} lang={c.get('lang')} kind={kind} code={code} shown={code ? showCode(code) : ''} />,
    })
  }
  r.get('/redeem/:code', page('code'))
  r.get('/i/:code', page('invite'))

  return r
}

// ---------------------------------------------------------------- admin

type AdminDenied = (c: C) => Promise<Response | null>
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '')
const int = (v: unknown, def: number, lo: number, hi: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : def
}

/**
 * POST /admin/passes (bearer ADMIN_TOKEN; ai/router.ts mounts it with its admin check). Body {action, ...}:
 *   create  {kind: friend|org, label?, name? (org: shown to members, required), code? (org vanity), max?, days?, count?
 *           (friend batches, at most 200), expires_days? (the code itself stops working after this many days)}
 *           -> {codes: [{code, show, link, kind, label, org_name, days, max, expires_at}]}
 *   list    {} -> {codes: [{... members, active, revoked, today: {n, tokens}, total: {n, tokens}}], invitations: {today,
 *           total}, budget: {used, budget}}
 *   revoke  {code} -> {ok, revoked, ended}  (its passes end now; the code cannot be used again)
 *   extend  {code, days} -> {ok, extended}  (every pass from it gets `days` more; an ended one from today)
 * Works whatever PASSES_OPEN says, so codes can be made before opening.
 */
export async function passesAdmin(c: C, adminDenied: AdminDenied): Promise<Response> {
  const denied = await adminDenied(c)
  if (denied) return denied
  c.header('Cache-Control', 'no-store')
  const db = usersDb(c)
  if (!db) return c.json({ error: 'accounts_off' }, 503)
  const body = (await jsonBody(c, 8 * 1024)) ?? {}
  const action = str(body.action, 20)
  const now = Date.now()
  const day = etDay()
  const origin = publicOrigin(aiEnv(c), c.req.url)
  const link = (code: string) => `${origin}/redeem/${showCode(code)}`
  const L = limitsNow(c)
  const shape = (r: CodeRow) => ({ code: r.code, show: showCode(r.code), link: link(r.code), kind: r.kind, label: r.label, org_name: r.org_name, days: r.days, daily: L.of(r.kind).agent, max: r.max_redemptions, created_at: new Date(r.created_at).toISOString(), expires_at: r.expires_at ? new Date(r.expires_at).toISOString() : null, revoked_at: r.revoked_at ? new Date(r.revoked_at).toISOString() : null })

  if (action === 'create') {
    const kind = body.kind
    if (!isCodeKind(kind)) return c.json({ error: 'bad_request', field: 'kind' }, 400)
    const name = str(body.name ?? body.org_name, 80) || null
    if (kind === 'org' && !name) return c.json({ error: 'bad_request', field: 'name' }, 400)
    const vanityRaw = body.code
    const vanity = vanityRaw == null || vanityRaw === '' ? null : vanityCode(vanityRaw)
    if (vanityRaw != null && vanityRaw !== '' && !vanity) return c.json({ error: 'bad_request', field: 'code', rule: '4-24 letters and digits, not DT + 8' }, 400)
    const count = vanity ? 1 : int(body.count, 1, 1, MAX_BATCH)
    const spec = {
      kind,
      label: str(body.label, 120) || null,
      org_name: kind === 'org' ? name : null,
      days: int(body.days, TIERS[kind].days, 1, MAX_DAYS),
      max: int(body.max ?? body.max_redemptions, TIERS[kind].maxRedemptions, 1, MAX_REDEMPTIONS),
      expires_at: body.expires_days == null || body.expires_days === '' ? null : now + int(body.expires_days, 365, 1, MAX_DAYS) * DAY,
    }
    const made = await createCodes(db, spec, { vanity, count }, now)
    if (!made) return c.json({ error: 'code_taken', code: vanity }, 409)
    console.log(JSON.stringify({ evt: 'pass', step: 'admin_create', kind, n: made.length }))
    return c.json({ codes: made.map(shape) })
  }
  if (action === 'list') {
    const env = aiEnv(c)
    const [rows, refToday, refTotal, spent] = await Promise.all([
      listCodes(db, day, now, int(body.limit, MAX_BATCH, 1, MAX_BATCH)),
      db.prepare(PASS_SQL.usageOfDay).bind('ref', day).first<{ n: number; tokens: number }>(),
      db.prepare(PASS_SQL.usageOf).bind('ref').first<{ n: number; tokens: number }>(),
      env.RL.get(`ai:${day}:pass:tokens`).catch(() => null),
    ])
    const n = (v: unknown) => Number(v ?? 0) || 0
    return c.json({
      day,
      codes: rows.map((r) => ({ ...shape(r), members: n(r.members), active: n(r.active), today: { n: n(r.today_n), tokens: n(r.today_tokens) }, total: { n: n(r.total_n), tokens: n(r.total_tokens) } })),
      invitations: { today: { n: n(refToday?.n), tokens: n(refToday?.tokens) }, total: { n: n(refTotal?.n), tokens: n(refTotal?.tokens) } },
      budget: { used: n(spent), budget: numVar(env.PASS_DAILY_TOKEN_BUDGET, DEFAULT_PASS_TOKEN_BUDGET) },
    })
  }
  if (action === 'revoke' || action === 'extend') {
    const code = normCode(body.code)
    const row = code ? (await Promise.all(codeCandidates(code).map((x) => codeRow(db, x)))).find(Boolean) : null
    if (!row) return c.json({ error: 'not_found', field: 'code' }, 404)
    if (action === 'revoke') {
      const r = await revokeCode(db, row.code, now)
      console.log(JSON.stringify({ evt: 'pass', step: 'admin_revoke', ended: r.ended }))
      return c.json({ ok: true, code: row.code, ...r })
    }
    if (row.revoked_at != null) return c.json({ error: 'revoked', code: row.code }, 409)
    const days = int(body.days, 0, 0, MAX_DAYS)
    if (!days) return c.json({ error: 'bad_request', field: 'days' }, 400)
    const r = await extendCode(db, row.code, days, now)
    console.log(JSON.stringify({ evt: 'pass', step: 'admin_extend', days, extended: r.extended }))
    return c.json({ ok: true, code: row.code, days, ...r })
  }
  return c.json({ error: 'bad_request', field: 'action', actions: ['create', 'list', 'revoke', 'extend'] }, 400)
}
