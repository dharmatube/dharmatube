#!/usr/bin/env node
// Side-by-side review of subtitle translation: the same fixed lines with and without the glossary, for a person to read.
// Does nothing paid by default. It prints the prompts' token estimate and, offline, what the glossary would add.
//
//   node scripts/eval-translate.mjs                        # offline: estimate + glossary hits, no network
//   node scripts/eval-translate.mjs --show-prompt          # also print the first prompt in full
//   node scripts/eval-translate.mjs --live --max-usd 0.05  # real calls; refuses if the estimate is above --max-usd
//
// Live calls use one of (read from the environment, never from a file here):
//   openai-compat  AI_API_KEY, optional AI_BASE_URL (default https://api.deepseek.com) and AI_MODEL (default deepseek-chat)
//   workers-ai     --provider workers-ai with CF_ACCOUNT_ID, CF_API_TOKEN; the model is --model, else AI_CF_MODEL, else the one
//                  configured in wrangler.jsonc (read at start, so a retired default cannot linger here). DeepSeek models
//                  get reasoning_effort "none" as the site sends it (provider.ts reasoningInput; --think to let them think).
// Options: --cases en-zh,th-en   only these cases   ·   --model @cf/…   compare a model (keep each run's output)   ·
//          --in-price --out-price   USD per million tokens (defaults: DeepSeek V4.1 Flash on Workers AI, $0.30 / $1.20,
//          or DeepSeek's own API, $0.27 / $1.10; check the provider's page)
import '../src/ai/test-setup.mjs'

const { findTerms, GLOSSARY_VERSION, glossaryBlock } = await import('../src/ai/glossary.ts')
const { LANG_NAME, translatePrompt, TRANSLATE_PROMPT_VERSION } = await import('../src/ai/prompts.ts')
const { estTokens, parseNumbered } = await import('../src/ai/text.ts')
const { reasoningInput } = await import('../src/ai/provider.ts')
const fs = await import('node:fs')

// What each set is there to catch is in `watch`, for the person reading the output.
const ENGLISH = {
  from: 'en',
  title: 'The Law of Karma and the Heart Sutra',
  channel: 'Forest Sangha',
  tradition: 'theravada',
  lines: [
    'So the Buddha taught that the law of comma is not about punishment,',
    'it is about intention. When Ajahn Chah was asked about this,',
    'he pointed the monks back to sati, to mindfulness of the breath.',
    'Now Thay, Thich Nhat Hanh, said in his book on the Heart Sutra',
    'that form is emptiness and emptiness is form.',
    'And prajna here is not knowledge you collect, it is seeing dukkha clearly.',
    "My friend Samantha asked if samatha comes first or vipassana,",
    'and Rinpoche laughed. The sun will shine anyway, he said.',
  ],
  watch: 'comma → karma from context; Samantha stays a person, samatha is the practice; shine stays the verb; titles and names; dukkha, sati kept where the tradition keeps them',
}
const CHINESE = {
  from: 'zh',
  title: '《心经》讲记 第三讲',
  channel: '禅堂开示',
  tradition: 'mahayana',
  lines: [
    '观自在菩萨，行深般若波罗蜜多时，',
    '照见五蕴皆空，度一切苦厄。',
    '这个「空」不是什么都没有，老师经常讲，',
    '而是缘起性空。我们回向给一切众生，',
    '法师说，念佛的人也要明白这个道理。',
    '师父当年在禅七里讲得很清楚，放下就是了。',
    '有人问，那业力怎么办？因果不空。',
    '阿姜查说的是同一件事吗？这要看你怎么听。',
  ],
  watch: 'Sutra wording kept as the established translation; 老师 is just a teacher, not roshi; 回向 → 迴向 in Traditional; 空 not forced to one word; 师父 and 法师 as titles',
}
const THAI = {
  from: 'th',
  title: 'ธรรมะเรื่องกรรมและสติ',
  channel: 'วัดป่าตัวอย่าง',
  tradition: 'theravada',
  lines: [
    'วันนี้จะพูดเรื่องกรรมและผลของกรรม',
    'กิจกรรมของวัดเราเลื่อนไปวันอาทิตย์นะ',
    'พระพุทธเจ้าทรงสอนว่า เจตนาคือตัวกรรม',
    'หลวงพ่อชาท่านเน้นเรื่องสติกับปัญญา',
    'ธรรมชาติของจิตนั้นเปลี่ยนแปลงตลอด นี่คืออนิจจัง',
    'เมื่อเห็นอนัตตา ความยึดมั่นก็ลดลง',
    'กรรมการวัดฝากบอกว่าให้ช่วยกันทำบุญ',
    'พอเข้าใจทุกข์แล้ว นิพพานก็ไม่ไกล',
  ],
  watch: 'กิจกรรม is an activity and กรรมการ a committee, neither is karma; ธรรมชาติ is nature; ทรงสอน is royal speech for the Buddha; หลวงพ่อชา is Ajahn Chah',
}
const CASES = {
  'en-zh': { ...ENGLISH, lang: 'zh' },
  'en-zh-Hant': { ...ENGLISH, lang: 'zh-Hant' },
  'en-ja': { ...ENGLISH, lang: 'ja' },
  'en-vi': { ...ENGLISH, lang: 'vi' },
  'zh-en': { ...CHINESE, lang: 'en' },
  'zh-zh-Hant': { ...CHINESE, lang: 'zh-Hant' },
  'zh-ko': { ...CHINESE, lang: 'ko' },
  'th-en': { ...THAI, lang: 'en' },
  'th-zh': { ...THAI, lang: 'zh' },
  'th-es': { ...THAI, lang: 'es' },
}

// ---------------------------------------------------------------- args

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (f, d) => {
  const i = argv.indexOf(f)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const live = has('--live')
const maxUsd = Number(val('--max-usd', ''))
const providerName = val('--provider', 'openai-compat')
const inPrice = Number(val('--in-price', providerName === 'workers-ai' ? '0.30' : '0.27'))
const outPrice = Number(val('--out-price', providerName === 'workers-ai' ? '1.20' : '1.10'))
const think = has('--think')
/** The Workers AI model the site is configured with (wrangler.jsonc vars.AI_CF_MODEL): the default to evaluate. */
function configuredModel() {
  try {
    const cfg = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    return /"AI_CF_MODEL"\s*:\s*"([^"]+)"/.exec(cfg)?.[1] ?? ''
  } catch {
    return ''
  }
}
const only = val('--cases', '')
const names = only ? only.split(',').map((s) => s.trim()) : Object.keys(CASES)
for (const n of names) {
  if (!CASES[n]) {
    console.error(`unknown case "${n}". Cases: ${Object.keys(CASES).join(', ')}`)
    process.exit(2)
  }
}

// ---------------------------------------------------------------- prompts and the estimate, always before any call

const build = (c, withGlossary) =>
  translatePrompt({
    lang: c.lang,
    title: c.title,
    channel: c.channel,
    tradition: c.tradition,
    from: c.from,
    terms: withGlossary ? findTerms(c.lines, c.lang, 24, { sourceLang: c.from }) : [],
    texts: c.lines,
    prev: [],
    from_line: 0,
    total: c.lines.length,
  })

const reqIn = (r) => estTokens(r.system + r.messages.map((m) => m.content).join('\n'))
// translated text runs about as long as the source, a little over for Thai and Burmese: count the source lines 1.5x
const reqOut = (c) => Math.ceil(c.lines.reduce((a, l) => a + estTokens(l) + 4, 0) * 1.5)

let totalIn = 0
let totalOut = 0
let calls = 0
const rows = names.map((name) => {
  const c = CASES[name]
  const a = build(c, true)
  const b = build(c, false)
  const tin = reqIn(a) + reqIn(b)
  const tout = reqOut(c) * 2
  totalIn += tin
  totalOut += tout
  calls += 2
  return { name, c, a, b, tin, tout }
})
const usd = (totalIn / 1e6) * inPrice + (totalOut / 1e6) * outPrice

console.log(`Glossary ${GLOSSARY_VERSION} · prompt ${TRANSLATE_PROMPT_VERSION}`)
console.log(`Estimate: ${names.length} cases × 2 = ${calls} calls, about ${totalIn.toLocaleString('en')} tokens in + ${totalOut.toLocaleString('en')} out`)
console.log(`Roughly $${usd.toFixed(4)} at $${inPrice}/M in, $${outPrice}/M out (assumed prices: check your provider, or pass --in-price and --out-price)`)
console.log('')

// ---------------------------------------------------------------- offline view

function complete() {
  if (providerName === 'workers-ai') {
    const account = process.env.CF_ACCOUNT_ID
    const token = process.env.CF_API_TOKEN
    const model = val('--model', '') || process.env.AI_CF_MODEL || configuredModel()
    if (!model) {
      console.error('no model: pass --model, set AI_CF_MODEL, or check wrangler.jsonc')
      process.exit(2)
    }
    if (!account || !token) {
      console.error('--provider workers-ai needs CF_ACCOUNT_ID and CF_API_TOKEN in the environment.')
      process.exit(2)
    }
    return {
      model,
      async run(r) {
        const system = /qwen3/i.test(model) ? `${r.system}\n/no_think` : r.system
        const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ messages: [{ role: 'system', content: system }, ...r.messages], max_tokens: r.maxTokens, temperature: r.temperature, ...(think ? {} : reasoningInput(model, {}, {})) }),
        })
        if (!resp.ok) throw new Error(`workers-ai ${resp.status}`)
        const d = await resp.json()
        const out = d.result?.response ?? d.result?.choices?.[0]?.message?.content ?? ''
        return { text: String(out).replace(/<think>[\s\S]*?<\/think>\s*/g, ''), usage: d.result?.usage }
      },
    }
  }
  const key = process.env.AI_API_KEY
  if (!key) {
    console.error('--live needs AI_API_KEY in the environment (or --provider workers-ai).')
    process.exit(2)
  }
  const base = (process.env.AI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const model = val('--model', '') || process.env.AI_MODEL || 'deepseek-chat'
  return {
    model,
    async run(r) {
      const resp = await fetch(base.endsWith('/chat/completions') ? base : `${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: r.system }, ...r.messages], max_tokens: r.maxTokens, temperature: r.temperature, stream: false }),
      })
      if (!resp.ok) throw new Error(`upstream ${resp.status}`)
      const d = await resp.json()
      return { text: d.choices?.[0]?.message?.content ?? '', usage: d.usage }
    },
  }
}

if (!live) {
  for (const { name, c, a } of rows) {
    console.log(`── ${name}: ${LANG_NAME[c.from] ?? c.from} → ${LANG_NAME[c.lang]}`)
    console.log(`   look for: ${c.watch}`)
    const hits = findTerms(c.lines, c.lang, 24, { sourceLang: c.from })
    console.log(glossaryBlock(hits, LANG_NAME[c.lang]) || '(no glossary terms found)')
    console.log('')
    if (has('--show-prompt') && name === rows[0].name) {
      console.log('SYSTEM\n' + a.system + '\n\nUSER\n' + a.messages[0].content + '\n')
    }
  }
  console.log('No model was called. To read real translations, after the spend is approved:')
  console.log('  node scripts/eval-translate.mjs --live --max-usd 0.05')
  process.exit(0)
}

// ---------------------------------------------------------------- live

if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
  console.error('--live needs --max-usd <amount>, so nothing is spent by accident.')
  process.exit(2)
}
if (usd > maxUsd) {
  console.error(`Estimate $${usd.toFixed(4)} is above --max-usd ${maxUsd}. Nothing was called. Use --cases to run fewer, or raise the limit.`)
  process.exit(2)
}
const provider = complete()
console.log(`LIVE: ${provider.model}\n`)
let spentIn = 0
let spentOut = 0
for (const { name, c, a, b } of rows) {
  console.log(`── ${name}: ${LANG_NAME[c.from] ?? c.from} → ${LANG_NAME[c.lang]}`)
  console.log(`   look for: ${c.watch}`)
  const [withG, without] = await Promise.all([provider.run(a), provider.run(b)])
  spentIn += (withG.usage?.prompt_tokens ?? reqIn(a)) + (without.usage?.prompt_tokens ?? reqIn(b))
  spentOut += (withG.usage?.completion_tokens ?? estTokens(withG.text)) + (without.usage?.completion_tokens ?? estTokens(without.text))
  const g = parseNumbered(withG.text, c.lines.length)
  const n = parseNumbered(without.text, c.lines.length)
  c.lines.forEach((line, i) => {
    console.log(`\n[${i + 1}] ${line}`)
    console.log(`  with    ${g[i] ?? '(missing)'}`)
    console.log(`  without ${n[i] ?? '(missing)'}${(g[i] ?? '') === (n[i] ?? '') ? '   (same)' : ''}`)
  })
  console.log('')
}
console.log(`Spent about ${spentIn.toLocaleString('en')} tokens in + ${spentOut.toLocaleString('en')} out, $${((spentIn / 1e6) * inPrice + (spentOut / 1e6) * outPrice).toFixed(4)} at the assumed prices.`)
