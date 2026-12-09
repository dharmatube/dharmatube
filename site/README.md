# DharmaTube site

The Cloudflare Worker behind DharmaTube: Hono server-rendered JSX, D1 for metadata and full-text search, R2 for subtitles and translations, KV for rate limits and caches, Workers Static Assets for `public/`, and Workers AI plus Vectorize for the curator, summaries, translation and search by meaning. There is no SPA framework, only a few ES modules.

```
site/
  wrangler.jsonc          bindings DB / SUBS / RL / ASSETS; ids are REPLACE_ME until scripts/provision.sh
  migrations/             0001 schema · 0002 live streams · 0003 embedding progress · 0004 series, playlists, video_i18n · 0005 school, content, layer · 0006 video_entities.rank_score · 0007 videos.made_for_kids · 0008 contentless video_fts + videos.fts_rowid
  src/index.tsx           routes + JSON APIs (AI routes mounted from src/ai/router.ts)
  src/lib/db.ts           every D1 query; every list has a LIMIT
  src/lib/kv-swr.ts       page data in KV (PAGE_DATA), served stale-while-revalidate; a failed refresh keeps the old value
  src/lib/page-cache.ts   edge HTML cache (fresh 5 min, kept a day for X-Cache: STALE) and the 503 / 500 answers
  src/lib/format.ts       durations, dates, thumb(id) (a local placeholder for fixture ids)
  src/lib/taxonomy.ts     TRADITIONS, SCHOOLS, CONTENTS, LAYERS, HOME_SECTIONS (pipeline/taxonomy.py is the source; taxonomy.test.mjs checks the copies)
  src/lib/brand.ts        SITE_NAME, the site's name wherever the code shows it on its own (docs/BUILD-YOUR-OWN.md)
  src/ai/                 AI layer: providers, prompts, tools, retrieval, guardrails, /ask
  src/middleware/         lang (?lang= > cookie > Accept-Language), rate limit (KV), Turnstile
  src/views/              layout, components, pages (JSX)
  src/i18n/               UI strings (8 languages)
  public/                 app.css, app.js, state.js (local state), watch.js (IFrame API + subtitle strip + transcript), sub-source.js (which subtitle files a model wrote: "AI transcript" for pipeline/transcribe.py's source:"ai" + is_auto files, "AI translation" for tr/), search.js (the answer on the search page, late "More matches"), ai.js + ai.css (the streamed answer, /ask, the watch page's AI panel), ai-limit.js (the card when the free answers are used up), feedback.js (toasts, skeletons) …
  seed/                   output of pipeline/export_d1.py (gitignored)
  scripts/provision.sh    creates D1, KV, R2, Vectorize on Cloudflare; you run it, it prints what to paste
  scripts/seed-local.sh   migrations + seed into LOCAL D1, subtitles into LOCAL R2
  scripts/seed-remote.sh  seed into remote D1; you run it, resumable
  scripts/db-smoke.mjs    runs every query in db.ts against the local fixture data
  scripts/load-test.mjs   uncached pages by type at rising concurrency (4/8/16/32): latency percentiles, status codes
  scripts/screenshots.mjs headless screenshots + client smoke test
```

## Run locally

Nothing here touches Cloudflare: `wrangler dev` simulates D1, R2 and KV under `.wrangler/state`. The `ai`, `vectorize` and `triggers` blocks in `wrangler.jsonc` stay commented out until deploy, because each one reaches the real account. Without them the AI layer uses its offline mock and keyword search.

```bash
cd site
npm install --registry https://registry.npmjs.org --replace-registry-host=always

# from the repo root: SQLite -> site/seed/*.sql + r2_manifest.txt
python3 pipeline/export_d1.py                 # real data, whatever the pipeline has so far
python3 pipeline/export_d1.py --fixture       # no database or no videos yet: ~400 fictional videos
python3 pipeline/export_d1.py --force-fixture # fixture even when real videos exist

bash site/scripts/seed-local.sh               # migrations + reset + seed (local D1) + manifest (local R2)
cd site && npx wrangler dev                   # http://127.0.0.1:8787 (--port if 8787 is busy)

npm run typecheck
node scripts/db-smoke.mjs                     # every query, on the fixture
node src/ai/text.test.mjs && node src/ai/agent.test.mjs
npm test                                      # every unit test (src/ai/*.test.mjs, src/lib/*.test.mjs)
# .wrangler/state holds real data? seed the fixture elsewhere (--persist-to <dir>) and: DB_SMOKE_PERSIST=<dir> node scripts/db-smoke.mjs
BASE=http://127.0.0.1:8787 npm run screenshots
```

The fixture is plainly fictional: "示例道场", "Example Monastery", teachers named "Example Teacher …". The scriptures and subjects are real, so cross-tradition pages have something to show: the Heart Sutra has talks from four traditions. It covers most schools, every tradition and the main content types, in two dozen spoken languages, with series, playlists, a live and an upcoming stream, subtitles, and translated titles in `video_i18n`. `meta.fixture = 1` shows a banner.

## Data

Field names follow `migrations/0001_init.sql`. A few things worth knowing:

- **`videos.rank_score`** = `essence*100 + evergreen*30 + quality*20` + 15 for a channel whose working band is 主推, 5 for 收录 (an internal value per channel, never published: `docs/STANDARD.md`, "How talks are placed"; a library built from the published list gives every channel the same). The exporter writes it, so ranked lists read an index instead of sorting. View counts are never part of it. Unlabeled videos sit at the band bonus and rise as labels land.
- **`school` / `content` / `layer`** on channels and videos: the two-line taxonomy from `pipeline/taxonomy.py` (rules in `docs/STANDARD.md`, "Where a channel is filed"). `school` NULL means the channel has no single school and shows as 综合 / General in its tradition. The old `tier` columns stay in D1, unused.
- **`videos.rank_trad`** = `rank_score` + the channel's working layer boost (core +100, major +40, listed 0, watch −40; internal, never shown or published). Layers only compare within one tradition, so `ranked()` uses `rank_trad` when the filter pins a tradition or school, and `rank_score` otherwise (content pages, search, mixed shelves).
- **`videos.restricted`**: needs empowerment or transmission. Feeds leave these out, while entity pages, series, channels and search keep them, and the card carries the flag so the page can show a gentle notice.
- **`videos.orig_lang`**: the spoken language, primary subtag (a Traditional Chinese channel speaks `zh`).
- **`video_entities.rank_score`** is a copy of the video's `rank_score` (the exporter writes both), indexed as `(type, slug, rank_score DESC)`, so an entity's best videos (watch page related and "other traditions", entity pages) read that many index entries instead of joining and sorting every video on the entity.
- **`entities`**: primary key `(type, slug)`, because URLs are `/teacher/<slug>` `/text/<slug>` `/topic/<slug>` `/practice/<slug>` and `metta` can be both a topic and a practice. `names` is JSON `{lang: name}` from the glossary; `n_traditions` counts traditions with videos on it.
- **`entity_traditions`** and **`meta.language_stats` / `meta.tradition_stats`** are exporter-written counts, so the tradition and language pages do not group the whole `videos` table.
- **`series`**: one row per series within a channel, from the label's `series`, else from a course-sized playlist with a specific title. `videos.series_id` links to it and `series_part` orders it.
- **`video_i18n`**: titles and summaries written at run time and shared by everyone: translated titles (`/api/i18n/titles`) and generated summaries (`/api/summary/:id`), zh and en included, with the model in `model`. `--reset` exports leave it alone; re-exports upsert `videos.summary_*` from the labels, which is why generated summaries live here. Writes never overwrite what a row already holds (`I18N_UPSERT` in `db.ts`), so the first of two concurrent writers wins.
- **`videos.made_for_kids`** (migration 0007): YouTube's madeForKids, 1 / 0 / NULL (not looked up), written by `export_d1.py --made-for-kids`. On such a watch page the client records nothing about the viewer: no history entry, no For You signal, no watch time (YouTube API Services policies III.E.4.j). Apply 0007 before deploying this code: `videoFull()` reads the column.
- **`video_fts`**: `title`, `description`, `summary_en`, `summary_zh`, `title_zh`, `title_en`, `entities` (the multilingual names of the video's teachers, texts, topics, practices). Han, kana, Thai, Lao, Burmese and Khmer are indexed per character, on both sides. Filter by spoken language through the join to `videos`. Since migration 0008 the table is contentless (`content=''`, `contentless_delete=1`): it keeps the index but no copy of the text, which saved ~1.3 GB at 1.38M videos. It returns rowids only; the rowid is the exporter's `fts_rowid(video_id)` hash, stored on `videos.fts_rowid` (indexed), so queries join `videos ON v.fts_rowid = video_fts.rowid`. The hash is 63 bits, past JavaScript's safe integers: compare it in SQL, never read it into JS. Search ranks the best 4,000 text matches by bm25 first and joins only those (`SEARCH_WINDOW`).

## Queries for pages (`src/lib/db.ts`)

| page | use |
|---|---|
| home | `HOME_SECTIONS` + `homeSectionStmt`, `batchCards`, `essentials(db, limit)` (best of each tradition in turn), `topSeries(db, {limit})`, `latestFeaturedDiverseStmt`, `liveNowStmt`, `upcomingStmt`; the name shelves (texts, teachers, subjects as picture tiles, `src/lib/home-names.ts`): `topEntitiesStmt` + `nameSampleStmt`, every 6 hours in the cron |
| `/teacher` `/text` `/topic` `/practice` `/<slug>` | `entity(db, type, slug)`, `entityName(e, lang)`, `entityByTradition(db, type, slug, perTradition, perChannel)` → `[{tradition, total, videos}]`, `entityTraditions`, `entityVideos(db, type, slug, {limit, offset, tradition, origLang})` |
| `/tradition/<slug>` | `traditionPage(db, tradition, {limit, offset})` → `{videos, channels, schools, teachers, texts, topics, practices, series}` in one round trip; `isTradition` |
| `/languages` | `languageStats(db)`, `videosByLanguage(db, lang, {limit, offset, tradition, contentType})`, `channelsByLanguage` |
| `/series/<id>` | `seriesById`, `seriesVideos`, `channelSeries`, `topSeries`; playlists: `channelPlaylists`, `playlistById`, `playlistVideos` |
| any ranked list | `ranked(db, {school, schools, content, contents, tradition, origLang, channelId, contentType, bandRank, minEssence, maxLevel, includeRestricted, limit, offset, perChannel, maxPerChannel})`; `rankedStmt` for batches; `newest` for date order |
| card or watch page | `localized(video, lang, i18nMap)` → `{title, summary}`, `videoI18n(db, ids, lang)`, `putVideoI18n`, `videoFull`, `videoEntities`, `related`, `forYou` |
| search | `searchVideos(db, q, {school, handle, tradition, origLang, limit, offset})`, `searchChannels`, `searchEntities(db, q, limit, type?)` |
| `/browse` `/s/<school>` `/c/<content>` | `taxonomyStats(db)` → `{school, content, general, channels}` counts, `channelsOf(db, 'school' \| 'content', slug, limit, offset)`, `channelBest`, `channelVideos`, `channelsByTradition` |

Diversity: `ranked` is soft by default. Each `perChannel` videos from one channel cost the next ones 60 points, about half an essence step, so one channel cannot fill a page while a truly essential video still ranks. Shelves pass `maxPerChannel` for a hard cap.

## Routes

Pages: `/` · `/browse` (schools by tradition, content types) · `/live` · `/s/:school` and `/c/:content` (`?view=channels`, `?page=`) · `/c/:handle` (`@handle` or channel id) · `/v/:id` · `/e/:slug` · `/search?q=&school=&channel=` · `/foryou` · `/later` · `/history` · `/ask` · `/about` · `/privacy` · `/terms`. Old `/t/:tier` links redirect (301) to `/browse`. Any page takes `?lang=xx` (remembered in a cookie).

JSON:
- `GET /api/videos?ids=a,b,c[&format=html]`: cards by id, max 100, order kept
- `GET /api/foryou?channels=UC…:2.5,…&entities=slug:1.2,…[&format=html]`: ranked candidates (weights from local state; no params = essentials)
- `GET /api/search/semantic?q=&tradition=&school=&spoken=&channel=&type=`: the late vector results of a `/search` page whose vector branch timed out (`search.js` shows them as "More matches"); waits up to 10 s for the cached query vector, ≤ 12 cards as HTML
- `GET /api/video/:id` · `GET /api/related/:id`
- `GET /api/subs/:id/:lang`: R2 `subs/<id>/<lang>.json` (404 if missing)
- `GET /api/tr/:id/:lang`: R2 `tr/<id>/<lang>.json` (204 if not translated yet)
- AI: `POST /api/agent`, `POST /api/ask`, `POST /api/translate`, `GET /api/summary/:id`, `POST /api/ask-video`, `GET /api/related2/:id`, `POST /admin/embed`
- Usage statistics (`src/lib/behavior.ts`, `src/lib/stats-routes.ts`, `public/beacon.js`; `docs/RUNBOOK.md`, Usage statistics): `POST /api/b`, the browser's beacon (always 204; page views, visitors, country, referring site, device class, plays, clicks, the AI's entrances, as daily totals in the `USERS` database, never in `DB`), and `POST /admin/stats?days=N` (the operator's numbers, bearer `ADMIN_TOKEN`). `BEHAVIOR_LOG` "off" drops beacons and leaves the beacon out of pages; `RATE_BEACON_PER_MIN` (30) per visitor.
- Agent access (`src/access/`, off unless `AGENT_ACCESS` is "1"; `docs/RUNBOOK.md`, Agent access): `POST /mcp` (MCP, Streamable HTTP, stateless), the same 9 tools as `GET /api/v1/*` (`/api/v1/openapi.json`), the `/agents` page, the agent section of `/llms.txt`, `POST /admin/agent-usage`. Off, all of them answer as before (404; `/llms.txt` is the file).

R2 objects may be plain JSON or the pipeline's gzip bytes uploaded as they are; the Worker sniffs the gzip magic and decompresses.

### Edge HTML cache

Pages are identical for everyone with the same language (later, history and For You live in the browser), so `src/index.tsx` caches SSR HTML with the Workers Cache API, key = URL + resolved language + rail cookie + `ASSET_VERSION`, `Cache-Control: public, max-age=60, s-maxage=300`, header `X-Cache: HIT|MISS|STALE`. A copy is fresh for 5 minutes and kept for a day: when a page cannot be rendered (5xx, typically D1 refusing work while it is overloaded) the kept copy is served with `X-Cache: STALE`. A busy D1 answers 503 with `Retry-After: 10`, never 500 (`src/lib/page-cache.ts`). `/api/*`, `/ask`, the local-state pages, `?lang=` requests and non-200 responses are not cached. Bump `ASSET_VERSION` (`layout.tsx`) to drop every cached page at deploy. Per-isolate caches (`meta()`, `taxonomyStats()`, the logo check) keep finished values, never a pending promise: in Workers a read belongs to the request that started it, and if that request ends first (a cache HIT, a closed tab) the promise never settles and every page awaiting it would hang. For the same reason AI jobs (translations, lazy titles) are never shared between requests: each runs its own and stores the result in R2 or D1 for the next viewer. `node src/ai/agent.test.mjs` fails if module-level state holds a Promise.

### Page data in KV

The edge cache is per data centre, language and layout, so heavy data was computed again and again. Data that is the same for everyone lives in the `PAGE_DATA` KV namespace (data, never HTML; keys carry no language), served stale-while-revalidate (`src/lib/kv-swr.ts`): fresh → served; stale → served now, refreshed behind the response; a failed refresh keeps the old value. The home page's data (with the translated titles of its cards) is computed by the cron every 5 minutes (`refreshHome`), so a visitor's request reads no D1 for it. Large entities (more than 100 videos; the largest share one refresh slot every 20 s), the watch page's "other traditions" row for them, tradition, school / content type, spoken-language and series pages, and searches go through it too. `PAGE_DATA_KV` = `off` reads D1 directly everywhere (kill switch); bump `PAGE_DATA_V` in `index.tsx` to drop every stored copy (e.g. after a re-export that removed videos). `public/robots.txt` keeps crawlers off search, answers, personal pages and filtered views (`?spoken=`, `?tradition=`, `?view=`, `?lang=`).

## AI

Code in `src/ai/` (mounted with `app.route('/', aiRouter(render))`), client in `public/ai.js`. The Worker entry is `src/ai/worker.ts`: the Hono app for requests plus the `scheduled` handler for the embedding cron. Every model call goes through `complete({system, messages, maxTokens, json?}) -> {text, inTokens, outTokens}` (`src/ai/provider.ts`).

| provider (`AI_PROVIDER`, default `auto`) | when | model |
|---|---|---|
| Workers AI, the production default | the `ai` binding exists | `AI_CF_MODEL`, with `AI_CF_FALLBACK_MODEL` tried once if it fails |
| OpenAI-compatible, optional upgrade | the `AI_API_KEY` secret is set | `AI_BASE_URL` + `AI_MODEL` |
| mock | localhost, or `AI_PROVIDER=mock` | deterministic offline text marked "(mock)" |

`auto` on localhost always uses the mock. In production, with neither a binding nor a key, AI routes return `503 ai_unconfigured`.

The curator's job is to help people find teachers and talks. It cites videos with timestamps, lists each tradition's view with its source where they differ, points personal practice questions to a specific teacher's words and to asking one's own teacher, offers real-world help first when someone is in crisis, and marks `restricted` material as needing a qualified teacher. It writes no teaching of its own and no quotes in a teacher's name.

**Agent.** One request is a small tool loop (at most 3 lookups, then the answer). The model replies with one JSON object, `{"tool": name, "args": {...}}` or `{"final": "answer"}`; `protocol.ts` parses forgivingly. Answers may cite only videos a tool returned. `profile` is the browser-local taste state, validated and sent by the client.

**Embeddings** (`embed-model.ts`). `@cf/qwen/qwen3-embedding-0.6b` (multilingual, ≤ 32 texts per call, $0.0118 per M input tokens) returns 1024 unit-length dims and has no `dimensions` parameter, so the site keeps the first **256** (Matryoshka) and re-normalizes them, for documents and queries alike. Videos go in as `documents` (plain text); queries as `queries` with the task instruction "Given a Buddhist teaching video search query, retrieve videos whose title and description match it" (Workers AI adds Qwen3's `Instruct: …\nQuery:` prefix itself). Unpaired UTF-16 surrogates (half an emoji left by a cut) are stripped from every text first: the model answers error 3043 for the whole call otherwise. On 2,500 real videos and 24 queries in 12 languages (11-15) this was at least as good as bge-m3 at 1024 dims, and Vectorize bills stored and queried dimensions, so it costs about a quarter. Changing the model, the dims or the instruction needs a new index and a full re-embed. Same setup as FashionTube.

**Retrieval** (`vector.ts`, `retrieve.ts`). With `VEC` and `AI` bound, search is hybrid: query embedding → Vectorize topK (index `dharmatube-videos-q256`, 256 dims, cosine), plus FTS5, fused by reciprocal rank (`rank.ts fuseHybrid`). Without them (always in `wrangler dev`), or with `AI_VECTOR=off`, it is FTS only; an embedding or Vectorize error, or an empty index, also gives the keyword results alone.

**Search page, since the port of 2026-11-23** (from FashionTube, the sibling project). `src/views/search.tsx` composes the page: the answer (a query that reads as a question mounts the streamed answer from `/ai.js` once the results are painted; a keyword query gets 2–3 "Ask" chips that open it in place on a tap), the entity the whole query names (any of its names, any language: `search/logic.ts pickQueryEntity`), the videos in the page's order (`arrangeResults`: duplicates collapsed, the named entity's talks and essential ones first, at most 2 per channel and never one channel twice in a row in the first 12, clips under a minute held back), channels and related names in a side column from 1200 px. Sort and filters: `?sort=new`, `?date=week|month|year`, `?len=under4|4-20|over20`, plus `?type=`; a date or length filter ranks only the best 4,000 keyword matches (`SEARCH_FILTER_CAP`; the page says so when that may hide matches); this week and this month without a taxonomy filter read the recent walk (`search/data.ts recentWalk`: the newest ≤ 8,000 videos with their FTS rowids as decimal strings, in KV for 10 minutes) and match the query against it with one doclist read (`db.ftsAmongStmt`). Every vector read is scored by exact cosine (`ai/vec-score.ts`); the floors are config: `SEARCH_VECTOR_MIN_SCORE` (exact) and `SEARCH_VECTOR_APPROX_MIN_SCORE` (Vectorize's approximate scores, the fallback when the exact stage misses `AI_VECTOR_EXACT_MS`). The answer streams (`POST /api/agent` with `stream: true`: plan, steps, candidate videos, the headline and body as written, done) from `ai/stream.ts`, after one library search made before the first model call (`ai/route.ts`); the crisis, distress and restricted rails run as before.
**Search page** (`search.ts`). `/search` (the header search box) fuses its keyword results (unchanged: the best 4,000 text matches by bm25, re-ranked with `rank_score`) with the vector hits, for the video list; the channel and entity lists stay keyword-only. School, tradition, spoken language and channel filter both sides. The first 72 keyword hits and up to 72 vector hits are fused (3 pages), then the remaining keyword hits follow in keyword order. Vector hits under cosine `SEARCH_VECTOR_MIN_SCORE` (0.52 for now, from the 11-15 test; retune after the backfill with `POST /admin/search-debug?q=…`, which returns every match with its score and the timings) are dropped, so a query about nothing in the library shows keyword results only. The query vector is cached at the edge for 30 days by normalized query; only cache misses call the model, counted per ET day in KV `searchvec:<day>:n` against `SEARCH_VECTOR_DAILY_MAX` (past it, or at `0`, search is keyword-only). The vector branch runs beside the keyword query with a 2 s timeout; a timed-out or failed page is served keyword-only and not edge-cached. Response header `X-Search-Vector: ok | empty | off | cap | timeout | error`. With the vector side off (no bindings, `AI_VECTOR=off`, the mock, cap `0`) the page runs exactly the keyword query it ran before.

**Embedding job** (`embed.ts`). `videos.embedded_at` tracks progress; each run picks `embedded_at IS NULL` in channel priority, sends 4 model calls of 32 at a time, upserts each group of ≤ 128 and stamps it. A failed call is asked again one text at a time; a video the model still refuses on its own gets `embedded_at = 'failed:<time>'` and is not picked again (list them with `WHERE embedded_at LIKE 'failed:%'`, retry by setting them back to NULL; partial index in migration 0009). Many refusals at once, or a group where even a known-good text fails, reads as the model being down: the run stops and stamps nothing. Cron `*/5 * * * *`, `AI_EMBED_CRON_N` per run, daily cap `AI_EMBED_DAILY_MAX`, scope `AI_EMBED_LAYERS`. `POST /admin/embed?n=2000` with `Authorization: Bearer $ADMIN_TOKEN`; `&dry=1` shows texts and a token estimate without any call; `n=0` returns status: model, dims, `pending` (counted up to 100,000 on the to-do index; `pending_capped` above that) and `failed` from partial indexes, never a scan of the videos table, plus the index's `vectorCount`. Tokens are counted as billed when the model reports them. Re-exports upsert videos and keep `embedded_at`.

**Summaries** (`summary.ts`). The labeler writes no summaries any more, so the watch page asks `GET /api/summary/:id` whenever the video has no summary in the viewer's language. The answer is the label (zh/en), else a summary already in `video_i18n`, else one model call whose result is stored there for good and shared by everyone; the next view renders it server-side with the "Written by AI" tag, with no model call. Two viewers opening a new video at once may both call the model; the first write stays and both are shown it. Summaries have their own call caps and their own daily token budget, so they never count against a person's 5 questions or the curator's budget.

**Outside sources** (`sources/`, [`docs/SOURCES.md`](../docs/SOURCES.md)). The curator may call `web_search` (DeepSeek's own API with server-side search, `sources/web.ts`, ported from FashionTube) for what the library cannot hold: dates of retreats and events, a monastery's details, a teacher's life or status, news. Only factual questions open it, decided in code (`sources/gate.ts`: never doctrine or practice, restricted practices, crisis, distress, low mood, medication or politics), and the library is searched first. Every web fact carries a `[w:A]` mark, shown as a "web A" chip, and the pages are listed under "From the web" apart from the library's talks (payload `web`, stream event `{t:"web", sources}`). Excluded teachers and groups are kept out of prompts, cards and text (`sources/excluded.ts`). `DEEPSEEK_API_KEY` (secret; unset = off), `WEB_ENABLED` (`0` = off), `WEB_DAILY_CALLS` (200 billed searches a day, ~$0.40 at most), `WEB_MODEL`; the web's tokens count against `AI_DAILY_TOKEN_BUDGET`. Offline (the mock provider, or local without the key) it is a mock that spends nothing. Real calls from dev: `env -i PATH="$PATH" HOME="$HOME" DEEPSEEK_API_KEY=… CLOUDFLARE_INCLUDE_PROCESS_ENV=true npx wrangler dev --var AI_PROVIDER:workers-ai` (a clean environment, so no other secret reaches the dev Worker).

**Guardrails** (`guard.ts`). Days roll at midnight America/New_York. Only model calls count; cached results are free and skip Turnstile.

| var | wrangler.jsonc | |
|---|---|---|
| `AI_LIMIT_TRANSLATE_IP` / `_GLOBAL` | 20 / 200 | per IP (IPv6 per /64) and site-wide, per day |
| `AI_LIMIT_ASK_VIDEO_IP` / `_GLOBAL` | 5 / 1000 | 5 AI questions per person per day at launch, as on FashionTube |
| `AI_LIMIT_ASK_IP` / `_GLOBAL` | 5 / 1000 | |
| `AI_LIMIT_SUMMARY_IP` / `_GLOBAL` | 100 / 3000 | generous: the watch page asks whenever a video has no label summary |
| `AI_LIMIT_AGENT_IP` / `_GLOBAL` | 5 / 2000 | one request is up to 4 model calls |
| `AI_DAILY_TOKEN_BUDGET` | 1,000,000 | the curator, questions, translations and titles stop for the day after this many tokens |
| `AI_SUMMARY_DAILY_TOKEN_BUDGET` | 5,000,000 | generated summaries' own daily tokens (~$0.40/day at most on qwen3-30b; math in `wrangler.jsonc`) |
| `AI_VECTOR` | `auto` | `off` = FTS only (kill switch) |
| `AI_EMBED_DAILY_MAX` / `AI_EMBED_CRON_N` | 600000 / 2000 | 288 cron runs × 2,000 = 576k a day: the ~1.85M library in ~3.2 days, ~$6 of embedding tokens (math in `wrangler.jsonc`) |
| `AI_EMBED_LAYERS` | `""` (all) | comma list of `core,major,listed,watch`: which channel layers get vectors (Vectorize bills stored vectors monthly: all ≈ $4.5/month at 256 dims) |
| `SEARCH_VECTOR_DAILY_MAX` | 5000 | `/search` query embeddings per ET day (edge-cache misses only); `0` = keyword-only search |
| `SEARCH_VECTOR_MIN_SCORE` | 0.52 | vector hits under this exact cosine similarity are dropped (search page, late matches, the agent); calibrate on the live index with `POST /admin/search-debug` |
| `SEARCH_VECTOR_APPROX_MIN_SCORE` | unset (0.02 under the exact floor) | the same floor on Vectorize's approximate scores, used when the exact stage misses its budget |
| `AI_VECTOR_EXACT_MS` | 1000 | the exact stage's budget (`ai/vec-score.ts`); `0` = approximate scores only |
| `RATE_SEARCH_PER_MIN` / `RATE_HEAVY_PER_MIN` / `RATE_PAGES_PER_MIN` | 60 / 60 / 180 | per-visitor limits on what misses the edge cache (`src/lib/rate.ts`, the `RATE` binding); `0` = not limited |
| `ADMIN_TOKEN` (secret) | unset | bearer token for `/admin/embed` and `/admin/search-debug`; unset = 404 |

Over a cap: `429 {error:"limit", scope, limit, remaining:0, resets_at}`. Turnstile is checked only right before a model call, and skipped while `TURNSTILE_SECRET` is unset.

### AI entrances (`src/ai/entry.ts`, after FashionTube's of 11-30)

- **The companion** (`AI_COMPANION`): on the watch page, under the channel line, up to 4 ready questions about the talk (from its format, transcript and teachers, texts, subjects; 8 languages, the same for a talk every time) and the field for one's own question; it replaces the old "Ask about this video" field (the panel keeps the summary). A question about what the talk says goes to `/api/ask-video` (only with a transcript; timestamps seek the player), one about its subject to the agent, answered in place while the talk plays. A ready video question is kept in KV (`RL`, `av:v1:<id>:<lang>:<hash>`) for 30 days once the server has checked it is one of that talk's own; free on a hit.
- **The round Ask button** (`AI_FLOAT`): bottom-end corner of every page but `/ask` and the error pages; a sheet (touch) or a small panel (pointer) with three questions about where the visitor is (a teacher, text, subject, channel, tradition, search, the home page's text of the day, else where to start), answered inside it, a field for one's own, "Open the full conversation" into `/ask`. On a watch page it calls the companion. Its code (`public/ask-sheet.js`) loads on the first tap. Agent answers to the ready forms (`fixedForm`) are kept 24 h instead of 3.
- Switches: `"1"` on, `"0"` (or unset) off, `"preview"` = only in a browser that opened a page with `?ai_preview=1` (a cookie for 30 days; `?ai_preview=0` ends it), applied in `public/app.js` since pages are edge-cached; the edge key carries the switches (`__ai`) while either is not off. Both are `"preview"` in `wrangler.jsonc`.
- Safety is unchanged: both endpoints answer a crisis first (before the cache, the quota and the model), whatever the question claims to be; the agent's exclusions and outside-source gate apply as before. No new paid job: a tap that is not cached is an ordinary answer under the existing caps.

## UI languages

`src/i18n/` has zh, zh-Hant, en, ja, ko, vi, th and es; a missing string falls back to en. The names of the 31 schools, 11 content types and 4 layers come from `pipeline/taxonomy.py` for zh and en. The other six were drafted by an AI agent with the usual Buddhist names in each language and still need review by native speakers.

## Keyboard

`j`/`k` select, `Enter` open, `/` search, `l` watch later, `Space` play/pause (watch page), `?` help, `Esc` close.

## Deploy

Deploying, `secret put` and creating Cloudflare resources are done by hand, by whoever runs the deployment.

1. `bash scripts/provision.sh`. It asks first, creates D1 `dharmatube`, KV `dharmatube-rl`, R2 `dharmatube-subs` and Vectorize `dharmatube-videos-q256` (256 dims, cosine, with metadata indexes for `school`, `content`, `channel_id`, `published_at`, `lang`, `tradition`, `orig_lang`), and prints the ids to paste into `wrangler.jsonc`.
   provision.sh also creates the KV namespace `dharmatube-page-data` (binding `PAGE_DATA`): paste its id over `REPLACE_ME_PAGE_DATA`.
2. `npx wrangler d1 migrations apply DB --remote` (0001–0009, before seeding)
3. `python3 ../pipeline/export_d1.py`, then `bash scripts/seed-remote.sh` (it refuses fixture data). For a full rebuild, export with `--reset` and run with `RESET=1`.
4. R2: upload every line of `seed/r2_manifest.txt` (`<local path>\t<key>`). For a few files `npx wrangler r2 object put dharmatube-subs/<key> --file <path> --remote`; at scale use the S3 API with the same keys.
5. Turnstile: set var `TURNSTILE_SITE_KEY` and `npx wrangler secret put TURNSTILE_SECRET`.
   Contact: set var `CONTACT_EMAIL`. `/privacy` and `/terms` show it for privacy questions and takedown requests (the YouTube API Services policies ask for a way to reach the operator); empty, they say an address is coming.
   Source: set var `REPO_URL` to the https address of the code you run (`src/lib/repo.ts`): every page's footer links it as "Source", `/about` says the code, list and glossary are open, `/agents`, `/llms.txt` and `security.txt` name it. Under the AGPL a changed copy that others use offers them its source; empty, no page names a repository.
6. AI: uncomment `ai`, `vectorize` and `triggers` in `wrangler.jsonc`, `npx wrangler secret put ADMIN_TOKEN`, deploy, check `POST /admin/embed?n=0` (dims 256, `failed` 0), try `?n=200&dry=1`, then `?n=200`. Once the index is filled, measure `SEARCH_VECTOR_MIN_SCORE` with `POST /admin/search-debug?q=…` on relevant and unrelated queries and set it in `wrangler.jsonc`.
7. Add a custom domain to `wrangler.jsonc` when there is one, then `npx wrangler deploy`.
8. Read replication (no extra cost): dashboard D1 > dharmatube > Settings > Enable Read Replication, then `DB_READ_REPLICAS` "1" in `wrangler.jsonc` and deploy. `POST /admin/db-where` (bearer `ADMIN_TOKEN`) shows `served_by_region` / `served_by_primary` for a read without and one through a session. Turning it off takes up to 24 hours to stop fully.
9. Load test the live site (uncached pages): `node scripts/load-test.mjs --lists <dir> --make-lists` once on the local copy, then `--base https://<site>`.
