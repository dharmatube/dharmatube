// The site's one address (lib/origin.ts SITE_ORIGIN): every other host's pages answer 301 there with the same path and
// query, /admin/* and /api/* keep answering on every host (scripts call the workers.dev address), local development
// keeps its own origin, and a Turnstile token for the canonical host or the old one is accepted while the domain moves.
// Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { Hono } = await import('hono')
const { httpsOnly } = await import('./https.ts')
const { canonicalHost, publicOrigin, siteOrigin, turnstileHosts } = await import('./origin.ts')
const { robotsTxt } = await import('./robots.ts')
const { verifyTurnstile } = await import('../ai/guard.ts')

const ENV = { SITE_ORIGIN: 'https://dharmatube.tv' }
const OLD = 'https://dharmatube.example.workers.dev'

function site() {
  const app = new Hono()
  app.use('*', httpsOnly)
  app.all('*', (c) => c.text(`here ${publicOrigin(c.env, c.req.url)}`))
  return app
}

test('SITE_ORIGIN is read once: scheme + host, no slash; unset or junk = off', () => {
  assert.equal(siteOrigin(ENV), 'https://dharmatube.tv')
  assert.equal(siteOrigin({ SITE_ORIGIN: 'https://DharmaTube.tv/' }), 'https://dharmatube.tv')
  assert.equal(siteOrigin({ SITE_ORIGIN: 'dharmatube.tv' }), 'https://dharmatube.tv')
  assert.equal(siteOrigin({ SITE_ORIGIN: '' }), '')
  assert.equal(siteOrigin({}), '')
  assert.equal(canonicalHost(ENV), 'dharmatube.tv')
  assert.equal(canonicalHost({}), '')
})

test('the workers.dev address and www. answer 301 to the same path and query on SITE_ORIGIN', async () => {
  const app = site()
  for (const from of [OLD, 'https://www.dharmatube.tv']) {
    const r = await app.request(`${from}/v/abcdefghijk?t=30&lang=th`, {}, ENV)
    assert.equal(r.status, 301, from)
    assert.equal(r.headers.get('location'), 'https://dharmatube.tv/v/abcdefghijk?t=30&lang=th', from)
    const head = await app.request(`${from}/search?q=%E6%85%88%E6%82%B2`, { method: 'HEAD' }, ENV)
    assert.equal(head.status, 301)
    assert.equal(head.headers.get('location'), 'https://dharmatube.tv/search?q=%E6%85%88%E6%82%B2')
  }
  const home = await app.request(`${OLD}/`, {}, ENV)
  assert.equal(home.headers.get('location'), 'https://dharmatube.tv/')
  const robots = await app.request(`${OLD}/robots.txt`, {}, ENV)
  assert.equal(robots.headers.get('location'), 'https://dharmatube.tv/robots.txt', 'robots.txt and the sitemap move too')
})

test('/admin/* and /api/* stay on every host (scripts), and so does every POST', async () => {
  const app = site()
  for (const path of ['/admin/health', '/admin/backups?prefix=x', '/api/subs/abcdefghijk/en', '/api/sub-state/abcdefghijk', '/api']) {
    const r = await app.request(`${OLD}${path}`, {}, ENV)
    assert.equal(r.status, 200, path)
  }
  const post = await app.request(`${OLD}/admin/subs/register`, { method: 'POST' }, ENV)
  assert.equal(post.status, 200)
  const page = await app.request(`${OLD}/ask`, { method: 'POST' }, ENV)
  assert.equal(page.status, 200, 'other methods are left alone')
  assert.equal((await app.request(`${OLD}/apiary`, {}, ENV)).status, 301, 'only the /api/ tree, not a page that starts with it')
})

test('the canonical host answers itself; pages there and on /api name SITE_ORIGIN; local development keeps its origin', async () => {
  const app = site()
  const r = await app.request('https://dharmatube.tv/v/abcdefghijk', {}, ENV)
  assert.equal(r.status, 200)
  assert.equal(await r.text(), 'here https://dharmatube.tv')
  assert.equal(await (await app.request(`${OLD}/api/x`, {}, ENV)).text(), 'here https://dharmatube.tv', 'absolute links never name the old host')
  const local = await app.request('http://127.0.0.1:8812/v/abcdefghijk', {}, ENV)
  assert.equal(local.status, 200)
  assert.equal(await local.text(), 'here http://127.0.0.1:8812')
  // unset: no redirect, every host names itself (the behaviour before the domain)
  const off = await app.request(`${OLD}/v/abcdefghijk`, {}, {})
  assert.equal(off.status, 200)
  assert.equal(await off.text(), `here ${OLD}`)
  assert.match(robotsTxt(publicOrigin(ENV, `${OLD}/robots.txt`)), /Sitemap: https:\/\/dharmatube\.tv\/sitemap\.xml/)
})

test('Turnstile: a token solved on the canonical host, its www. or the request host passes; another host does not', async () => {
  assert.deepEqual([...turnstileHosts(ENV, 'dharmatube.example.workers.dev')].sort(), ['dharmatube.example.workers.dev', 'dharmatube.tv', 'www.dharmatube.tv'])
  const app = new Hono()
  app.post('*', async (c) => (await verifyTurnstile(c, 'tok', 'agent')) ?? c.text('ok'))
  const real = globalThis.fetch
  let hostname = ''
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, hostname, action: 'agent' }), { headers: { 'content-type': 'application/json' } })
  try {
    const env = { ...ENV, TURNSTILE_SECRET: 's', TURNSTILE_SITE_KEY: 'k' }
    for (const [h, url, want] of [
      ['dharmatube.tv', 'https://dharmatube.tv/api/agent', 200],
      ['dharmatube.example.workers.dev', `${OLD}/api/agent`, 200],
      ['dharmatube.tv', `${OLD}/api/agent`, 200], // a page from the new host posting to the old one during the switch
      ['evil.example', 'https://dharmatube.tv/api/agent', 403],
    ]) {
      hostname = h
      const r = await app.request(url, { method: 'POST' }, env)
      assert.equal(r.status, want, `${h} -> ${url}`)
      if (want === 403) assert.deepEqual((await r.json()).codes, ['hostname_mismatch'])
    }
  } finally {
    globalThis.fetch = real
  }
})
