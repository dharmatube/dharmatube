// The browser check on /ask in a real browser (public/ai.js), walkthrough 11-28: when the invisible Turnstile check
// failed, the answer said "Please complete the check" with no check on screen. Now a failed check says so and draws the
// widget visibly on "Try again"; a blocked challenges.cloudflare.com says that a blocker or the network may be the cause.
// Turnstile itself is replaced by a stand-in script (route), /api/agent by a stand-in that wants a token.
// Skipped when Playwright's Chromium is not installed. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const PUBLIC = fileURLToPath(new URL('../../public/', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dt-ts-test-'))
const out = join(dir, 'app.mjs')
await build({
  stdin: { contents: `export { default } from './ai/worker.ts'`, resolveDir: SRC, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], jsx: 'automatic', jsxImportSource: 'hono/jsx', outfile: out, logLevel: 'silent',
})
const app = (await import(pathToFileURL(out).href)).default
rmSync(dir, { recursive: true, force: true })

let chromium = null
try {
  chromium = (await import('playwright')).chromium
} catch {
  chromium = null
}

const stmt = () => ({ bind: () => stmt(), all: async () => ({ results: [], success: true, meta: {} }), first: async () => null, raw: async () => [], run: async () => ({ results: [], meta: {} }) })
const env = { DB: { prepare: stmt, batch: async (s) => s.map(() => ({ results: [] })) }, RL: { get: async () => null, put: async () => {} }, ASSETS: { fetch: async () => new Response('', { status: 404 }) }, PAGE_DATA_KV: 'off', AI_PROVIDER: 'mock', AI_VECTOR: 'off' }
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }

// A stand-in for api.js: the invisible check fails; drawn with appearance "always" it shows a box and passes.
const FAKE_TURNSTILE = `window.__ts = []
window.turnstile = {
  render(box, o) { window.__ts.push(o.appearance); const id = window.__ts.length; window['__o' + id] = { box, o }; return id },
  execute(id) { const { box, o } = window['__o' + id]; if (o.appearance === 'always') { box.textContent = 'VISIBLE CHECK'; setTimeout(() => o.callback('tok-ok'), 300) } else setTimeout(() => o['error-callback'](), 50) },
  reset() {}, remove() {},
}`

test('/ask: a failed check says so and shows the check on Try again; a blocked check names the blocker', async (t) => {
  let browser = null
  try {
    browser = chromium && (await chromium.launch())
  } catch {
    browser = null
  }
  if (!browser) return t.skip('Playwright Chromium is not installed')
  const tokens = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/ask') {
      const r = await app.fetch(new Request('https://dharmatube.example/ask', { headers: { 'accept-language': 'en' } }), env, { waitUntil() {}, passThroughOnException() {} })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(await r.text())
    }
    if (url.pathname === '/api/agent') {
      const tok = req.headers['cf-turnstile-response'] || ''
      tokens.push(tok)
      res.writeHead(tok === 'tok-ok' ? 503 : 403, { 'content-type': 'application/json' })
      return res.end(tok === 'tok-ok' ? '{"error":"test_after_check"}' : JSON.stringify({ error: 'turnstile_required', site_key: 'k' }))
    }
    try {
      const body = readFileSync(join(PUBLIC, url.pathname.replace(/^\/+/, '')))
      res.writeHead(200, { 'content-type': TYPES[extname(url.pathname)] ?? 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const ask = async (page) => {
    await page.goto(`${base}/ask`)
    await page.locator('#chat-input').fill('What is metta?')
    await page.locator('#chat-input').press('Enter')
  }
  try {
    // 1. the check fails: the message says so, Try again draws it visibly, a person completes it, the question goes
    const page = await browser.newPage({ viewport: { width: 393, height: 659 } })
    await page.route('https://challenges.cloudflare.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_TURNSTILE }))
    await ask(page)
    const retry = page.locator('[data-retry]').last()
    await retry.waitFor({ timeout: 15000 })
    const note = await page.locator('.ai-retry').last().textContent()
    assert.match(note, /did not pass/)
    assert.doesNotMatch(note, /Please complete the check/)
    assert.deepEqual(await page.evaluate(() => window.__ts), ['interaction-only'])
    await retry.click()
    await page.locator('.ai-turnstile--visible').filter({ hasText: 'VISIBLE CHECK' }).waitFor({ timeout: 15000 })
    assert.equal(await page.evaluate(() => window.__ts.at(-1)), 'always', 'drawn visibly after the failure')
    const until = Date.now() + 10000
    while (!tokens.includes('tok-ok') && Date.now() < until) await page.waitForTimeout(100)
    assert.ok(tokens.includes('tok-ok'), 'the question was sent with the token from the visible check')
    await page.close()

    // 2. challenges.cloudflare.com blocked: a plain message about blockers, and a way to try again
    const blocked = await browser.newPage({ viewport: { width: 412, height: 839 } })
    await blocked.route('https://challenges.cloudflare.com/**', (r) => r.abort('blockedbyclient'))
    await ask(blocked)
    await blocked.locator('[data-retry]').last().waitFor({ timeout: 15000 })
    assert.match(await blocked.locator('.ai-retry').last().textContent(), /could not load.*challenges\.cloudflare\.com/s)
    await blocked.close()
  } finally {
    await browser.close()
    server.close()
  }
})
