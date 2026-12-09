// Accounts (src/account/, public/sync.js), ported from FashionTube's tests (11-29): the code flow (hashing, expiry, tries
// counted atomically in D1, used once, under a burst), the limits (start, verify, new accounts, saves) under a burst,
// sessions (cookie, fixation, sliding and absolute end, sign-out here and everywhere), the routes (closed = 404, Origin,
// https, same answer for known and unknown addresses, private no-store, export, delete), merging the lists and the hold,
// the AI limit per person (higher signed in, also counted per network), the query plans of every statement, the strings
// in all 8 languages. DharmaTube's own: follows, resume positions, learning progress, the signed-in factor.
// D1 is node:sqlite with migrations-users/ applied; KV a Map with expiry; the mail binding a recorder (test-world.mjs).
// Run: node --test src/account/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { CAPS as CLIENT_CAPS, goneAction, hashOf, mergeFollows, mergeKind, mergeList, mergeSignalMap, mergeSignals, planSync } from '../../public/sync.js'
import { fakeD1, HMAC_KEY, makeWorld, ORIGIN } from './test-world.mjs'
import { SITE_NAME } from '../lib/brand.ts'

const here = dirname(fileURLToPath(import.meta.url))
// public/continue.js is a browser module (it imports state.js, which listens for storage events): just enough of a
// browser for it to load, with no home page in it
globalThis.addEventListener ??= () => {}
globalThis.document ??= { querySelector: () => null, addEventListener() {}, dispatchEvent() {} }
const { pickContinue } = await import('../../public/continue.js')
const out = await build({
  stdin: {
    contents: [
      "export * from './auth.ts'",
      "export * from './crypto.ts'",
      "export * as db from './db.ts'",
      "export * from './sync.ts'",
      "export * from './mail.ts'",
      "export { accountRouter, sameOrigin } from './router.tsx'",
      "export { checkQuota, nextEtMidnight, ipBucket, resetReservations, signedInLimit } from '../ai/guard.ts'",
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

const world = makeWorld(M)

// ---------------------------------------------------------------- codes: hashing, expiry, tries

test('a code is 6 digits, drawn uniformly; addresses and typed codes are normalized', () => {
  const seen = new Set()
  for (let i = 0; i < 2000; i++) {
    const c = M.randomCode()
    assert.match(c, /^\d{6}$/)
    seen.add(c[0])
  }
  assert.equal(seen.size, 10) // every leading digit, zero included
  assert.equal(M.normEmail('  Ada.Lovelace+ft@Example.COM '), 'ada.lovelace+ft@example.com')
  for (const bad of ['', 'ada', 'ada@', '@example.com', 'ada@example', 'a b@example.com', 'ada@exa_mple.com', 'x'.repeat(250) + '@e.co', 42, null, 'ada@[127.0.0.1]', 'ada@example.c'])
    assert.equal(M.normEmail(bad), null, String(bad))
  assert.equal(M.normCode('123 456'), '123456')
  assert.equal(M.normCode('123-456'), '123456')
  assert.equal(M.normCode(12345), null)
  assert.equal(M.normCode('12345a'), null)
  assert.equal(M.sameString('abc', 'abc'), true)
  assert.equal(M.sameString('abc', 'abd'), false)
  assert.equal(M.sameString('abc', 'abcd'), false)
})

test('only HMACs of the code and the link are kept, in the accounts database, for 10 minutes; right = ok once, then gone', async () => {
  const { d1, db } = fakeD1()
  const { code, link } = await M.issueCode(d1, HMAC_KEY, 'ada@example.com', 'en')
  const rows = db.prepare('SELECT * FROM auth_codes').all()
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.match(row.email_hash, /^[0-9a-f]{40}$/)
  assert.ok(/^[0-9a-f]{64}$/.test(row.h) && /^[0-9a-f]{64}$/.test(row.k), 'two HMAC-SHA256 digests')
  assert.ok(!JSON.stringify(row).includes(link) && !JSON.stringify(row).includes('@') && row.h !== code, 'neither the code, the link nor the address is stored')
  assert.ok(row.exp - Date.now() <= 600_000 && row.exp - Date.now() > 590_000)
  assert.equal(row.tries, 0)
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code }), 'ok')
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code }), 'invalid') // once only
  assert.equal(db.prepare('SELECT COUNT(*) n FROM auth_codes').get().n, 0)
  // the link token works the same way, for its own address only
  const b = await M.issueCode(d1, HMAC_KEY, 'ada@example.com', 'en')
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'bob@example.com', { link: b.link }), 'invalid')
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { link: b.link }), 'ok')
})

test('every try is counted before the comparison: five wrong tries burn the code; expired = refused, nothing compared', async () => {
  const { d1, db } = fakeD1()
  const { code } = await M.issueCode(d1, HMAC_KEY, 'ada@example.com', 'en')
  const wrong = code === '000000' ? '000001' : '000000'
  for (let i = 0; i < 4; i++) assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code: wrong }), 'invalid')
  assert.equal(db.prepare('SELECT tries FROM auth_codes').get().tries, 4)
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code: wrong }), 'invalid')
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code }), 'invalid', 'even the right code')
  assert.equal(db.prepare('SELECT tries FROM auth_codes').get().tries, 5, 'a burned code is not compared again (no try counted)')
  // a new code starts again from 0 tries
  const again = await M.issueCode(d1, HMAC_KEY, 'ada@example.com', 'en')
  assert.equal(db.prepare('SELECT tries FROM auth_codes').get().tries, 0)
  // expiry
  assert.equal(await M.checkCode(d1, HMAC_KEY, 'ada@example.com', { code: again.code }, Date.now() + 601_000), 'invalid')
  // another secret (a code issued elsewhere) never matches
  const other = fakeD1()
  const o = await M.issueCode(other.d1, 'another-secret-0123456789abcdef', 'ada@example.com', 'en')
  assert.equal(await M.checkCode(other.d1, HMAC_KEY, 'ada@example.com', { code: o.code }), 'invalid')
})

test('H1: 40 wrong guesses at once, then the right code: refused; at most 5 comparisons whatever arrives together', async () => {
  const w = world()
  const email = 'victim@example.com'
  assert.equal((await w.post('/api/auth/start', { email })).status, 200)
  const right = w.codeFor(email)
  const wrong = Array.from({ length: 40 }, (_, i) => String((Number(right) + 1 + i * 7919) % 1_000_000).padStart(6, '0')).filter((c) => c !== right)
  // 40 different addresses, so no per-IP limit is what stops them
  const burst = await Promise.all(wrong.map((code, i) => w.post('/api/auth/verify', { email, code }, { ip: `198.51.100.${i + 1}`, keep: false })))
  assert.ok(burst.every((r) => r.status === 400))
  assert.equal(w.db.prepare('SELECT tries FROM auth_codes').get().tries, 5, 'only five tries were ever counted')
  const after = await w.post('/api/auth/verify', { email, code: right }, { ip: '198.51.100.200' })
  assert.equal(after.status, 400)
  assert.equal(after.headers.get('set-cookie'), null)
  // the right code inside a burst of 20 wrong ones, all at once: only five of the 21 are ever compared
  await w.post('/api/auth/start', { email: 'inburst@example.com' })
  const r2 = w.codeFor('inburst@example.com')
  const codes = [...Array.from({ length: 20 }, (_, i) => String((Number(r2) + 1 + i * 104729) % 1_000_000).padStart(6, '0')).filter((c) => c !== r2), r2]
  const res = await Promise.all(codes.map((code, i) => w.post('/api/auth/verify', { email: 'inburst@example.com', code }, { ip: `203.0.113.${i + 1}`, keep: false })))
  assert.ok(res.filter((r) => r.status === 200).length <= 1)
  // five comparisons at most: the code row is burned (tries 5), or gone because the right one was among those five
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM auth_codes WHERE tries < 5').get().n, 0)
})

test('H1: a code is used once even when the right code arrives twice at the same moment', async () => {
  const w = world()
  await w.post('/api/auth/start', { email: 'twice@example.com' })
  const code = w.codeFor('twice@example.com')
  const both = await Promise.all([1, 2].map((i) => w.post('/api/auth/verify', { email: 'twice@example.com', code }, { ip: `192.0.2.${i}`, keep: false })))
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400])
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1)
})

test('M5: limits hold under a burst: 5 codes an hour per address, 60 verifies an hour per IP, 10 new accounts a day per IP', async () => {
  const w = world()
  // 25 code requests for one address at once (from different addresses): 5 mails
  const starts = await Promise.all(Array.from({ length: 25 }, (_, i) => w.post('/api/auth/start', { email: 'flood@example.com' }, { ip: `198.51.100.${i + 1}` })))
  assert.equal(starts.filter((r) => r.status === 200).length, 5)
  assert.equal(starts.filter((r) => r.status === 429).length, 20)
  assert.equal(w.mail.sent.filter((m) => m.to === 'flood@example.com').length, 5)
  const r429 = starts.find((r) => r.status === 429)
  assert.ok(Number(r429.headers.get('retry-after')) > 0)
  // 191 verifies from one IP at once: 60 counted and compared, the rest refused before anything is read
  const many = await Promise.all(Array.from({ length: 191 }, (_, i) => w.post('/api/auth/verify', { email: 'ghost@example.com', code: String(200000 + i) }, { ip: '203.0.113.99', keep: false })))
  assert.equal(many.filter((r) => r.status === 429).length, 131)
  assert.equal(many.filter((r) => r.status === 400).length, 60)
  // 20 code requests an hour per IP, whatever the addresses
  const ipFlood = await Promise.all(Array.from({ length: 30 }, (_, i) => w.post('/api/auth/start', { email: `u${i}@example.com` }, { ip: '192.0.2.50' })))
  assert.equal(ipFlood.filter((r) => r.status === 200).length, 20)
  // 16 new accounts verified at once from one IP (codes asked from elsewhere): 10 created
  const emails = Array.from({ length: 16 }, (_, i) => `mallory+${i}@example.com`)
  for (const [i, email] of emails.entries()) assert.equal((await w.post('/api/auth/start', { email }, { ip: `192.0.2.${100 + i}` })).status, 200)
  const made = await Promise.all(emails.map((email) => w.post('/api/auth/verify', { email, code: w.codeFor(email) }, { ip: '198.18.0.1', keep: false })))
  assert.equal(made.filter((r) => r.status === 200).length, 10)
  assert.equal(made.filter((r) => r.status === 429).length, 6)
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM users WHERE email LIKE 'mallory+%'").get().n, 10)
  // and one more, in sequence, from the same IP: still refused
  await w.post('/api/auth/start', { email: 'mallory+late@example.com' }, { ip: '192.0.2.200' })
  const late = await w.post('/api/auth/verify', { email: 'mallory+late@example.com', code: w.codeFor('mallory+late@example.com') }, { ip: '198.18.0.1', keep: false })
  assert.equal(late.status, 429)
  assert.equal((await late.json()).scope, 'new_accounts')
})

test('counters: fixed windows that start again; the cron sweeps ended codes and counters by their index', async () => {
  const { d1, db } = fakeD1()
  const t0 = Date.parse('2026-11-19T15:10:00Z')
  const ek = await M.emailKey('ada@example.com')
  for (let i = 0; i < 5; i++) assert.equal(await M.takeStart(d1, ek, '1.1.1.1', t0), null)
  const lim = await M.takeStart(d1, ek, '1.1.1.1', t0)
  assert.equal(lim.scope, 'email')
  assert.equal(lim.retryAfterS, 50 * 60)
  assert.equal(await M.takeStart(d1, ek, '1.1.1.1', t0 + 3_600_000), null, 'the next hour starts again')
  // a day's cap of 10 across hours
  let refused = 0
  for (let h = 2; h < 6; h++) for (let i = 0; i < 5; i++) if (await M.takeStart(d1, ek, `9.9.9.${h}`, t0 + h * 3_600_000)) refused++
  assert.ok(refused >= 10, 'past 10 a day the address is refused')
  await M.issueCode(d1, HMAC_KEY, 'old@example.com', 'en', t0)
  assert.ok(db.prepare('SELECT COUNT(*) n FROM auth_limits').get().n > 0)
  await M.sweepAuth(d1, t0 + 3 * 86_400_000)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM auth_limits').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM auth_codes').get().n, 0)
})

test('the sweep keeps going while a batch comes back full, at most SWEEP_MAX_BATCHES batches a run; live rows stay', async () => {
  const { d1, db } = fakeD1()
  const now = Date.parse('2026-11-26T15:00:00Z')
  const { SWEEP_BATCH, SWEEP_MAX_BATCHES } = M
  assert.deepEqual([SWEEP_BATCH, SWEEP_MAX_BATCHES], [500, 10])
  const limit = db.prepare('INSERT INTO auth_limits (key, n, win, exp) VALUES (?, 1, 0, ?)')
  const code = db.prepare("INSERT INTO auth_codes (email_hash, h, k, s, lang, exp, tries, created_at) VALUES (?, 'h', 'k', 's', 'en', ?, 0, 0)")
  const fill = (n, prefix, exp) => {
    db.exec('BEGIN')
    for (let i = 0; i < n; i++) limit.run(`${prefix}:${i}`, exp)
    db.exec('COMMIT')
  }
  const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n
  // a backlog under the budget: all of it in one run, 8 batches (7 full, then 100 rows); codes stop after their first batch
  fill(3_600, 'r:v:search:198.51.100.1', now - 60_000)
  fill(25, 'live', now + 60_000)
  for (let i = 0; i < 3; i++) code.run(`e${i}`, now - 1)
  assert.deepEqual(await M.sweepAuth(d1, now), { codes: 3, limits: 3_600, batches: 8 })
  assert.deepEqual([count('auth_limits'), count('auth_codes')], [25, 0])
  // a backlog over the budget: 5,000 rows this run, the rest the next one
  fill(6_200, 'old', now - 60_000)
  assert.deepEqual(await M.sweepAuth(d1, now), { codes: 0, limits: SWEEP_BATCH * SWEEP_MAX_BATCHES, batches: SWEEP_MAX_BATCHES })
  assert.deepEqual(await M.sweepAuth(d1, now), { codes: 0, limits: 1_200, batches: 3 })
  assert.equal(count('auth_limits'), 25)
  // nothing behind: one batch, nothing deleted
  assert.deepEqual(await M.sweepAuth(d1, now), { codes: 0, limits: 0, batches: 1 })
})

// ---------------------------------------------------------------- sessions

test('the session cookie: __Host-, HttpOnly, Secure, SameSite=Lax, Path=/, 90 days; only well-formed ids are read', () => {
  const id = M.newSessionId()
  assert.match(id, M.SESSION_ID_RE)
  const c = M.sessionCookie(id, true)
  assert.ok(c.startsWith(`__Host-dt_s=${id};`))
  for (const part of ['Path=/', 'Max-Age=7776000', 'HttpOnly', 'SameSite=Lax', 'Secure']) assert.ok(c.includes(part), part)
  assert.ok(!/Domain=/i.test(c))
  assert.ok(!M.sessionCookie(id, false).includes('Secure'))
  assert.equal(M.readSessionId(`a=1; __Host-dt_s=${id}; b=2`, true), id)
  assert.equal(M.readSessionId(`dt_s=${id}`, true), null, 'https reads only the __Host- cookie')
  assert.equal(M.readSessionId(`__Host-dt_s=${id}`, false), null)
  assert.equal(M.readSessionId('__Host-dt_s=short', true), null)
  assert.equal(M.readSessionId(`__Host-dt_s=${id.slice(0, 42)}!`, true), null)
  assert.ok(M.clearCookie(true).includes('Max-Age=0'))
})

test('sign in end to end: the same reply for a new and a known address, a session cookie, /api/me private', async () => {
  const w = world()
  const first = await w.post('/api/auth/start', { email: 'new@example.com' })
  assert.equal(first.status, 200)
  const a = await first.json()
  assert.equal(w.mail.sent.length, 1)
  const m = w.mail.sent[0]
  assert.equal(m.to, 'new@example.com')
  assert.deepEqual(m.from, { email: 'noreply@dharmatube.tv', name: SITE_NAME })
  assert.match(m.subject, /^\d{6} is your DharmaTube sign-in code$/)
  assert.ok(m.html.includes(w.lastCode()) && m.text.includes(`${ORIGIN}/account#signin=new%40example.com&k=`))
  await w.signIn('known@example.com')
  w.jar.cookie = ''
  const second = await w.post('/api/auth/start', { email: 'known@example.com' })
  assert.deepEqual(await second.json(), a, 'the reply does not say whether the address has an account')
  assert.equal(second.headers.get('cache-control'), 'private, no-store')
  // sign in
  const v = await w.post('/api/auth/verify', { email: 'known@example.com', code: w.lastCode() })
  assert.equal(v.status, 200)
  assert.deepEqual(await v.json(), { ok: true, created: false })
  assert.match(w.jar.cookie, /^__Host-dt_s=[A-Za-z0-9_-]{43}$/)
  const me = await w.req('/api/me')
  assert.equal(me.headers.get('cache-control'), 'private, no-store')
  const body = await me.json()
  assert.equal(body.signed_in, true)
  assert.equal(body.email, 'known@example.com')
  assert.deepEqual(Object.keys(body).sort(), ['created_at', 'email', 'id', 'signed_in', 'sync'])
  // only the hash of the id is stored
  const rows = w.db.prepare('SELECT id_hash FROM sessions').all()
  assert.ok(rows.length >= 1 && rows.every((r) => /^[0-9a-f]{64}$/.test(r.id_hash) && !w.jar.cookie.includes(r.id_hash)))
})

test('the one-tap link signs in; a wrong code is refused; the code is never in the reply', async () => {
  const w = world()
  await w.post('/api/auth/start', { email: 'link@example.com' })
  const [, em, k] = w.lastLink()
  assert.equal((await w.post('/api/auth/verify', { email: decodeURIComponent(em), code: '999999' === w.lastCode() ? '999998' : '999999' })).status, 400)
  const r = await w.post('/api/auth/verify', { email: decodeURIComponent(em), link: k })
  assert.equal(r.status, 200)
  const text = JSON.stringify(await r.json())
  assert.ok(!text.includes(w.lastCode()))
})

test('session fixation: signing in ends the session the browser had and issues a new id', async () => {
  const w = world()
  await w.signIn('fix@example.com')
  const before = w.jar.cookie
  const n1 = w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n
  await w.signIn('fix@example.com') // the old cookie is sent along
  assert.notEqual(w.jar.cookie, before)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, n1, 'the old session was replaced, not kept')
  const oldMe = await (await w.req('/api/me', { headers: { cookie: before } }, { cookie: false, keep: false })).json()
  assert.equal(oldMe.signed_in, false)
})

test('Origin and https: state changes from other sites or over plain http are refused', async () => {
  const w = world()
  for (const [o, why] of [
    [{ origin: false }, 'no Origin'],
    [{ origin: 'https://evil.example' }, 'another site'],
    [{ origin: 'https://dharmatube.tv.evil.example' }, 'a look-alike'],
    [{ origin: 'null' }, 'an opaque origin'],
  ]) {
    const r = await w.post('/api/auth/start', { email: 'x@example.com' }, o)
    assert.equal(r.status, 403, why)
    assert.equal((await r.json()).error, 'bad_origin')
  }
  const http = await w.post('/api/auth/start', { email: 'x@example.com' }, { base: 'http://dharmatube.tv', origin: 'http://dharmatube.tv' })
  assert.equal(http.status, 403)
  assert.equal((await http.json()).error, 'https_required')
  // wrangler dev: plain http from a loopback address is allowed, and the code goes to the console when no mail binding
  const dev = world({ MAIL: undefined, AUTH_SECRET: undefined })
  const logs = []
  const log = console.log
  console.log = (...a) => logs.push(a.join(' '))
  const r = await dev.post('/api/auth/start', { email: 'dev@example.com' }, { base: 'http://dharmatube.tv', origin: 'http://dharmatube.tv', ip: '::1' })
  console.log = log
  assert.equal(r.status, 200)
  assert.equal((await r.json()).delivery, 'console')
  assert.ok(logs.some((l) => /sign-in code for dev@example\.com: \d{6}/.test(l)))
  // production without the mail binding or the secret: 503 for every address, nothing printed
  const prod = world({ MAIL: undefined })
  assert.equal((await prod.post('/api/auth/start', { email: 'p@example.com' })).status, 503)
  const noSecret = world({ AUTH_SECRET: undefined })
  assert.equal((await noSecret.post('/api/auth/start', { email: 'p@example.com' })).status, 503)
  // GET /api/me needs no Origin
  assert.equal((await w.req('/api/me', {}, { origin: false })).status, 200)
})

test('limits answer 429 with Retry-After; Turnstile is asked for when the secret is set', async () => {
  const w = world()
  for (let i = 0; i < 5; i++) assert.equal((await w.post('/api/auth/start', { email: 'busy@example.com' })).status, 200)
  const r = await w.post('/api/auth/start', { email: 'busy@example.com' })
  assert.equal(r.status, 429)
  assert.ok(Number(r.headers.get('retry-after')) > 0)
  const ts = world({ TURNSTILE_SECRET: 'x', TURNSTILE_SITE_KEY: 'site' })
  const t = await ts.post('/api/auth/start', { email: 'ts@example.com' })
  assert.equal(t.status, 403)
  assert.equal((await t.json()).error, 'turnstile_required')
})

test('sign-out ends the session; an expired session reads as signed out and is deleted', async () => {
  const w = world()
  await w.signIn('out@example.com')
  const cookie = w.jar.cookie
  const r = await w.post('/api/auth/signout', {})
  assert.equal(r.status, 200)
  assert.ok(r.headers.get('set-cookie').includes('Max-Age=0'))
  assert.equal((await (await w.req('/api/me', { headers: { cookie } }, { cookie: false, keep: false })).json()).signed_in, false)
  await w.signIn('out@example.com')
  w.db.prepare('UPDATE sessions SET expires_at = 1').run()
  assert.equal((await (await w.req('/api/me')).json()).signed_in, false)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0)
})

test('sync: lists are checked and capped by kind; export holds everything; delete removes it all, progress too', async () => {
  const w = world()
  await w.signIn('sync@example.com')
  const later = Array.from({ length: 520 }, (_, i) => ({ id: `AAAAAAAA${String(i).padStart(3, '0')}`, t: i }))
  const r = await w.post('/api/me/state', {
    kinds: {
      later: [...later, { id: 'not-an-id', t: 9e12 }],
      lang: 'zh-Hant',
      history: [{ id: 'BBBBBBBBBB1', t: 5, sec: 61.25, pos: 1234.56, dur: 3600, title: 'not kept' }],
      follows: [{ k: 'teacher:thich-nhat-hanh', t: 3 }, { k: 'tradition:theravada', t: 2 }, { k: 'series:0000a04bf613', t: 1 }, { k: 'teacher:a,b', t: 9 }, { k: 'channel:x', t: 9 }, { k: 'teacher:thich-nhat-hanh', t: 1 }],
      prefs: { rail: 'mini', theme: 'x' },
    },
  })
  assert.equal(r.status, 200)
  const st = await (await w.req('/api/me/state')).json()
  assert.equal(st.kinds.later.data.length, 500)
  assert.equal(st.kinds.later.data[0].id, 'AAAAAAAA519', 'newest first')
  assert.equal(st.kinds.lang.data, 'zh-Hant')
  assert.deepEqual(st.kinds.history.data, [{ id: 'BBBBBBBBBB1', t: 5, sec: 61.3, pos: 1234.6, dur: 3600 }], 'only ids and numbers, never a title')
  assert.deepEqual(st.kinds.follows.data.map((f) => f.k), ['teacher:thich-nhat-hanh', 'tradition:theravada', 'series:0000a04bf613'])
  assert.deepEqual(st.kinds.prefs.data, { rail: 'mini' })
  assert.equal((await w.post('/api/me/state', { kinds: { later: 'x' } })).status, 400)
  assert.equal((await w.post('/api/me/state', { kinds: { passwords: [] } })).status, 400)
  const me = await (await w.req('/api/me')).json()
  assert.deepEqual(Object.keys(me.sync).sort(), ['follows', 'history', 'lang', 'later', 'prefs'])
  // learning progress (/learn, not routed yet) is the account's too: exported and deleted with it
  const u = w.db.prepare('SELECT id FROM users').get()
  await M.db.putProgress(w.env.USERS, u.id, M.normalizeProgress({ path: 'four-noble-truths', item: 'CCCCCCCCCC1', state: 'done', pos: 90 }), Date.now()).run()
  const ex = await w.req('/api/me/export')
  assert.match(ex.headers.get('content-disposition'), /^attachment; filename="dharmatube-account-\d{4}-\d{2}-\d{2}\.json"$/)
  assert.equal(ex.headers.get('cache-control'), 'private, no-store')
  const data = await ex.json()
  assert.equal(data.account.email, 'sync@example.com')
  assert.equal(data.lists.later.data.length, 500)
  assert.deepEqual(data.learning.map((x) => [x.path, x.item, x.state]), [['four-noble-truths', 'CCCCCCCCCC1', 'done']])
  assert.equal(data.sessions.length, 1)
  assert.equal(data.sessions[0].this_browser, true)
  assert.deepEqual(Object.keys(data.sessions[0]).sort(), ['expires_at', 'last_seen', 'started_at', 'this_browser'])
  // delete: the row, lists, progress and sessions in one go; nothing is kept
  const del = await w.post('/api/me/delete', {})
  assert.equal(del.status, 200)
  assert.ok(del.headers.get('set-cookie').includes('Max-Age=0'))
  for (const t of ['users', 'sessions', 'user_state', 'learn_progress']) assert.equal(w.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t)
  assert.equal((await w.req('/api/me/state')).status, 401)
  // the same address can sign up again, as a new account with nothing in it
  await w.signIn('sync@example.com')
  assert.deepEqual((await (await w.req('/api/me/state')).json()).kinds, {})
})

test('AI limit: signed in it is AI_SIGNED_IN_FACTOR times higher, counted on the account and the network: aliases and signing out give nothing extra', async () => {
  M.resetReservations()
  const w = world({ AI_LIMIT_AGENT_IP: '5', AI_SIGNED_IN_FACTOR: '2' })
  const ip = '198.51.100.1'
  const answers = async (n = 12) => {
    let ok = 0
    for (let i = 0; i < n; i++) if ((await w.post('/api/agent-test', {}, { ip })).status === 200) ok++
    return ok
  }
  assert.equal(await answers(), 5, 'signed out: the per-visitor 5')
  await w.signIn('me+1@example.com', { ip })
  assert.equal(await answers(), 5, 'signed in on the same network: up to 10 in all')
  for (const alias of ['me+2@example.com', 'me+3@example.com']) {
    await w.signIn(alias, { ip })
    assert.equal(await answers(), 0, 'a second account on the same network adds nothing')
  }
  w.jar.cookie = ''
  assert.equal(await answers(), 0, 'signing out adds nothing')
  // on other networks the account's own count still holds it to 10
  M.resetReservations()
  const w2 = world({ AI_LIMIT_AGENT_IP: '5' })
  await w2.signIn('roam@example.com', { ip: '192.0.2.1' })
  let a = 0
  for (const net of [...Array(6).fill('192.0.2.1'), ...Array(6).fill('203.0.113.5')]) if ((await w2.post('/api/agent-test', {}, { ip: net })).status === 200) a++
  assert.equal(a, 10, 'default factor 2')
  const last = await w2.post('/api/agent-test', {}, { ip: '203.0.113.6' })
  assert.equal(last.status, 429)
  assert.equal((await last.json()).limit, 10)
  // the usage an answer reports is the signed-in limit
  M.resetReservations()
  const w3 = world({ AI_LIMIT_AGENT_IP: '5', AI_SIGNED_IN_FACTOR: '3' })
  await w3.signIn('u3@example.com', { ip: '192.0.2.9' })
  const one = await (await w3.post('/api/agent-test', {}, { ip: '192.0.2.9' })).json()
  assert.deepEqual({ limit: one.usage.limit, remaining: one.usage.remaining }, { limit: 15, remaining: 14 })
  assert.equal(M.signedInLimit({ AI_SIGNED_IN_FACTOR: '1' }, 5), 5)
  assert.equal(M.signedInLimit({}, 5), 10)
})

// ---------------------------------------------------------------- merging the lists (public/sync.js)

test('merge: union by id (follows by key), the newest entry wins with its position, watch time kept, caps 500 / 500 / 300 / 200', () => {
  const a = [{ id: 'A', t: 10 }, { id: 'B', t: 5 }]
  const b = [{ id: 'B', t: 7 }, { id: 'C', t: 1 }]
  assert.deepEqual(mergeList(a, b, 500), [{ id: 'A', t: 10 }, { id: 'B', t: 7 }, { id: 'C', t: 1 }])
  // history: the newer entry's position (where it was watched last), the longer watch time
  const h = mergeList([{ id: 'A', t: 10, sec: 30, pos: 600, dur: 3600 }], [{ id: 'A', t: 5, sec: 90, pos: 100, dur: 3600 }], 500)
  assert.deepEqual(h, [{ id: 'A', t: 10, sec: 90, pos: 600, dur: 3600 }])
  const big = Array.from({ length: 400 }, (_, i) => ({ id: `x${i}`, t: i }))
  const big2 = Array.from({ length: 400 }, (_, i) => ({ id: `y${i}`, t: i + 0.5 }))
  const m = mergeList(big, big2, CLIENT_CAPS.later)
  assert.equal(m.length, 500)
  assert.equal(m[0].id, 'y399')
  assert.deepEqual(CLIENT_CAPS, { later: 500, history: 500, signals: 300, follows: 200 })
  const s1 = { channels: { UC1: { n: 3, last: 100 } }, entities: { 'thich-nhat-hanh': { n: 1, last: 50 } } }
  const s2 = { channels: { UC1: { n: 1, last: 200 }, UC2: { n: 2, last: 10 } }, entities: {} }
  const ms = mergeSignals(s1, s2)
  assert.deepEqual(ms, { channels: { UC1: { n: 1, last: 200 }, UC2: { n: 2, last: 10 } }, entities: { 'thich-nhat-hanh': { n: 1, last: 50 } } })
  assert.deepEqual(mergeSignals(s1, ms), ms, 'idempotent')
  const many = Object.fromEntries(Array.from({ length: 310 }, (_, i) => [`k${i}`, { n: 1, last: i }]))
  assert.equal(Object.keys(mergeSignalMap(many, {}, 300)).length, 300)
  // follows: every key once, the newer time, newest first
  assert.deepEqual(mergeFollows([{ k: 'teacher:a', t: 1 }, { k: 'tradition:pan', t: 5 }], [{ k: 'teacher:a', t: 9 }, { k: 'series:abcdef', t: 2 }]), [
    { k: 'teacher:a', t: 9 },
    { k: 'tradition:pan', t: 5 },
    { k: 'series:abcdef', t: 2 },
  ])
  assert.equal(mergeFollows(Array.from({ length: 250 }, (_, i) => ({ k: `teacher:t${i}`, t: i })), []).length, 200)
  // a kind only one side has; the language and the interface choices: this browser's first
  assert.deepEqual(mergeKind('later', a, undefined), a)
  assert.deepEqual(mergeKind('later', null, b), b)
  assert.equal(mergeKind('lang', null, 'ja'), 'ja')
  assert.equal(mergeKind('lang', 'vi', 'ja'), 'vi')
  assert.deepEqual(mergeKind('prefs', {}, { rail: 'mini' }), { rail: 'mini' })
  assert.deepEqual(mergeKind('prefs', { rail: 'full' }, { rail: 'mini' }), { rail: 'full' })
})

test('two browsers: the first sign-in merges, later changes move by last write per kind', () => {
  const uid = 'u_1'
  const local = { later: [{ id: 'A', t: 1 }], history: [], signals: { channels: {}, entities: {} }, follows: [], lang: null, prefs: {} }
  assert.deepEqual(planSync(null, uid, {}, local), { first: true, pull: ['later', 'history', 'signals', 'follows', 'lang', 'prefs'], push: [] })
  assert.equal(planSync({ uid: 'u_other', kinds: {} }, uid, {}, local).first, true, 'another account in this browser merges again')
  const meta = { uid, kinds: Object.fromEntries(Object.entries(local).map(([k, v]) => [k, { at: 100, h: hashOf(v) }])) }
  assert.deepEqual(planSync(meta, uid, { later: 100, history: 100 }, local), { first: false, pull: [], push: [] }, 'in step')
  assert.deepEqual(planSync(meta, uid, { later: 200 }, local), { first: false, pull: ['later'], push: [] }, 'changed elsewhere')
  const changed = { ...local, later: [{ id: 'B', t: 2 }, ...local.later] }
  assert.deepEqual(planSync(meta, uid, { later: 100 }, changed), { first: false, pull: [], push: ['later'] }, 'changed here')
  assert.deepEqual(planSync(meta, uid, { later: 300 }, changed).pull, ['later'], 'changed on both sides: pulled, then merged and pushed')
  // what browser 1 and browser 2 end with after the first merge on each: the same lists
  const b1 = [{ id: 'A', t: 1 }, { id: 'B', t: 5 }]
  const b2 = [{ id: 'C', t: 3 }, { id: 'A', t: 4 }]
  const afterB1 = mergeKind('later', b1, undefined) // account empty: browser 1's lists go up
  const afterB2 = mergeKind('later', b2, afterB1)
  assert.deepEqual(afterB2.map((x) => x.id), ['B', 'A', 'C'])
  assert.deepEqual(mergeKind('later', afterB1, afterB2), afterB2, 'browser 1 pulls the same')
})

// ---------------------------------------------------------------- server-side checks of what is stored

test('normalizeKind keeps the browser’s shapes and caps; follow keys, positions and learning steps are checked', () => {
  assert.equal(M.normalizeKind('later', {}), null)
  assert.equal(M.normalizeKind('lang', 'x-<script>'), null)
  assert.equal(M.normalizeKind('lang', null), null)
  assert.equal(M.normalizeKind('follows', 'x'), null)
  const sig = M.normalizeKind('signals', { channels: { [`UC${'a'.repeat(22)}`]: { n: 2, last: 5 }, notachannel: { n: 1, last: 1 } }, entities: { ['x'.repeat(121)]: { n: 1, last: 1 }, 'ajahn-chah': { n: '3', last: 9 } } })
  assert.deepEqual(Object.keys(sig.channels), [`UC${'a'.repeat(22)}`])
  assert.deepEqual(sig.entities, { 'ajahn-chah': { n: 3, last: 9 } })
  // teacher slugs are in any script; traditions are the five; series ids; nothing else
  for (const k of ['teacher:ajahn-chah', 'teacher:41-й-сакья-тричен', 'teacher:18မိုင်တောရဆရာတော်', 'tradition:vajrayana', 'tradition:pan', 'series:0000a04bf613']) assert.ok(M.FOLLOW_KEY.test(k), k)
  for (const k of ['teacher:', 'teacher:a b', 'teacher:a,b', 'teacher:<x>', 'tradition:zen', 'series:x', 'channel:UC1', 'teacher:' + 'a'.repeat(121)]) assert.ok(!M.FOLLOW_KEY.test(k), k)
  const h = M.normalizeKind('history', [{ id: 'AAAAAAAAAA1', t: 1, pos: -5, dur: 1e9, sec: 'x' }])
  assert.deepEqual(h, [{ id: 'AAAAAAAAAA1', t: 1, sec: 0, pos: 0, dur: 86400 }])
  assert.deepEqual(M.normalizeProgress({ path: 'four-noble-truths', item: 'AAAAAAAAAA1', state: 'done', pos: 12 }), { path: 'four-noble-truths', item: 'AAAAAAAAAA1', state: 'done', pos: 12 })
  assert.equal(M.normalizeProgress({ path: 'Bad Path', item: 'x' }), null)
  assert.equal(M.normalizeProgress({ path: 'p', item: '<x>' }), null)
})

test('continue watching: the half-watched videos, last watched first, at most 6', () => {
  const hist = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, ...Array.from({ length: 10 }, (_, i) => ({ id: `x${i}` }))]
  const r = { a: { pos: 100, dur: 600 }, c: { pos: 40, dur: 3000 } }
  assert.deepEqual(pickContinue(hist.slice(0, 3), (id) => r[id] ?? null), [{ id: 'a', pos: 100, dur: 600 }, { id: 'c', pos: 40, dur: 3000 }])
  assert.equal(pickContinue(hist, () => ({ pos: 60, dur: 600 })).length, 6)
})

test('the mail: code in the subject and body, the link, text and HTML, escaped, in the reader’s language', async () => {
  const t = (k, v) => ({ 'mail.subject': '{code} code', 'mail.code': 'Code {code}.', 'mail.code_lead': 'Code:', 'mail.link': 'Link:', 'mail.button': 'Sign in <now>', 'mail.expires': '{m} min', 'mail.not_you': 'Not you?' })[k]?.replace(/\{(\w+)\}/g, (_, x) => v?.[x] ?? '') ?? k
  const m = M.signInMail(t, 'ja', '123456', 'https://dharmatube.tv/account#signin=a%40b.co&k=tok"en', 10)
  assert.equal(m.subject, '123456 code')
  assert.ok(m.text.includes('Code 123456.') && m.text.includes('https://dharmatube.tv/account#signin=a%40b.co&k=tok"en') && m.text.includes('10 min'))
  assert.ok(m.html.includes('<html lang="ja" dir="ltr">') && m.html.includes('Sign in &lt;now&gt;') && m.html.includes('k=tok&quot;en'))
  assert.ok(M.signInMail(t, 'zh', '1', 'https://x', 10).html.includes('<html lang="zh-Hans" dir="ltr">'))
  assert.deepEqual(await M.sendMail({}, 'a@b.co', 's', 't', 'h'), { ok: false, reason: 'unconfigured' })
  const err = Object.assign(new Error('nope'), { code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' })
  const quiet = console.error
  console.error = () => {}
  const r = await M.sendMail({ MAIL: { send: async () => Promise.reject(err) } }, 'a@b.co', 's', 't', 'h')
  console.error = quiet
  assert.deepEqual(r, { ok: false, reason: 'failed', code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' })
})

// ---------------------------------------------------------------- every query goes by a primary key or a unique index

test('query plans: every statement of the accounts database uses a primary key or a unique index', () => {
  const { db } = fakeD1()
  const plans = {}
  for (const [name, sql] of [...Object.entries(M.db.SQL), ...Object.entries(M.AUTH_SQL)]) {
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: (sql.match(/\?\d/g) ?? []).reduce((m, x) => Math.max(m, Number(x.slice(1))), 0) }, () => '["later"]'))
    const detail = rows.map((r) => r.detail)
    plans[name] = detail
    for (const d of detail) {
      if (/json_each/.test(d)) continue // the list of kinds asked for (at most 5 values)
      assert.ok(!/^SCAN (users|sessions|user_state|learn_progress|auth_codes|auth_limits|passes|pass_codes|invites|referrals|pass_usage)\b/.test(d), `${name}: ${d}`)
      // (the pass tables' indexes: deleting a user looks up the invitation rows that name it, src/passes/db.ts)
      if (/^SEARCH/.test(d))
        assert.match(d, /USING (PRIMARY KEY|INDEX (sqlite_autoindex_\w+|sessions_user|auth_codes_exp|auth_limits_exp|passes_source|referrals_inviter)|COVERING INDEX (sqlite_autoindex_\w+|sessions_user|auth_codes_exp|auth_limits_exp|passes_source|referrals_inviter))/, `${name}: ${d}`)
    }
  }
  if (process.env.SHOW_PLANS) console.log(JSON.stringify(plans, null, 1))
  // the ones that must search: every read and every UPDATE / DELETE
  for (const n of ['userById', 'userByEmail', 'sessionByHash', 'userSessions', 'stateAll', 'stateStamps', 'stateKinds', 'touchSession', 'deleteSession', 'deleteUserSessions', 'deleteExpiredSessions', 'deleteUserState', 'deleteUser', 'progressOfPath', 'progressAll', 'deleteUserProgress', 'takeTry', 'useCode', 'sweepCodes', 'sweepLimits'])
    assert.ok(plans[n].some((d) => /^SEARCH/.test(d)), `${n} searches: ${plans[n]}`)
})

// ---------------------------------------------------------------- strings

test('every language has every account, mail, follow and continue string, with the English placeholders', () => {
  const dir = join(here, '..', 'i18n')
  const en = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'))
  const ph = (s) => [...String(s).matchAll(/\{[a-z_]+\}/g)].map((m) => m[0]).sort()
  const ours = Object.keys(en).filter((k) => /^(account\.|mail\.|follow\.|continue\.|nav\.account|privacy\.account\.|terms\.account\.)|_account$/.test(k))
  assert.ok(ours.length > 80)
  const files = readdirSync(dir).filter((f) => /^[a-z]{2}(-Hant)?\.json$/.test(f) && f !== 'en.json')
  assert.equal(files.length, 7)
  for (const f of files) {
    const o = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    for (const k of ours) {
      assert.equal(typeof o[k], 'string', `${f} ${k}`)
      assert.deepEqual(ph(o[k]), ph(en[k]), `${f} ${k}`)
    }
    assert.match(o['mail.code'], /\{code\}/)
  }
  // the test world reads the code from the English mail
  assert.match(en['mail.code'].replace('{code}', '123456'), /is (\d{6})\./)
})

// ---------------------------------------------------------------- security review 2026-11-19: the rest

test('L1: while accounts are closed every account route answers 404, /api/me says signed out, nothing counts per account', async () => {
  M.resetReservations()
  const open = world({ AI_LIMIT_AGENT_IP: '5' })
  await open.signIn('closed@example.com')
  const cookie = open.jar.cookie
  open.env.ACCOUNTS_OPEN = '0'
  for (const [m, p] of [
    ['POST', '/api/auth/start'],
    ['POST', '/api/auth/verify'],
    ['POST', '/api/auth/signout'],
    ['GET', '/api/me/state'],
    ['POST', '/api/me/state'],
    ['GET', '/api/me/export'],
    ['POST', '/api/me/delete'],
    ['POST', '/api/me/signout-all'],
  ]) {
    const r = m === 'POST' ? await open.post(p, { email: 'x@example.com', code: '123456' }) : await open.req(p)
    assert.equal(r.status, 404, `${m} ${p}`)
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
  }
  const me = await open.req('/api/me')
  assert.equal(me.status, 200)
  assert.deepEqual(await me.json(), { signed_in: false })
  // a cookie from when they were open does not sign anyone in: answers count by IP
  const r = await (await open.post('/api/agent-test', {}, { ip: '192.0.2.77' })).json()
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
  assert.equal(r.usage.remaining, 4)
  assert.equal(await open.kv.get(`ai:${day}:agent:ip:192.0.2.77`), '1')
  assert.ok(cookie && [...open.kv.m.keys()].every((k) => !k.includes(':u:')), 'no per-account counter written')
  // no USERS binding at all: the same
  assert.deepEqual(await (await world({ USERS: undefined }).req('/api/me')).json(), { signed_in: false })
})

test('L2: the size cap counts bytes; saves are limited per account per minute', async () => {
  const w = world()
  await w.signIn('bytes@example.com')
  // 300 names of 80 CJK characters: about 72,000 characters but over 200 KB in UTF-8
  const ent = {}
  for (let i = 0; i < 300; i++) ent[`${String(i).padStart(3, '0')}${'時'.repeat(77)}`] = { n: 1, last: 1000 + i }
  const big = await w.post('/api/me/state', { kinds: { signals: { channels: {}, entities: ent } } })
  assert.equal(big.status, 413)
  assert.equal((await big.json()).field, 'signals')
  // saves: 20 a minute, then 429 with Retry-After
  const statuses = []
  for (let i = 0; i < 25; i++) statuses.push((await w.post('/api/me/state', { kinds: { later: [{ id: 'AAAAAAAAAA1', t: i }] } })).status)
  assert.equal(statuses.filter((s) => s === 200).length, 20)
  assert.equal(statuses.filter((s) => s === 429).length, 5)
})

test('L4: a session ends 180 days after the sign-in however often it is used; the cookie is sent again when moved', async () => {
  const w = world()
  await w.signIn('life@example.com')
  const day = 86_400_000
  // used yesterday: moved forward today, and the browser gets the cookie again with the new end
  w.db.prepare('UPDATE sessions SET last_seen = ?, created_at = ?').run(Date.now() - 2 * day, Date.now() - 100 * day)
  const r = await w.req('/api/me')
  assert.equal((await r.json()).signed_in, true)
  const sc = r.headers.get('set-cookie')
  assert.match(sc, /^__Host-dt_s=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/)
  const maxAge = Number(/Max-Age=(\d+)/.exec(sc)[1])
  assert.ok(Math.abs(maxAge - 80 * 86400) < 120, 'capped at 180 days from the sign-in, not 90 days from now')
  const row = w.db.prepare('SELECT created_at, expires_at FROM sessions').get()
  assert.ok(Math.abs(row.expires_at - (row.created_at + 180 * day)) < 1000)
  // past 180 days from the sign-in: signed out, even with expires_at ahead
  w.db.prepare('UPDATE sessions SET created_at = ?, expires_at = ?').run(Date.now() - 181 * day, Date.now() + 30 * day)
  assert.equal((await (await w.req('/api/me')).json()).signed_in, false)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0)
  assert.equal(M.sessionEnd(0, 100 * day), M.SESSION_MAX_MS)
  assert.equal(M.sessionEnd(1000, 1000), 1000 + M.SESSION_MS)
})

test('L4: "Sign out everywhere" ends every session of the account', async () => {
  const w = world()
  await w.signIn('many@example.com', { ip: '192.0.2.1' })
  const phone = w.jar.cookie
  w.jar.cookie = ''
  await w.signIn('many@example.com', { ip: '192.0.2.2' })
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 2)
  const r = await w.post('/api/me/signout-all', {})
  assert.equal(r.status, 200)
  assert.ok(r.headers.get('set-cookie').includes('Max-Age=0'))
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0)
  assert.equal((await (await w.req('/api/me', { headers: { cookie: phone } }, { cookie: false, keep: false })).json()).signed_in, false)
  assert.equal((await w.post('/api/me/signout-all', {}, { origin: 'https://evil.example' })).status, 403)
})

test('L5: an IPv6 /64 is one bucket however the address is written; IPv4 as it is', () => {
  const b = M.ipBucket
  const one = '2001:db8:0:0::/64'
  for (const a of ['2001:db8::1:2:3:4', '2001:db8:0:0:1:2:3:4', '2001:0db8:0000:0000:ffff:eeee:dddd:cccc', '2001:DB8::9', '2001:db8::', '[2001:db8::7]', '2001:db8::1%eth0', '2001:db8:0:0:0:0:1.2.3.4'])
    assert.equal(b(a), one, a)
  assert.equal(b('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64')
  assert.equal(b('2001:db8:1:2::'), '2001:db8:1:2::/64')
  assert.notEqual(b('2001:db8:0:1::5'), one, 'the next /64 is another bucket')
  assert.equal(b('::ffff:203.0.113.9'), '203.0.113.9')
  assert.equal(b('203.0.113.9'), '203.0.113.9')
  assert.equal(b('::1'), '0:0:0:0::/64')
  assert.equal(b('not an ip'), 'not an ip')
  // what the old code did with a compressed /64: one bucket per interface id
  const old = (ip) => ip.split(':').slice(0, 4).join(':') + '::/64'
  assert.notEqual(old('2001:db8::1:2:3:4'), old('2001:db8::5:6:7:8'))
  assert.equal(b('2001:db8::1:2:3:4'), b('2001:db8::5:6:7:8'))
})

test('M1: a browser signed in through a link it did not ask for is held: nothing moves until the person adds its lists', () => {
  const local = { later: [{ id: 'A', t: 1 }], history: [], signals: { channels: {}, entities: {} }, follows: [], lang: null, prefs: {} }
  const held = { uid: 'u_1', hold: true, kinds: {} }
  assert.deepEqual(planSync(held, 'u_1', { later: 999, history: 999 }, local), { first: false, held: true, pull: [], push: [] })
  // another account in the same browser: a first merge again (not held)
  assert.equal(planSync(held, 'u_2', {}, local).first, true)
  // released ("Add this browser's lists"): no memory, so the first merge runs
  assert.equal(planSync(null, 'u_1', {}, local).first, true)
  // the page holds a cross-browser link sign-in, the header's sync never sends while held, sign-out clears only what the
  // account holds (account-page.js signOut, sync.js flush/clearLocal)
  const page = readFileSync(join(here, '..', '..', 'public', 'account-page.js'), 'utf8')
  assert.match(page, /addEventListener\('click', \(\) => go\(true\), \{ once: true \}\)/)
  assert.match(page, /if \(p && p\.email === link\.email\) return go\(\)/)
  const sync = readFileSync(join(here, '..', '..', 'public', 'sync.js'), 'utf8')
  assert.match(sync, /if \(meta\.hold\) return 'held'/)
  assert.match(sync, /replace\(\{ later: \[\], history: \[\], signals: \{ channels: \{\}, entities: \{\} \}, follows: \[\] \}\)/)
})

test('QA M3: "Sign out everywhere" elsewhere: a browser that finds its session gone removes the account’s lists, as a sign-out here does', () => {
  const local = { later: [{ id: 'A', t: 1 }], history: [{ id: 'B', t: 2 }], signals: { channels: {}, entities: {} }, follows: [], lang: 'en', prefs: {} }
  const inStep = { uid: 'u_1', kinds: Object.fromEntries(['later', 'history', 'signals', 'follows', 'lang', 'prefs'].map((k) => [k, { at: 1, h: hashOf(local[k]) }])), last: 1 }
  // synced and in step: the lists leave this browser (they are in the account)
  assert.equal(goneAction(inStep, 'u_1', local), 'removed')
  // the language alone changed here: it stays anyway, so the lists still go
  assert.equal(goneAction(inStep, 'u_1', { ...local, lang: 'vi', prefs: { rail: 'mini' } }), 'removed')
  // a list changed here since the last sync cannot be sent any more: nothing is removed (as a sign-out whose last
  // changes could not be saved)
  assert.equal(goneAction(inStep, 'u_1', { ...local, later: [...local.later, { id: 'C', t: 3 }] }), 'kept')
  // held (a link another browser asked for), another account, nothing synced: this browser's lists are its own
  assert.equal(goneAction({ ...inStep, hold: true }, 'u_1', local), 'none')
  assert.equal(goneAction(inStep, 'u_2', local), 'none')
  assert.equal(goneAction(null, 'u_1', local), 'none')
  // every page that learns it (/api/me says signed out, or a 401 while sending changes) goes through account.js
  // sessionGone; the account page says so in one line
  const acct = readFileSync(join(here, '..', '..', 'public', 'account.js'), 'utf8')
  assert.match(acct, /if \(!me\.signed_in\) return sessionGone\(h\)/)
  assert.match(acct, /if \(e\.detail\?\.state === 'signed_out'\) sessionGone\(h\)/)
  const page = readFileSync(join(here, '..', '..', 'public', 'account-page.js'), 'utf8')
  assert.match(page, /e\.detail\?\.state === 'signed_out' \? me && sessionEnded\(\)/)
})
