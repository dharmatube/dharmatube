// The small compliance items of the 11-26 audits: Turnstile checks host and action (P2-1), static files carry the pages'
// security headers (P2-2), and every UI string exists in all eight languages. The routes' side (AI mark on cards, JSON
// only, /api/foryou 400, takedown and privacy text) is in app.test.mjs; /ask?q= waiting for a tap in search-box.test.mjs.
// Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import '../ai/test-setup.mjs'

const { verifyTurnstile } = await import('../ai/guard.ts')

/** The bits of a Hono context verifyTurnstile uses. */
function ctx(url, token) {
  const headers = new Map()
  return {
    env: { TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: 'site' },
    req: { url, header: (k) => (k === 'cf-turnstile-response' ? token : k === 'cf-connecting-ip' ? '203.0.113.7' : undefined) },
    header: (k, v) => headers.set(k, v),
    json: (body, status) => new Response(JSON.stringify(body), { status }),
    headers,
  }
}

test('Turnstile: a token passes only when Cloudflare says success for this host and this endpoint', async () => {
  const real = globalThis.fetch
  let answer = {}
  globalThis.fetch = async () => new Response(JSON.stringify(answer))
  try {
    const url = 'https://dharmatube.example/api/agent'
    answer = { success: true, hostname: 'dharmatube.example', action: 'agent' }
    assert.equal(await verifyTurnstile(ctx(url, 'tok'), undefined, 'agent'), null)
    answer = { success: true, hostname: 'elsewhere.example', action: 'agent' }
    let r = await verifyTurnstile(ctx(url, 'tok'), undefined, 'agent')
    assert.equal(r.status, 403)
    assert.deepEqual((await r.json()).codes, ['hostname_mismatch'])
    answer = { success: true, hostname: 'dharmatube.example', action: 'translate' }
    r = await verifyTurnstile(ctx(url, 'tok'), undefined, 'agent')
    assert.deepEqual((await r.json()).codes, ['action_mismatch'])
    answer = { success: false, 'error-codes': ['invalid-input-response'] }
    r = await verifyTurnstile(ctx(url, 'tok'), undefined, 'agent')
    assert.equal(r.status, 403)
    // no token: the client is told to run the check
    r = await verifyTurnstile(ctx(url, ''), undefined, 'agent')
    assert.equal((await r.json()).error, 'turnstile_required')
  } finally {
    globalThis.fetch = real
  }
})

test('static files carry the pages\' security headers (public/_headers, every path)', () => {
  const lines = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8').split('\n')
  const at = lines.indexOf('/*')
  assert.ok(at >= 0, 'a block for every file')
  const block = []
  for (let i = at + 1; i < lines.length && /^\s+\S/.test(lines[i]); i++) block.push(lines[i].trim())
  for (const h of ['Strict-Transport-Security: max-age=31536000', 'X-Content-Type-Options: nosniff', 'X-Frame-Options: SAMEORIGIN', 'Referrer-Policy: strict-origin-when-cross-origin'])
    assert.ok(block.includes(h), h)
  assert.ok(block.some((l) => l.startsWith("Content-Security-Policy: default-src 'none'")))
  assert.ok(block.some((l) => l.startsWith('Permissions-Policy: camera=(), microphone=(), geolocation=()')), 'the Worker\'s Permissions-Policy (index.tsx ALWAYS)')
})

test('every interface string exists in all eight languages (plural .one forms only where a language has plurals)', () => {
  const dir = new URL('../i18n/', import.meta.url)
  const dicts = Object.fromEntries(['en', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es'].map((l) => [l, JSON.parse(readFileSync(new URL(`${l}.json`, dir), 'utf8'))]))
  const keys = Object.keys(dicts.en).filter((k) => !k.endsWith('.one'))
  for (const [lang, d] of Object.entries(dicts)) {
    const missing = keys.filter((k) => !(k in d) || !String(d[k]).trim())
    assert.deepEqual(missing, [], `${lang} is missing strings`)
  }
  assert.ok(readdirSync(dir).length >= 8)
})

test('no interface string grades a channel: no layer labels, no featured channels, no channel vetting, in any language', () => {
  const dir = new URL('../i18n/', import.meta.url)
  // the band and layer words as the strings once had them (主推 = featured, 候补 = candidate, 注目/주요/nổi bật/แนะนำ/destacados
  // channels, 频道审核 = the vetting of channels), and any layer.* key. (Japanese 候補 is an ordinary word: "more matches".)
  const GRADE = /featured channel|vetting of channels|on probation|主推|候补|频道审核|頻道審核|注目チャンネル|주요 채널|kênh nổi bật|ช่องแนะนำ|canales destacados|thẩm định kênh|revisión de canales|チャンネルの審査|채널 심사|การคัดกรองช่อง/i
  for (const l of ['en', 'zh', 'zh-Hant', 'ja', 'ko', 'vi', 'th', 'es']) {
    const d = JSON.parse(readFileSync(new URL(`${l}.json`, dir), 'utf8'))
    assert.deepEqual(Object.keys(d).filter((k) => k.startsWith('layer.')), [], `${l}: layer labels`)
    assert.deepEqual(Object.entries(d).filter(([, v]) => GRADE.test(v)).map(([k]) => k), [], `${l}: a string that grades a channel`)
  }
})
