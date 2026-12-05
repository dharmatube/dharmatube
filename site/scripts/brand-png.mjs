// Rasterises the installed icon to PNG: public/brand/apple-touch-icon.png (180) and icon-512.png.
// The block is full-bleed here, because iOS and Android round the corners themselves.
//   node scripts/brand-png.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const brand = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'brand')
const triangle = readFileSync(resolve(brand, 'icon.svg'), 'utf8').includes('M37.5 31.25')
const svg = triangle
  ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#D9730B"/><path fill="#fff" d="M36 27.5 72 50 36 72.5Z"/></svg>'
  : readFileSync(resolve(brand, 'icon.svg'), 'utf8')
const browser = await chromium.launch({ args: ['--no-proxy-server'] })
for (const [name, size] of [['apple-touch-icon.png', 180], ['icon-512.png', 512]]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } })
  await page.setContent(`<!doctype html><style>html,body{margin:0;background:#D9730B}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`)
  writeFileSync(resolve(brand, name), await page.screenshot({ type: 'png' }))
  await page.close()
}
await browser.close()
