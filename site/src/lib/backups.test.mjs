// POST /admin/backups' listing (lib/backups.ts), which pipeline/backup_r2.py verifies against. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { listBackups } = await import('./backups.ts')

function bucket(keys) {
  const objs = keys.map(([key, size]) => ({ key, size, etag: `md5-${key.length}`, uploaded: new Date('2026-11-27T12:00:00Z') }))
  const asked = []
  return {
    asked,
    async list({ prefix, cursor, limit }) {
      asked.push(prefix)
      const all = objs.filter((o) => o.key.startsWith(prefix))
      const start = Number(cursor ?? 0)
      const page = all.slice(start, start + Math.min(limit, 2)) // tiny pages: the paging is exercised
      const truncated = start + page.length < all.length
      return { objects: page, truncated, ...(truncated ? { cursor: String(start + page.length) } : {}) }
    },
  }
}

test('dates with their size and whether they finished; one date lists its objects; nothing outside backup/', async () => {
  const b = bucket([
    ['backup/2026-11-20/labels-0001.jsonl.gz', 100],
    ['backup/2026-11-20/manifest.json', 5],
    ['backup/2026-11-27/labels-0001.jsonl.gz', 120],
    ['backup/2026-11-27/labels-0002.jsonl.gz', 30],
    ['subs/abc/en.json', 9],
  ])
  const all = await listBackups(b, 'backup/')
  assert.deepEqual(all.dates, [
    { date: '2026-11-20', complete: true, objects: 2, bytes: 105 },
    { date: '2026-11-27', complete: false, objects: 2, bytes: 150 },
  ])
  const one = await listBackups(b, 'backup/2026-11-27/')
  assert.deepEqual(one.objects.map((o) => [o.key, o.size]), [['backup/2026-11-27/labels-0001.jsonl.gz', 120], ['backup/2026-11-27/labels-0002.jsonl.gz', 30]])
  assert.equal(one.objects[0].etag, `md5-${'backup/2026-11-27/labels-0001.jsonl.gz'.length}`, 'the ETag (MD5) comes through')
  await listBackups(b, 'subs/')
  await listBackups(b, 'backup/../subs/')
  assert.ok(b.asked.every((p) => p.startsWith('backup/') && !p.includes('..')), 'only backup/ is ever listed')
})
