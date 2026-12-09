# DharmaTube: notes for Claude Code sessions

DharmaTube is a library of Buddhist teachings on YouTube, across traditions and languages, live at https://dharmatube.tv: a vetted channel list, the essential talks picked out by an AI, translated subtitles under the player, and an AI curator.
These notes are for coding agents (and people) working in this repository. Start with `README.md`.

This repository is a snapshot of a private working repository, rebuilt for each version. A change made only here is overwritten by the next snapshot: it has to be applied in the working repository, which is what the maintainers do with a pull request (`CONTRIBUTING.md`).

## What runs where

| Part | Where |
|---|---|
| Site, D1 database, full-text and vector search, AI answers | Cloudflare Worker `dharmatube` (`site/`) |
| Home page data, embeddings of new videos, health checks | same Worker, cron every 5 min (`site/src/ai/worker.ts`) |
| Daily update: new uploads of the listed channels found, labeled, listed | same Worker, same cron, when `INGEST_ENABLED` is "1" (`site/src/ingest/`) |
| Accounts (optional) | same Worker, its own D1 database `USERS` (`site/src/account/`) |
| Agent access: MCP server `/mcp`, JSON API `/api/v1`, the `/agents` page, the agent part of `/llms.txt` | same Worker, while `AGENT_ACCESS` is "1" (`site/src/access/`) |
| Anonymous usage statistics (daily totals, no IP, cookie or id) | same Worker, `POST /api/b` into `USERS`, unless `BEHAVIOR_LOG` is "off" (`site/src/lib/behavior.ts`, `site/public/beacon.js`) |
| Building the back catalog: pull, transcripts, labels, export | `pipeline/` against a local SQLite database (`data/`, not in git) |
| Channel list | `channels/channels-v1.jsonl`: descriptive fields only, ordered by language, region and name; no channel is graded (`docs/STANDARD.md`). Additions and corrections come in through issues and pull requests (`CONTRIBUTING.md`); `docs/LANGUAGES.md` is generated from it |

Details: `site/README.md` (routes, AI, deploy), `docs/BUILD-YOUR-OWN.md` (building a library for another faith from this code), `docs/STANDARD.md` (which channels are in), `docs/LABELS.md` (video labels), `docs/SUBTITLES.md` (AI subtitles), `docs/SOURCES.md` (the curator's outside sources), `docs/DESIGN.md`, `docs/RUNBOOK.md` (alerts and operations), `glossary/README.md`.

Each video goes pull -> label -> filter (not dharma, or selling) -> export -> online.

## Rules that are not negotiable

- **D1 has little headroom.** It runs one query at a time and refuses every query for some seconds once a 10-second window used too much. A page anyone can request must read few rows; data that is the same for everyone goes through `site/src/lib/kv-swr.ts`. Every list query has a LIMIT. After changing a page's queries, run `site/scripts/load-test.mjs --base <your deployment>` at a quiet hour (never against a site you do not run).
- **Never keep a promise across requests** in a Worker. Module-level caches keep settled values only.
- **No full-table scans on a live D1.** Run `EXPLAIN QUERY PLAN` first; only indexed queries against production. File imports (`wrangler d1 execute --file`) block the database while they run.
- **YouTube API policies.** Nothing reads YouTube outside the YouTube API Services (no scraping of pages or caption tracks); ranking never uses YouTube view or like counts; stored API data is refreshed or deleted within 30 days; videos made for kids are not tracked; videos play in the official embedded player and nothing is drawn over it (subtitles go below it); watching and search need no account.
- **AI is labeled as AI.** Summaries, translations and answers are always marked as AI and kept apart from what a teacher said. The curator describes each tradition in its own terms and gives differing views side by side with their sources. The crisis and distress texts (`site/src/ai/safety.ts`) are shown before any model call; change a phone number only together with `docs/HOTLINES.md`.
- **No published grade for a channel.** The published channel list and the docs grade no channel, community or teacher, and new work must not add such a grade to a page, an API answer or a document. The order of talks on a page is a judgment about one talk for a listener; view counts play no part, and no channel may fill a list. The pipeline's working value per channel is internal (`docs/STANDARD.md`, "How talks are placed"); the few places that still show it (the `band` of a channel in the agent API, the home page's shelf of new talks) should lose it, not gain more.
- **Exclusions.** `channels/excluded-teachers.jsonl` and `site/src/ai/sources/excluded.ts` carry the teachers and groups the library leaves out (in this repository: fictional placeholders). Keep the two in step; `sources.test.mjs` checks it. After a change to the list, the glossary or the channel list, run `python3 -I site/src/ingest/build_rules_data.py` and commit `rules-data.ts`.
- **One place for the taxonomy and the name.** Traditions, schools, content types and the home shelves are written in `pipeline/taxonomy.py` and its copy `site/src/lib/taxonomy.ts`; the site's name in `site/src/lib/brand.ts`. Read them from there, never write a list of traditions or the name into other code: a library for another faith changes these files (`docs/BUILD-YOUR-OWN.md`), and `site/src/lib/taxonomy.test.mjs` checks the copies.
- **Public text stays true of the code.** `README.md` (and its translations), `docs/STANDARD.md`, the About, Privacy, Terms and `/agents` pages and `llms.txt` say what DharmaTube does. When a change alters what data the site handles, where it goes or how long it is kept, update them in the same change.
- **Deploy order when a migration is involved:** migrate, then deploy, then import data.
- **Secrets** live in Worker secrets or environment variables, never in code, commits, logs or chat: the list is `site/.dev.vars.example` (Worker) and `.env.example` (pipeline).
- **Money.** No paid model call by default: `label_videos.py` runs in mock mode unless given `--live`, `--sample` and `--max-usd`; the paid steps of `transcribe.py` and `subs_pilot.py` need `--paid` and caps. Anything that adds to a Cloudflare bill: state the estimate first. Paid model calls in the Worker keep a daily cap in `wrangler.jsonc`.
- **Production.** Deploys, remote migrations and remote imports change a live site. Ask the maintainer before the first one in a session, and never push without being asked.

## Commands

```bash
cd site && npm ci                                       # Node 22 or later
npx tsc --noEmit -p .                                   # type check
npm test                                                # every test suite; read the exit code before committing
npx wrangler dev                                        # local only: D1, R2 and KV under .wrangler/state; the AI layer answers from the offline mock
cd .. && python3 -m unittest discover -s pipeline -p 'test_*.py'   # pipeline tests
python3 glossary/validate.py                            # glossary check
python3 -I site/src/ingest/build_rules_data.py --check  # the Worker's copy of the pipeline's rules is current

# sample data, no keys
python3 pipeline/export_d1.py --fixture && bash site/scripts/seed-local.sh && (cd site && npx wrangler dev)

# a deployment (BASE = its address; A = "Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN")
curl -s -X POST -H "$A" "$BASE/admin/embed?n=0"         # vectors: status (never add full=1 while the site is busy)
curl -s -X POST -H "$A" "$BASE/admin/ingest"            # daily update: state, units, queue
curl -s -X POST -H "$A" "$BASE/admin/search-debug?q=…"  # vector scores and timings for one query
```

## Licences

<!-- LICENCE-STATEMENT: the only place this file states the licences. The data licence is LICENSE-DATA. -->
Code: AGPL-3.0-or-later (`LICENSE`). The channel list, the standard and the glossary (`channels/channels-v1.jsonl`, `docs/STANDARD.md`, `docs/LANGUAGES.md`, `glossary/*.jsonl`): CC BY-SA 4.0 (`LICENSE-DATA`), which covers DharmaTube's own selection, classification, reasons, renderings and notes, not YouTube's data. Third-party fonts and tables keep their own licences (`site/public/fonts/THIRD-PARTY.txt`). The DharmaTube name and logo (`site/public/brand/`, `site/public/favicon.svg`, `site/brand-src/`) are not licensed under these or any other licence; a fork uses its own.
<!-- /LICENCE-STATEMENT -->
