# DharmaTube

DharmaTube is a library of Buddhist teachings on YouTube, across traditions and languages: **https://dharmatube.tv**

It indexes 3,637 YouTube channels that passed a written standard (monasteries, teachers, scholars, translators and archives, in 43 languages from 59 countries and regions), about 1.6 million of their videos, and an AI layer on top: summaries and titles in the reader's language, translated subtitles under the player, search by meaning, and a curator you can ask where to start. Videos play in YouTube's own embedded player.

This repository is the code that runs the site, the channel list, the standard that chose the channels, the glossary that keeps names and terms consistent across languages, and the pipeline that builds the video database.

DharmaTube is published by THiNK UNIVERSE. It is not affiliated with, endorsed by or sponsored by YouTube or Google.

![DharmaTube](site/public/brand/share.png)
<!-- TODO before the repository opens: replace this image with a screenshot of the home page (docs/screenshot.png). -->

## What is in this repository

| path | what it is |
|---|---|
| [`channels/channels-v1.jsonl`](channels/channels-v1.jsonl) | the channel list: one JSON object per channel, with its tradition, school, content type, layer, score and a line on why it is there |
| [`docs/STANDARD.md`](docs/STANDARD.md) | the standard that decides which channels get in: six gates, a 100-point score, schools, content types and layers |
| [`glossary/`](glossary) | terms, texts and teachers with their names in Sanskrit, Pali, Tibetan, Chinese, English, Japanese, Korean, Vietnamese, Thai and more |
| [`pipeline/`](pipeline) | Python scripts that run on a laptop: check channels, pull video lists, transcripts, labels, export for the site |
| [`pipeline/prompts/`](pipeline/prompts) | the prompts the labeling model gets |
| [`site/`](site) | the website: one Cloudflare Worker ([`site/README.md`](site/README.md) is the full reference) |
| [`docs/`](docs) | design notes, labels, subtitles, outside sources, crisis lines, the operations runbook |

## What is not in this repository

- **The video database.** The titles, descriptions, labels and vectors of the videos come from the YouTube Data API, and YouTube's terms do not allow redistributing that data in bulk. The pipeline here builds your own copy from the channel list with your own API key.
- **The list of excluded teachers and groups.** The mechanism is here: [`docs/STANDARD.md`](docs/STANDARD.md) (gate G6) says who is left out, `channels/excluded-teachers.jsonl` has the format, and the code applies it to channels, videos, teacher pages and web results. The entries in that file and in `site/src/ai/sources/excluded.ts` are fictional placeholders. The live site's own list is kept by the maintainers.
- **Working files.** Channel seeds and review notes, one-off fixes run against the live database, launch material and internal plans.

## How it works

```
channels/channels-v1.jsonl ──► pipeline/ (laptop, Python) ──► site/seed/*.sql ──► D1 ──► site/ (Cloudflare Worker) ──► dharmatube.tv
                                 pull · transcripts · label · export        R2 (subtitles) · KV · Vectorize · Workers AI
```

**Pipeline** (`pipeline/`, Python 3.14, standard library). `db.py` loads the channel list into a local SQLite database (`data/dharmatube.db`, not in git). `pull_videos.py` lists each channel's uploads and playlists with the YouTube Data API v3, using only the 1-unit list calls; it is quota-aware and resumable. `transcripts.py` collects transcripts from pluggable sources written to one format (files supplied by monasteries, teachers and volunteers, or a paid transcript API). `label_videos.py` and `label_batch.py` have a language model read each video's title, description and the start of its transcript and return a label: content type, five scores (dharma relevance, how long it stays useful, quality, how essential it is, level), the spoken language, translated titles, and the teachers, texts, topics and practices it names. `export_d1.py` turns the result into SQL files for the site's database and an upload list for R2. Labeling runs in mock mode unless you pass `--live` with `--sample` and `--max-usd`.

**Site** (`site/`). A Cloudflare Worker in TypeScript with Hono, rendered on the server with a few small browser scripts (no SPA framework). D1 holds the video metadata and the full-text index, R2 the subtitle files and their translations, KV rate limits and page data, Vectorize the vectors for search by meaning (`qwen3-embedding-0.6b`, first 256 dimensions), and Workers AI runs the language models. A cron every 5 minutes refreshes the home page's data, embeds new videos and, when `INGEST_ENABLED` is on, finds and labels new uploads of the listed channels with the same rules as the pipeline.

**AI.** The curator (`/ask`) searches the library, answers briefly and cites videos with timestamps; where traditions differ it gives each view with its source. Summaries, titles and subtitle translations are made once and shared, always labeled as AI and kept apart from what a teacher said. Translation pulls matching glossary entries into the prompt so terms stay consistent. Questions about crisis or self-harm get fixed text with local crisis lines before any model is called ([`docs/HOTLINES.md`](docs/HOTLINES.md)). Every AI feature has per-visitor and site-wide daily limits, and a daily token budget caps them all.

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

You need a Cloudflare account on the Workers Paid plan. `site/wrangler.jsonc` is the live site's configuration with the resource ids replaced by placeholders. Before the first deploy:

1. `cd site && bash scripts/provision.sh` creates the D1 database, the two KV namespaces, the R2 bucket and the Vectorize index (with its metadata indexes) and prints the ids. Put them in place of the `REPLACE_WITH_…` values in `wrangler.jsonc`; create the accounts database with `npx wrangler d1 create dharmatube-users`, or set `ACCOUNTS_OPEN` to `"0"`. Uncomment the `ai` and `vectorize` bindings: they stay commented out in this repository because they always reach a Cloudflare account, so with them on even `wrangler dev` needs a login.
2. Change what names this site: `routes` and `SITE_ORIGIN` (your domain, or remove `routes` and use the workers.dev address), `CONTACT_EMAIL`, `OPERATOR_IDENTITY`, `MAIL_FROM` and the `send_email` sender, and the name and logo (see Licences).
3. Apply the migrations: `npx wrangler d1 migrations apply DB --remote`, and `... USERS --remote` for accounts.
4. Import the export: `bash scripts/seed-remote.sh` (it refuses the fixture), and upload the files listed in `seed/r2_manifest.txt` to R2.
5. Set the secrets you need with `npx wrangler secret put NAME`. `site/.dev.vars.example` lists them all with what each one turns on; none is required for the site to serve pages.
6. `npx wrangler deploy`. Then fill the vector index (`POST /admin/embed`, with `ADMIN_TOKEN`) and set `INGEST_ENABLED` to `"1"` once the database is loaded.

[`site/README.md`](site/README.md) has the full sequence, and [`docs/RUNBOOK.md`](docs/RUNBOOK.md) what to do when the site alerts.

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

- **Code**, and everything not named below: MIT ([`LICENSE`](LICENSE)), copyright THiNK UNIVERSE.
- **The channel list, the standard and the glossary** (`channels/channels-v1.jsonl`, `docs/STANDARD.md`, `glossary/*.jsonl`): Creative Commons Attribution 4.0 International ([`LICENSE-DATA`](LICENSE-DATA)). It covers DharmaTube's own work: the selection, the classification, the scores, the written reasons, and the glossary's names, glosses and notes. It does not cover YouTube's data.
- **The DharmaTube name and logo** (`site/public/brand/`, `site/public/favicon.svg`, `site/brand-src/`) are not licensed under MIT or any other licence. A fork uses its own name and logo.
- **Fonts and tables by others** keep their own licences: `site/public/fonts/THIRD-PARTY.txt`.
- Videos, thumbnails, channel names and trademarks belong to their owners and to YouTube. DharmaTube only links to them and plays them in YouTube's player.

## Contribute

Channels in languages the list is missing, glossary corrections, transcripts you have the right to share, bug reports and code are all welcome: [`CONTRIBUTING.md`](CONTRIBUTING.md). A channel owner who wants a channel removed can write to hello@dharmatube.tv.

Security problems go to hello@dharmatube.tv, not to an issue ([`SECURITY.md`](SECURITY.md)).

## Where it comes from

DharmaTube runs on the same engine as [FashionTube](https://fashiontube.org), a fashion video library by the same publisher. Both follow [HackerTube](https://hackertube.org), a YouTube-style site built from videos recommended on Hacker News ([Andrej Karpathy's post of 31 October 2026](https://karpathy.bearblog.dev/hacker-tube/)): the layout, the local-only state and the keyboard shortcuts come from there.
