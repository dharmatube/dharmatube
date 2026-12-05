#!/usr/bin/env node
// Apply fix-up SQL files to a LOCAL D1 (Miniflare, the same SQLite build workerd runs) one statement at a time and
// report what D1 would bill: rows_written and rows_read per file and in total, from each statement's D1 meta, plus
// the time. For rehearsals only: it never talks to Cloudflare. The database is the file Miniflare keeps under
// <persist>/v3/d1/miniflare-D1DatabaseObject/ for this project's database_id (copy a rehearsal file there first).
//
//   node site/scripts/fixup-measure.mjs <persist-dir> <file.sql | dir> ... [--json out.json]
//   MINIFLARE_FROM=<checkout>/site/package.json   where miniflare is installed (a worktree without node_modules)
//   VERBOSE=1                                      one line per statement
//
// Statements are split on ";\n" outside string literals (the fix-up writers end every statement that way). The counts
// are D1's own: the 2026-11-22 series fix-up measured this way wrote 203,752 rows locally and 203,752 on live. Note how
// D1 counts: a row inserted or updated is 1 plus 1 per index entry it adds; a deleted row is 1 (its index entries are
// not counted).
import { readFileSync, statSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { createRequire } from 'node:module'

const here = new URL('.', import.meta.url).pathname
const require = createRequire(resolve(process.env.MINIFLARE_FROM || join(here, '..', 'package.json')))
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')

const args = process.argv.slice(2)
const jsonAt = args.indexOf('--json')
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null
const [persist, ...inputs] = args
if (!persist || !inputs.length) {
  console.error('usage: fixup-measure.mjs <persist-dir> <file.sql | dir> ... [--json out.json]')
  process.exit(2)
}
const DB_ID = 'REPLACE_WITH_YOUR_D1_DATABASE_ID' // site/wrangler.jsonc d1_databases[0].database_id

function splitStatements(sql) {
  const out = []
  let start = 0
  let inStr = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (inStr) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++
        else inStr = false
      }
    } else if (ch === "'") inStr = true
    else if (ch === '-' && sql[i + 1] === '-' && (i === 0 || sql[i - 1] === '\n')) {
      const nl = sql.indexOf('\n', i)
      if (start === i) start = nl < 0 ? sql.length : nl + 1
      i = nl < 0 ? sql.length : nl
    } else if (ch === ';' && (sql[i + 1] === '\n' || i + 1 === sql.length)) {
      const s = sql.slice(start, i).trim()
      if (s) out.push(s)
      start = i + 1
    }
  }
  const tail = sql.slice(start).trim()
  if (tail && !/^--/.test(tail)) out.push(tail)
  return out
}

const files = inputs.flatMap((p) =>
  statSync(p).isDirectory()
    ? readdirSync(p).filter((f) => f.endsWith('.sql')).sort().map((f) => join(p, f))
    : [p],
)
// the way `wrangler d1 execute --local --persist-to <persist-dir>` opens it (wrangler 4.157 executeLocally)
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: '',
  resourcePersistencePath: resolve(persist, 'v3'),
  d1Databases: { DB: DB_ID },
}))
const db = await mf.getD1Database('DB')
const report = { files: [], rows_written: 0, rows_read: 0, changes: 0, statements: 0, ms: 0 }
for (const f of files) {
  const stmts = splitStatements(readFileSync(f, 'utf8'))
  const r = { file: basename(f), statements: stmts.length, rows_written: 0, rows_read: 0, changes: 0, ms: 0, max_stmt_ms: 0 }
  for (const s of stmts) {
    const t0 = performance.now()
    const res = await db.prepare(s).run()
    const ms = performance.now() - t0
    r.ms += ms
    r.max_stmt_ms = Math.max(r.max_stmt_ms, ms)
    r.rows_written += res.meta.rows_written ?? 0
    r.rows_read += res.meta.rows_read ?? 0
    r.changes += res.meta.changes ?? 0
    if (process.env.VERBOSE) console.log(`  ${res.meta.rows_written}w ${res.meta.rows_read}r ${res.meta.changes}c ${Math.round(ms)}ms  ${s.slice(0, 100)}`)
  }
  r.ms = Math.round(r.ms)
  r.max_stmt_ms = Math.round(r.max_stmt_ms)
  report.files.push(r)
  for (const k of ['rows_written', 'rows_read', 'changes', 'statements', 'ms']) report[k] += r[k]
  console.log(`${r.file}\t${r.statements} stmts\twritten ${r.rows_written}\tread ${r.rows_read}\tchanges ${r.changes}\t${r.ms} ms (max ${r.max_stmt_ms})`)
}
await mf.dispose()
console.log(`TOTAL\t${report.statements} stmts\twritten ${report.rows_written}\tread ${report.rows_read}\tchanges ${report.changes}\t${(report.ms / 1000).toFixed(1)} s`)
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 1))
