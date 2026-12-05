// Runs every query in src/lib/db.ts against the LOCAL D1 and checks the results. Typecheck cannot see SQL, this can.
// Needs the fixture: python3 pipeline/export_d1.py --fixture && bash site/scripts/seed-local.sh
//   cd site && node scripts/db-smoke.mjs
// When .wrangler/state holds real data, seed the fixture elsewhere (wrangler ... --local --persist-to <dir>) and point
// this at it: DB_SMOKE_PERSIST=<dir> node scripts/db-smoke.mjs
import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getPlatformProxy } from 'wrangler'
import * as q from '../src/lib/db.ts'
import { thumb } from '../src/lib/format.ts'

const site = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(site)
// getPlatformProxy's path is the v3 folder inside what wrangler's --persist-to names
const persist = process.env.DB_SMOKE_PERSIST ? { path: resolve(process.env.DB_SMOKE_PERSIST, 'v3') } : true
const { env, dispose } = await getPlatformProxy({ configPath: resolve(site, 'wrangler.jsonc'), persist })
const db = env.DB
let checks = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  checks++
}
const eq = (a, b, msg) => {
  assert.deepEqual(a, b, msg)
  checks++
}

const m = await q.meta(db)
ok(m.fixture === '1', 'run this on the fixture data')

// ---- ranked feeds
const feed = await q.ranked(db, { limit: 48, perChannel: 2 })
ok(feed.length === 48, 'ranked fills the page')
ok(feed.every((v) => v.restricted === 0 && !['live', 'upcoming'].includes(v.live_status)), 'feeds leave out restricted and live')
const byChannel = new Map()
for (const v of feed.slice(0, 12)) byChannel.set(v.channel_id, (byChannel.get(v.channel_id) ?? 0) + 1)
ok(Math.max(...byChannel.values()) <= 4, 'one channel cannot fill the top of a list')
const plain = await db.prepare(`SELECT rank_score FROM videos WHERE restricted = 0 AND live_status NOT IN ('live','upcoming') ORDER BY rank_score DESC LIMIT 1`).first()
ok(feed[0].rank_score === plain.rank_score, 'the best video leads')
const p1 = await q.ranked(db, { school: 'thai-forest', limit: 5, perChannel: 2 })
const p2 = await q.ranked(db, { school: 'thai-forest', limit: 5, offset: 5, perChannel: 2 })
ok(p1.length && p1.every((v) => v.school === 'thai-forest') && p2.every((v) => v.school === 'thai-forest'), 'school filter')
eq(new Set([...p1, ...p2].map((v) => v.video_id)).size, p1.length + p2.length, 'pages do not overlap')
ok((await q.ranked(db, { tradition: 'theravada', limit: 10 })).every((v) => v.tradition === 'theravada'), 'tradition filter')
ok((await q.ranked(db, { schools: ['chan', 'pure-land'], limit: 10 })).every((v) => ['chan', 'pure-land'].includes(v.school)), 'schools filter')
const byContent = await q.ranked(db, { contents: ['academic', 'canon'], limit: 10 })
ok(byContent.length && byContent.every((v) => ['academic', 'canon'].includes(v.content)), 'contents filter')
const badTrad = await db.prepare(`SELECT COUNT(*) AS n FROM videos WHERE layer IS NULL OR rank_trad != rank_score + CASE layer WHEN 'core' THEN 100 WHEN 'major' THEN 40 WHEN 'watch' THEN -40 ELSE 0 END`).first()
eq(badTrad.n, 0, 'rank_trad = rank_score + layer boost')
const tradFeed = await q.ranked(db, { tradition: 'mahayana', limit: 40, perChannel: 40 })
const boost = { core: 100, major: 40, listed: 0, watch: -40 }
ok(tradFeed.every((v, i) => i === 0 || v.rank_score + boost[v.layer] <= tradFeed[i - 1].rank_score + boost[tradFeed[i - 1].layer]), 'a tradition feed orders by rank_trad')
ok((await q.ranked(db, { contentType: 'chanting', limit: 10 })).every((v) => v.content_type === 'chanting'), 'content type filter')
ok((await q.ranked(db, { minEssence: 3, limit: 10 })).every((v) => v.essence === 3), 'minEssence filter')
ok((await q.ranked(db, { maxLevel: 0, limit: 10 })).every((v) => v.level === 0), 'maxLevel filter')
ok((await q.ranked(db, { includeRestricted: true, school: 'gelug', limit: 100 })).length >= (await q.ranked(db, { school: 'gelug', limit: 100 })).length, 'includeRestricted')
const ess = await q.essentials(db, 10)
ok(ess.length === 10 && new Set(ess.map((v) => v.tradition)).size >= 4, 'essentials mixes traditions')
const nw = await q.newest(db, { limit: 10 })
ok(nw.every((v, i) => i === 0 || v.published_at <= nw[i - 1].published_at), 'newest is by date')
ok((await q.latestFeatured(db, 5)).length === 5, 'latestFeatured')
ok((await q.latestFeaturedDiverse(db, 5, 1)).length === 5, 'latestFeaturedDiverse')
ok((await q.newest(db, { content: 'chant', limit: 3 })).every((v) => v.content === 'chant'), 'newest by content type')

// ---- home + live
const shelves = await q.batchCards(db, q.HOME_SECTIONS.map((s) => q.homeSectionStmt(db, s, 6)))
ok(shelves.every((s) => s.length > 0), 'every home shelf has videos')
ok(shelves.every((s) => new Set(s.map((v) => v.channel_id)).size === s.length), 'one video per channel on a shelf')
const [live, upcoming, archive] = await q.batchCards(db, [q.liveNowStmt(db, 6), q.upcomingStmt(db, 6), q.streamArchiveStmt(db, 3000, 6)])
ok(live.length === 1 && upcoming.length === 1 && archive.length > 0, 'live, upcoming, archive')

// ---- schools, content types and channels
const ts = await q.taxonomyStats(db)
eq(Object.keys(ts.content).length, 11, 'all 11 content types have channels')
ok(Object.keys(ts.school).length >= 20 && Object.values(ts.school).every((s) => s.videos > 0), 'schools have channels and videos')
ok(Object.keys(ts.general).length > 0, 'channels with no single school are counted per tradition')
eq(Object.values(ts.school).concat(Object.values(ts.general)).reduce((a, s) => a + s.channels, 0), ts.channels, 'school + general = all channels')
const chans = await q.channelsOf(db, 'school', 'thai-forest', 10)
ok(chans.length && chans[0].tradition === 'theravada' && chans[0].dharma === 'core', 'channel has tradition and dharma')
ok(chans[0].name.includes('TF') && chans[0].why.includes('示例'), 'fixture channels say they are examples')
const LAYER_I = { core: 0, major: 1, listed: 2, watch: 3 }
ok(chans.every((c, i) => i === 0 || LAYER_I[c.layer] >= LAYER_I[chans[i - 1].layer]), 'school channels: best layer first')
ok((await q.channelsOf(db, 'content', 'chant', 10)).every((c) => c.content === 'chant'), 'channelsOf content')
ok((await q.channelByHandle(db, chans[0].handle)).channel_id === chans[0].channel_id, 'channelByHandle')
ok((await q.channelById(db, chans[0].channel_id)).handle === chans[0].handle, 'channelById')
ok((await q.channelVideos(db, chans[0].channel_id, 5)).length > 0, 'channelVideos')
ok((await q.channelBest(db, chans[0].channel_id, 5)).length > 0, 'channelBest')
ok((await q.channelsByTradition(db, 'vajrayana', 5)).every((c) => c.tradition === 'vajrayana'), 'channelsByTradition')
const zhChannels = await q.channelsByLanguage(db, 'zh', 50)
ok(zhChannels.some((c) => c.language === 'zh') && zhChannels.some((c) => c.language === 'zh-Hant'), 'zh includes zh-Hant channels')

// ---- entities
for (const type of q.ENTITY_TYPES) ok((await q.topEntities(db, type, 5)).length > 0, `topEntities ${type}`)
ok((await q.topEntitiesOfTypes(db, ['topic', 'practice'], 5)).length === 5, 'topEntitiesOfTypes')
const heart = await q.entity(db, 'text', 'heart-sutra')
ok(heart && heart.name === 'Heart Sutra' && q.entityName(heart, 'zh') === '心经' && q.entityName(heart, 'zh-Hant') === '心經' && q.entityName(heart, 'ja') === '般若心経', 'entity names')
eq(q.entityName(heart, 'my'), 'Heart Sutra', 'unknown language falls back')
ok(heart.n_traditions >= 3, 'the same text in several traditions')
const groups = await q.entityByTradition(db, 'text', 'heart-sutra', 6, 2)
ok(groups.length >= 3, 'grouped by tradition')
eq(groups.map((g) => g.tradition), q.TRADITIONS.filter((t) => groups.some((g) => g.tradition === t)), 'groups in tradition order')
for (const g of groups) {
  ok(g.videos.length > 0 && g.videos.length <= 6 && g.total >= g.videos.length, 'group size')
  ok(g.videos.every((v) => (v.tradition ?? 'pan') === g.tradition), 'group holds its tradition')
  ok(!('group_total' in g.videos[0]) && g.videos[0].video_id, 'cards are clean')
}
const counts = await q.entityTraditions(db, 'text', 'heart-sutra')
eq(counts.map((c) => c.tradition), groups.map((g) => g.tradition), 'entityTraditions matches the groups')
eq(counts.reduce((a, c) => a + c.count, 0), heart.count, 'counts add up')
for (const g of groups) ok(g.total <= counts.find((c) => c.tradition === g.tradition).count, 'group total leaves out live streams only')
const ev = await q.entityVideos(db, 'text', 'heart-sutra', { limit: 8 })
ok(ev.length === 8, 'entityVideos')
ok((await q.entityVideos(db, 'text', 'heart-sutra', { limit: 8, tradition: 'vajrayana' })).every((v) => v.tradition === 'vajrayana'), 'entityVideos by tradition')
ok((await q.entityVideos(db, 'text', 'heart-sutra', { limit: 8, origLang: 'en' })).every((v) => v.orig_lang === 'en'), 'entityVideos by language')
const cross = await q.crossTraditionEntities(db, 'text', 10, 2)
ok(cross.length >= 3 && cross[0].n_traditions >= cross[cross.length - 1].n_traditions, 'crossTraditionEntities')
const ofTrad = await q.entitiesOfTradition(db, 'theravada', 'text', 5)
ok(ofTrad.length && ofTrad[0].tradition_count > 0, 'entitiesOfTradition')
ok((await q.entityBySlug(db, 'emptiness')).type === 'topic', 'entityBySlug')
const teachers = await q.topEntities(db, 'teacher', 100)
ok(teachers.every((e) => e.slug.startsWith('example-') && /Example/.test(e.name)), 'every fixture teacher is fictional')
ok((await q.entityVideos(db, 'teacher', teachers[0].slug, { limit: 3 })).length > 0, 'teacher page')
ok(q.entityName(teachers[0], 'zh').startsWith('示例'), 'teacher name in zh')

// ---- traditions and languages
const langs = await q.languageStats(db)
ok(langs.length >= 20 && langs[0].videos >= langs[1].videos, 'languageStats')
ok(langs.find((l) => l.lang === 'my').videos > 0 && !langs.some((l) => l.lang === 'zh-Hant'), 'spoken zh-Hant counts as zh')
const tr = await q.traditionStats(db)
eq(Object.keys(tr).sort(), [...q.TRADITIONS].sort(), 'traditionStats')
const burmese = await q.videosByLanguage(db, 'my', { limit: 10 })
ok(burmese.length > 0 && burmese.every((v) => v.orig_lang === 'my'), 'videosByLanguage')
const tp = await q.traditionPage(db, 'vajrayana', { limit: 12 })
ok(tp.videos.length === 12 && tp.videos.every((v) => v.tradition === 'vajrayana' && v.restricted === 0), 'traditionPage videos')
eq(new Set(tp.schools.map((x) => x.school)), new Set(['nyingma', 'kagyu', 'sakya', 'gelug', 'jonang-rime']), 'traditionPage schools')
ok(tp.channels.length > 0, 'traditionPage channels')
ok(tp.teachers.length && tp.texts.length && tp.topics.length && tp.practices.length, 'traditionPage entities')
ok(tp.series.every((s) => s.tradition === 'vajrayana'), 'traditionPage series')

// ---- series and playlists
const top = await q.topSeries(db, { limit: 10 })
ok(top.length >= 5 && top.every((s) => s.n_videos >= 2 && s.channel_name), 'topSeries')
const s0 = top[0]
eq((await q.seriesById(db, s0.series_id)).title, s0.title, 'seriesById')
const parts = await q.seriesVideos(db, s0.series_id, 50)
eq(parts.length, s0.n_videos, 'seriesVideos has them all')
ok(parts.every((v, i) => i === 0 || v.series_part > parts[i - 1].series_part), 'series in teaching order')
eq(s0.cover_video_id, parts[0].video_id, 'cover is part 1')
ok((await q.channelSeries(db, s0.channel_id, 5)).some((s) => s.series_id === s0.series_id), 'channelSeries')
ok((await q.topSeries(db, { origLang: s0.orig_lang, limit: 3 })).every((s) => s.orig_lang === s0.orig_lang), 'topSeries by language')
const pls = await q.channelPlaylists(db, s0.channel_id, 5)
ok(pls.length > 0, 'channelPlaylists')
ok((await q.playlistById(db, pls[0].playlist_id)).title, 'playlistById')
ok((await q.playlistVideos(db, pls[0].playlist_id, 50)).length === pls[0].item_count, 'playlistVideos')

// ---- one video
const vid = parts[0].video_id
const full = await q.videoFull(db, vid)
ok(full.title_zh && full.title_en && full.orig_lang && full.summary_zh.includes('示例') && full.summary_en.includes('sample'), 'videoFull fields')
ok(/示例|Example|サンプル|예시|Ví dụ|ตัวอย่าง|Ejemplo|နမူနာ|නිදසුන|គំរូ|ຕົວຢ່າງ|དཔེར|उदाहरण|উদাহরণ|Contoh|Exemplo|Exemple|Beispiel|Пример|Жишээ|Esempio/.test(full.title), 'the title says it is an example')
const ents = await q.videoEntities(db, vid)
ok(ents.length >= 3 && ents[0].type === 'teacher', 'videoEntities in order')
eq((await q.videosByIds(db, [vid, feed[0].video_id])).map((v) => v.video_id), [vid, feed[0].video_id], 'videosByIds keeps order')
const rel = await q.related(db, vid, full.channel_id)
ok(rel.length > 0 && rel.every((v) => v.video_id !== vid), 'related')
ok(new Set(rel.map((v) => v.tradition)).size >= 2, 'related crosses traditions')
const fy = await q.forYou(db, new Map([[full.channel_id, 2]]), new Map([['emptiness', 1]]), 12)
ok(fy.length === 12, 'forYou')
ok((await q.forYou(db, new Map(), new Map(), 6)).length === 6, 'forYou with no profile')
ok(thumb(vid).startsWith('data:image/svg+xml,') && thumb('dQw4w9WgXcQ').startsWith('https://i.ytimg.com/'), 'fixture thumbnails are local')

// ---- translated titles
const i18n = await q.videoI18n(db, [feed[0].video_id, 'fx000000000', 'fx000000001'], 'ja')
ok(i18n.get('fx000000000')?.title?.includes('サンプル'), 'videoI18n')
const card = await q.videoFull(db, 'fx000000000')
eq(q.localized(card, 'zh', i18n).title, card.title_zh, 'localized zh')
eq(q.localized(card, 'en', i18n).title, card.title_en, 'localized en')
eq(q.localized(card, 'ja', i18n).title, i18n.get('fx000000000').title, 'localized ja')
eq(q.localized(card, 'de', new Map()).title, card.title, 'localized falls back to the original')
await q.putVideoI18n(db, [{ video_id: 'fx000000002', lang: 'de', title: 'Beispiel', summary: 'Zusammenfassung', model: 'test' }])
eq((await q.videoI18n(db, ['fx000000002'], 'de')).get('fx000000002').model, 'test', 'putVideoI18n')
await db.prepare(`DELETE FROM video_i18n WHERE lang = 'de' AND video_id = 'fx000000002'`).run()

// ---- search, across languages and scripts
const search = (s, o = {}) => q.searchVideos(db, s, { limit: 20, offset: 0, ...o })
ok((await search('心经')).length > 0, 'Chinese')
ok((await search('Heart Sutra')).length > 0, 'English')
const viaZh = await search('心经')
ok(viaZh.some((v) => v.orig_lang !== 'zh'), 'a Chinese query finds talks in other languages')
const viaMy = await search('Dhammapada', { origLang: 'my' })
ok(viaMy.every((v) => v.orig_lang === 'my'), 'search by spoken language')
ok((await search('ธรรมบท')).length > 0, 'Thai finds the Dhammapada by its Thai name')
ok((await search('ตัวอย่าง', { origLang: 'th' })).length > 0, 'Thai substring in a title')
ok((await search('နမူနာ')).length > 0, 'Burmese')
ok((await search('Bat Nha Tam Kinh')).length > 0, 'Vietnamese without diacritics')
ok((await search('般若心経')).length > 0, 'Japanese')
ok((await search('반야심경')).length > 0, 'Korean')
ok((await search('śūnyatā')).length > 0, 'Sanskrit with diacritics')
ok((await search('心经', { tradition: 'vajrayana' })).every((v) => v.tradition === 'vajrayana'), 'search by tradition')
ok((await search('心经', { school: 'gelug' })).every((v) => v.school === 'gelug'), 'search by school')
ok((await search('')).length === 0 && (await search('"*()')).length === 0, 'empty queries')
// contentless FTS (migration 0008): rowids only, linked through videos.fts_rowid
eq((await db.prepare(`SELECT COUNT(*) AS n FROM videos WHERE fts_rowid IS NULL`).first()).n, 0, 'every video has fts_rowid')
const ftsRow = await db.prepare(`SELECT title FROM video_fts WHERE video_fts MATCH ?1 LIMIT 1`).bind(q.ftsQuery('心经')).first()
ok(ftsRow && ftsRow.title === null, 'video_fts stores no text (contentless)')
// fts_rowid is a 63-bit hash, beyond JS's safe integers: compare it in SQL only, never round-trip it through JS
const linked = await db.prepare(`SELECT COUNT(*) AS n, (SELECT COUNT(*) FROM video_fts WHERE video_fts MATCH ?1) AS m
  FROM video_fts f JOIN videos v ON v.fts_rowid = f.rowid WHERE f.video_fts MATCH ?1`).bind(q.ftsQuery('心经')).first()
ok(linked.m > 0 && linked.n === linked.m, `every FTS match finds its video (${linked.n}/${linked.m})`)
const ftsPlan = (await db.prepare(`EXPLAIN QUERY PLAN SELECT v.video_id FROM (SELECT rowid AS r FROM video_fts WHERE video_fts MATCH ?1 LIMIT 10) h
  JOIN videos v ON v.fts_rowid = h.r`).bind(q.ftsQuery('心经')).all()).results.map((r) => r.detail).join(' | ')
ok(/idx_videos_fts_rowid/.test(ftsPlan), `search joins videos through idx_videos_fts_rowid: ${ftsPlan}`)
ok((await q.searchChannels(db, '示例', undefined, 5)).length > 0, 'searchChannels')
ok((await q.searchEntities(db, '般若心経', 5))[0]?.slug === 'heart-sutra', 'searchEntities')
ok((await q.searchEntities(db, 'bát nhã', 5, 'text'))[0]?.slug === 'heart-sutra', 'searchEntities with diacritics')

// ---- the lists read indexes, not the whole table
const plan = async (sql, ...binds) => (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all()).results.map((r) => r.detail).join(' | ')
const scans = (p) => /SCAN (videos|v)\b(?! USING)/.test(p)
const rankedPlan = await plan(`SELECT video_id FROM videos WHERE live_status NOT IN ('live','upcoming') AND restricted = 0 AND school = ?1 ORDER BY rank_trad DESC, published_at DESC LIMIT 100`, 'gelug')
ok(/idx_videos_school_rank/.test(rankedPlan) && !scans(rankedPlan), `school feed uses its index: ${rankedPlan}`)
const contentPlan = await plan(`SELECT video_id FROM videos WHERE live_status NOT IN ('live','upcoming') AND restricted = 0 AND content = ?1 ORDER BY rank_score DESC, published_at DESC LIMIT 100`, 'chant')
ok(/idx_videos_content_rank/.test(contentPlan) && !scans(contentPlan), `content feed uses its index: ${contentPlan}`)
const langPlan = await plan(`SELECT video_id FROM videos WHERE live_status NOT IN ('live','upcoming') AND restricted = 0 AND orig_lang = ?1 ORDER BY rank_score DESC, published_at DESC LIMIT 100`, 'my')
ok(/idx_videos_lang_rank/.test(langPlan), `language feed uses its index: ${langPlan}`)
const tradPlan = await plan(`SELECT video_id FROM videos WHERE live_status NOT IN ('live','upcoming') AND restricted = 0 AND tradition = ?1 ORDER BY rank_trad DESC, published_at DESC LIMIT 100`, 'mahayana')
ok(/idx_videos_tradition_trad/.test(tradPlan), `tradition feed uses its index: ${tradPlan}`)

await dispose()
console.log(`db-smoke ok: ${checks} checks`)
