# Build a library for your own faith

We publish DharmaTube's architecture and design so that anyone can build a library like it according to their own faith. DharmaTube is the first one, for Buddhist teachings. Yours can be JesusTube, or a tube of your own.

Every tradition has teachings that deserve to be kept and passed on: sermons and talks, lectures and courses, chanting and prayer, recorded by its communities over many years. Much of it is on YouTube already, scattered, and heard only by people who speak its language. Starting now, every religion and every school can leave precious material that is kept and passed on into the time to come.

This guide says what you get, what you change, in what order, and what is still hard. It is honest about the last part: today a library for another faith takes your own data and edits in a number of files where DharmaTube's Buddhist terms are written into the code. Every one of them is listed below.

## What you get

```
channels/channels-v1.jsonl ──► pipeline/ (laptop, Python) ──► site/seed/*.sql ──► D1 ──► site/ (Cloudflare Worker) ──► your domain
  your channel list              pull · transcripts · label · export        R2 (subtitles) · KV · Vectorize · Workers AI
```

These parts work the same for any faith:

- **A list of channels, not of videos.** You choose communities and teachers. The pipeline lists their uploads and playlists with the YouTube Data API, quota-aware and resumable, and the Worker finds their new uploads every day.
- **Labels for each talk.** A language model reads the title, description and the start of the transcript and returns the type of talk, the spoken language, translated titles, the teachers, texts and subjects it names, and a few scores for the talk itself. Pages put the complete, lasting, good-to-start-with talks first. View counts play no part, and no channel may fill a list.
- **Search by meaning, in any language**, next to full-text search.
- **Titles, summaries and subtitles in the reader's language**, always marked as AI and kept apart from what a teacher said. A glossary keeps names and terms the same across languages.
- **An AI curator** that searches the library, cites talks with timestamps, and where traditions differ gives each view with its source. It does not teach in its own words.
- **Safety first.** A message about crisis or self-harm gets fixed text with local crisis lines before any model is called.
- **Access for AI agents**: an MCP server and the same tools as a JSON API, free and read-only.
- **Limits and budgets.** Every AI feature has a per-visitor and a site-wide daily limit, and a daily token budget caps them all. Nothing in the pipeline spends money without an explicit flag and a cap.
- **Anonymous statistics** (daily totals, no IP address, cookie or id), optional accounts, eight interface languages, pages that stay fast on a small database.
- **Exclusion.** A file of teachers and groups the library leaves out, applied to channels, talks, teacher pages and web results.

[`README.md`](../README.md) describes each part, and [`site/README.md`](../site/README.md) is the full reference.

## How small you can start

You can start with a few dozen channels, and the free YouTube quota is enough for that.

- **YouTube Data API.** Free, 10,000 units a day. Every call the pipeline makes costs 1 unit. Listing a channel costs about 2 units per 50 videos, plus about 1 for its live streams: a channel with 200 talks costs about 9 units, and DharmaTube's channels, about 650 videos on average, cost about 22. `pull_videos.py` stops at 3,000 units a day unless you raise `--daily-cap` (9,800 if the key is used for nothing else). So 50 channels of DharmaTube's average size, about 1,100 units, are listed in one day at the default cap, and about 450 such channels a day at 9,800.
- **After that**, keeping the library current costs 1 to 2 units per channel a day: `pull_videos.py --since-days 3` reads two lists of each channel, and the Worker's own daily update (`INGEST_ENABLED`, at most `INGEST_UNITS_DAY` units) about one. DharmaTube's 3,637 channels use about 4,000 units a day.
- **Labels.** In batch on Gemini Flash-Lite, about $0.00013 per video: about $1.30 for 10,000 talks. To try everything first, `label_videos.py` runs in mock mode for free.
- **Cloudflare.** The Workers Paid plan, $5 a month, covers the Worker, D1, KV, R2 and the cron up to its allowances. Vectors and the AI's daily work are billed by use and capped by the budgets in `site/wrangler.jsonc`. The README's Costs section has DharmaTube's own numbers, for 3,637 channels and 1.6 million videos.

Most of the steps below need neither a key nor an account, and they end with the library running on your laptop. Pulling videos needs your own YouTube key, and putting the library online needs Cloudflare.

## The steps

Start by running DharmaTube's own sample locally ([`README.md`](../README.md), "Run it locally"), so that you know what a working copy looks like. Then work through these steps in a fork. "Data" means a file you replace. "Code" means text inside a program that you edit.

### 1. A name and a logo of your own

The DharmaTube name and logo are not licensed with the code. Your library needs its own.

| what | where | kind |
|---|---|---|
| the name, wherever the code shows it on its own (titles, header, link previews, JSON-LD, busy pages, mail, alerts, the agent API) | `site/src/lib/brand.ts` (`SITE_NAME`) | code, one line |
| the logo, icons and share image | `site/public/brand/`, `site/public/favicon.svg`, `site/brand-src/`; bump `BRAND_VERSION` in `site/src/views/layout.tsx` and the `?v=` in `site/public/app.css` and `manifest.webmanifest` | data |
| the app's name, description and colours | `site/public/manifest.webmanifest` | data |
| the accent colour (saffron) | `--saffron`, `--saffron-ink`, `--saffron-soft` in `site/public/app.css` (light and dark) | data |
| the name inside interface texts | `site/src/i18n/*.json` (step 8) | data |
| the name in static files | `site/public/llms.txt`, `site/public/ai.js` (`limit_global`) | data |
| the Worker's name | `"name"` in `site/wrangler.jsonc`, and `SCRIPT_NAME` in `site/src/lib/digest.ts` (they must match) | config |

The names `DHARMATUBE_YOUTUBE_API_KEY`, `DHARMATUBE_ADMIN_TOKEN`, `data/dharmatube.db` and the column names `dharma` and `dharma_relevance` are only names. They work as they are, and you can rename them later.

### 2. Your traditions, schools and content types

The library files every channel under one tradition, one school of that tradition (or none, "General") and one content type. Write yours in two files:

- `pipeline/taxonomy.py` (data in Python): `TRADITIONS`, `SCHOOLS` (slug: tradition, Chinese name, English name) and `CONTENTS` (slug: Chinese name, English name). Give every channel its `school` and `content` in the channel list (step 3). `CAT_SCHOOL`, `CAT_CONTENT`, `TIER_SCHOOL`, `TIER_CONTENT` and `LANG_SCHOOL` work them out from a channel's `category` only for lists built the way DharmaTube built its own: empty them, or fill `CAT_SCHOOL` and `CAT_CONTENT` with your categories.
- `site/src/lib/taxonomy.ts` (code): the same traditions, schools and content types for the Worker, and `HOME_SECTIONS`, the home page's shelves.

Keep `pan` as the slug for "across traditions": the code counts a talk or a name without a tradition there. Keep the eleven content type slugs if they fit your library and only rename them: `CONTENT_TO_TYPE` in `site/src/lib/ctype.ts` maps each to one of the thirteen per-video types the labels use (`teaching`, `chanting`, `lecture` and ten more, `CONTENT_TYPES` in `pipeline/label_videos.py`), and its test fails for a content type it does not know.

Then run, from `site/`:

```bash
node --test src/lib/taxonomy.test.mjs
```

It compares the two files and lists every name still missing or different: `tradition.<slug>`, `school.<slug>`, `content.<slug>` and `home.sec.<key>` in `site/src/i18n/en.json` and `zh.json`, the English names in `site/src/ai/embed-text.ts`, and the browser's own copies in `site/public/state.js` (`FOLLOW_RE`) and `site/public/ai.js` (`trad_<slug>`). Run it again until it passes.

Code that still names DharmaTube's traditions and schools, to change by hand:

| file | what |
|---|---|
| `site/src/ai/tools.ts` | `TRADITION_WORDS`, `SCHOOL_WORDS`, `CONTENT_WORDS`: the words people type for each tradition and school, in eight languages, so the curator can filter |
| `site/src/views/components.tsx` | `SCRIPT_OF_SCHOOL`, `SOURCE_KEYS`, `NAME_LANG`, `NAME_ORDER` (which scripts and source languages a school's names are shown in), `Icon.tradition` (a dharma wheel) |
| `site/src/lib/home-names.ts` | `SKIP_TOPICS` (subjects too general for the home page) |
| `site/src/i18n/*.json` | `category.*`: the finer names shown on teacher pages |

### 3. Your channel list

`channels/channels-v1.jsonl` is the library. One JSON object per line, one line per channel:

```json
{"handle": "@example-hall", "channel_id": "UCxxxxxxxxxxxxxxxxxxxxxx", "name": "Example Hall", "category": "your-school", "language": "en", "region": "us", "tradition": "your-tradition", "school": "your-school", "content": "teaching", "kind": "official", "why": "One plain line on why it is here."}
```

[`STANDARD.md`](STANDARD.md), "The fields of the published list", describes each field. `kind` says who runs the channel (`official`, `lineage`, `archive`, `pro`, `creator-pro`, `creator`); it is a description, not a rank. The pipeline reads only the channel id to list the uploads, and gives every channel of a list like this the same treatment. Load it with `python3 pipeline/db.py`.

Start from this file directly. `merge_channels.py`, `verify_channels.py` and `apply_additions.py` belong to the way DharmaTube built its own list (group files, letters and working scores) and are not needed.

Left out on purpose: `channels/excluded-teachers.jsonl` (the format is in [`STANDARD.md`](STANDARD.md), G6, and `pipeline/excluded_teachers.py`) and `site/src/ai/sources/excluded.ts` (the same names and their web sites, for the curator's web search). Keep the two in step: `site/src/ai/sources/sources.test.mjs` checks that every name in the first is in the second. Both ship with two fictional placeholders, and the test expects at least two entries, so keep the placeholders until you have entries of your own.

### 4. Your standard

Write down what you look at before a channel is included, so that others can check it and suggest channels against it. [`STANDARD.md`](STANDARD.md) is ours: six questions, in or not in, no points. Question G2 ("is it mainly Dharma?") becomes "is it mainly your tradition's teaching?". The others may serve as they are, or need your tradition's own judgment.

If you use `pipeline/channel_audit.py` to look for channels that went off topic, replace its word lists first (`DHARMA_W`, `DHARMA_S`, `OFFTOPIC`). With DharmaTube's Buddhist words, every channel of another faith looks off topic, and the audit proposes to exclude it.

### 5. Your glossary

`glossary/terms.jsonl`, `texts.jsonl` and `teachers.jsonl` hold the names of terms, texts and teachers in each language. The pipeline uses them to name what a talk is about, the site builds its text, teacher and subject pages from them, and translation keeps them the same in every language. [`glossary/README.md`](../glossary/README.md) describes the fields.

```bash
python3 glossary/validate.py                       # checks the three files
python3 pipeline/build_glossary_ts.py              # -> site/src/ai/glossary-data.ts, the Worker's copy
```

The fields are fixed today. A term has `skt`, `pali`, `bo` and `wylie` for its source language, and must have `zh`, `zh_Hant`, `en`, `gloss_zh` and `gloss_en`; a teacher's names are keyed `zh zh_Hant en ja ko vi th my si bo`. A Greek, Hebrew, Latin or Arabic name has no field of its own: put it in `aliases`, where it is matched in titles and descriptions but not shown as the source name. A field of its own means editing `glossary/validate.py`, `pipeline/glossary.py`, `pipeline/build_glossary_ts.py` and `site/src/ai/glossary.ts`.

`site/src/i18n/text-gloss.json` holds a one-line description of 256 Buddhist texts, shown on text pages. Replace it with yours, or with `{}`.

### 6. How talks are labelled

The labels are written by a language model following a prompt:

- `pipeline/prompts/label_v1.md`, used by `label_videos.py` (one video per call);
- `pipeline/prompts/label_v2.md`, used by `label_batch.py` (half price, in batch) and by the Worker for new uploads.

Rewrite both for your faith and keep their output format. Say what the library is, what counts as on topic (the `dharma_relevance` score: a talk scoring 0 or 1 is left out), what each content type means in your tradition, which talks need a teacher's guidance (`restricted`, which feeds leave out; DharmaTube uses it for practices that need empowerment or transmission), and what the levels mean. [`LABELS.md`](LABELS.md) describes every field.

Word lists in code that follow the same rules: `pipeline/data_rules.py` and its copy `site/src/ingest/rules.ts` (series names too generic to be a course, teacher titles, a Sinhala sermon rule), and the keyword tables of the mock labeller in `pipeline/llm.py` (mock mode only).

When the prompt, the taxonomy, the glossary, the channel list or the exclusions change, rebuild the Worker's copy of the pipeline's rules, and commit it:

```bash
python3 -I site/src/ingest/build_rules_data.py     # -> site/src/ingest/rules-data.ts (also the list of channels the Worker may add talks from)
python3 -I site/src/ingest/build_rules_data.py --check
```

### 7. The AI's voice and its limits

All of this is prose inside code. It decides how the AI speaks about your tradition, so read it whole and rewrite it with people who know the tradition.

| file | what |
|---|---|
| `site/src/ai/prompts.ts` | the curator's identity and its boundaries (what it never instructs, what it leaves to a teacher), how talks are named and how titles of teachers are written in each language (`REGISTER`, `TITLES`), the prompts for translation, summaries and questions about a talk |
| `site/src/ai/safety.ts` | `RESTRICTED_TOPIC` (practices the AI never instructs), `DEATH_TITLE` (titles kept from someone in distress), a few Buddhist exceptions in the crisis patterns, and the fixed texts (step 9) |
| `site/src/ai/sources/web.ts`, `gate.ts`, `publishers.ts` | the web search's scope ("Buddhism"), which questions may go to the web, and the sites it prefers ([`SOURCES.md`](SOURCES.md)) |
| `site/src/ai/route.ts`, `ask-terms.ts`, `entry.ts` | words that mean "a talk" and words too general to search for; the ready questions on the watch page |
| `site/src/ai/embed-model.ts` | `QUERY_INSTRUCTION` ("Given a Buddhist teaching video search query"): change it before the first embedding, since changing it later means embedding the whole library again |
| `site/src/ai/page.tsx` | the `/ask` page's text and example questions, in eight languages |
| `site/src/learn/write.ts` | the study plan's librarian |
| `site/src/access/defs.ts`, `openapi.ts`, `data.ts`, `llms.ts`, `page.tsx` | what agents are told: the server's instructions, tool descriptions and examples, the library guide, the notes on left-out teachers and restricted talks |

### 8. The interface in eight languages

`site/src/i18n/` has the interface in Simplified and Traditional Chinese, English, Japanese, Korean, Vietnamese, Thai and Spanish, about 930 strings each. About 360 of them carry DharmaTube's name, Buddhist words or the taxonomy: the home page's lines (`site.*`, `home.*`), About, Privacy and Terms (`about.*`, `privacy.*`, `terms.*`), the `/agents` page (`agents.*`), example questions (`nav.ask_ex_*`, `fq.*`), the names of video types (`ct.*`, `ctp.*`: "Dharma talk") and of source languages (`names.*`). Every string has to exist in every language (a test checks it); a missing translation can stay in English until someone who speaks the language writes it.

Also: `site/public/llms.txt` (what crawlers and agents read first), `site/public/manifest.webmanifest`, and the `/ask` strings in `site/public/ai.js`.

The eight languages themselves are fixed in `site/src/i18n/index.ts` (`LANGS`) and in the per-language tables of the files above.

### 9. Crisis lines for your regions

Before any model is called, a message about crisis or self-harm gets a fixed text with local crisis lines, in the language it was written in. The texts are `CRISIS_TEXT` and `DISTRESS_TEXT` in `site/src/ai/safety.ts`, one per interface language, with the phone numbers written into them (the code reads the numbers out of the texts, so they must stay there). [`HOTLINES.md`](HOTLINES.md) lists every number with its source and the date it was checked; change a number only together with it.

The numbers are not tied to a faith. The texts are, in one phrase each: they suggest talking to "a monastic or teacher you trust" and offer talks with Buddhist words. Change that phrase for your tradition, check the numbers for the regions your library serves, and run `node src/ai/agent.test.mjs` from `site/`, which tries every case in `site/src/ai/safety-cases.mjs`.

### 10. Data, locally

```bash
python3 pipeline/db.py                                 # your channel list -> data/dharmatube.db
export DHARMATUBE_YOUTUBE_API_KEY=...                  # your own key (free)
python3 pipeline/pull_videos.py --loop                 # resumable, 3,000 units a day unless --daily-cap
python3 pipeline/transcripts.py import                 # transcripts you have the right to use: data/authorized/<video_id>.<lang>.srt
python3 pipeline/label_videos.py --mock --all          # free mock labels, to try the whole path
python3 pipeline/export_d1.py --include-mock-labels    # -> site/seed/ (mock labels: a local trial only, never a real site)
cd site && npm ci && bash scripts/seed-local.sh && npx wrangler dev   # http://127.0.0.1:8799
```

For real labels, `label_videos.py --live --sample N --max-usd X` or `label_batch.py` ([`LABELS.md`](LABELS.md)), then `export_d1.py` without `--include-mock-labels`. [`SUBTITLES.md`](SUBTITLES.md) describes transcripts and translated subtitles.

### 11. Tests

```bash
cd site && npx tsc --noEmit -p . && npm test
cd .. && python3 -m unittest discover -s pipeline -p 'test_*.py' && python3 glossary/validate.py
```

The tests check the code with DharmaTube's own data: the Heart Sutra, the Buddhist glossary, 31 schools, Buddhist crisis cases. Once you replace that data, expect some to fail. In our trial (below), with the name, the taxonomy, the channel list and the glossary replaced, 33 of the 380 tests in `npm test`'s main run failed, and so did `src/ai/agent.test.mjs` and `src/ai/glossary.test.mjs`, which run first and stop the chain, and one of the pipeline's 160 tests. Each failure names the DharmaTube value it expected. Change those tests to your own data as you go, and keep the ones about safety, limits and YouTube's policies.

### 12. Deploy

Follow [`README.md`](../README.md), "Deploy your own", and [`site/README.md`](../site/README.md), "Deploy". Before the first deploy, in `site/wrangler.jsonc`: `name`, `routes` and `SITE_ORIGIN` (your domain), `CONTACT_EMAIL`, `OPERATOR_IDENTITY`, `MAIL_FROM` and the `send_email` sender, `REPO_URL` (your fork's source), and the resource names that `site/scripts/provision.sh` creates. Three fallbacks in code name dharmatube.tv and are used only when those variables are empty: `DEFAULT_ORIGIN` in `site/src/lib/health.ts`, `DEFAULT_SITE` in `site/src/access/shape.ts`, `DEFAULT_FROM` in `site/src/account/mail.ts`. Set the variables.

## A trial

We followed this guide on a copy of the repository, for a made-up tradition: the name "ExampleTube", three traditions (two fictional ones and `pan`), four schools, four fictional channels, three glossary entries, the two fictional placeholder exclusions and 32 fictional videos written straight into the local database in place of a YouTube pull (there was no key). With mock labels, the export, the local database and `wrangler dev` worked: the home page, tradition, school, channel, video, text, teacher and subject pages, search, the `/ask` page, the study plans, the agent API and `llms.txt` all answered. What was left was what steps 6 to 9 describe: the Buddhist wording of the interface texts and the AI's prompts, the logo, and the tests of step 11. The home page simply left out DharmaTube's six Buddhist shelves until `HOME_SECTIONS` named the new traditions; the taxonomy test now says so. The sitemap is written by the cron, so it answers 404 under `wrangler dev`, for DharmaTube too.

## Licences

The code is under the AGPL-3.0-or-later ([`LICENSE`](../LICENSE)): if you run a changed copy for others, offer them its source, which `REPO_URL` does with a "Source" link on every page. The channel list, the standard and the glossary are under CC BY-SA 4.0 ([`LICENSE-DATA`](../LICENSE-DATA)): what you build from them is shared under the same terms, with credit to DharmaTube.

## What is still hard

- **Words of one faith inside code.** The prompts, the safety word lists, the words for each tradition in eight languages, the source-language columns of the glossary and of teacher pages: they are written in TypeScript and Python, not in data files. Steps 2 and 5 to 9 list them. There is no single file to swap yet.
- **Chinese and English first.** Every label writes `title_zh` and `title_en`, the label check requires a Simplified Chinese title, the glossary requires Chinese and English, and the operators' alerts are in Chinese. A library without Chinese still has to give the labeller a Chinese title to write.
- **The glossary's columns** are Buddhist source languages (step 5).
- **The tests** describe DharmaTube's data (step 11).
- **The interface texts**: about 360 strings in each of eight languages (step 8).
- **Vector search's instruction** names Buddhist teaching (step 7).

What would make this much easier is one swappable tradition pack: the taxonomy, the glossary's languages, the prompts, the safety words, the interface texts and the tests' data in one directory, with DharmaTube's as the first pack. It does not exist yet, and help with it is welcome.

If you are building one, open an "I am building a tube" issue. We would like to hear what was hard, and to list your library in the README when it is live.
