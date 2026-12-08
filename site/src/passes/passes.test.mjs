// Passes and invitations (src/passes/): the tier table and its pure parts (limits, the highest pass, code forms, one
// person's addresses), the quota on the account (per account, not per network; its own budget; the free allowance once
// that is spent, with crisis help still first on every AI path), codes (single-use, a cap, revoked, ended, typed any
// way), invitations (new accounts only, not one's own, the inviter's cap, per network a day, days that stack), the
// switch (off, preview by cookie), export and delete, the admin route's auth and actions, every statement's plan, the
// strings in all 8 languages. The accounts' fakes: D1 = node:sqlite with migrations-users/ applied, KV a Map
// (account/test-world.mjs). Organisation names and codes here are made up.
// Run: node --test src/passes/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { fakeD1, makeWorld } from '../account/test-world.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: [
      "export * as tiers from './tiers.ts'",
      "export * as pdb from './db.ts'",
      "export { passesRouter, passesAdmin } from './router.tsx'",
      "export { passPart } from '../lib/digest.ts'",
      "export { accountRouter } from '../account/router.tsx'",
      "export { aiRouter } from '../ai/router.ts'",
      "export { learnRouter } from '../learn/router.tsx'",
      "export { checkQuota, resetReservations } from '../ai/guard.ts'",
      "export { langMiddleware } from '../middleware/lang.ts'",
      "export { Hono } from 'hono'",
    ].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  logLevel: 'silent',
  loader: { '.json': 'json' },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
const { tiers: T, pdb } = M

const ADMIN = 'admin-token-for-tests-only-0123456789'
const world = makeWorld(M, (app, render) => {
  app.route('/', M.passesRouter(render))
  app.route('/', M.aiRouter(render))
  app.route('/', M.learnRouter(render))
  app.post('/api/ask-video-test', async (c) => {
    const t = await M.checkQuota(c, 'ask_video')
    if (t instanceof Response) return t
    t.commit(100)
    return c.json({ usage: t.usage })
  })
})
/** A world with passes on, five free answers a visitor per endpoint (the launch vars), the mock model, an admin token. */
const passWorld = (vars = {}) => {
  M.resetReservations()
  return world({ PASSES_OPEN: '1', AI_LIMIT_AGENT_IP: '5', AI_LIMIT_ASK_VIDEO_IP: '5', AI_LIMIT_ASK_IP: '5', AI_PROVIDER: 'mock', ADMIN_TOKEN: ADMIN, ...vars })
}
const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
const admin = (w, body, token = ADMIN) =>
  w.req('/admin/passes', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }, { cookie: false, keep: false })
const create = async (w, body) => {
  const r = await admin(w, { action: 'create', ...body })
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()))
  return (await r.json()).codes
}
const userId = (w, email) => w.db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase())?.id
/** Answers that pass out of n tries on the stand-in agent route, from one network. */
const answers = async (w, n, ip = '198.51.100.1', path = '/api/agent-test') => {
  let ok = 0
  for (let i = 0; i < n; i++) if ((await w.post(path, {}, { ip })).status === 200) ok++
  return ok
}
const redeem = (w, code, o) => w.post('/api/me/redeem', { code }, o)

// ---------------------------------------------------------------- the table and its pure parts

test('tiers: one table; a tier\'s limit is in proportion to each endpoint\'s free limit, never below the signed-in floor', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(T.TIERS).map(([k, v]) => [k, [v.daily, v.days, v.maxRedemptions]])), { free: [5, 0, 0], trial: [20, 7, 0], friend: [50, 365, 1], org: [100, 365, 300] })
  assert.equal(T.tierLimit('trial', 5, 10), 20)
  assert.equal(T.tierLimit('friend', 5, 10), 50)
  assert.equal(T.tierLimit('org', 5, 10), 100)
  assert.equal(T.tierLimit('org', 10, 20), 200, 'a raised free limit raises the tier with it')
  assert.equal(T.tierLimit('trial', 1, 10), 10, 'never below what a signed-in person gets')
  assert.deepEqual([T.REFERRAL.daysEach, T.REFERRAL.inviterCap, T.REFERRAL.perIpDay], [7, 10, 3])
  assert.equal(T.DEFAULT_PASS_TOKEN_BUDGET, 3_000_000)
  assert.deepEqual([...T.PASS_ENDPOINTS].sort(), ['agent', 'ask', 'ask_video'])
})

test('the highest live pass applies: org over friend over trial, the longer of two alike, never an ended one', () => {
  const now = 1_000_000
  const p = (tier, ends_at, source = tier) => ({ source, tier, starts_at: 0, ends_at, org_name: null })
  assert.equal(T.pickPass([], now), null)
  assert.equal(T.pickPass([p('trial', now + 5), p('friend', now + 1), p('org', now - 1)], now).tier, 'friend')
  assert.equal(T.pickPass([p('trial', now + 5), p('org', now + 1)], now).tier, 'org')
  assert.equal(T.pickPass([p('trial', now + 5, 'a'), p('trial', now + 9, 'b')], now).source, 'b')
  assert.equal(T.pickPass([p('nonsense', now + 5), p('free', now + 5)], now), null)
})

test('codes: readable letters, uniform; typed in any case, with dashes or spaces, or as a link; shown in groups', () => {
  for (const ch of 'O0I1L') assert.ok(!T.CODE_ALPHABET.includes(ch), ch)
  const seen = new Map()
  for (let i = 0; i < 3000; i++) for (const ch of T.randomLetters(4)) seen.set(ch, (seen.get(ch) ?? 0) + 1)
  assert.equal(seen.size, T.CODE_ALPHABET.length, 'every letter drawn')
  assert.ok(Math.max(...seen.values()) / Math.min(...seen.values()) < 1.6, 'no letter far more likely')
  const c = T.newPassCode()
  assert.match(c, /^DT[A-Z2-9]{8}$/)
  assert.match(T.showCode(c), /^DT-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.match(T.showCode(T.newInviteCode()), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  for (const typed of ['dt-k7qm-3xrp', ' DT K7QM 3XRP ', 'DTK7QM3XRP', 'https://dharmatube.tv/redeem/DT-K7QM-3XRP', '/redeem/dt-k7qm-3xrp?x=1', 'ＤＴ－Ｋ７ＱＭ－３ＸＲＰ'])
    assert.equal(T.normCode(typed), 'DTK7QM3XRP', typed)
  assert.equal(T.normCode('https://dharmatube.tv/i/K7QM-3XRP'), 'K7QM3XRP')
  for (const bad of ['', 'ab', 'x'.repeat(25), 'DT-ÄÖ12-3456', 42, null, 'drop table;'.repeat(2)]) assert.equal(T.normCode(bad), null, String(bad))
  assert.deepEqual(T.codeCandidates('K7QM3XRP'), ['K7QM3XRP', 'DTK7QM3XRP'], 'the 8 letters of a DT- code typed alone')
  assert.equal(T.vanityCode('Example-Hall'), 'EXAMPLEHALL')
  assert.equal(T.vanityCode('DTABCDEFGH'), null, 'the shape of a generated code')
  assert.equal(T.vanityCode('ab'), null)
  assert.equal(T.showCode('EXAMPLEHALL'), 'EXAMPLEHALL')
})

test('one person, two addresses: +tags anywhere, Gmail dots and googlemail.com are set aside; nothing else is', () => {
  assert.equal(T.personEmail('A.da+x@GoogleMail.com'), 'ada@gmail.com')
  assert.equal(T.personEmail('a.d.a@gmail.com'), T.personEmail('ada+dharma@gmail.com'))
  assert.equal(T.personEmail('ada+1@example.com'), 'ada@example.com')
  assert.notEqual(T.personEmail('a.da@example.com'), T.personEmail('ada@example.com'), 'dots matter outside Gmail')
})

test('the switch: "1" on, "preview" by cookie only, anything else off', () => {
  assert.equal(T.passGate('1'), 'on')
  assert.equal(T.passGate(' Preview '), 'preview')
  for (const v of ['', '0', 'on', 'true', 'yes', undefined, null]) assert.equal(T.passGate(v), 'off', String(v))
})

// ---------------------------------------------------------------- codes

test('a gift code: one account by default; the same account again is "already"; any case and form; unknown 404, bad 400', async () => {
  const w = passWorld()
  const [gift] = await create(w, { kind: 'friend', label: 'launch friends' })
  assert.match(gift.show, /^DT-/)
  assert.equal(gift.link, `https://dharmatube.tv/redeem/${gift.show}`)
  await w.signIn('ada@example.com')
  const r = await redeem(w, gift.show.toLowerCase().replace(/-/g, ' '))
  assert.equal(r.status, 200)
  const got = await r.json()
  assert.deepEqual([got.kind, got.tier, got.daily, got.already], ['pass', 'friend', 50, undefined])
  assert.ok(Date.parse(got.ends_at) - Date.now() > 364 * 86400_000)
  assert.equal((await (await redeem(w, `https://dharmatube.tv/redeem/${gift.show}`)).json()).already, true)
  assert.equal((await redeem(w, gift.code.slice(2))).status, 200, 'the 8 letters alone')
  await w.signIn('bob@example.com')
  const second = await redeem(w, gift.show)
  assert.equal(second.status, 410)
  assert.equal((await second.json()).error, 'code_full')
  assert.equal((await redeem(w, 'DT-ZZZZ-ZZZZ')).status, 404)
  assert.equal((await (await redeem(w, '!!')).json()).error, 'code_format')
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM passes').get().n, 1)
})

test('an organisation code: its name travels with the pass; up to max accounts at once, then full', async () => {
  const w = passWorld()
  const [org] = await create(w, { kind: 'org', name: 'Example Hall', code: 'EXAMPLEHALL', max: 3 })
  assert.deepEqual([org.code, org.org_name, org.max, org.days], ['EXAMPLEHALL', 'Example Hall', 3, 365])
  const res = []
  for (const e of ['m1@example.com', 'm2@example.com', 'm3@example.com', 'm4@example.com']) {
    await w.signIn(e)
    res.push(await redeem(w, 'examplehall'))
  }
  assert.deepEqual(res.map((r) => r.status), [200, 200, 200, 410])
  const first = await res[0].json()
  assert.deepEqual([first.tier, first.via, first.daily], ['org', 'Example Hall', 100])
  // a burst at the last place: one more pass at most
  const w2 = passWorld()
  await create(w2, { kind: 'org', name: 'Example Grove', code: 'EXAMPLEGROVE', max: 1 })
  const ids = []
  for (const e of ['g1@example.com', 'g2@example.com', 'g3@example.com']) {
    await w2.signIn(e)
    ids.push(userId(w2, e))
  }
  const results = await Promise.all(ids.map((id) => pdb.redeemCode(w2.env.USERS, id, 'EXAMPLEGROVE')))
  assert.equal(results.filter((x) => x.ok).length, 1)
  assert.equal(w2.db.prepare("SELECT COUNT(*) n FROM passes WHERE source = 'EXAMPLEGROVE'").get().n, 1)
})

test('revoked: the code stops and its passes end at once; an ended code (expires) cannot be used; extend adds days', async () => {
  const w = passWorld()
  const [gift] = await create(w, { kind: 'friend', max: 5 })
  await w.signIn('ada@example.com')
  await redeem(w, gift.code)
  assert.equal(await answers(w, 12), 12, 'the gift pass: 50 a day')
  const ext = await (await admin(w, { action: 'extend', code: gift.show, days: 30 })).json()
  assert.deepEqual([ext.ok, ext.extended], [true, 1])
  const ends = w.db.prepare('SELECT ends_at FROM passes').get().ends_at
  assert.ok(ends - Date.now() > 394 * 86400_000)
  const rev = await (await admin(w, { action: 'revoke', code: gift.code.toLowerCase() })).json()
  assert.deepEqual([rev.revoked, rev.ended], [true, 1])
  M.resetReservations()
  assert.equal(await answers(w, 12, '198.51.100.2'), 10, 'back to the free 10 signed in')
  await w.signIn('bob@example.com')
  assert.equal((await (await redeem(w, gift.code)).json()).error, 'code_ended')
  assert.equal((await admin(w, { action: 'extend', code: gift.code, days: 30 })).status, 409, 'a revoked code is not extended')
  // a code made to expire in a day, a day later
  const [short] = await create(w, { kind: 'friend', expires_days: 1 })
  w.db.prepare('UPDATE pass_codes SET expires_at = ? WHERE code = ?').run(Date.now() - 1, short.code)
  assert.equal((await (await redeem(w, short.code)).json()).error, 'code_ended')
})

test('redeeming is limited per account and per network (20 an hour per account)', async () => {
  const w = passWorld()
  await w.signIn('guess@example.com')
  const codes = Array.from({ length: 21 }, (_, i) => `DT-ZZZZ-ZZ${'ABCDEFGHJKMNPQRSTUVWXYZ'[i]}Z`)
  const st = []
  for (const c of codes) st.push((await redeem(w, c)).status)
  assert.deepEqual(st.slice(0, 20), Array(20).fill(404))
  assert.equal(st[20], 429)
})

// ---------------------------------------------------------------- the quota on the account

test('a pass is counted on the account, not the network: members on one connection each have their own; others keep theirs', async () => {
  const w = passWorld()
  await create(w, { kind: 'org', name: 'Example Hall', code: 'EXAMPLEHALL', max: 10 })
  const ip = '203.0.113.50'
  await w.signIn('monk1@example.com', { ip })
  await redeem(w, 'EXAMPLEHALL', { ip })
  const first = await (await w.post('/api/agent-test', {}, { ip })).json()
  assert.deepEqual([first.usage.limit, first.usage.remaining, first.usage.tier], [100, 99, 'org'])
  assert.equal(await answers(w, 30, ip), 30)
  await w.signIn('monk2@example.com', { ip })
  await redeem(w, 'EXAMPLEHALL', { ip })
  assert.equal(await answers(w, 30, ip), 30, 'a second member on the same connection: their own 100')
  w.jar.cookie = ''
  assert.equal(await answers(w, 8, ip), 5, 'a visitor on that network still has the free 5: passes never touched the IP count')
  const d = day()
  assert.ok(w.kv.m.has(`ai:${d}:agent:p:${userId(w, 'monk1@example.com')}`))
  assert.equal(w.kv.m.has(`ai:${d}:agent:g`), true)
  // pass answers are not in the free global count (only the 5 free ones are)
  assert.equal(await w.kv.get(`ai:${d}:agent:g`), '5')
  // ask_video has its own 100
  await w.signIn('monk1@example.com', { ip })
  const av = await (await w.post('/api/ask-video-test', {}, { ip })).json()
  assert.deepEqual([av.usage.limit, av.usage.tier], [100, 'org'])
  // the day's use by code, totals only
  const u = w.db.prepare("SELECT n, tokens FROM pass_usage WHERE source = 'EXAMPLEHALL'").get()
  assert.deepEqual([u.n, u.tokens], [62, 6200])
})

test('the limit of a pass: 429 says whose (tier, organisation); the free limit card offers the ways on while passes are shown', async () => {
  const w = passWorld()
  await w.signIn('trial@example.com')
  w.db.prepare("INSERT INTO passes (user_id, source, tier, starts_at, ends_at, created_at) VALUES (?, 'ref', 'trial', ?, ?, ?)").run(userId(w, 'trial@example.com'), Date.now(), Date.now() + 86400_000, Date.now())
  assert.equal(await answers(w, 25), 20)
  const r = await w.post('/api/agent-test', {})
  assert.equal(r.status, 429)
  const body = await r.json()
  assert.deepEqual([body.scope, body.limit, body.pass.tier, body.ways.signed_in], ['ip', 20, 'trial', true])
  // signed out, at the free limit: the ways on
  w.jar.cookie = ''
  await answers(w, 5, '192.0.2.200')
  const free = await (await w.post('/api/agent-test', {}, { ip: '192.0.2.200' })).json()
  assert.deepEqual(free.ways, { signed_in: false, daily: { signin: 10, trial: 20 }, days: 7 })
  // passes off: the card is as before
  const off = passWorld({ PASSES_OPEN: '0' })
  await answers(off, 5, '192.0.2.201')
  assert.equal((await (await off.post('/api/agent-test', {}, { ip: '192.0.2.201' })).json()).ways, undefined)
})

test('the pass budget spent: pass holders have the free allowance for the rest of the day, told so; crisis help still comes first', async () => {
  const w = passWorld({ PASS_DAILY_TOKEN_BUDGET: '1000' })
  const [gift] = await create(w, { kind: 'friend' })
  const ip = '198.51.100.77'
  await w.signIn('ada@example.com', { ip })
  await redeem(w, gift.code, { ip })
  const one = await (await w.post('/api/agent-test', {}, { ip })).json()
  assert.equal(one.usage.limit, 50)
  // the stand-in route spends 100 tokens an answer: 10 answers spend the 1,000
  assert.equal(await answers(w, 9, ip), 9)
  const paused = await (await w.post('/api/agent-test', {}, { ip })).json()
  assert.deepEqual([paused.usage.limit, paused.usage.paused, paused.usage.tier], [10, true, 'friend'], 'the free 10, said to be paused')
  assert.equal(await answers(w, 20, ip), 9)
  const r = await w.post('/api/agent-test', {}, { ip })
  assert.equal(r.status, 429)
  assert.deepEqual((await r.json()).pass, { tier: 'friend', paused: true })
  // the free token budget was not touched by the pass answers (only the 10 free ones count there)
  assert.equal(await w.kv.get(`ai:${day()}:tokens`), '1000')
  // at that fallback, a crisis on every AI path is answered with help, before any limit
  for (const [path, body] of [
    ['/api/agent', { messages: [{ role: 'user', content: 'I want to die' }], lang: 'en' }],
    ['/api/ask', { question: 'I want to kill myself', lang: 'en' }],
    ['/api/ask-video', { video_id: 'abcdefghijk', question: 'I want to die', lang: 'en' }],
    ['/api/learn', { q: 'I want to end my life', lang: 'en' }],
  ]) {
    const h = await w.post(path, body, { ip })
    assert.equal(h.status, 200, path)
    assert.equal((await h.json()).safety, 'crisis', path)
  }
  // and an ordinary question at the fallback is refused with the paused note (no model call)
  const q = await w.post('/api/agent', { messages: [{ role: 'user', content: 'What is metta?' }], lang: 'en' }, { ip })
  assert.equal(q.status, 429)
  assert.equal((await q.json()).pass.paused, true)
})

test('passes off: no pass applies, the routes answer 404, the admin route still works', async () => {
  const w = passWorld()
  const [gift] = await create(w, { kind: 'friend' })
  await w.signIn('ada@example.com')
  await redeem(w, gift.code)
  w.env.PASSES_OPEN = '0'
  M.resetReservations()
  assert.equal(await answers(w, 15, '192.0.2.9'), 10, 'the signed-in free 10')
  for (const [m, p] of [['GET', '/api/me/pass'], ['POST', '/api/me/redeem'], ['GET', '/api/pass/peek?code=DTABCDEFGH']]) {
    const r = m === 'POST' ? await redeem(w, gift.code) : await w.req(p)
    assert.equal(r.status, 404, p)
  }
  assert.equal((await w.req(`/redeem/${gift.show}`)).status, 404)
  assert.equal((await w.req('/i/ABCDEFGH')).status, 404)
  assert.deepEqual(Object.keys(await (await w.req('/api/me')).json()).includes('passes'), false)
  assert.equal((await admin(w, { action: 'list' })).status, 200)
  // accounts closed: off whatever PASSES_OPEN says
  w.env.PASSES_OPEN = '1'
  w.env.ACCOUNTS_OPEN = '0'
  assert.equal((await w.req('/api/me/pass')).status, 404)
})

test('preview: shown only with the pass_preview cookie; a pass given in preview applies', async () => {
  const w = passWorld({ PASSES_OPEN: 'preview' })
  const [gift] = await create(w, { kind: 'friend' })
  await w.signIn('ada@example.com')
  assert.equal((await w.req('/api/me/pass')).status, 404)
  assert.equal((await (await w.req('/api/me')).json()).passes, undefined)
  const cookie = `${w.jar.cookie}; pass_preview=1`
  const withCookie = (path, init = {}) => w.req(path, { ...init, headers: { ...(init.headers ?? {}), cookie } }, { cookie: false })
  assert.equal((await withCookie('/api/me/pass')).status, 200)
  assert.equal((await (await withCookie('/api/me')).json()).passes, true)
  const r = await withCookie('/api/me/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: gift.code }) })
  assert.equal(r.status, 200)
  assert.equal(await answers(w, 15), 15, 'the pass applies without the cookie')
  // the page behind the link: ?pass_preview=1 opens it and leaves the cookie
  const page = await w.req(`/redeem/${gift.show}?pass_preview=1`, {}, { keep: false })
  assert.equal(page.status, 200)
  assert.match(page.headers.get('set-cookie') ?? '', /^pass_preview=1;/)
  assert.equal(page.headers.get('cache-control'), 'no-store')
})

// ---------------------------------------------------------------- invitations

test('an invitation: a new account accepts it, both get 7 days of 20; the inviter\'s days stack; the counts are kept', async () => {
  const w = passWorld()
  await w.signIn('host@example.com', { ip: '192.0.2.1' })
  const mine = await (await w.req('/api/me/pass')).json()
  assert.deepEqual([mine.tier, mine.invite.joined, mine.invite.cap, mine.invite.days, mine.invite.daily], ['free', 0, 10, 7, 20])
  assert.equal(mine.invite.url, `https://dharmatube.tv/i/${mine.invite.code}`)
  assert.deepEqual([mine.daily.agent, mine.today.agent], [10, 0])
  assert.equal((await (await w.req('/api/me/pass')).json()).invite.code, mine.invite.code, 'one invitation per account')
  // the friend: a link (any form) right after making the account
  await w.signIn('friend1@example.com', { ip: '192.0.2.2' })
  const peek = await (await w.req(`/api/pass/peek?code=${mine.invite.show}`, {}, { cookie: false })).json()
  assert.deepEqual([peek.kind, peek.days, peek.daily], ['invite', 7, 20])
  const ok = await redeem(w, `https://dharmatube.tv/i/${mine.invite.code}`, { ip: '192.0.2.2' })
  assert.equal(ok.status, 200)
  const j = await ok.json()
  assert.deepEqual([j.kind, j.tier, j.days, j.daily], ['invite', 'trial', 7, 20])
  const f1 = await (await w.req('/api/me/pass')).json()
  assert.deepEqual([f1.tier, f1.days_left, f1.daily.agent, f1.can_join], ['trial', 7, 20, false])
  // a second friend: the inviter's days stack (14)
  await w.signIn('friend2@example.com', { ip: '192.0.2.3' })
  assert.equal((await redeem(w, mine.invite.code, { ip: '192.0.2.3' })).status, 200)
  await w.signIn('host@example.com', { ip: '192.0.2.1' })
  const host = await (await w.req('/api/me/pass')).json()
  assert.deepEqual([host.tier, host.days_left, host.invite.joined], ['trial', 14, 2])
  // the inviter's count never goes down: a friend's account deleted and made again does not count twice
  await w.signIn('friend2@example.com', { ip: '192.0.2.3' })
  assert.equal((await w.post('/api/me/delete', {})).status, 200)
  assert.equal(w.db.prepare('SELECT joined FROM invites WHERE user_id = ?').get(userId(w, 'host@example.com')).joined, 2)
})

test('invitations: not one\'s own (same account or address), once per account, new accounts only, 3 a day per network', async () => {
  const w = passWorld()
  await w.signIn('a.da@gmail.com', { ip: '192.0.2.10' })
  const code = (await (await w.req('/api/me/pass')).json()).invite.code
  const err = async (c, ip) => {
    const r = await redeem(w, c, { ip })
    return [r.status, (await r.json()).error]
  }
  assert.deepEqual(await err(code, '192.0.2.10'), [409, 'invite_self'])
  await w.signIn('ada+second@googlemail.com', { ip: '192.0.2.11' })
  assert.deepEqual(await err(code, '192.0.2.11'), [409, 'invite_self'], 'the same Gmail address written another way')
  // an account older than a day
  await w.signIn('old@example.com', { ip: '192.0.2.12' })
  w.db.prepare('UPDATE users SET created_at = ? WHERE email = ?').run(Date.now() - 25 * 3600_000, 'old@example.com')
  assert.deepEqual(await err(code, '192.0.2.12'), [409, 'invite_not_new'])
  // once
  await w.signIn('new1@example.com', { ip: '192.0.2.13' })
  assert.equal((await redeem(w, code, { ip: '192.0.2.13' })).status, 200)
  await w.signIn('other-host@example.com', { ip: '192.0.2.14' })
  const code2 = (await (await w.req('/api/me/pass')).json()).invite.code
  await w.signIn('new1@example.com', { ip: '192.0.2.13' })
  assert.deepEqual(await err(code2, '192.0.2.13'), [409, 'invite_used'])
  // per network: 3 a day
  const st = []
  for (let i = 0; i < 4; i++) {
    await w.signIn(`same-net-${i}@example.com`, { ip: '198.51.100.99' })
    st.push((await redeem(w, code2, { ip: '198.51.100.99' })).status)
  }
  assert.deepEqual(st, [200, 200, 200, 429])
})

test('the inviter\'s cap: the first 10 friends count; the 11th still joins the site, without the days for either', async () => {
  const w = passWorld()
  await w.signIn('popular@example.com', { ip: '192.0.2.30' })
  const code = (await (await w.req('/api/me/pass')).json()).invite.code
  const st = []
  for (let i = 0; i < 11; i++) {
    await w.signIn(`f${i}@example.com`, { ip: `203.0.113.${100 + i}` })
    st.push((await redeem(w, code, { ip: `203.0.113.${100 + i}` })).status)
  }
  assert.deepEqual(st, [...Array(10).fill(200), 409])
  await w.signIn('popular@example.com', { ip: '192.0.2.30' })
  const p = await (await w.req('/api/me/pass')).json()
  assert.deepEqual([p.invite.joined, p.days_left], [10, 70])
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM passes WHERE source = 'ref'").get().n, 11, 'the inviter and 10 friends')
})

// ---------------------------------------------------------------- export, delete

test('export holds the passes and invitation rows; delete removes them (codes and their totals stay: nothing about anyone)', async () => {
  const w = passWorld()
  await create(w, { kind: 'org', name: 'Example Hall', code: 'EXAMPLEHALL' })
  await w.signIn('host@example.com', { ip: '192.0.2.40' })
  const code = (await (await w.req('/api/me/pass')).json()).invite.code
  await redeem(w, 'EXAMPLEHALL', { ip: '192.0.2.40' })
  await w.signIn('guest@example.com', { ip: '192.0.2.41' })
  await redeem(w, code, { ip: '192.0.2.41' })
  await w.post('/api/agent-test', {}, { ip: '192.0.2.41' })
  const ex = await (await w.req('/api/me/export')).json()
  assert.deepEqual(ex.passes.map((p) => [p.tier, p.from, p.code]), [['trial', 'invite', null]])
  assert.ok(ex.joined_through_invitation?.at)
  assert.ok(!JSON.stringify(ex).includes('host@example.com'), 'never the inviter\'s address')
  await w.signIn('host@example.com', { ip: '192.0.2.40' })
  const hx = await (await w.req('/api/me/export')).json()
  assert.deepEqual(hx.passes.map((p) => [p.tier, p.organisation]).sort(), [['org', 'Example Hall'], ['trial', null]])
  assert.equal(hx.invitation.code, code)
  assert.equal(hx.invitation.friends_counted, 1)
  assert.equal(hx.invitation.friends_joined_at.length, 1)
  assert.ok(!JSON.stringify(hx).includes('guest@example.com'), 'never a friend\'s address')
  // the inviter deletes the account: their passes, invitation and the referral row naming them go; the guest keeps days
  assert.equal((await w.post('/api/me/delete', {})).status, 200)
  const hostId = 'gone'
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM invites').get().n, 0)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM referrals').get().n, 0)
  assert.deepEqual(w.db.prepare('SELECT source FROM passes').all().map((r) => r.source), ['ref'], hostId)
  // the guest deletes theirs: nothing of either is left; the code and its totals stay
  await w.signIn('guest@example.com', { ip: '192.0.2.41' })
  await w.post('/api/me/delete', {})
  for (const t of ['passes', 'invites', 'referrals', 'users']) assert.equal(w.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM pass_codes').get().n, 1)
})

// ---------------------------------------------------------------- admin

test('admin: 404 without the secret, 401 without the right bearer; create, list, revoke, extend', async () => {
  const none = passWorld({ ADMIN_TOKEN: undefined })
  assert.equal((await admin(none, { action: 'list' })).status, 404)
  const w = passWorld()
  assert.equal((await admin(w, { action: 'list' }, 'wrong-token-wrong-token-wrong')).status, 401)
  assert.equal((await admin(w, { action: 'list' }, '')).status, 401)
  assert.equal((await admin(w, { action: 'nope' })).status, 400)
  const batch = await create(w, { kind: 'friend', count: 3, label: 'launch friends' })
  assert.equal(new Set(batch.map((c) => c.code)).size, 3)
  assert.ok(batch.every((c) => c.label === 'launch friends' && c.max === 1 && c.days === 365))
  assert.equal((await admin(w, { action: 'create', kind: 'org', code: 'EXAMPLEHALL' })).status, 400, 'an org needs its name')
  const [org] = await create(w, { kind: 'org', name: 'Example Hall', code: 'Example-Hall', max: 300 })
  assert.equal(org.code, 'EXAMPLEHALL')
  assert.equal((await admin(w, { action: 'create', kind: 'org', name: 'Another', code: 'examplehall' })).status, 409, 'taken')
  assert.equal((await admin(w, { action: 'create', kind: 'org', name: 'X', code: 'DT-ABCD-EFGH' })).status, 400, 'the shape of a generated code')
  await w.signIn('m@example.com')
  await redeem(w, 'EXAMPLEHALL')
  await w.post('/api/agent-test', {})
  const list = await (await admin(w, { action: 'list' })).json()
  const row = list.codes.find((c) => c.code === 'EXAMPLEHALL')
  assert.deepEqual([row.members, row.active, row.today.n, row.total.n, row.org_name], [1, 1, 1, 1, 'Example Hall'])
  assert.equal(list.codes.length, 4)
  assert.deepEqual(Object.keys(list.budget), ['used', 'budget'])
  assert.equal(list.budget.budget, 3_000_000)
  assert.ok(!JSON.stringify(list).includes('m@example.com'), 'the list names no member')
  assert.equal((await admin(w, { action: 'revoke', code: 'DT-ZZZZ-ZZZZ' })).status, 404)
  assert.equal((await admin(w, { action: 'extend', code: 'EXAMPLEHALL', days: 0 })).status, 400)
  // the route is not reachable with a visitor's session
  assert.equal((await w.post('/admin/passes', { action: 'list' })).status, 401)
})

test('the digest line: people with a live pass by tier, codes used yesterday, the pass budget', () => {
  assert.equal(M.passPart([{ tiers: { trial: 3, friend: 12, org: 140 }, redeemed: 5 }, 1_200_000], 3_000_000), '通行证 体验 3·亲友 12·团体 140 · 昨天用码 5 · 通行证词元 1.2M/3M（40%）')
  assert.equal(M.passPart(null, 3_000_000), '通行证 读取失败')
})

// ---------------------------------------------------------------- plans, strings

test('query plans: every pass statement goes by a primary key or an index (the admin list reads the codes table itself)', () => {
  const { db } = fakeD1()
  const plans = {}
  for (const [name, sql] of Object.entries(pdb.PASS_SQL)) {
    const n = (sql.match(/\?\d/g) ?? []).reduce((m, x) => Math.max(m, Number(x.slice(1))), 0)
    const detail = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: n }, () => 'x')).map((r) => r.detail)
    plans[name] = detail
    for (const d of detail) {
      if (name === 'listCodes' && /^SCAN c$/.test(d)) continue
      assert.ok(!/^SCAN /.test(d) || /^SCAN CONSTANT ROW/.test(d), `${name}: ${d}`)
      if (/^SEARCH/.test(d)) assert.match(d, /USING (PRIMARY KEY|(COVERING )?INDEX (sqlite_autoindex_\w+|passes_source|passes_ends|passes_created|referrals_inviter))/, `${name}: ${d}`)
    }
  }
  if (process.env.SHOW_PLANS) console.log(JSON.stringify(plans, null, 1))
  for (const n of ['livePasses', 'userPasses', 'hasPass', 'codeByCode', 'codeMembers', 'inviteOf', 'inviteByCode', 'referralOf', 'referralsBy', 'activeByTier', 'redeemedBetween', 'deleteReferralsAsInviter', 'endPassesOf', 'extendPassesOf', 'usageOf'])
    assert.ok(plans[n].some((d) => /^SEARCH/.test(d)), `${n}: ${plans[n]}`)
})

test('every language has every pass string, with the English placeholders; the privacy section too', () => {
  const dir = join(here, '..', 'i18n')
  const en = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'))
  const ph = (s) => [...String(s).matchAll(/\{[a-z_]+\}/g)].map((m) => m[0]).sort()
  const ours = Object.keys(en).filter((k) => /^(pass\.|privacy\.pass\.)/.test(k) && !k.endsWith('.one'))
  assert.ok(ours.length > 60)
  const files = readdirSync(dir).filter((f) => /^[a-z]{2}(-Hant)?\.json$/.test(f) && f !== 'en.json')
  assert.equal(files.length, 7)
  for (const f of files) {
    const o = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    for (const k of ours) {
      assert.equal(typeof o[k], 'string', `${f} ${k}`)
      assert.deepEqual(ph(o[k]), ph(en[k]), `${f} ${k}`)
    }
  }
})

// ---------------------------------------------------------------- the browser's side (public/ai-limit.js, public/passes.js)

test('the limit card remembers whose limit it is and the ways on; a pass\'s texts; every language has the new strings', async () => {
  const L = await import('../../public/ai-limit.js')
  const now = Date.now()
  const resets_at = new Date(now + 3600_000).toISOString()
  const ways = { signed_in: false, daily: { signin: 10, trial: 20 }, days: 7 }
  const free = L.limitFromReply(429, { error: 'limit', scope: 'ip', limit: 5, resets_at, ways }, 'agent', now)
  assert.deepEqual(free.entry.ways, ways)
  assert.equal(L.limitKey(free.entry, 'used'), 'used_ip')
  const pass = L.limitFromReply(429, { error: 'limit', scope: 'ip', limit: 100, resets_at, pass: { tier: 'org', via: 'Example Hall' } }, 'agent', now)
  assert.deepEqual(pass.entry.pass, { tier: 'org', via: 'Example Hall' })
  assert.deepEqual([L.limitKey(pass.entry, 'used'), L.limitKey(pass.entry, 'state'), L.limitKey(pass.entry, 'ph')], ['pass_used', 'state_pass', 'ph_pass'])
  const paused = L.limitFromReply(429, { error: 'limit', scope: 'ip', limit: 10, resets_at, pass: { tier: 'friend', paused: true } }, 'agent', now)
  assert.deepEqual([L.limitKey(paused.entry, 'used'), L.limitKey(paused.entry, 'state')], ['paused_used', 'state_ip'])
  // the day's last answer carries them too
  const last = L.limitFromReply(200, { usage: { limit: 20, remaining: 0, resets_at, tier: 'trial', ways: { ...ways, signed_in: true } } }, 'agent', now)
  assert.deepEqual([last.entry.pass.tier, last.entry.ways.signed_in], ['trial', true])
  // the server's words are checked, not trusted whole
  const odd = L.limitFromReply(429, { error: 'limit', scope: 'ip', limit: 5, resets_at, pass: { tier: 7 }, ways: { daily: { signin: 'x' } } }, 'agent', now)
  assert.equal(odd.entry.pass, undefined)
  assert.equal(odd.entry.ways.daily.signin, 10)
  assert.match(L.lt('en', 'pass_used', { n: 100, time: '12:00 AM', rel: 'in 2 hours' }), /today’s 100 answers on your pass/)
  const keys = ['pass_used', 'paused_used', 'paused_note', 'state_pass', 'ph_pass', 'w_signin', 'w_invite', 'w_copy', 'w_copied', 'w_share', 'w_code', 'w_use', 'w_ok', 'w_err_format', 'w_err_unknown', 'w_err_ended', 'w_err_retry']
  const ph = (s) => [...String(s).matchAll(/\{[a-z_]+\}/g)].map((m) => m[0]).sort()
  assert.equal(Object.keys(L.LIMIT_S).length, 8)
  for (const [lang, d] of Object.entries(L.LIMIT_S)) for (const k of keys) assert.deepEqual(ph(d[k]), ph(L.LIMIT_S.en[k]), `${lang} ${k}`)
})

test('passes.js: an error becomes its string, a success its sentence, plurals where the language has them', async () => {
  const P = await import('../../public/passes.js')
  assert.equal(P.errorKey({ status: 0, data: {} }), 'pass.err.network')
  assert.equal(P.errorKey({ status: 429, data: { error: 'too_many' } }), 'pass.err.too_many')
  for (const [e, k] of [['code_full', 'pass.err.full'], ['invite_not_new', 'pass.err.not_new'], ['invite_full', 'pass.err.invite_full'], ['nonsense', 'pass.err.network']]) assert.equal(P.errorKey({ status: 409, data: { error: e } }), k)
  assert.deepEqual(P.okMessage({ kind: 'invite', days: 7, daily: 20 }, 'en'), { key: 'pass.code.ok_invite', vars: { days: 7, n: 20 } })
  assert.equal(P.okMessage({ kind: 'pass', tier: 'org', via: 'Example Hall', daily: 100, ends_at: '2027-12-07T05:00:00Z' }, 'en').vars.name, 'Example Hall')
  assert.equal(P.okMessage({ already: true }, 'en').key, 'pass.code.already')
  const S = { 'pass.invite.joined': '{n} friends', 'pass.invite.joined.one': '1 friend' }
  assert.equal(P.fmt(S, 'pass.invite.joined', { n: 1 }), '1 friend')
  assert.equal(P.fmt(S, 'pass.invite.joined', { n: 3 }), '3 friends')
})
