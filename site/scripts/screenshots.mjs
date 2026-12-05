// Headless verification for the DharmaTube UI.
//   BASE=http://localhost:8872 node scripts/screenshots.mjs
// Matrix: pages × UI languages × light / dark × 1440 / 390 -> screenshots/<OUT_SUBDIR>/<lang>-<theme>-<page>-<width>.png
// Checks: console/page errors, horizontal overflow, glass blocks on screen (≤ 3, never nested), touch targets ≥ 44 px (390),
//   small-text contrast ≥ 4.5:1. Then a client smoke test (j/k, l, /, ?, later, history, for you, transcript, translation hooks).
// The YouTube embed does not load headless and its requests are dropped here, which only saves waiting.
// Env: LANGS=zh,en,th THEMES=light,dark WIDTHS=1440,390 PAGES=home,text OUT_SUBDIR=v1 SMOKE=0 ENGINE=chromium
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'

const BASE = process.env.BASE ?? 'http://localhost:8872'
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'screenshots', process.env.OUT_SUBDIR ?? 'v1')
mkdirSync(OUT, { recursive: true })
const list = (v, d) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean)
const LANGS = list(process.env.LANGS, 'zh,en,th')
const THEMES = list(process.env.THEMES, 'light,dark')
const WIDTHS = list(process.env.WIDTHS, '1440,390').map(Number)
const engine = process.env.ENGINE === 'webkit' ? webkit : chromium

// ---------------------------------------------------------------- pick ids from whatever data is loaded
const video = async (id) => (await (await fetch(`${BASE}/api/video/${id}`)).json()).video
const ids = (a, b) => Array.from({ length: b - a }, (_, i) => `fx${String(a + i).padStart(9, '0')}`)
let noTranscript = null
for (const id of ids(100, 160)) {
  const v = await video(id)
  if (v && !v.sub_langs.length && !v.restricted) {
    noTranscript = id
    break
  }
}
const restricted = 'fx000000018'
const talkFor = { zh: 'fx000000000', 'zh-Hant': 'fx000000000', en: 'fx000000000', ja: 'fx000000000', ko: 'fx000000000', vi: 'fx000000000', th: 'fx000000002', es: 'fx000000000' }
const series = (await video('fx000000000'))?.series_id
const ALL_PAGES = [
  ['home', () => '/'],
  ['text', () => '/text/heart-sutra'],
  ['text-spoken', () => '/text/heart-sutra?spoken=en'],
  ['teacher', () => '/teacher/example-teacher-tf1'],
  ['topic', () => '/topic/bodhicitta'],
  ['practice', () => '/practice/metta'],
  ['tradition', () => '/tradition/theravada'],
  ['languages', () => '/languages'],
  ['language', () => '/language/my'],
  ['texts', () => '/texts'],
  ['teachers', () => '/teachers'],
  ['topics', () => '/topics'],
  ['browse', () => '/browse'],
  ['school', () => '/s/gelug'],
  ['content', () => '/c/chanting'],
  ['content-filter', () => '/tradition/vajrayana?type=documentary'],
  ['series', () => `/series/${series}`],
  ['search', () => '/search?q=heart'],
  ['about', () => '/about'],
  ['privacy', () => '/privacy'],
  ['watch-none', () => `/v/${noTranscript}`],
  ['watch-restricted', () => `/v/${restricted}`],
  ['watch-tr', (lang) => `/v/${talkFor[lang]}`],
  ['watch-off', (lang) => `/v/${talkFor[lang]}`],
]
const PAGES = process.env.PAGES ? ALL_PAGES.filter(([n]) => list(process.env.PAGES).includes(n)) : ALL_PAGES
console.log('ids:', { noTranscript, restricted, series })

const problems = []
const notes = []
const isOurs = (url) => !url || url.startsWith(BASE)

function watchPage(page, label) {
  page.on('pageerror', (e) => problems.push(`[${label}] pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    if (m.text().startsWith('Failed to load resource')) return
    if (!isOurs(m.location()?.url)) return
    problems.push(`[${label}] console.error: ${m.text()} @ ${m.location()?.url ?? ''}`)
  })
  page.on('response', (r) => {
    if (isOurs(r.url()) && r.status() >= 400) problems.push(`[${label}] HTTP ${r.status()} ${r.url()}`)
  })
}

// ---------------------------------------------------------------- in-page audits
const audit = (phone) => {
  const out = { glass: 0, nested: 0, small: [], contrast: [] }
  const vis = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
  }
  // glass = a visible element with a backdrop-filter
  const glass = [...document.querySelectorAll('body *')].filter((el) => {
    const cs = getComputedStyle(el)
    const bf = cs.backdropFilter || cs.webkitBackdropFilter
    return bf && bf !== 'none' && vis(el)
  })
  out.glass = glass.length
  out.glassList = glass.map((el) => el.id || el.className.toString().split(' ')[0])
  out.nested = glass.filter((el) => glass.some((g) => g !== el && g.contains(el))).length
  if (phone) {
    // touch targets: visible interactive elements under 44 px. A card on touch is one stretched link,
    // so its inner title/channel links are covered by it; chips draw a 44 px ::after hit area.
    const seen = new Map()
    for (const el of document.querySelectorAll('a[href], button, select, input:not([type=hidden]), summary, label.btn')) {
      if (!vis(el) || el.closest('.visually-hidden, .skip-link, [aria-hidden="true"]')) continue
      const card = el.closest('.card')
      if (card && el.matches('.card__link, .card__channel') && getComputedStyle(card.querySelector('.card__link'), '::after').content !== 'none') continue
      const r = el.getBoundingClientRect()
      let w = r.width
      let h = r.height
      const after = getComputedStyle(el, '::after')
      if (after.content !== 'none' && after.position === 'absolute') {
        if ((parseFloat(after.left) || 0) === 0 && (parseFloat(after.top) || 0) === 0 && el.offsetParent) {
          // stretched link (inset 0 on the positioned ancestor): the ancestor is the target
          const pr = el.offsetParent.getBoundingClientRect()
          w = Math.max(w, pr.width)
          h = Math.max(h, pr.height)
        } else {
          w += -2 * (parseFloat(after.left) || 0)
          h += -2 * (parseFloat(after.top) || 0)
        }
      }
      if (w >= 43.5 && h >= 43.5) continue
      const key = el.tagName.toLowerCase() + (el.className ? '.' + el.className.toString().trim().split(/\s+/)[0] : '') + (el.id ? '#' + el.id : '')
      const cur = seen.get(key) ?? { n: 0, w: Math.round(w), h: Math.round(h) }
      cur.n++
      seen.set(key, cur)
    }
    out.small = [...seen.entries()].map(([k, v]) => `${k} ${v.w}x${v.h} ×${v.n}`)
  }
  // contrast of small text (≤ 14 px), background composited up the tree over the page colour
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }
  }
  const lum = ({ r, g, b }) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 })
  const pageBg = parse(getComputedStyle(document.body).backgroundColor)
  const bgOf = (el) => {
    const layers = []
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor)
      if (c && c.a > 0) layers.push(c)
      if (c && c.a >= 1) break
    }
    return layers.reverse().reduce((acc, c) => over(c, acc), pageBg)
  }
  const worst = new Map()
  const sel = '.card__meta, .card__sub, .card__channel, .card__orig, .talk__meta, .names, .hero__facts, .hero__kind, .jump__n, .movement__count, .filter-row__label, .erow__facts, .lang-row__counts, .lang-row__name, .tcounts dd, .page-head__meta, .page-head__kicker, .section__lede, .channel-row__meta, .channel-line__sub, .site-footer p, .tabbar__label, .about-box__meta, .chip, .ai-tag, .sub-strip__orig, .sub-strip__tr, .sub-strip__none-hint, .channel-head__stats, .summary__title, .search-form__input, .rail__label, .local-toolbar__status, .empty'
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el)) continue
    const cs = getComputedStyle(el)
    if (parseFloat(cs.fontSize) > 14.5 && !el.matches('.page-head__meta, .empty, .sub-strip__orig')) continue
    const fg = parse(cs.color)
    if (!fg) continue
    const bg = bgOf(el)
    const L1 = lum(over(fg, bg))
    const L2 = lum(bg)
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)
    const key = el.className.toString().split(' ')[0] || el.tagName
    if (!worst.has(key) || worst.get(key) > ratio) worst.set(key, ratio)
  }
  out.contrast = [...worst.entries()].filter(([, r]) => r < 4.5).map(([k, r]) => `${k} ${r.toFixed(2)}:1`)
  out.minContrast = Math.min(...worst.values())
  return out
}

// ---------------------------------------------------------------- matrix
const browser = await engine.launch(process.env.ENGINE === 'webkit' ? {} : { args: ['--no-proxy-server'] })
const newContext = (o) => browser.newContext(o).then(async (ctx) => {
  await ctx.route(/youtube\.com|ytimg\.com|googlevideo\.com|cloudflare\.com\/turnstile/, (r) => r.abort())
  return ctx
})
const withLang = (path, lang) => `${BASE}${path}${path.includes('?') ? '&' : '?'}lang=${lang}`

for (const lang of LANGS) {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const phone = width < 768
      const ctx = await newContext({ viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: theme })
      for (const [name, pathOf] of PAGES) {
        const label = `${lang}/${theme}/${name}/${width}`
        const page = await ctx.newPage()
        watchPage(page, label)
        await page.goto(withLang(pathOf(lang), lang), { waitUntil: 'load', timeout: 45_000 }).catch((e) => problems.push(`[${label}] goto: ${e.message}`))
        await page.waitForTimeout(350)
        if (name === 'watch-tr' || name === 'watch-off') {
          await page.waitForSelector('.transcript__line', { timeout: 6000 }).catch(() => problems.push(`[${label}] no transcript lines`))
          if (name === 'watch-off') {
            await page.selectOption('#sub-lang', 'off').catch(() => {})
          } else {
            const b = page.locator('.ai-sub-status button')
            if (await b.count()) {
              await b.first().click()
              await page.waitForFunction(() => document.getElementById('sub-strip')?.dataset.trState === 'ready', null, { timeout: 8000 }).catch(() => notes.push(`[${label}] translate did not finish`))
            }
          }
          await page.waitForTimeout(250)
          await page.locator('.transcript__line').nth(2).click().catch(() => {})
          await page.waitForTimeout(250)
          if (name === 'watch-tr') {
            const tagged = await page.evaluate(() => ({ tr: document.getElementById('sub-tr')?.textContent, tag: !document.getElementById('sub-tr-tag')?.hidden, orig: document.getElementById('sub-orig')?.textContent }))
            notes.push(`[${label}] strip ${JSON.stringify(tagged)}`)
          }
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        if (overflow > 0) problems.push(`[${label}] horizontal overflow ${overflow}px`)
        const top = await page.evaluate(audit, phone)
        const base = `${lang}-${theme}-${name}-${width}`
        await page.screenshot({ path: resolve(OUT, `${base}.png`) })
        await page.evaluate(() => scrollBy(0, Math.round(innerHeight * 0.7)))
        await page.waitForTimeout(300)
        const scrolled = await page.evaluate(audit, phone)
        await page.screenshot({ path: resolve(OUT, `${base}-scrolled.png`) })
        for (const a of [top, scrolled]) {
          if (a.glass > 3) problems.push(`[${label}] ${a.glass} glass blocks on screen (${a.glassList.join(', ')})`)
          if (a.nested) problems.push(`[${label}] nested glass ×${a.nested}`)
        }
        if (top.small.length || scrolled.small.length) notes.push(`[${label}] < 44 px: ${[...new Set([...top.small, ...scrolled.small])].join('; ')}`)
        const low = [...new Set([...top.contrast, ...scrolled.contrast])]
        if (low.length) problems.push(`[${label}] low contrast: ${low.join('; ')}`)
        await page.close()
      }
      await ctx.close()
    }
  }
}

// ---------------------------------------------------------------- client smoke test
const results = {}
if (process.env.SMOKE !== '0') {
  const ctx = await newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
  const page = await ctx.newPage()
  watchPage(page, 'smoke')
  await page.goto(BASE + '/t/A', { waitUntil: 'load' })
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  results.selection = await page.evaluate(() => [...document.querySelectorAll('main [data-nav-item]')].findIndex((el) => el.classList.contains('is-selected')))
  const selectedId = await page.evaluate(() => document.querySelector('.is-selected')?.dataset.videoId)
  await page.keyboard.press('l')
  results.laterPressed = await page.evaluate(() => document.querySelector('.is-selected [data-later]')?.getAttribute('aria-pressed'))
  await page.keyboard.press('/')
  results.slashFocus = await page.evaluate(() => document.activeElement?.id)
  await page.keyboard.press('Escape')
  await page.keyboard.press('?')
  results.helpOpen = await page.evaluate(() => document.getElementById('help-dialog')?.open)
  await page.keyboard.press('Escape')
  await page.goto(BASE + '/later', { waitUntil: 'load' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.laterMatches = await page.evaluate((id) => !!document.querySelector(`#local-list [data-video-id="${id}"]`), selectedId)
  await page.goto(`${BASE}/v/fx000000000`, { waitUntil: 'load' })
  await page.waitForSelector('.transcript__line', { timeout: 8000 }).catch(() => {})
  results.hooks = await page.evaluate(() => ({
    aiPanelAfterAbout: document.querySelector('.about-box')?.nextElementSibling?.id === 'ai-panel',
    subLangOptions: [...document.querySelectorAll('#sub-lang option')].map((o) => o.value).join(','),
    stripVideoId: document.getElementById('sub-strip')?.dataset.videoId,
    ftSeek: typeof window.ftSeek,
    cardTitleAttr: !!document.querySelector('[data-tr-title]'),
    summaryAttr: !!document.querySelector('[data-tr-summary]'),
    titlesScript: !!document.querySelector('script[src^="/titles.js"]'),
    iframe: document.getElementById('yt-player')?.src.replace(/^.*\?/, ''),
  }))
  // ft:translation: source "ai" shows the tag; a subtitle track, the original language and sample data do not; "off" leaves one row
  const fire = (detail) => page.evaluate((d) => document.dispatchEvent(new CustomEvent('dt:translation', { detail: d })), detail)
  const lines = [0, 1, 2, 3].map((i) => ({ s: i * 5000, d: 1800, t: `line ${i}` }))
  await page.locator('.transcript__line').nth(1).click()
  await fire({ video_id: 'fx000000000', lang: 'ja', lines, source: 'ai', partial: false })
  const snap = () => page.evaluate(() => ({ tr: document.getElementById('sub-tr').textContent, lang: document.getElementById('sub-tr').lang, aiTag: !document.getElementById('sub-tr-tag').hidden, rows: document.querySelectorAll('.transcript__tr').length }))
  results.afterAi = await snap()
  await fire({ video_id: 'fx000000000', lang: 'ja', lines, source: 'subtitles' })
  results.afterSubtitleTrack = await snap()
  await fire({ video_id: 'fx000000000', lang: 'ja', lines, source: 'fixture' })
  results.afterFixture = await snap()
  await fire({ video_id: 'fx000000000', lang: '', lines: null, source: 'off' })
  results.afterOff = await snap()
  // A Traditional reader must not get a Simplified original as if it were their language, and the reverse.
  const hant = await ctx.newPage()
  watchPage(hant, 'zh-Hant')
  await hant.goto(`${BASE}/v/fx000000008?lang=zh-Hant`, { waitUntil: 'load' })
  await hant.waitForSelector('.transcript__line', { timeout: 8000 }).catch(() => {})
  await hant.waitForTimeout(400)
  results.zhHant = await hant.evaluate(() => ({ button: !!document.querySelector('.ai-sub-status button'), trState: document.getElementById('sub-strip')?.dataset.trState, state: document.getElementById('sub-strip')?.dataset.state }))
  await hant.close()
  await page.goto(BASE + '/history?lang=zh', { waitUntil: 'load' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.history = await page.evaluate(() => [...document.querySelectorAll('#local-list [data-video-id]')].map((e) => e.dataset.videoId))
  await page.goto(BASE + '/foryou', { waitUntil: 'load' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.foryouCount = await page.locator('#local-list [data-video-id]').count()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(BASE + '/', { waitUntil: 'load' })
  await page.click('[data-rail-toggle]')
  await page.reload({ waitUntil: 'load' })
  results.railCollapsedAfterReload = await page.evaluate(() => document.documentElement.classList.contains('rail-collapsed'))
  await page.click('[data-rail-toggle]')
  await ctx.close()
}
await browser.close()

console.log(JSON.stringify(results, null, 2))
console.log(notes.join('\n'))
console.log(problems.length ? `PROBLEMS (${problems.length}):\n` + [...new Set(problems)].join('\n') : 'no console/page errors, no overflow, glass ≤ 3 and not nested, contrast ok')
