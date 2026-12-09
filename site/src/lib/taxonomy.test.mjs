// One taxonomy: pipeline/taxonomy.py is the source of the traditions, schools and content types; the Worker keeps a copy in
// lib/taxonomy.ts, the AI layer their English names in ai/embed-text.ts, and the interface their names in i18n/*.json.
// These tests fail with a list of what to change when one of them moves without the others (docs/BUILD-YOUR-OWN.md).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const tx = await import('./taxonomy.ts')
const format = await import('./format.ts')
const db = await import('./db.ts')
const { SCHOOL_NAMES, CONTENT_NAMES } = await import('../ai/embed-text.ts')

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const py = read('../../../pipeline/taxonomy.py')
const en = JSON.parse(read('../i18n/en.json'))
const zh = JSON.parse(read('../i18n/zh.json'))

/** The entries of one dict literal of taxonomy.py: [slug, [strings of its tuple]] in file order. */
function pyDict(name) {
  const start = py.indexOf(`\n${name}:`)
  assert.ok(start >= 0, `pipeline/taxonomy.py has no ${name}`)
  const body = py.slice(start, py.indexOf('\n}', start))
  return [...body.matchAll(/^\s*"([a-z0-9-]+)":\s*\(([^)]*)\)/gm)].map((m) => [m[1], [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1])])
}
const pyTraditions = [...(py.match(/\nTRADITIONS:[^=]*=\s*\(([^)]*)\)/)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1])
const pySchools = pyDict('SCHOOLS')
const pyContents = pyDict('CONTENTS')

test('taxonomy: the Worker has the pipeline\'s traditions, schools and content types, in the same order', () => {
  assert.ok(pyTraditions.length && pySchools.length && pyContents.length, 'read pipeline/taxonomy.py')
  assert.deepEqual([...tx.TRADITIONS], pyTraditions, 'lib/taxonomy.ts TRADITIONS = pipeline/taxonomy.py TRADITIONS')
  const bySlug = (rows) => [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  assert.deepEqual(bySlug(Object.entries(tx.SCHOOLS)), bySlug(pySchools.map(([s, [trad]]) => [s, trad])), 'lib/taxonomy.ts SCHOOLS = pipeline/taxonomy.py SCHOOLS (slug -> tradition)')
  // pages list schools under their tradition (schoolsOf), so the order that counts is the one within each tradition
  for (const trad of tx.TRADITIONS) assert.deepEqual(tx.schoolsOf(trad), pySchools.filter(([, [x]]) => x === trad).map(([s]) => s), `the schools of ${trad}, in order`)
  assert.deepEqual(tx.CONTENTS, pyContents.map(([c]) => c), 'lib/taxonomy.ts CONTENTS = pipeline/taxonomy.py CONTENTS')
  for (const [s, trad] of Object.entries(tx.SCHOOLS)) assert.ok(tx.isTradition(trad), `school ${s}: its tradition ${trad} is in TRADITIONS`)
  assert.ok(tx.isTradition(tx.ACROSS_TRADITIONS))
  assert.deepEqual([...tx.NAV_TRADITIONS], tx.TRADITIONS.filter((x) => x !== tx.ACROSS_TRADITIONS))
})

test('taxonomy: format.ts and db.ts hand on the same lists (no second copy)', () => {
  assert.equal(format.SCHOOLS, tx.SCHOOLS)
  assert.equal(format.CONTENTS, tx.CONTENTS)
  assert.equal(format.LAYERS, tx.LAYERS)
  assert.equal(db.TRADITIONS, tx.TRADITIONS)
  assert.equal(db.isTradition, tx.isTradition)
})

test('taxonomy: every tradition, school and content type has its name: English and Chinese from taxonomy.py, the AI layer\'s English', () => {
  const missing = []
  for (const x of tx.TRADITIONS) if (!en[`tradition.${x}`]) missing.push(`en.json tradition.${x}`)
  for (const [s, [, zhName, enName]] of pySchools) {
    if (en[`school.${s}`] !== enName) missing.push(`en.json school.${s} = ${JSON.stringify(enName)}`)
    if (zh[`school.${s}`] !== zhName) missing.push(`zh.json school.${s} = ${JSON.stringify(zhName)}`)
    if (SCHOOL_NAMES[s] !== enName) missing.push(`ai/embed-text.ts SCHOOL_NAMES[${s}] = ${JSON.stringify(enName)}`)
  }
  for (const [c, [zhName, enName]] of pyContents) {
    if (en[`content.${c}`] !== enName) missing.push(`en.json content.${c} = ${JSON.stringify(enName)}`)
    if (zh[`content.${c}`] !== zhName) missing.push(`zh.json content.${c} = ${JSON.stringify(zhName)}`)
    if (CONTENT_NAMES[c] !== enName) missing.push(`ai/embed-text.ts CONTENT_NAMES[${c}] = ${JSON.stringify(enName)}`)
  }
  assert.deepEqual(Object.keys(SCHOOL_NAMES), pySchools.map(([s]) => s), 'ai/embed-text.ts SCHOOL_NAMES has the schools of taxonomy.py and no others')
  assert.deepEqual(Object.keys(CONTENT_NAMES), pyContents.map(([c]) => c), 'ai/embed-text.ts CONTENT_NAMES has the content types of taxonomy.py and no others')
  assert.deepEqual(missing, [], 'names to add or change')
})

test('taxonomy: each home shelf names a tradition, schools or content types the library has, and has its title', () => {
  const wrong = []
  for (const s of tx.HOME_SECTIONS) {
    if (!en[`home.sec.${s.key}`]) wrong.push(`en.json home.sec.${s.key}`)
    if (s.tradition && !tx.isTradition(s.tradition)) wrong.push(`shelf ${s.key}: tradition ${s.tradition}`)
    for (const x of s.schools ?? []) if (!tx.isSchool(x)) wrong.push(`shelf ${s.key}: school ${x}`)
    for (const x of s.contents ?? []) if (!tx.isContent(x)) wrong.push(`shelf ${s.key}: content type ${x}`)
    if (!s.tradition && !s.schools?.length && !s.contents?.length) wrong.push(`shelf ${s.key}: names nothing to list`)
  }
  assert.deepEqual(wrong, [], 'lib/taxonomy.ts HOME_SECTIONS')
  assert.equal(db.HOME_SECTIONS, tx.HOME_SECTIONS)
})

test('taxonomy: the browser\'s own copies name the same traditions (public/state.js follows, public/ai.js labels)', async () => {
  const { FOLLOW_KEY } = await import('../account/sync.ts')
  const state = read('../../public/state.js')
  const follow = state.match(/^const FOLLOW_RE = (\/.*\/u)$/m)?.[1]
  assert.equal(follow, `/${FOLLOW_KEY.source}/u`, 'public/state.js FOLLOW_RE = account/sync.ts FOLLOW_KEY (built from TRADITIONS)')
  const ai = read('../../public/ai.js')
  const blocks = (ai.match(/^\s+ask_ph:/gm) ?? []).length
  assert.ok(blocks >= 8, 'public/ai.js has one block of strings per interface language')
  for (const x of tx.TRADITIONS) {
    const n = (ai.match(new RegExp(`^\\s+trad_${x.replace(/-/g, '\\-')}:`, 'gm')) ?? []).length
    assert.equal(n, blocks, `public/ai.js: trad_${x} in each of its ${blocks} language blocks`)
  }
})
