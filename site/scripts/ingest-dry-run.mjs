// What the daily ingest would do right now, against a D1 file on this Mac (read-only) and the real YouTube Data API.
// Nothing is written anywhere and no model is called: discovery (uploads playlists) and videos.list only, then the
// export's rules on each new upload (src/ingest/ingest.ts runIngest with dry: true). The same as POST /admin/ingest?dry=1
// on the live site, without a deploy.
//   DHARMATUBE_YOUTUBE_API_KEY=… node scripts/ingest-dry-run.mjs [--db <file.sqlite>] [--units 20] [--channels UC…,UC…] [--json]
// --db defaults to the wrangler dev database (.wrangler/state/v3/d1/…, the local copy of the library). --units caps the
// YouTube units this run may spend (default 20, at most 200): they count on the key's day, which pull_videos.py shares.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import '../src/ai/test-setup.mjs'
import { d1, SITE } from '../src/ingest/test-kit.mjs'

const args = process.argv.slice(2)
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`)
  return i >= 0 ? args[i + 1] : d
}
let file = opt('db', '')
if (!file) {
  const dir = join(SITE, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject')
  const f = readdirSync(dir).find((x) => /^[0-9a-f]{64}\.sqlite$/.test(x))
  if (!f) throw new Error(`no D1 file in ${dir}; pass --db`)
  file = join(dir, f)
}
const key = process.env.DHARMATUBE_YOUTUBE_API_KEY
if (!key) throw new Error('set DHARMATUBE_YOUTUBE_API_KEY (the key is sent as a header, never printed)')
const units = Math.max(1, Math.min(200, Number(opt('units', '20')) || 20))
const channels = opt('channels', '').split(',').filter(Boolean)

const { runIngest } = await import('../src/ingest/ingest.ts')
const sq = new DatabaseSync(file, { readOnly: true })
const log = console.log
console.log = () => undefined // the run's own {evt:"ingest"} line
const rep = await runIngest({ DB: d1(sq), DHARMATUBE_YOUTUBE_API_KEY: key }, { source: 'dry', dry: true, maxUnits: units, ...(channels.length ? { channels } : {}) })
console.log = log
sq.close()

if (args.includes('--json')) {
  console.log(JSON.stringify(rep, null, 1))
} else {
  const { would = [], channels: chans = [], ...rest } = rep
  console.log(`dry run on ${file.split('/').pop()} — since ${rep.since}, ${rep.units.run}/${units} units, ${rep.ms} ms${rep.error ? `, ERROR ${rep.error}` : ''}${rep.stopped ? `, stopped: ${rep.stopped}` : ''}`)
  console.log(`channels due ${rest.discover.due}, read ${rest.discover.polled} (${rest.discover.pages} pages, ${rest.discover.items} items: ${rest.discover.found} new, ${rest.discover.known} known, ${rest.discover.old} before the start date)`)
  console.log(`outcomes ${JSON.stringify(rest.fetch)}`)
  for (const w of would) console.log(`  ${w.outcome.padEnd(22)} ${w.video_id}  ${(w.published_at ?? '').slice(0, 10)}  ${String(w.duration_sec ?? '').padStart(6)}s  ${(w.title ?? '').slice(0, 80)}`)
  if (!would.length) console.log(`  (nothing new on the ${chans.length} channels read)`)
}
