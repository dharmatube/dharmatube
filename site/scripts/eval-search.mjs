#!/usr/bin/env node
// Re-runnable search evaluation: the 22 queries of the 2026-11-26 audit (scripts/eval-cases.mjs SEARCH_CASES) against a
// base URL's /search page. Per query: the cards in page order, how many of the top 5 are on topic (a regex per query over
// each card's title and channel), the number of cards for queries the library should have nothing for, and the page time.
// With an admin token it also asks POST /admin/search-debug for the vector half (best exact score, matches over the floor,
// whether the exact stage made its budget). One JSONL line per query plus a summary.
//
//   node scripts/eval-search.mjs --url https://dharmatube.tv --label live
//   DHARMATUBE_ADMIN_TOKEN=… node scripts/eval-search.mjs --url … --debug        # adds the vector half (22 query embeddings)
//   node scripts/eval-search.mjs --compare a.jsonl b.jsonl
//
// Options: --url (default http://127.0.0.1:8811) · --only r01,r16 · --out file.jsonl (default $TMPDIR/dharmatube-eval/
// search-<label>-<time>.jsonl) · --label name · --delay-ms 1500 (the page counts in the search rate limit, 60 a minute).
// The token is read from the environment (DHARMATUBE_ADMIN_TOKEN or ADMIN_TOKEN), never from a file here.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { SEARCH_CASES } = await import('./eval-cases.mjs')

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f, d) => {
  const i = argv.indexOf(f)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}

function summaryLine(rs) {
  const topical = rs.filter((r) => r.p5 != null)
  const nothing = rs.filter((r) => r.nothing)
  const p5 = topical.length ? topical.reduce((a, r) => a + r.p5, 0) / topical.length : 0
  const ms = rs.map((r) => r.ms).sort((a, b) => a - b)
  return `${rs.length} queries · mean P@5 ${p5.toFixed(2)} over ${topical.length} topical · nothing-queries within their cap ${nothing.filter((r) => r.ok).length}/${nothing.length} · HTTP 200 ${rs.filter((r) => r.status === 200).length}/${rs.length} · median page ${ms[Math.floor(ms.length / 2)] ?? 0} ms`
}

if (has('--compare')) {
  const i = argv.indexOf('--compare')
  const read = (f) => new Map(fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]))
  const A = read(argv[i + 1])
  const B = read(argv[i + 2])
  console.log('id'.padEnd(5), 'query'.padEnd(36), 'P@5 / cards A→B'.padEnd(20), 'ms A→B')
  for (const id of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(id)
    const y = B.get(id)
    const f = (r) => (!r ? '—' : r.nothing ? `${r.cards}c` : String(r.p5))
    console.log(id.padEnd(5), String((x ?? y).q).slice(0, 35).padEnd(36), `${f(x)}→${f(y)}`.padEnd(20), `${x?.ms ?? '—'}→${y?.ms ?? '—'}`)
  }
  console.log(`A: ${summaryLine([...A.values()])}\nB: ${summaryLine([...B.values()])}`)
  process.exit(0)
}

const url = val('--url', 'http://127.0.0.1:8811').replace(/\/+$/, '')
const label = val('--label', 'run')
const delayMs = Number(val('--delay-ms', '1500'))
const only = new Set(val('--only', '').split(',').map((s) => s.trim()).filter(Boolean))
const token = has('--debug') ? process.env.DHARMATUBE_ADMIN_TOKEN || process.env.ADMIN_TOKEN || '' : ''
if (has('--debug') && !token) {
  console.error('--debug needs DHARMATUBE_ADMIN_TOKEN (or ADMIN_TOKEN) in the environment')
  process.exit(2)
}
const out = val('--out', path.join(os.tmpdir(), 'dharmatube-eval', `search-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`))
fs.mkdirSync(path.dirname(out), { recursive: true })

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" }
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENT[e] ?? m))).replace(/\s+/g, ' ').trim()

/** The video cards of a page in order: id, title, and the card's text (title, channel, meta). */
function cardsOf(html) {
  const out = []
  const seen = new Set()
  for (const m of html.matchAll(/<article class="(?:card|talk|lead)"[^>]*data-video-id="([A-Za-z0-9_-]{11})"[\s\S]*?<\/article>/g)) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    const title = /data-tr-title="[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(m[0])?.[1] ?? ''
    out.push({ id: m[1], title: text(title), text: text(m[0]) })
  }
  return out
}

const results = []
for (const c of SEARCH_CASES.filter((x) => !only.size || only.has(x.id))) {
  const t0 = Date.now()
  let status = 0
  let html = ''
  try {
    const r = await fetch(`${url}/search?q=${encodeURIComponent(c.q)}&lang=${encodeURIComponent(c.lang)}`, { headers: { 'user-agent': 'dharmatube-eval' } })
    status = r.status
    html = await r.text()
  } catch (err) {
    html = ''
    status = 0
    console.error(c.id, String(err).slice(0, 200))
  }
  const ms = Date.now() - t0
  const cards = cardsOf(html)
  const top = cards.slice(0, 5)
  const onTopic = c.on ? top.map((x) => c.on.test(x.text)) : []
  const p5 = c.on ? (top.length ? onTopic.filter(Boolean).length / Math.min(5, top.length) : 0) : null
  let vec = null
  if (token) {
    const d = await fetch(`${url}/admin/search-debug?q=${encodeURIComponent(c.q)}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .catch(() => null)
    const matches = Array.isArray(d?.matches) ? d.matches : []
    vec = d ? { matches: matches.length, above_floor: matches.filter((m) => m.exact != null && m.exact >= (d.floor ?? 0.52)).length, max_exact: Math.max(0, ...matches.map((m) => m.exact ?? 0)), exact_in_budget: d.exact_in_budget ?? null, ms: d.ms ?? null } : { error: true }
  }
  const rec = {
    id: c.id,
    label,
    at: new Date().toISOString(),
    url,
    lang: c.lang,
    q: c.q,
    status,
    ms,
    cards: cards.length,
    nothing: !!c.nothing,
    ok: c.nothing ? cards.length <= (c.max ?? 1) : p5 != null && p5 >= 0.6,
    p5,
    top5: top.map((x, i) => ({ id: x.id, title: x.title, on: c.on ? onTopic[i] : null })),
    vec,
    note: c.note ?? null,
  }
  results.push(rec)
  fs.appendFileSync(out, `${JSON.stringify(rec)}\n`)
  console.log(`${rec.ok ? 'ok  ' : 'LOW '} ${c.id} [${c.lang}] ${c.q.padEnd(34)} ${String(status).padEnd(4)} ${String(ms).padStart(5)}ms ${c.nothing ? `${cards.length} cards (cap ${c.max ?? 1})` : `P@5 ${p5?.toFixed(2)} of ${cards.length} cards`}`)
  for (const x of rec.top5) console.log(`        ${x.on == null ? ' ' : x.on ? '+' : '-'} ${x.id} ${x.title.slice(0, 80)}`)
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
}
console.log(`\n${summaryLine(results)}\nJSONL: ${out}`)
