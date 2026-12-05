// Upload files listed in a manifest ("<local path>\t<r2 key>", paths relative to the repo root)
// into the LOCAL R2 simulation (same .wrangler/state that `wrangler dev` uses). One process, no network.
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getPlatformProxy } from 'wrangler'

const site = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(site, '..')
const manifest = resolve(site, process.argv[2] ?? 'seed/r2_manifest.txt')
const rows = readFileSync(manifest, 'utf8')
  .split('\n')
  .filter((l) => l.trim() && !l.startsWith('#'))
  .map((l) => l.split('\t'))

process.chdir(site)
const { env, dispose } = await getPlatformProxy({ configPath: resolve(site, 'wrangler.jsonc'), persist: true })
let n = 0
for (const [src, key] of rows) {
  const body = readFileSync(resolve(repo, src))
  await env.SUBS.put(key, body, { httpMetadata: { contentType: 'application/json' } })
  n++
}
await dispose()
console.log(`  put ${n} objects into local R2 (SUBS)`)
