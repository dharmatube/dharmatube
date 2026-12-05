// What pipeline/backup_r2.py put in R2 (SUBS bucket, backup/<date>/…): wrangler can put, get and delete objects but not
// list them, so the script lists and verifies through POST /admin/backups (ai/router.ts). Only keys under backup/ are
// ever listed; nothing here writes.
//   prefix "backup/"         -> {dates: [{date, complete (has manifest.json), objects, bytes}]}
//   prefix "backup/<date>/"  -> {objects: [{key, size, etag (MD5 of a single-part upload), uploaded}]}
export const BACKUP_PREFIX = 'backup/'
const MAX_PAGES = 20

type Listed = { key: string; size: number; etag: string; uploaded: string }

async function listAll(bucket: R2Bucket, prefix: string): Promise<Listed[]> {
  const out: Listed[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await bucket.list({ prefix, cursor, limit: 1000 })
    for (const o of r.objects) out.push({ key: o.key, size: o.size, etag: o.etag, uploaded: o.uploaded.toISOString() })
    if (!r.truncated) break
    cursor = r.cursor
  }
  return out
}

export async function listBackups(bucket: R2Bucket, rawPrefix: string) {
  const prefix = rawPrefix.startsWith(BACKUP_PREFIX) && !rawPrefix.includes('..') ? rawPrefix : BACKUP_PREFIX
  const objects = await listAll(bucket, prefix)
  if (prefix !== BACKUP_PREFIX) return { prefix, objects }
  const dates = new Map<string, { date: string; complete: boolean; objects: number; bytes: number }>()
  for (const o of objects) {
    const date = o.key.slice(BACKUP_PREFIX.length).split('/')[0]
    const d = dates.get(date) ?? { date, complete: false, objects: 0, bytes: 0 }
    d.objects++
    d.bytes += o.size
    if (o.key.endsWith('/manifest.json')) d.complete = true
    dates.set(date, d)
  }
  return { prefix, dates: [...dates.values()].sort((a, b) => a.date.localeCompare(b.date)) }
}
