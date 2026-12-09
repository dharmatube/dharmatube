**English** · [Español](README.es.md) · [Português](README.pt.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Tiếng Việt](README.vi.md) · [ไทย](README.th.md) · [Bahasa Indonesia](README.id.md)

# DharmaTube

**Pick out the essentials, and break down the barriers of information and language.**

DharmaTube (**https://dharmatube.tv**) gathers Buddhist teachings from YouTube, from every tradition and in every language, and puts them in order and into other languages, so that anyone who wants to learn the Dharma can find the talks worth hearing and understand them.

![The DharmaTube home page](docs/screenshot.png)

## Build one for your own faith

We publish DharmaTube's architecture and design so that anyone can build a library like it according to their own faith. DharmaTube is the first one built on it. Yours can be JesusTube, or a tube of your own.

Every tradition has teachings that deserve to be kept and passed on: sermons, talks, lectures, chanting and prayer, recorded by its communities over many years. Much of it is on YouTube, scattered, and heard only by people who speak its language. Starting now, every religion and every school can leave precious material that is kept and passed on into the time to come.

You get the whole working system: a channel list that feeds a pipeline, a site on Cloudflare, search by meaning, translated titles and subtitles, an AI curator that cites its sources, access for AI agents, and limits that keep the costs small. You bring what only your tradition can: its channels, what belongs in the library and what does not, its schools and words, and a name of its own. It is not a single setting today. Some of DharmaTube's Buddhist terms are still written into the code, and [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) lists every file to change, in order, and how small you can start.

Tubes built on this so far:

- **DharmaTube** (https://dharmatube.tv): Buddhist teachings, across traditions and languages.

If you are building one, open an "I am building a tube" issue, and we will add it here when it is live.

## Why we made it

There have never been more Buddhist teachings within reach than today. YouTube holds well over a million of them, from every tradition and in every language. But for someone who wants to learn, they are scattered: good talks sit buried under what the recommendation feed prefers, and however well a Burmese meditation master or a Tibetan khenpo teaches, people who don't speak the language never hear it.

We want anyone who wants to learn the Dharma, whatever language they speak and whichever tradition they start from, to be able to find the teachings worth hearing, and to understand them. DharmaTube does not teach, and it does not speak for any teacher. What we do is find good teachings, put them in order, translate them, and bring them to the people who are looking.

In the long run we hope neither language nor school stands between a person and the Dharma: that someone can hear, in their own language, how teachers around the world explain the same text.

## Why it is open, and what equality means here

There are two reasons. The first is this library. The teachings belong to the teachers and communities who give them, and the work of gathering them is too large for any one group. So its code, its channel list, the questions that decide which channels are on it, and the glossary that keeps names and terms the same across languages are open, for anyone to use, correct and add to. The second is that the way it is built belongs to everyone: any faith can take the architecture and the design and build a library of its own.

Equality here means four plain things.

- **We publish no score or grade for a channel.** A channel is on the list or it is not. Each channel is filed under one tradition and school and one content type. A small monastery teaching in Burmese is held to the same standard as a large English channel.
- **Many languages side by side.** The list has channels in more than 40 languages, from nearly 60 countries and regions. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) shows them all in alphabetical order; a language with two channels is listed the same way as one with eight hundred.
- **Each tradition in its own terms.** Schools are described as they describe themselves, disputed recognitions are listed side by side, and where traditions differ the AI gives each view with its source and does not settle it.
- **A commons.** The list grows through the people who know each language and tradition, and what anyone adds stays open to everyone in the same way.

The site still has to choose which talks come first on a page. Mostly that choice is about a single talk and the person listening: is it complete, is it worth hearing again, is it a good one to hear first. View counts play no part, and no channel may fill a list. The live site also gives a small push from a working value per channel that is not published. [`docs/STANDARD.md`](docs/STANDARD.md) says what it is, and a library built from the published list treats every channel alike.

## Take part

You don't need to write code to help.

- **Look after a language you know.** Suggest the channels that are missing, check the ones on the list, correct the glossary's words and names, review the site's text in your language. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) lists every language; open a "Help with a language" issue and you will be named in [`CONTRIBUTORS.md`](CONTRIBUTORS.md) under it. A translation of this README into your language, or a correction to one, is welcome too, in that issue or as a pull request.
- **Suggest a channel**, especially in a language or tradition the list is missing: a "Suggest a channel" issue with the link, who runs it and why it belongs.
- **Correct the glossary**: terms, texts and teachers' names in each language ([`glossary/`](glossary)).
- **Share transcripts you have the right to share.** Many talks have no transcript yet, and without one there is no translation. That is the main work from here, one language at a time.
- **Report a problem**: a wrong label or translation, a video or channel that should not be listed, a bug.
- **Code**: pull requests are welcome.

[`CONTRIBUTING.md`](CONTRIBUTING.md) says how each of these works. A channel's owner who wants it off DharmaTube can write to hello@dharmatube.tv. Security problems go to the same address, not to an issue ([`SECURITY.md`](SECURITY.md)).

## What the site does

It lists 3,637 YouTube channels (monasteries, teachers, scholars, translators and archives) and about 1.6 million of their videos, arranged by tradition, school, text, teacher, subject, spoken language and series. On top of that, an AI layer: titles and summaries in the reader's language, translated subtitles under the player, search by meaning, study plans on a subject, and a curator you can ask where to start. Videos play in YouTube's own embedded player and stay on YouTube. The interface is in eight languages: Simplified and Traditional Chinese, English, Japanese, Korean, Vietnamese, Thai and Spanish.

AI agents can use the library too: an MCP server at `/mcp` and the same tools as a JSON API at `/api/v1` (described in `/api/v1/openapi.json`), free, read-only, no key. The `/agents` page says how to connect Claude, ChatGPT, Cursor or an agent of your own.

DharmaTube is published by THiNK UNIVERSE. It is not affiliated with, endorsed by or sponsored by YouTube or Google.

## What is in this repository

| path | what it is |
|---|---|
| [`channels/channels-v1.jsonl`](channels/channels-v1.jsonl) | the channel list: one JSON object per channel, with its language, region, tradition, school, content type, who runs it and a line on why it is there; ordered by language, then region, then name |
| [`docs/STANDARD.md`](docs/STANDARD.md) | what we look at before a channel is included (in or not in, no points, no tiers) and how channels are filed |
| [`docs/LANGUAGES.md`](docs/LANGUAGES.md) | the list by language: how many channels teach in each, in which traditions, and who looks after it |
| [`glossary/`](glossary) | terms, texts and teachers with their names in Sanskrit, Pali, Tibetan, Chinese, English, Japanese, Korean, Vietnamese, Thai and more |
| [`pipeline/`](pipeline) | Python scripts that run on a laptop: check channels, pull video lists, transcripts, labels, export for the site |
| [`pipeline/prompts/`](pipeline/prompts) | the prompts the labeling model gets |
| [`site/`](site) | the website: one Cloudflare Worker ([`site/README.md`](site/README.md) is the full reference) |
| [`docs/`](docs) | design notes, labels, subtitles, outside sources, crisis lines, the operations runbook, and [`BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md), how to build a library for another faith |

## What is not in this repository

- **The video database.** The titles, descriptions, labels and vectors of the videos come from the YouTube Data API, and YouTube's terms do not allow redistributing that data in bulk. The pipeline here builds your own copy from the channel list with your own API key.
- **The list of excluded teachers and groups.** The mechanism is here: [`docs/STANDARD.md`](docs/STANDARD.md) (G6) says what is left out and why, `channels/excluded-teachers.jsonl` has the format, and the code applies it to channels, videos, teacher pages and web results. The entries in that file and in `site/src/ai/sources/excluded.ts` are fictional placeholders. The live site's own list is kept by the maintainers.
- **Working files.** Channel seeds and review notes, the pipeline's working values per channel, one-off fixes run against the live database, launch material and internal plans.

## How it works

```
channels/channels-v1.jsonl ──► pipeline/ (laptop, Python) ──► site/seed/*.sql ──► D1 ──► site/ (Cloudflare Worker) ──► dharmatube.tv
                                 pull · transcripts · label · export        R2 (subtitles) · KV · Vectorize · Workers AI
```

**Pipeline** (`pipeline/`, Python 3.14, standard library). `db.py` loads the channel list into a local SQLite database (`data/dharmatube.db`, not in git); every channel of the published list is loaded alike. `pull_videos.py` lists each channel's uploads and playlists with the YouTube Data API v3, using only the 1-unit list calls; it is quota-aware and resumable. `transcripts.py` collects transcripts from pluggable sources written to one format (files supplied by monasteries, teachers and volunteers, or a paid transcript API). `label_videos.py` and `label_batch.py` have a language model read each video's title, description and the start of its transcript and return a label: content type, five scores for the talk itself (dharma relevance, how long it stays useful, quality, how essential it is, level), the spoken language, translated titles, and the teachers, texts, topics and practices it names. `export_d1.py` turns the result into SQL files for the site's database and an upload list for R2. Labeling runs in mock mode unless you pass `--live` with `--sample` and `--max-usd`.

**Site** (`site/`). A Cloudflare Worker in TypeScript with Hono, rendered on the server with a few small browser scripts (no SPA framework). D1 holds the video metadata and the full-text index, R2 the subtitle files and their translations, KV rate limits and page data, Vectorize the vectors for search by meaning (`qwen3-embedding-0.6b`, first 256 dimensions), and Workers AI runs the language models. A cron every 5 minutes refreshes the home page's data, embeds new videos and, when `INGEST_ENABLED` is on, finds and labels new uploads of the listed channels with the same rules as the pipeline.

**AI.** The curator (`/ask`) searches the library, answers briefly and cites videos with timestamps; where traditions differ it gives each view with its source. Summaries, titles and subtitle translations are made once and shared, always labeled as AI and kept apart from what a teacher said. Translation pulls matching glossary entries into the prompt so terms stay consistent. Questions about crisis or self-harm get fixed text with local crisis lines before any model is called ([`docs/HOTLINES.md`](docs/HOTLINES.md)). Every AI feature has per-visitor and site-wide daily limits, and a daily token budget caps them all.

**Agent access** (`site/src/access/`, on while `AGENT_ACCESS` is `"1"`). The MCP server (`POST /mcp`, Streamable HTTP, stateless, no sign-in) and the JSON API (`GET /api/v1/*`) offer the same nine read-only tools: search talks, one talk, one teacher, text, subject or practice, lists of those names, a channel, a series, a glossary term, a study plan, and a guide to how the library is organized. Results carry no view, like or subscriber counts. Calls are limited per IP address and per day; a crisis message gets help lines only, and practices that need empowerment or transmission are never listed. Off, all of these answer 404 as if they did not exist.

**Usage statistics** (`site/src/lib/behavior.ts`, `site/public/beacon.js`, on unless `BEHAVIOR_LOG` is `"off"`). Anonymous daily totals only: page views by kind of page and language, visitors, country, device class, referring site, plays and clicks per video, and how often the AI's entrances are used. No IP address, cookie, id or user agent is stored, nothing is counted on a video made for kids, and the totals are kept 13 months. The privacy page says the same.

**Accounts** are optional (sign-in by an emailed code, no password). They keep Watch later, history, follows and course progress across devices and raise the daily AI limits. Without an account all of that stays in the browser.

## Run it locally

You need Python 3.14 and Node 22 or later. Nothing below needs an API key or a Cloudflare account; the sample data is fictional ("示例道场", "Example Monastery").

```bash
python3 pipeline/export_d1.py --fixture          # about 400 fictional videos -> site/seed/
cd site
npm ci
cp .dev.vars.example .dev.vars                   # optional: local secrets (all may stay empty)
bash scripts/seed-local.sh                       # migrations and the sample data into the local D1 and R2
npx wrangler dev                                 # http://127.0.0.1:8799
```

`wrangler dev` keeps D1, R2 and KV under `site/.wrangler/state` and calls nothing remote. Without a Workers AI binding the AI layer answers from an offline mock, and search is by keyword.

## Real data

Pulling videos needs a YouTube Data API v3 key (free, 10,000 units a day). Keep it in an environment variable; `.env.example` lists every variable the pipeline reads.

```bash
python3 pipeline/db.py                                 # the channel list -> data/dharmatube.db
export DHARMATUBE_YOUTUBE_API_KEY=...                  # your own key
python3 pipeline/pull_videos.py --status
python3 pipeline/pull_videos.py --loop                 # resumable; Ctrl-C any time. Default cap 3,000 units a day (--daily-cap)
python3 pipeline/transcripts.py import                 # SRT/VTT you have the right to use, from data/authorized/<video_id>.<lang>.srt
python3 pipeline/label_videos.py --sample 200          # mock labels; --live calls a paid model and needs --sample and --max-usd
python3 pipeline/export_d1.py                          # -> site/seed/*.sql and site/seed/r2_manifest.txt
```

Pulling the whole list takes several days at the free quota. [`docs/LABELS.md`](docs/LABELS.md) and [`docs/SUBTITLES.md`](docs/SUBTITLES.md) describe labeling and AI subtitles in detail.

## Deploy your own

To build a library for another faith, start with [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md): it says what to replace before any of the steps below. The steps here deploy the code as it is.

You need a Cloudflare account on the Workers Paid plan. `site/wrangler.jsonc` is the live site's configuration with the resource ids replaced by placeholders. Before the first deploy:

1. `cd site && bash scripts/provision.sh` creates the D1 database, the two KV namespaces, the R2 bucket and the Vectorize index (with its metadata indexes) and prints the ids. Put them in place of the `REPLACE_WITH_…` values in `wrangler.jsonc`; create the accounts database with `npx wrangler d1 create dharmatube-users`, or set `ACCOUNTS_OPEN` to `"0"`. Uncomment the `ai` and `vectorize` bindings: they stay commented out in this repository because they always reach a Cloudflare account, so with them on even `wrangler dev` needs a login.
2. Change what names this site: `routes` and `SITE_ORIGIN` (your domain, or remove `routes` and use the workers.dev address), `CONTACT_EMAIL`, `OPERATOR_IDENTITY`, `MAIL_FROM` and the `send_email` sender, `REPO_URL` (the address of your fork's source, or empty), and the name and logo (see Licences).
3. Apply the migrations: `npx wrangler d1 migrations apply DB --remote`, and `... USERS --remote` for accounts.
4. Import the export: `bash scripts/seed-remote.sh` (it refuses the fixture), and upload the files listed in `seed/r2_manifest.txt` to R2.
5. Set the secrets you need with `npx wrangler secret put NAME`. `site/.dev.vars.example` lists them all with what each one turns on; none is required for the site to serve pages.
6. `npx wrangler deploy`. Then fill the vector index (`POST /admin/embed`, with `ADMIN_TOKEN`) and set `INGEST_ENABLED` to `"1"` once the database is loaded.

[`site/README.md`](site/README.md) has the full sequence, and [`docs/RUNBOOK.md`](docs/RUNBOOK.md) what to do when the site alerts. Under the AGPL, if you run a changed version for others, offer them its source: `REPO_URL` puts a "Source" link in every page's footer.

## Costs

Measured or estimated for the live site in November 2026; your numbers depend on the size of your list, traffic and model prices.

- **YouTube Data API:** free (10,000 units a day). The daily update of about 3,600 channels uses about 4,000.
- **Cloudflare:** Workers Paid ($5 a month, plus usage above its allowances) for the Worker, D1, KV, R2 and the cron. Vectorize: about $4.50 a month for 1.85 million vectors of 256 dimensions; embedding the whole library once, about $6.
- **Language models** (Workers AI, DeepSeek V4.1 Flash): every daily budget is a variable in `wrangler.jsonc`. As configured: visitors' questions and translations at most 1M tokens a day (about $0.40), summaries at most 5M tokens a day (about $2), labeling new uploads at most $0.50 a day, web searches at most 200 a day ($0.15).
- **Labeling the back catalog** in batch: about $0.00013 per video on Gemini Flash-Lite, about $240 for 1.8 million videos. The pipeline never spends without `--live`, `--max-usd` or `--paid`.

## Tests

```bash
cd site && npx tsc --noEmit -p . && npm test         # type check and every test suite of the site
cd .. && python3 -m unittest discover -s pipeline -p 'test_*.py'
python3 pipeline/transcripts.py --selftest && python3 pipeline/subs_util.py --selftest
python3 glossary/validate.py
```

## Licences

Anyone may use, adapt and run DharmaTube, for any purpose. What they add stays open to everyone in the same way: that is why the code is under the AGPL and the list and the glossary under CC BY-SA. A changed version of the code that others use over the network shares its source; a list or glossary built from ours is shared under the same terms.

- **Code**, and everything not named below: GNU Affero General Public License, version 3 or (at your option) any later version, AGPL-3.0-or-later ([`LICENSE`](LICENSE)), copyright THiNK UNIVERSE and the contributors.
- **The channel list, the standard and the glossary** (`channels/channels-v1.jsonl`, `docs/STANDARD.md`, `docs/LANGUAGES.md`, `glossary/*.jsonl`): Creative Commons Attribution-ShareAlike 4.0 International, CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). It covers DharmaTube's own work: the selection, the classification, the written reasons, and the glossary's names, glosses and notes. It does not cover YouTube's data.
- **The DharmaTube name and logo** (`site/public/brand/`, `site/public/favicon.svg`, `site/brand-src/`) are not licensed under these or any other licence. A fork uses its own name and logo.
- **Fonts and tables by others** keep their own licences: `site/public/fonts/THIRD-PARTY.txt` (the Literata font, SIL Open Font License 1.1; OpenCC's conversion tables, Apache License 2.0).
- Videos, thumbnails, channel names and trademarks belong to their owners and to YouTube. DharmaTube only links to them and plays them in YouTube's player.

## Where it comes from

DharmaTube runs on the same engine as [FashionTube](https://fashiontube.org), a fashion video library by the same publisher (its code is under the MIT License). Both follow [HackerTube](https://hackertube.org), a YouTube-style site built from videos recommended on Hacker News ([Andrej Karpathy's post of 31 October 2026](https://karpathy.bearblog.dev/hacker-tube/)): the layout, the local-only state and the keyboard shortcuts come from there.
