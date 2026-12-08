// Checks for the content-type line and the ?type= filter (ctype.ts, and the type-filtered queries in db.ts).
// Run: node --test src/lib/*.test.mjs   (Node 22.15+ strips types)
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import '../ai/test-setup.mjs'

const { VIDEO_TYPES, isVideoType, CONTENT_TO_TYPE, typeFromContent, withParam, ctKey, scanPlan, spokenScanPlan, TYPE_SCAN_CAP } = await import('./ctype.ts')
const { CONTENTS } = await import('./format.ts')
const db = await import('./db.ts')
const { DatabaseSync } = await import('node:sqlite')

const here = new URL('.', import.meta.url)

test('the 13 types: the labels docs/LABELS.md lists, each once', () => {
  assert.equal(VIDEO_TYPES.length, 13)
  assert.equal(new Set(VIDEO_TYPES).size, 13)
  const labels = readFileSync(new URL('../../../docs/LABELS.md', here), 'utf8')
  const row = labels.split('\n').find((l) => l.startsWith('| `content_type`'))
  const listed = [...row.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).filter((x) => x !== 'content_type')
  assert.deepEqual([...listed].sort(), [...VIDEO_TYPES].sort())
  assert.ok(isVideoType('documentary'))
  assert.ok(!isVideoType('chant'))
  assert.ok(!isVideoType('@documentary'))
  assert.ok(!isVideoType(undefined))
})

test('old channel-level slugs: every one opens a real type, nothing else does', () => {
  assert.deepEqual(Object.keys(CONTENT_TO_TYPE).sort(), [...CONTENTS].sort())
  for (const c of CONTENTS) assert.ok(isVideoType(typeFromContent(c)), c)
  assert.equal(typeFromContent('teaching'), 'teaching') // same URL, now the per-video line
  assert.equal(typeFromContent('chant'), 'chanting')
  assert.equal(typeFromContent('meditation'), 'guided-meditation')
  assert.equal(typeFromContent('canon'), 'commentary')
  assert.equal(typeFromContent('@chant'), null)
  assert.equal(typeFromContent('toString'), null) // not an inherited property
  assert.equal(typeFromContent('UCabcdefghijklmnopqrstuv'), null)
})

test('withParam: sets or clears one parameter, keeps the others in order, drops page and lang', () => {
  assert.equal(withParam('/tradition/mahayana', 'type', 'qa'), '/tradition/mahayana?type=qa')
  assert.equal(withParam('/tradition/mahayana?page=4', 'type', 'qa'), '/tradition/mahayana?type=qa')
  assert.equal(withParam('/language/en?tradition=theravada&page=2', 'type', 'documentary'), '/language/en?tradition=theravada&type=documentary')
  assert.equal(withParam('/language/en?tradition=theravada&type=qa&page=2', 'tradition', 'mahayana'), '/language/en?tradition=mahayana&type=qa')
  assert.equal(withParam('/language/en?tradition=theravada&type=qa', 'type', null), '/language/en?tradition=theravada')
  assert.equal(withParam('/text/heart-sutra?spoken=en&tradition=mahayana&type=qa', 'type', 'guided-meditation'), '/text/heart-sutra?spoken=en&tradition=mahayana&type=guided-meditation')
  assert.equal(withParam('/search?q=%E5%BF%83%E7%BB%8F+heart&lang=ja&spoken=zh', 'type', 'qa'), '/search?q=%E5%BF%83%E7%BB%8F+heart&spoken=zh&type=qa')
  assert.equal(withParam('/c/@plumvillage?type=qa&page=3', 'type', ''), '/c/@plumvillage')
  assert.equal(withParam('/s/gelug?type=qa&page=9', 'page', null), '/s/gelug?type=qa') // the pager's base
  assert.equal(withParam('/text/%E5%BF%83%E7%BB%8F', 'type', 'qa'), '/text/%E5%BF%83%E7%BB%8F?type=qa')
})

test('ctKey: unfiltered keys stay as they were, each type gets its own', () => {
  assert.equal(ctKey('trad:mahayana:1', undefined), 'trad:mahayana:1')
  assert.equal(ctKey('trad:mahayana:1', ''), 'trad:mahayana:1')
  const keys = VIDEO_TYPES.map((x) => ctKey('trad:mahayana:1', x))
  assert.equal(new Set(keys).size, 13)
  assert.ok(keys.every((k) => k.startsWith('trad:mahayana:1:ct=')))
  assert.notEqual(ctKey('trad:mahayana:1', 'qa'), ctKey('trad:mahayana:10', 'qa'))
  assert.notEqual(ctKey('lang:en::1', 'qa'), ctKey('lang:en:theravada:1', 'qa'))
})

test('scanPlan: the smaller range drives; unknown type counts never pick the type side', () => {
  // counts unknown (no cron yet): always the page's own side
  assert.equal(scanPlan({ own: 718358, type: undefined }), 'own')
  assert.equal(scanPlan({ own: 718358, type: null }), 'own')
  // a rare type in a large tradition: the whole type range, sorted
  assert.equal(scanPlan({ own: 673310, type: 3143 }), 'type')
  // a common type: the tradition's own order, stopping once the window is full
  assert.equal(scanPlan({ own: 673310, type: 797490 }), 'own')
  // both over the cap: still the smaller (ceremonies in Mahayana: the type's best, re-sorted)
  assert.equal(scanPlan({ own: 718358, type: 142133 }), 'type')
  assert.equal(scanPlan({ own: 319548, type: 83926 }), 'type')
  // a small own range always drives
  assert.equal(scanPlan({ own: 915, type: 3143 }), 'own')
  assert.equal(scanPlan({ own: 17208, type: 797490 }), 'own')
  // own unknown: the type side when its count is known
  assert.equal(scanPlan({ own: undefined, type: TYPE_SCAN_CAP }), 'type')
  assert.equal(scanPlan({ own: 50, type: 50 }), 'own') // ties: own
  assert.equal(scanPlan({ own: 50, type: Number.NaN }), 'own')
})

test('spokenScanPlan: a language smaller than the tradition drives; unknown sizes keep the tradition side', () => {
  // the local copy's sizes (11-20): French in Mahayana reads all 8,283 French videos, not 704,591 Mahayana ones
  assert.equal(spokenScanPlan({ own: 704591, spoken: 8283 }), 'lang')
  assert.equal(spokenScanPlan({ own: 662461, spoken: 311500 }), 'lang') // Chinese in Theravada
  assert.equal(spokenScanPlan({ own: 168697, spoken: 245290 }), 'own') // English in Vajrayana: dense, stops early
  assert.equal(spokenScanPlan({ own: 915, spoken: 310384 }), 'own') // secular is the smaller range
  assert.equal(spokenScanPlan({ own: 704591, spoken: undefined }), 'own')
  assert.equal(spokenScanPlan({ own: undefined, spoken: 8283 }), 'lang')
  assert.equal(spokenScanPlan({ own: 50, spoken: 50 }), 'own')
})

test('every type and every new string in all 8 interface languages', () => {
  const dir = new URL('../i18n/', here)
  const files = readdirSync(dir).filter((f) => /^[a-z]{2}(-Hant)?\.json$/.test(f))
  assert.equal(files.length, 8)
  const en = JSON.parse(readFileSync(new URL('en.json', dir), 'utf8'))
  for (const f of files) {
    const d = JSON.parse(readFileSync(new URL(f, dir), 'utf8'))
    for (const x of VIDEO_TYPES) {
      assert.ok(d[`ct.${x}`], `${f} ct.${x}`)
      assert.ok(d[`ctp.${x}`], `${f} ctp.${x}`)
    }
    for (const k of ['type.filter', 'type.none', 'type.none_action', 'type.filtered', 'type.filtered_spoken', 'browse.lede']) assert.ok(d[k], `${f} ${k}`)
    for (const k of ['type.filtered', 'type.filtered_spoken']) for (const v of ['{n}', '{type}']) assert.ok(d[k].includes(v), `${f} ${k} ${v}`)
    assert.ok(d['type.filtered_spoken'].includes('{lang}'), f)
    if (f !== 'en.json') assert.notEqual(d['browse.lede'], en['browse.lede'], f)
  }
})

// ---------------------------------------------------------------- the queries, on a small library in memory

/** A D1 stand-in over node:sqlite: prepare/bind/all/first/batch, ?N parameters as D1 binds them. */
function fakeD1(sq) {
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: sq.prepare(sql).all(...args) }),
    first: async () => sq.prepare(sql).get(...args) ?? null,
  })
  return { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
}

function library() {
  const sq = new DatabaseSync(':memory:')
  const migrations = new URL('../../migrations/', here)
  for (const f of readdirSync(migrations).filter((x) => x.endsWith('.sql')).sort()) sq.exec(readFileSync(new URL(f, migrations), 'utf8'))
  const traditions = ['theravada', 'mahayana', 'vajrayana']
  const layers = ['core', 'major', 'listed', 'watch']
  const boost = { core: 100, major: 40, listed: 0, watch: -40 }
  const chIns = sq.prepare(`INSERT INTO channels (channel_id, handle, name, tradition, school, content, layer, band_rank, score, site_videos) VALUES (?,?,?,?,?,?,?,?,?,?)`)
  for (let i = 0; i < 12; i++) {
    const trad = traditions[i % 3]
    chIns.run(`UC${String(i).padStart(22, '0')}`, `@ch${i}`, `Channel ${i}`, trad, trad === 'vajrayana' ? 'gelug' : null, 'teaching', layers[i % 4], 0, 50 - i, 0)
  }
  const vIns = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, orig_lang, published_at, tradition, school, layer, content, content_type, rank_score, rank_trad, restricted, live_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  let n = 0
  for (let i = 0; i < 600; i++) {
    const ch = i % 12
    const trad = traditions[ch % 3]
    const layer = layers[ch % 4]
    // teaching most, documentary rare; scores in a few tie groups like the real ones
    const type = i % 50 === 7 ? 'documentary' : i % 5 === 1 ? 'qa' : i % 9 === 2 ? 'chanting' : 'teaching'
    const score = [465, 365, 335, 300, 200][i % 5] - (i % 3) * 10
    vIns.run(`fx${String(i).padStart(9, '0')}`, `UC${String(ch).padStart(22, '0')}`, `Talk ${i}`, i % 4 ? 'en' : 'zh', new Date(Date.UTC(2026, 0, 1) + ((i * 7919) % 600) * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      trad, trad === 'vajrayana' ? 'gelug' : null, layer, 'teaching', type, score, score + boost[layer], i % 97 === 0 ? 1 : 0, 'none')
    n++
  }
  sq.exec(`UPDATE channels SET site_videos = (SELECT COUNT(*) FROM videos v WHERE v.channel_id = channels.channel_id)`)
  return { sq, d1: fakeD1(sq), n }
}

const ids = (rows) => rows.map((r) => r.video_id)

test('ranked lists by type: own side, type side and the planner give the same list, filtered right', async () => {
  const { d1 } = library()
  for (const filter of [{ tradition: 'mahayana' }, { school: 'gelug' }, { origLang: 'en' }, { origLang: 'zh', tradition: 'theravada' }]) {
    for (const contentType of ['qa', 'documentary', 'teaching']) {
      for (const page of [1, 2]) {
        const o = { ...filter, contentType, limit: 8, offset: (page - 1) * 8, perChannel: 2 }
        const plain = await db.ranked(d1, o)
        const own = await db.ranked(d1, { ...o, scan: 'own' })
        const type = await db.ranked(d1, { ...o, scan: 'type' })
        const label = JSON.stringify(o)
        assert.deepEqual(ids(own), ids(plain), `own ${label}`)
        assert.deepEqual(ids(type), ids(plain), `type ${label}`)
        for (const v of plain) {
          assert.equal(v.content_type, contentType, label)
          assert.equal(v.restricted, 0, label)
          if (filter.tradition) assert.equal(v.tradition, filter.tradition, label)
          if (filter.school) assert.equal(v.school, filter.school, label)
          if (filter.origLang) assert.equal(v.orig_lang, filter.origLang, label)
        }
      }
    }
  }
  // the type line itself: contentType alone, rank_score order
  const docs = await db.ranked(d1, { contentType: 'documentary', limit: 50, perChannel: 3 })
  assert.equal(docs.length, 12)
  assert.ok(docs.every((v) => v.content_type === 'documentary'))
})

test('the scanned statements put the parameters where the SQL expects them', () => {
  const { d1 } = library()
  for (const scan of ['own', 'type']) {
    const st = db.rankedStmt(d1, { tradition: 'mahayana', contentType: 'qa', scan, limit: 24, offset: 48, perChannel: 2 })
    const max = Math.max(...[...st.sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])))
    assert.equal(max, st.args.length, scan)
    assert.equal(st.args.at(-1), 48) // offset
    assert.equal(st.args.at(-2), 24) // limit
    assert.ok(st.args.includes(TYPE_SCAN_CAP), scan)
  }
  // without a scan the statement is what it was (no subquery)
  const plain = db.rankedStmt(d1, { tradition: 'mahayana', limit: 24 })
  assert.ok(!plain.sql.includes('rowid'))
})

test('a spoken language within a tradition or school: a bounded read of one range, the exact list while it fits', async () => {
  const { d1, sq } = library()
  // the list by hand: feed videos of both filters, rank_trad with the per-channel penalty (db.ts rankedStmt; node:sqlite
  // binds a JS number as a REAL, so (rn - 1) / perChannel divides as one here)
  const exact = (f, per, limit, offset) => {
    const rows = sq
      .prepare(`SELECT video_id, channel_id, rank_trad AS rs, published_at FROM videos WHERE restricted = 0 AND orig_lang = ? AND ${f.school ? 'school' : 'tradition'} = ?`)
      .all(f.origLang, f.school ?? f.tradition)
      .sort((a, b) => b.rs - a.rs || (a.published_at < b.published_at ? 1 : a.published_at > b.published_at ? -1 : 0))
    const seen = new Map()
    const keyed = rows.map((r) => {
      const rn = (seen.get(r.channel_id) ?? 0) + 1
      seen.set(r.channel_id, rn)
      return { ...r, k: r.rs - ((rn - 1) / per) * 60 }
    })
    keyed.sort((a, b) => b.k - a.k || (a.published_at < b.published_at ? 1 : a.published_at > b.published_at ? -1 : 0) || (a.video_id < b.video_id ? -1 : 1))
    return keyed.slice(offset, offset + limit).map((r) => r.video_id)
  }
  for (const f of [{ origLang: 'zh', tradition: 'theravada' }, { origLang: 'en', tradition: 'mahayana' }, { origLang: 'zh', school: 'gelug' }]) {
    for (const page of [1, 2, 3]) {
      const o = { ...f, limit: 8, offset: (page - 1) * 8, perChannel: 2 }
      const want = exact(f, 2, 8, o.offset)
      const label = JSON.stringify(o)
      assert.ok(want.length > 0 || page > 1, label)
      for (const scan of [undefined, 'own', 'lang']) {
        const st = db.rankedStmt(d1, { ...o, scan })
        // always the bounded read: one index range, at most TYPE_SCAN_CAP rows of it
        assert.match(st.sql, /SELECT rowid AS r, (rank_trad|rank_score) AS rs, published_at FROM videos WHERE (tradition|school|orig_lang) = \?\d+/, `${scan} ${label}`)
        assert.ok(st.args.includes(TYPE_SCAN_CAP), `${scan} ${label}`)
        if (scan === 'lang') assert.match(st.sql, /WHERE orig_lang = \?\d+\s+ORDER BY rank_score DESC/, label)
        const max = Math.max(...[...st.sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])))
        assert.equal(max, st.args.length, `${scan} ${label}`)
        assert.deepEqual(ids(await db.ranked(d1, { ...o, scan })), want, `${scan} ${label}`)
      }
    }
  }
  // a language alone and a tradition alone keep their own index walks (no subquery)
  assert.ok(!db.rankedStmt(d1, { origLang: 'en', limit: 24 }).sql.includes('rowid'))
  assert.ok(!db.rankedStmt(d1, { tradition: 'mahayana', limit: 24 }).sql.includes('rowid'))
  // the home shelves' tie order is never scanned
  const { dayKey } = await import('./home-mix.ts')
  assert.ok(!db.rankedStmt(d1, { origLang: 'en', tradition: 'mahayana', limit: 6, tie: dayKey('2026-12-08') }).sql.includes('rowid AS r'))
})

test("an entity's list with any filter (type, spoken language, tradition) reads at most TYPE_SCAN_CAP of its best links", async () => {
  for (const f of [{ origLang: 'fr' }, { tradition: 'secular' }, { contentType: 'qa' }, { origLang: 'th', tradition: 'mahayana' }]) {
    const seen = []
    const rec = { prepare: (sql) => ({ bind: (...a) => ({ all: async () => (seen.push([sql, a]), { results: [] }) }) }) }
    await db.entityVideos(rec, 'topic', 'dharma', { ...f, limit: 24 })
    assert.match(seen[0][0], /FROM \(SELECT video_id, rank_score FROM video_entities WHERE type = \?1 AND slug = \?2 ORDER BY rank_score DESC LIMIT \?\d+\) ve/, JSON.stringify(f))
    assert.ok(seen[0][1].includes(TYPE_SCAN_CAP), JSON.stringify(f))
  }
})

test('channel pages by type: both sides give the channel newest first, the type only', async () => {
  const { d1, sq } = library()
  const ch = 'UC' + '0'.repeat(21) + '1'
  for (const contentType of ['qa', 'documentary', 'teaching', 'news']) {
    const want = sq.prepare(`SELECT video_id FROM videos WHERE channel_id = ? AND content_type = ? ORDER BY published_at DESC LIMIT 10 OFFSET 2`).all(ch, contentType).map((r) => r.video_id)
    for (const scan of ['own', 'type']) assert.deepEqual(ids(await db.channelVideos(d1, ch, 10, 2, { contentType, scan })), want, `${contentType} ${scan}`)
  }
  assert.equal((await db.channelVideos(d1, ch, 100, 0)).length, 50)
})

test('countTypes: one count per type, zero for the absent ones', async () => {
  const { d1, n } = library()
  const c = await db.countTypes(d1)
  assert.deepEqual(Object.keys(c), [...VIDEO_TYPES])
  assert.equal(c.news, 0)
  assert.equal(c.documentary, 12)
  assert.equal(Object.values(c).reduce((a, b) => a + b, 0), n)
})

test('search by type: a rare type starts at the wider window (one full-text pass), and never reads every match', async () => {
  const seen = []
  // `matches`: what the doclist count (lib/db matchCount) answers
  let matches = 1e6
  const rec = { prepare: (sql) => ({ bind: (...a) => ({ all: async () => (seen.push(sql), { results: [] }), first: async () => (seen.push(sql), { n: Math.min(matches, a[1]) }) }) }) }
  const windows = () => seen.filter((s) => !/count\(\*\)/.test(s)).map((s) => Number((s.match(/ORDER BY b LIMIT (\d+)/) ?? [])[1] ?? 'NaN'))
  const W = db.SEARCH_SCORE_MAX
  await db.searchVideos(rec, '法', { contentType: 'documentary', typeShare: 0.002, limit: 24, offset: 0 })
  assert.deepEqual(windows(), [W])
  seen.length = 0
  await db.searchVideos(rec, '法', { contentType: 'qa', typeShare: 0.05, limit: 24, offset: 0 })
  assert.deepEqual(windows(), [4000, W]) // short both times (no rows here), and still no unbounded pass
  // every windowed statement scores at most SEARCH_SCORE_MAX matches (12-08: no statement scores every match)
  for (const s of seen.filter((x) => !/count\(\*\)/.test(x))) assert.match(s, new RegExp(`MATCH \\?1 LIMIT ${W}\\) ORDER BY b LIMIT`))
  seen.length = 0
  await db.searchVideos(rec, '法', { school: 'chan', limit: 24, offset: 0 })
  assert.deepEqual(windows(), [4000, W]) // a filter of unknown size stops at the wider window: no pass over every match
  // a window that held every match is the every-match answer: no second or third pass
  for (const [n, want] of [[3000, [4000]], [15000, [4000, W]], [30000, [4000, W]]]) {
    seen.length = 0
    matches = n
    await db.searchVideos(rec, '法', { school: 'chan', limit: 24, offset: 0 })
    assert.deepEqual(windows(), want, `${n} matches`)
  }
  // a narrow filter drives that last pass from its own videos (a channel always)
  seen.length = 0
  matches = 1e6
  await db.searchVideos(rec, '法', { handle: '@x', limit: 24, offset: 0 })
  assert.match(seen.at(-1), /\+video_fts\.rowid IN \(SELECT fts_rowid FROM videos WHERE channel_id =/)
  seen.length = 0
  await db.searchVideos(rec, '法', { tradition: 'secular', sizes: { tradition: 915 }, limit: 24, offset: 0 })
  assert.match(seen.at(-1), /\+video_fts\.rowid IN \(SELECT fts_rowid FROM videos WHERE tradition =/)
  seen.length = 0
  await db.searchVideos(rec, '法', { tradition: 'theravada', sizes: { tradition: 673310 }, limit: 24, offset: 0 })
  assert.doesNotMatch(seen.at(-1), /\+video_fts\.rowid IN/)
  // a filter of SEARCH_DRIVE_MAX videos or more no longer drives (was 50,000): its wider window answers
  seen.length = 0
  await db.searchVideos(rec, '法', { origLang: 'my', sizes: { origLang: 41235 }, limit: 24, offset: 0 })
  assert.deepEqual(windows(), [4000, W])
})
