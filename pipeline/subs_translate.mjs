#!/usr/bin/env node
// subs_translate.mjs — batch translation of stored transcripts with the site's own translator, for pipeline/subs_pilot.py.
//
// It runs site/src/ai/translate.ts translateLines() itself: the same prompt (prompts.ts translatePrompt, TRANSLATE_PROMPT_VERSION),
// the same glossary (glossary.ts findTerms, GLOSSARY_VERSION), the same 40-line chunks, 400-line pages, echo and alignment checks,
// and the same provider code (provider.ts getProvider: Workers AI DeepSeek with its fallbacks and reasoning off, as configured in
// site/wrangler.jsonc). It writes the TrDoc POST /api/translate would write (router.ts store(): provider, model, glossary, prompt,
// partial/done, failed, lines with the source line's fingerprint h), page by page, so a stopped run resumes where it stopped
// (store.ts resumeOf) and nothing translated is paid for twice. Not the live /api/translate path: that needs a Turnstile token per
// request, allows 20 requests per IP and 200 a day, and spends the 1M-token daily budget the site's Q&A shares.
//
//   node pipeline/subs_translate.mjs --jobs J.jsonl --out DIR --estimate                      # free: worst case and expected
//   node pipeline/subs_translate.mjs --jobs J.jsonl --out DIR --provider mock                 # free: pseudo-translations
//   node pipeline/subs_translate.mjs --jobs J.jsonl --out DIR --provider workers-ai --max-usd 15   # PAID (Cloudflare)
//
// Jobs (one JSON object per line, written by subs_pilot.py):
//   {video_id, src: <path of subs/<id>/<lang>.json>, from: <transcript lang>, targets: ["zh","en"], title, channel, tradition,
//    teachers: [{slug, name}]}
// Output: DIR/tr/<video_id>/<lang>.json. Ledger: --ledger (default DIR/../translate-ledger.jsonl), one line per job and language.
// workers-ai needs CF_API_TOKEN (or CF_AI_TOKEN) with Workers AI access, and CF_ACCOUNT_ID (else the one in wrangler.jsonc); keys
// are read from the environment only and never printed.
//
// Money gate, as in transcribe.py: --max-usd is required for a paid provider; the run refuses when the worst case of what is left
// (every chunk once at its output limit, MAX_TOKENS.translate) is above it; each call reserves its own worst case before it is
// sent and settles with the tokens the provider reports; a call that would pass the ceiling is not sent (the pages done so far
// are stored and the next run continues). Prices: --in-price / --out-price, USD per 1M tokens (default DeepSeek V4.1 Flash on
// Workers AI, $0.30 / $1.20).
import '../site/src/ai/test-setup.mjs'
import fs from 'node:fs'
import path from 'node:path'

const { translateLines, CHUNK_LINES, PAGE_LINES, MAX_TERMS_PER_CHUNK } = await import('../site/src/ai/translate.ts')
const { translatePrompt, TRANSLATE_PROMPT_VERSION } = await import('../site/src/ai/prompts.ts')
const { findTerms, entryBySlug, renderingOf, GLOSSARY_VERSION } = await import('../site/src/ai/glossary.ts')
const { getProvider, usableCache, CF_DEFAULT_MODEL } = await import('../site/src/ai/provider.ts')
const { resumeOf, lineKey } = await import('../site/src/ai/store.ts')
const { cleanLines, canonLang, estTokens } = await import('../site/src/ai/text.ts')
// the site's interface languages (i18n/index.ts LANGS; that module imports JSON, which Node will not load without attributes)
const SITE_LANGS = new Set([...fs.readFileSync(new URL('../site/src/i18n/index.ts', import.meta.url), 'utf8').matchAll(/\{ code: '([^']+)'/g)].map((m) => m[1]))
const isLang = (v) => SITE_LANGS.has(v)

// ---------------------------------------------------------------- args

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f, d) => {
  const i = argv.indexOf(f)
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d
}
const jobsPath = val('--jobs', '')
const outDir = val('--out', '')
if (!jobsPath || !outDir) {
  console.error('usage: subs_translate.mjs --jobs J.jsonl --out DIR [--estimate | --provider mock|workers-ai --max-usd N]')
  process.exit(2)
}
const providerName = val('--provider', 'mock')
const estimateOnly = has('--estimate')
const maxUsd = val('--max-usd', '') === '' ? null : Number(val('--max-usd', ''))
const inPrice = Number(val('--in-price', '0.30'))
const outPrice = Number(val('--out-price', '1.20'))
const parallel = Math.max(1, Number(val('--parallel', '2'))) // jobs at once; each runs translate.ts CONCURRENCY (4) chunks at once
// Workers AI's per-minute request limit is per account, shared with the live site: --max-inflight caps the model calls in
// flight across all jobs (0 = translate.ts's own CONCURRENCY per job), --min-gap-ms spaces their starts.
const maxInflight = Number(val('--max-inflight', '0')) || Infinity
const minGapMs = Number(val('--min-gap-ms', '0'))
const gate = { inflight: 0, waiters: [], last: 0 }
async function acquire() {
  while (gate.inflight >= maxInflight) await new Promise((r) => gate.waiters.push(r))
  gate.inflight++
  const wait = gate.last + minGapMs - Date.now()
  gate.last = Math.max(Date.now(), gate.last + minGapMs)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
}
function release() {
  gate.inflight--
  gate.waiters.shift()?.()
}
const ledgerPath = val('--ledger', path.join(path.dirname(path.resolve(outDir)), 'translate-ledger.jsonl'))
const usd = (tin, tout) => (tin * inPrice + tout * outPrice) / 1e6
const IN_X = 1.25 // input estimates can be off (transcribe.py WORST_IN_X)
const money = (x) => x.toFixed(x < 1 ? 4 : 2)

// ---------------------------------------------------------------- the site's provider configuration

const wranglerVars = (() => {
  try {
    const cfg = fs.readFileSync(new URL('../site/wrangler.jsonc', import.meta.url), 'utf8')
    const get = (k) => new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`).exec(cfg)?.[1]
    return Object.fromEntries(['AI_CF_MODEL', 'AI_CF_FALLBACK_MODEL', 'AI_CF_FALLBACK_MODELS', 'AI_REASONING', 'AI_TIMEOUT_MS', 'CF_ACCOUNT_ID'].map((k) => [k, get(k)]).filter(([, v]) => v != null))
  } catch {
    return {}
  }
})()

/** env.AI for Node: Workers AI over its REST API, returning what the binding returns (the `result`). CF_API_BASE is for the
 *  tests (a local fake); the default is Cloudflare's API. */
function restAi(account, token) {
  const base = (process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '')
  return {
    async run(model, input) {
      const r = await fetch(`${base}/accounts/${account}/ai/run/${model}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(input),
      })
      const d = await r.json().catch(() => null)
      if (!r.ok || !d || d.success === false) {
        const errs = JSON.stringify(d?.errors ?? []).slice(0, 200)
        throw new Error(`workers-ai HTTP ${r.status} ${errs}`)
      }
      return d.result
    },
  }
}

function makeProvider() {
  if (providerName === 'mock') return getProvider({ AI_PROVIDER: 'mock' })
  if (providerName !== 'workers-ai') {
    console.error(`--provider ${providerName}: use mock or workers-ai`)
    process.exit(2)
  }
  const token = process.env.CF_API_TOKEN || process.env.CF_AI_TOKEN
  const account = process.env.CF_ACCOUNT_ID || wranglerVars.CF_ACCOUNT_ID
  if (!token || !account) {
    console.error('--provider workers-ai needs CF_API_TOKEN (or CF_AI_TOKEN) and CF_ACCOUNT_ID in the environment')
    process.exit(2)
  }
  const { CF_ACCOUNT_ID, ...vars } = wranglerVars
  return getProvider({ ...vars, AI_TIMEOUT_MS: val('--timeout-ms', vars.AI_TIMEOUT_MS), AI_PROVIDER: 'workers-ai', AI: restAi(account, token) })
}

// ---------------------------------------------------------------- jobs and what is left of them

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
const trPath = (id, lang) => path.join(outDir, 'tr', id, `${lang}.json`)

const jobs = fs
  .readFileSync(jobsPath, 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))

/** One task per job and target: the source lines and where a stored translation stands. */
function tasks(provider) {
  const out = []
  for (const j of jobs) {
    const src = readJson(j.src)
    const lines = cleanLines(src?.lines)
    if (!lines.length) {
      console.error(`${j.video_id}: no transcript lines in ${j.src}; skipped`)
      continue
    }
    const from = src.lang || j.from
    for (const lang of j.targets) {
      if (!isLang(lang)) {
        console.error(`${j.video_id}: ${lang} is not one of the site's languages; skipped`)
        continue
      }
      if (canonLang(from) === lang) continue // the transcript itself: nothing to translate
      const stored = readJson(trPath(j.video_id, lang))
      const usable = stored && Array.isArray(stored.lines) && stored.lines.length && usableCache(stored.model, provider)
      const resume = usable ? resumeOf(stored, lines, from) : null
      out.push({ job: j, lang, from, lines, resume, done: !!resume?.complete })
    }
  }
  return out
}

/** The requests translateLines will make for a task's untranslated lines, built the same way (glossary per chunk). */
function plannedCalls(t) {
  const n = t.lines.length
  const start = t.resume?.done ?? 0
  const calls = []
  for (let page = start; page < n; page += PAGE_LINES) {
    const end = Math.min(n, page + PAGE_LINES)
    for (let i = page; i < end; i += CHUNK_LINES) {
      const texts = t.lines.slice(i, Math.min(end, i + CHUNK_LINES)).map((l) => l.t)
      const prev = t.lines.slice(Math.max(0, i - 2), i).map((l) => l.t)
      const req = translatePrompt({ lang: t.lang, title: t.job.title ?? '', channel: t.job.channel ?? '', tradition: t.job.tradition, from: t.from, teachers: teachersIn(t.job, t.lang), terms: findTerms(texts, t.lang, MAX_TERMS_PER_CHUNK, { sourceLang: t.from }), texts, prev, from_line: i, total: n })
      const tin = estTokens(req.system + req.messages.map((m) => m.content).join('\n'))
      const tsrc = texts.reduce((a, x) => a + estTokens(x) + 4, 0)
      calls.push({ tin, maxOut: req.maxTokens, expOut: Math.ceil(tsrc * 1.3) })
    }
  }
  return calls
}

/** The router's teachers line: the video's teachers in exactly the target language (glossary), else as named; at most 4. */
function teachersIn(job, lang) {
  return (job.teachers ?? [])
    .slice(0, 4)
    .map((x) => {
      const e = x.slug ? entryBySlug(x.slug) : null
      return e ? renderingOf(e, lang) : x.name
    })
    .filter(Boolean)
}

// ---------------------------------------------------------------- run

// --estimate sends nothing, so it needs no key: the provider is only named
const provider = estimateOnly && providerName === 'workers-ai' ? { name: 'workers-ai', model: wranglerVars.AI_CF_MODEL ?? CF_DEFAULT_MODEL } : makeProvider()
const all = tasks(provider)
const left = all.filter((t) => !t.done)
let worst = 0
let expected = 0
let lineCount = 0
for (const t of left) {
  for (const c of plannedCalls(t)) {
    worst += usd(c.tin * IN_X, c.maxOut)
    expected += usd(c.tin, c.expOut)
  }
  lineCount += t.lines.length - (t.resume?.done ?? 0)
}
const per = {}
for (const t of left) per[t.lang] = (per[t.lang] ?? 0) + 1
console.log(`translate: ${left.length} of ${all.length} (talk, language) to do (${Object.entries(per).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), ${lineCount.toLocaleString('en')} lines; provider ${provider.name} ${provider.model}; glossary ${GLOSSARY_VERSION}, prompt ${TRANSLATE_PROMPT_VERSION}`)
console.log(`  expected ≈ $${money(expected)}, worst case $${money(worst)} (each chunk once at its output limit) at $${inPrice}/M in, $${outPrice}/M out`)
if (estimateOnly) process.exit(0)
const paid = provider.name !== 'mock'
if (paid && maxUsd == null) {
  console.error('a paid provider needs --max-usd (this run\'s ceiling, USD)')
  process.exit(2)
}
if (paid && worst > maxUsd) {
  console.error(`refused: the worst case $${money(worst)} is above --max-usd ${maxUsd}. Nothing was sent.`)
  process.exit(2)
}

class BudgetStop extends Error {}
const budget = { spent: 0, reserved: 0, calls: 0, stopped: '' }
/** The provider under the ceiling: reserve the call's worst case, settle with the reported tokens. */
const guarded = {
  ...provider,
  async complete(r) {
    if (budget.stopped) throw new BudgetStop(budget.stopped)
    const hold = usd(estTokens(r.system + r.messages.map((m) => m.content).join('\n')) * IN_X, r.maxTokens)
    if (paid && budget.spent + budget.reserved + hold > maxUsd + 1e-12) {
      budget.stopped = `--max-usd ${maxUsd} reached (spent $${budget.spent.toFixed(4)})`
      throw new BudgetStop(budget.stopped)
    }
    budget.reserved += hold
    await acquire()
    try {
      const res = await provider.complete(r)
      budget.spent += usd(res.inTokens, res.outTokens)
      budget.calls++
      return res
    } finally {
      release()
      budget.reserved -= hold
    }
  },
}

fs.mkdirSync(path.dirname(path.resolve(ledgerPath)), { recursive: true })
const ledger = (row) => fs.appendFileSync(ledgerPath, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n')

async function runTask(t) {
  const { job, lang, from, lines } = t
  if (budget.stopped) return
  const tally = { inTokens: 0, outTokens: 0 }
  const created = new Date().toISOString()
  const keys = lines.map((l) => lineKey(l.t))
  const file = trPath(job.video_id, lang)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let stored = null
  // exactly router.ts store(): written after every page, so a stop keeps what was done
  const store = async (r) => {
    const doc = {
      video_id: job.video_id,
      lang,
      from,
      source: 'ai',
      provider: provider.name,
      model: provider.model,
      glossary: GLOSSARY_VERSION,
      prompt: TRANSLATE_PROMPT_VERSION,
      created_at: created,
      ...(r.partial ? { partial: true, done: r.done } : {}),
      ...(r.failed.length ? { failed: r.failed } : {}),
      lines: r.lines.map((l, i) => ({ ...l, h: keys[i] })),
    }
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(doc))
    fs.renameSync(`${file}.tmp`, file)
    stored = doc
  }
  const t0 = Date.now()
  try {
    const res = await translateLines(guarded, { lines, lang, title: job.title ?? '', channel: job.channel ?? '', from, tradition: job.tradition, teachers: teachersIn(job, lang), resume: t.resume, onPage: store }, tally)
    if (!stored || stored.partial) await store(res)
    ledger({ video_id: job.video_id, lang, from, provider: provider.name, model: provider.model, lines: lines.length, from_line: t.resume?.done ?? 0, done: res.done, partial: res.partial, failed: res.failed, fallbacks: res.fallbacks, terms: res.terms, in: tally.inTokens, out: tally.outTokens, usd: usd(tally.inTokens, tally.outTokens), ms: Date.now() - t0 })
    console.log(`${job.video_id} ${from}→${lang}: ${lines.length} lines${res.failed.length ? `, ${res.failed.length} chunks left empty` : ''}${res.fallbacks ? `, ${res.fallbacks} lines missing` : ''}, ${tally.inTokens + tally.outTokens} tokens`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    ledger({ video_id: job.video_id, lang, from, provider: provider.name, model: provider.model, lines: lines.length, done: stored?.done ?? t.resume?.done ?? 0, partial: true, error: msg.slice(0, 300), in: tally.inTokens, out: tally.outTokens, usd: usd(tally.inTokens, tally.outTokens), ms: Date.now() - t0 })
    console.error(`${job.video_id} ${from}→${lang}: stopped (${msg.slice(0, 160)})${stored ? `; ${stored.done ?? lines.length} lines kept, the next run continues` : ''}`)
  }
}

const queue = [...left]
await Promise.all(
  Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    while (queue.length && !budget.stopped) await runTask(queue.shift())
  }),
)
const finished = tasks(provider).filter((t) => t.done).length
console.log(`translate ${budget.stopped ? `stopped: ${budget.stopped}` : 'finished'}; ${budget.calls} calls, $${budget.spent.toFixed(4)}${paid ? '' : ' (mock: nothing paid)'}; ${finished} of ${all.length} complete → ${path.join(outDir, 'tr')}`)
process.exit(budget.stopped || finished < all.length ? 1 : 0)
