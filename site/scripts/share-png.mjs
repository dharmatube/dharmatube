// The link-preview picture (og:image, every page but a video's): public/brand/share.png, 1200 x 630. Drawn from the
// installed wordmark (public/brand/logo.svg), so a new logo is one file: replace logo.svg and run this again, or drop a
// finished 1200 x 630 share.png in its place (layout.tsx names /brand/share.png with that size). Bump ASSET_VERSION.
//   node scripts/share-png.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const brand = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'brand')
const logo = readFileSync(resolve(brand, 'logo.svg'), 'utf8').replace(/<title>[^<]*<\/title>/, '')
const LINE = 'Buddhist teachings from every tradition and language' // no subtitles claim: lib/claims.ts
const browser = await chromium.launch({ args: ['--no-proxy-server'] })
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 })
await page.setContent(`<!doctype html><style>
html,body{margin:0;width:1200px;height:630px;background:#FAF6EE}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:44px;font-family:-apple-system,"SF Pro Display","Helvetica Neue",Arial,sans-serif}
svg{display:block;width:760px;height:auto}
p{margin:0;font-size:38px;line-height:1.25;color:#5b5348;letter-spacing:.005em}
i{position:absolute;left:0;right:0;bottom:0;height:14px;background:#D9730B}
</style>${logo}<p>${LINE}</p><i></i>`)
writeFileSync(resolve(brand, 'share.png'), await page.screenshot({ type: 'png' }))
await browser.close()
console.log('wrote', resolve(brand, 'share.png'))
