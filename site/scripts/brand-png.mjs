// Rasterises the app icon: public/brand/apple-touch-icon.png (180), icon-192.png, icon-512.png (also the Organization
// logo in the structured data) and icon-maskable-512.png. The sources are brand-src/app-icon.svg (the mark at about
// 57 % of a full-bleed #111113 tile) and brand-src/app-icon-maskable.svg (51 %, inside the maskable safe circle); iOS and
// Android round the corners themselves, so the tile is square here. The SVGs are drawn straight at each size (vector,
// no scaling of a bitmap). After a change, bump BRAND_VERSION (src/views/layout.tsx, public/app.css, the manifest).
//   node scripts/brand-png.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const site = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const brand = resolve(site, 'public', 'brand')
const src = (name) => readFileSync(resolve(site, 'brand-src', name), 'utf8')
const JOBS = [
  ['apple-touch-icon.png', 180, 'app-icon.svg'],
  ['icon-192.png', 192, 'app-icon.svg'],
  ['icon-512.png', 512, 'app-icon.svg'],
  ['icon-maskable-512.png', 512, 'app-icon-maskable.svg'],
]
const browser = await chromium.launch({ args: ['--no-proxy-server'] })
for (const [name, size, file] of JOBS) {
  const page = await browser.newPage({ viewport: { width: size, height: size } })
  await page.setContent(`<!doctype html><style>html,body{margin:0;background:#111113}svg{display:block;width:${size}px;height:${size}px}</style>${src(file)}`)
  writeFileSync(resolve(brand, name), await page.screenshot({ type: 'png', omitBackground: false }))
  await page.close()
  console.log('wrote', name, size)
}
await browser.close()
