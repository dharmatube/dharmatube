# Contributing

The most useful contributions are channels in languages the list is missing, glossary corrections, and transcripts you have the right to share. Bug reports and code fixes are welcome too.

## Suggest a channel

Local-language channels matter most. A Burmese monastery's channel with two thousand subscribers is worth more here than a large English channel on general mindfulness.

Open a "Suggest a channel" issue with the channel link, who runs it and why it belongs. The maintainers check it against the standard ([`docs/STANDARD.md`](docs/STANDARD.md)): six gates, then a score out of 100. You do not need to run anything. Check first that the channel is not on the list yet: `grep -i <handle> channels/channels-v1.jsonl`.

If you prefer a pull request, add one line to [`channels/channels-v1.jsonl`](channels/channels-v1.jsonl) with the fields a person decides, and leave the rest out (`verified`, `score`, `band`, `gates`, `school`, `content`, `layer` are computed when the channel is checked):

- `handle` (with `@`), `channel_id` if you know it (`UC…`), `name` as it appears on the channel, in its own language
- `category`: the school or kind in English with hyphens, such as `thai-forest`, `chan`, `pure-land`, `gelug`, `soto`, `seon`, `plum-village`, `academic`, `chant` (it decides the school and content type: `pipeline/taxonomy.py`)
- `language` and `region`: an ISO language code and a two-letter country code, or `global`
- `tradition`: `theravada`, `mahayana`, `vajrayana`, `secular` or `pan`
- `kind`: `official`, `lineage`, `archive`, `pro`, `creator-pro` or `creator` (section 2 of the standard; it is the heaviest part of the score). For `lineage` and `archive`, say in `why` who keeps the channel.
- `dharma`: `core` (nine tenths or more is dharma), `major` or `half`
- `why`: one plain line on why the channel can be trusted. It states facts and positive reasons only.

Channels are checked with the YouTube Data API only (`channels.list`). Please do not send scraped statistics; the pipeline reads and refreshes them itself.

We describe each school in its own terms and list disputed recognitions side by side, each as it calls itself.

## Remove or move a channel

If you run a channel and want it off DharmaTube, write to **hello@dharmatube.tv** from an address the channel shows, or say in the mail how we can confirm it is yours. We remove it from the list and from the site; nothing else is needed.

Anyone can also open a "Report a problem" issue with the channel (handle or `UC…` id), the gate it fails (G1–G6) or the rule it breaks, and the evidence, for example "22 of the last 30 uploads are fortune telling". Evidence about a teacher's conduct (gate G6) goes to hello@dharmatube.tv, not to a public issue. To move a channel to another school or content type, name the category that fits and why.

## Correct the glossary

`glossary/terms.jsonl`, `texts.jsonl` and `teachers.jsonl` hold the shared vocabulary: one line per term, text or teacher with its names in each language and other spellings in `aliases`. [`glossary/README.md`](glossary/README.md) describes the fields and the conventions. Edit the line, run `python3 glossary/validate.py`, and say in the pull request where the word comes from. Corrections from people who read the source languages are especially welcome.

## Share transcripts

If you are a monastery, a teacher or a volunteer with subtitles you have the right to share, open an issue and we will take it from there. To try them locally, put them in `data/authorized/<video_id>.<lang>.srt` (or `.vtt`) and run `python3 pipeline/transcripts.py import`. UTF-8, UTF-16 and GB18030 files are read.

## Report a problem

Open a "Report a problem" issue for a wrong label, a video that should not be listed, a translation that gets a term wrong, or a bug. For a security problem, write to hello@dharmatube.tv instead ([`SECURITY.md`](SECURITY.md)).

## Code

- Pipeline: Python 3.14, standard library only. Scripts survive Ctrl-C and continue where they stopped. Keys are read from environment variables only (`.env.example` lists them) and never appear in output, logs or commits.
- Anything that costs money runs behind explicit flags: `label_videos.py` is mock unless you pass `--live` with `--sample` and `--max-usd`; the paid steps of `transcribe.py` and `subs_pilot.py` need `--paid` and a spending cap; `transcripts.py http-api` needs `--live` and `--max-usd`.
- Nothing may read YouTube outside the YouTube API Services (no scraping of pages or caption tracks). Videos play in the official embedded player, and subtitles go below it, never over it.
- Anything AI writes is labeled as AI and stays apart from what a teacher said. Test data uses fictional names only.
- Site: TypeScript and Hono JSX, no SPA framework. UI text goes in `site/src/i18n/`, never inline. Colors, radii, blur and shadows are CSS variables in `site/public/app.css`, with light and dark values. Follow the surrounding style: 2-space indent, single quotes, no semicolons.
- D1 runs one query at a time. A page anyone can request must read few rows; run `EXPLAIN QUERY PLAN` before adding a query, and never point a load test at dharmatube.tv.
- Before a pull request, from `site/`: `npx tsc --noEmit -p .` and `npm test`; from the root: `python3 -m unittest discover -s pipeline -p 'test_*.py'`. If you touched queries or the schema, load the sample data (`python3 pipeline/export_d1.py --fixture && bash site/scripts/seed-local.sh`) and open the pages you changed in `npx wrangler dev`, at phone width too.

## How a pull request lands

This repository is a snapshot of a private working repository, rebuilt for each version. A maintainer applies your pull request there, credited to you (`Co-authored-by`), and it appears here with the next snapshot. A change made only here is overwritten by the next snapshot.

## Licence

<!-- LICENCE-STATEMENT: the only place this file states the licences. The data licence is LICENSE-DATA. -->
DharmaTube is published by THiNK UNIVERSE. By contributing code you agree that your contribution is licensed under the MIT License ([`LICENSE`](LICENSE)). By contributing to the channel list, the standard or the glossary (`channels/`, `docs/STANDARD.md`, `glossary/`) you agree that your contribution is licensed under CC BY 4.0 ([`LICENSE-DATA`](LICENSE-DATA)).

The DharmaTube name and logo (`site/public/brand/`, `site/public/favicon.svg`) are not licensed under MIT or any other licence.
<!-- /LICENCE-STATEMENT -->
