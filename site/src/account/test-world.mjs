// Shared by the accounts tests (ported from FashionTube, 11-29): the fakes (D1 = node:sqlite with migrations-users/ applied, KV = a Map with expiry, the
// mail binding a recorder) and a small world (the account router behind the language middleware, a stand-in AI route,
// requests with a cookie jar, sign-in by the mailed code). Not a test file itself.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const here = dirname(fileURLToPath(import.meta.url))

export function fakeD1() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const dir = join(here, '..', '..', 'migrations-users')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true, meta: {} }),
    first: async (col) => {
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => {
      const r = db.prepare(sql).run(...args)
      return { success: true, meta: { changes: Number(r.changes) } }
    },
  })
  const d1 = {
    prepare: (sql) => stmt(sql),
    // one transaction, run without a pause, as D1 runs a batch: requests in flight together never interleave inside it
    batch: async (list) => {
      db.exec('BEGIN')
      try {
        const res = list.map((s) => {
          if (/^\s*select|\breturning\b/i.test(s.sql)) return { results: db.prepare(s.sql).all(...s.args).map((r) => ({ ...r })), success: true, meta: {} }
          const r = db.prepare(s.sql).run(...s.args)
          return { success: true, meta: { changes: Number(r.changes) } }
        })
        db.exec('COMMIT')
        return res
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
  return { d1, db }
}

export function fakeKv() {
  const m = new Map()
  let now = () => Date.now()
  return {
    m,
    setClock: (f) => (now = f),
    get: async (k, type) => {
      const e = m.get(k)
      if (!e || (e.exp && e.exp <= now())) return null
      return type === 'json' ? JSON.parse(e.v) : e.v
    },
    put: async (k, v, o = {}) => {
      const exp = o.expiration ? o.expiration * 1000 : o.expirationTtl ? now() + o.expirationTtl * 1000 : 0
      m.set(k, { v: String(v), exp })
    },
    delete: async (k) => void m.delete(k),
  }
}

export function fakeMail() {
  const sent = []
  return { sent, send: async (msg) => (sent.push(msg), { messageId: `m${sent.length}` }) }
}

export const HMAC_KEY = 'test-only-hmac-key-0123456789abcdef'
export const ORIGIN = 'https://dharmatube.tv'

/** The accounts' world for one test: a fresh database, KV and mail recorder, the account router (and whatever `mount`
 *  adds) behind the language middleware, a stand-in AI route, requests with a cookie jar, sign-in by the mailed code. */
export function makeWorld(M, mount = () => {}) {
  return function world(vars = {}) {
    const { d1, db } = fakeD1()
    const kv = fakeKv()
    const mail = fakeMail()
    const env = { USERS: d1, RL: kv, MAIL: mail, AUTH_SECRET: HMAC_KEY, MAIL_FROM: 'noreply@dharmatube.tv', ACCOUNTS_OPEN: '1', ...vars }
    const app = new M.Hono()
    app.use('*', M.langMiddleware)
    const render = async (c, props) => c.html(`<!doctype html><title>${props.title}</title>${await props.children}`)
    app.route('/', M.accountRouter(render))
    mount(app, render)
    // a stand-in for an AI route: the quota check as /api/agent does it
    app.post('/api/agent-test', async (c) => {
      const t = await M.checkQuota(c, 'agent')
      if (t instanceof Response) return t
      t.commit(100)
      return c.json({ usage: t.usage })
    })
    const pending = []
    const ex = { waitUntil: (p) => void pending.push(Promise.resolve(p).catch(() => undefined)), passThroughOnException() {} }
    const jar = { cookie: '' }
    const req = async (path, init = {}, o = {}) => {
      const headers = { 'cf-connecting-ip': o.ip ?? '203.0.113.7', ...(o.origin === false ? {} : { origin: o.origin ?? ORIGIN }), ...(jar.cookie && o.cookie !== false ? { cookie: jar.cookie } : {}), ...(init.headers ?? {}) }
      const res = await app.request(`${o.base ?? ORIGIN}${path}`, { ...init, headers }, env, ex)
      await Promise.all(pending.splice(0))
      const sc = res.headers.get('set-cookie')
      if (sc && o.keep !== false) {
        const m = /^([^=]+)=([^;]*)/.exec(sc)
        jar.cookie = m && m[2] ? `${m[1]}=${m[2]}` : ''
      }
      return res
    }
    const post = (path, body, o) => req(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, o)
    const lastCode = () => /is (\d{6})\./.exec(mail.sent.at(-1)?.text ?? '')?.[1]
    const lastLink = () => /#signin=([^&\s]+)&k=([A-Za-z0-9_-]+)/.exec(mail.sent.at(-1)?.text ?? '')
    const signIn = async (email = 'Ada@Example.com', o = {}) => {
      assert.equal((await post('/api/auth/start', { email }, o)).status, 200)
      const r = await post('/api/auth/verify', { email, code: lastCode() }, o)
      assert.equal(r.status, 200)
      return r.json()
    }
    const codeFor = (email) => [...mail.sent].reverse().find((m) => m.to === email)?.text.match(/is (\d{6})\./)?.[1]
    return { env, db, kv, mail, req, post, jar, lastCode, lastLink, signIn, codeFor }
  }
}
