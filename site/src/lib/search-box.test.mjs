// The search-or-ask box in a real browser (public/app.js): Tab moves focus and never types the example question
// (finding F3); → in the empty field takes it, and screen readers are told so; Ask with an empty field opens /ask with no
// question instead of asking the example (F4). The page is the app's own (bundled as wrangler does), its scripts the
// files in public/. Skipped when Playwright's Chromium is not installed. Run: node --test src/lib/*.test.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'dt-box-test-'))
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

test('search box: Tab moves on, → takes the example (and says so), an empty Ask opens /ask with no question; /ask?q= waits for a tap', async (t) => {
  let browser = null
  try {
    browser = chromium && (await chromium.launch())
  } catch {
    browser = null
  }
  if (!browser) return t.skip('Playwright Chromium is not installed')
  const asked = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/privacy') {
      const r = await app.fetch(new Request('https://dharmatube.example/privacy', { headers: { 'accept-language': 'en' } }), env, { waitUntil() {}, passThroughOnException() {} })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(await r.text())
    }
    if (url.pathname === '/ask') {
      asked.push(url.search)
      const r = await app.fetch(new Request(`https://dharmatube.example/ask${url.search}`, { headers: { 'accept-language': 'en' } }), env, { waitUntil() {}, passThroughOnException() {} })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(await r.text())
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
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.goto(`${base}/privacy`)
    const field = page.locator('#search-input')
    const exampleShown = () => page.waitForFunction(() => document.querySelector('form.search-form')?.classList.contains('has-example') && document.querySelector('.search-form .ask-hint')?.textContent.length > 8, null, { timeout: 15000 })
    await field.focus()
    await exampleShown()
    await page.keyboard.press('Tab')
    assert.equal(await field.inputValue(), '', 'Tab did not type the example')
    assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'search-input', 'Tab moved focus on')
    // the description screen readers hear
    const said = await page.evaluate(() => {
      const ids = (document.getElementById('search-input').getAttribute('aria-describedby') ?? '').split(' ')
      return ids.map((id) => document.getElementById(id)?.textContent).join(' ')
    })
    assert.match(said, /right arrow/i)
    // → in the empty field takes the example being shown
    await field.focus()
    await exampleShown()
    await page.keyboard.press('ArrowRight')
    const taken = await field.inputValue()
    assert.ok(taken.length > 8, 'the example was taken')
    // Ask with an empty field: /ask with no question
    await field.fill('')
    await Promise.all([page.waitForURL(`${base}/ask`), page.locator('.search-form .ask-btn').click()])
    assert.deepEqual(asked, [''], 'no question was sent with it')

    // /ask?q= from a link (another site's, say): the question waits in the composer for a tap (security audit P2-4)
    let posted = 0
    await page.route('**/api/agent', (r) => {
      posted++
      return r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"test"}' })
    })
    const fresh = await browser.newPage()
    await fresh.route('**/api/agent', (r) => {
      posted++
      return r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"test"}' })
    })
    await fresh.goto(`${base}/ask?q=${encodeURIComponent('What is metta?')}`)
    await fresh.waitForTimeout(1500)
    assert.equal(await fresh.locator('#chat-input').inputValue(), 'What is metta?')
    assert.equal(posted, 0, 'nothing was asked')
    assert.equal(new URL(fresh.url()).search, '', 'and the question left the address')
    await fresh.close()
    // this site's own Ask button with a question: asked at once
    await page.goto(`${base}/privacy`)
    await page.locator('#search-input').fill('What is metta?')
    await Promise.all([page.waitForURL(/\/ask/), page.locator('.search-form .ask-btn').click()])
    await page.waitForTimeout(1500)
    assert.equal(posted, 1, 'the question was asked once')
  } finally {
    await browser.close()
    server.close()
  }
})
