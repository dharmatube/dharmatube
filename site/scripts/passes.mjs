#!/usr/bin/env node
// Pass codes from the command line: a wrapper of POST /admin/passes (src/passes/router.tsx passesAdmin). Prints a table
// and, for new codes, one ready-to-send line each with its link (https://dharmatube.tv/redeem/<code>).
//
//   node scripts/passes.mjs create friend --count 20 --label "launch friends"     gift codes, one account each, 365 days
//   node scripts/passes.mjs create org --name "Example Monastery" --code EXAMPLE --max 300
//                                                                                 one code for an organisation's members
//   node scripts/passes.mjs list                                                  every code: members, today's and total use
//   node scripts/passes.mjs revoke DT-ABCD-EFGH                                   the code stops; its passes end now
//   node scripts/passes.mjs extend EXAMPLE --days 365                             every pass from it gets 365 more days
// Options: --days N (how long a pass lasts), --max N (accounts per code), --expires-days N (the code itself stops working
//   after N days), --lang zh|en (the ready-to-send lines; default zh), --json (the raw reply), --base URL (default
//   https://dharmatube.tv; a local dev server: http://127.0.0.1:8799).
// The token is read from the environment (DHARMATUBE_ADMIN_TOKEN or ADMIN_TOKEN), never from a file here. The numbers
// (answers a day, default days and accounts) are the site's own (src/passes/tiers.ts), as the reply gives them.

const args = process.argv.slice(2)
const flag = (k) => args.includes(k)
const opt = (k, d) => {
  const i = args.indexOf(k)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : d
}
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--json'].includes(args[i - 1])))
const [cmd, arg] = positional
const BASE = String(opt('--base', 'https://dharmatube.tv')).replace(/\/+$/, '')
const LANG = opt('--lang', 'zh') === 'en' ? 'en' : 'zh'
const TOKEN = process.env.DHARMATUBE_ADMIN_TOKEN || process.env.ADMIN_TOKEN || ''

function usage(msg) {
  if (msg) console.error(msg)
  console.error('usage: passes.mjs create friend|org [options] | list | revoke <code> | extend <code> --days N   (see the top of this file)')
  process.exit(2)
}
if (!cmd) usage()
if (!TOKEN) {
  console.error('DHARMATUBE_ADMIN_TOKEN (or ADMIN_TOKEN) is not set')
  process.exit(2)
}
const num = (k) => {
  const v = opt(k)
  if (v == null) return undefined
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) usage(`${k} wants a positive number`)
  return n
}

async function call(body) {
  let r
  try {
    r = await fetch(`${BASE}/admin/passes`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  } catch (err) {
    console.error(`no answer from ${BASE}: ${err.message}`)
    process.exit(1)
  }
  const data = await r.json().catch(() => ({}))
  if (!r.ok) {
    const why = { 401: 'the token is wrong', 404: data.field === 'code' ? 'no such code' : 'the route is off (no ADMIN_TOKEN secret on the site?)', 409: data.error === 'code_taken' ? `the code ${data.code} is taken` : data.error, 503: 'accounts are off on this site' }[r.status]
    console.error(`${r.status} ${why ?? JSON.stringify(data)}`)
    process.exit(1)
  }
  return data
}

/** A plain table: columns sized to their longest cell (CJK counted as two). */
function table(rows, cols) {
  const w = (s) => [...String(s)].reduce((n, ch) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1), 0)
  const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - w(s)))
  const widths = cols.map(([h, f]) => Math.max(w(h), ...rows.map((r) => w(f(r)))))
  console.log(cols.map(([h], i) => pad(h, widths[i])).join('  '))
  console.log(widths.map((n) => '-'.repeat(n)).join('  '))
  for (const r of rows) console.log(cols.map(([, f], i) => pad(f(r), widths[i])).join('  '))
}
const short = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n))
const howLong = (days) => (LANG === 'zh' ? (days === 365 ? '一年内' : `${days} 天内`) : days === 365 ? 'for a year' : `for ${days} days`)

/** The line to send with a code. */
function line(c) {
  if (c.kind === 'org')
    return LANG === 'zh'
      ? `${c.org_name} 的 DharmaTube 团体卡：每位成员打开 ${c.link} ，用自己的邮箱登录即可，${howLong(c.days)}每天 ${c.daily} 次 AI 回答，免费。`
      : `A DharmaTube pass from ${c.org_name}: each member opens ${c.link} and signs in with their own email (${c.daily} AI answers a day ${howLong(c.days)}, free).`
  return LANG === 'zh'
    ? `送你一张 DharmaTube 亲友卡：打开 ${c.link} ，用邮箱登录即可，${howLong(c.days)}每天 ${c.daily} 次 AI 回答，免费。`
    : `A DharmaTube gift pass for you: open ${c.link} and sign in with your email (${c.daily} AI answers a day ${howLong(c.days)}, free).`
}

if (cmd === 'create') {
  const kind = arg
  if (kind !== 'friend' && kind !== 'org') usage('create friend | create org')
  const body = { action: 'create', kind, label: opt('--label'), name: opt('--name'), code: opt('--code'), count: num('--count'), max: num('--max'), days: num('--days'), expires_days: num('--expires-days') }
  if (kind === 'org' && !body.name) usage('an organisation code needs --name "<the name its members see>"')
  if (kind === 'friend' && body.code) usage('--code (a vanity code) is for organisations')
  const res = await call(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)))
  if (flag('--json')) console.log(JSON.stringify(res, null, 2))
  else {
    table(res.codes, [
      ['code', (c) => c.show],
      ['kind', (c) => c.kind],
      ['name / label', (c) => c.org_name || c.label || ''],
      ['a day', (c) => c.daily],
      ['days', (c) => c.days],
      ['accounts', (c) => c.max],
      ['code ends', (c) => (c.expires_at ? c.expires_at.slice(0, 10) : '-')],
    ])
    console.log('')
    for (const c of res.codes) console.log(line(c))
  }
} else if (cmd === 'list') {
  const res = await call({ action: 'list' })
  if (flag('--json')) console.log(JSON.stringify(res, null, 2))
  else {
    table(res.codes, [
      ['code', (c) => c.show],
      ['kind', (c) => c.kind],
      ['name / label', (c) => c.org_name || c.label || ''],
      ['members', (c) => `${c.members}/${c.max}`],
      ['active', (c) => c.active],
      ['today', (c) => `${c.today.n} (${short(c.today.tokens)})`],
      ['total', (c) => `${c.total.n} (${short(c.total.tokens)})`],
      ['made', (c) => c.created_at.slice(0, 10)],
      ['state', (c) => (c.revoked_at ? `revoked ${c.revoked_at.slice(0, 10)}` : c.expires_at && Date.parse(c.expires_at) < Date.now() ? 'ended' : 'live')],
    ])
    const inv = res.invitations
    console.log(`\ninvitations (all together): today ${inv.today.n} answers (${short(inv.today.tokens)} tokens), total ${inv.total.n} (${short(inv.total.tokens)})`)
    console.log(`pass budget today (${res.day} ET): ${short(res.budget.used)} of ${short(res.budget.budget)} tokens`)
    console.log('answers (tokens); members = accounts holding a pass from the code; active = whose pass has not ended')
  }
} else if (cmd === 'revoke') {
  if (!arg) usage('revoke <code>')
  const res = await call({ action: 'revoke', code: arg })
  console.log(flag('--json') ? JSON.stringify(res, null, 2) : `${res.code}: ${res.revoked ? 'revoked' : 'was already revoked'}; ${res.ended} pass(es) ended now`)
} else if (cmd === 'extend') {
  const days = num('--days')
  if (!arg || !days) usage('extend <code> --days N')
  const res = await call({ action: 'extend', code: arg, days })
  console.log(flag('--json') ? JSON.stringify(res, null, 2) : `${res.code}: ${res.extended} pass(es) got ${res.days} more days`)
} else usage(`unknown command ${cmd}`)
