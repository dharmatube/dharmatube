# AI subtitles (pipeline/transcribe.py)

For the selected essential talks it makes three things: a verbatim transcript in the original language (with timecodes), a Simplified Chinese translation and an English translation. The format is the one the site reads from R2: `subs/<video>/<lang>.json` (the original) and `tr/<video>/<lang>.json` (the translation, a `TrDoc`, see `site/src/ai/store.ts`).

How: Gemini on Vertex AI reads the public YouTube link directly (`generateContent`, the link in `fileData`, the start and end times and `fps: 0.1` in `videoMetadata`, `mediaResolution: MEDIA_RESOLUTION_LOW`). A talk lives in its sound, so one frame every 10 seconds is enough. The translation is a text-only call with glossary hints. It is built and tested; **a real run needs an estimate and an agreed budget first**.

## Steps

```bash
python3 pipeline/transcribe.py --pick --hours 100              # read-only: choose the videos, write data/transcribe/picks/pick-<time>.tsv
#   read the list by hand and delete the rows you do not want (only the first column is read)
python3 pipeline/transcribe.py --estimate                      # free: expected cost + worst case
python3 pipeline/transcribe.py --dry-run                       # free: writes the request bodies to data/transcribe/requests/; sends nothing, writes nothing to the database
python3 pipeline/transcribe.py --run --max-usd 30              # paid. --limit 3 to run three first, --concurrency 4
python3 pipeline/transcribe.py --status                        # progress, cost, measured cost per hour, reasons for failures
python3 pipeline/transcribe.py --review                        # writes data/transcribe/review-<time>.md: the start, middle and end of each, side by side
python3 pipeline/transcribe.py --register [--video ID]         # after review: write the subtitles / translations tables
python3 pipeline/export_d1.py                                  # sub_langs and r2_manifest.txt come along by themselves
# upload to R2 and register with the site: see "Upload and registration" below
```

It reads the newest pick list by default; `--pick-file` names another. `--db` and `--out` change the database and the output directory (for tests). Vertex setup and the token rules are the same as in `docs/LABELS.md`: `DHARMATUBE_GCP_PROJECT`, `--location global`, the token from `GOOGLE_ACCESS_TOKEN` or `gcloud auth print-access-token`, never printed or written to disk; when the token expires after an hour it is fetched again once (only when it came from gcloud).

## Choosing the videos (--pick)

- Labels with `prompt_version = 'v2'` (`--prompt-version` changes it, for example to try the A/B batch first) that have `essence = 3`, are not commercial, and have `dharma_relevance ≥ 2`.
- 20–120 minutes long (`--min-minutes` `--max-minutes`), not live, public, embeddable, from a channel that is not excluded.
- `restricted` videos (content that needs an empowerment or a transmission) are not chosen by default (only with `--include-restricted`); nor are videos that already have a manual subtitle track, or that are already being done or are done.
- Shared out by school: each school gets hours in proportion to its eligible videos (channels with no school count as "tradition · general"); within a school, ordered by quality, evergreen, channel layer and year; at most 15 videos per channel (`--per-channel`); until N hours are reached.

## Segments, joining, resuming

- Segments of 30 minutes (`--segment-minutes`); a last piece under 8 minutes is joined to the one before (a segment is at most 38 minutes; Gemini takes about 45 minutes of video with sound at most).
- The model writes timecodes in the time of the whole video; if it counts from 0 at the start of the segment instead, the code recognizes this and adds the offset back (recorded in `ts_mode`). When segments are joined, sentences repeated across the boundary are removed.
- A reply that hits the output limit (`MAX_TOKENS`) splits the segment in half and does it again, down to 4 minutes; the money and tokens already spent on that segment (including the failed attempt) are split between the two halves, so `--status` misses nothing. The output limit is 500 tokens per minute, 800 for Tibetan (measured: Tibetan 470–550 per minute, other languages 270–375).
- Once joined, the model's fragments are merged into whole sentences (`merge_fragments`): when a line does not end with sentence-final punctuation, the next line is joined to it, as long as the result is at most 84 columns (a Chinese, Japanese or Korean character counts as two) and the next piece starts no more than 10 seconds after the line's start. In the first real run, English and Thai had 13–29 lines a minute; after merging, Chinese 9.8, English 17.8, Thai 6.5. Tibetan lines end with "།" and are not merged.
- State is kept in three tables of the database (the script creates them): `transcribe_parts` (one row per segment or piece: state, attempts, lines, warnings, tokens, cost), `transcribe_videos`, `transcribe_runs`. Ctrl-C at any time; a rerun carries on from the segment that is not finished; finished segments are not done again. `--retry-failed` gives the failed ones another round (except those the model blocked, see below). Every model reply is kept as it came in `data/transcribe/raw/`, with the start and end in the file name (`orig-<start>-<end>-a<attempt>`), so splitting a segment never overwrites a reply that was paid for.

## Validation (one retry on failure; failing again marks it failed)

- Transcript: every line has a timecode and text (a line without a timecode counts as a wrapped line, and more than one in ten fails the reply); there is a `LANG:` line; lines in Chinese, Japanese or Korean carry that script; no obvious loops (the same sentence 6 or more times in a row, 6 or more empty lines with the same timecode in a row, or the same short phrase 8 or more times in one line). When nobody speaks in the whole segment, the model answers `NO SPEECH`, which is fine.
- Small timecode errors are repaired in place rather than throwing the segment away (`repair_times`): a step back of a few seconds, a minute digit off by one ("2:04 … 2:19" that is really 3:04–3:19: the whole run gets its 60 seconds back), up to 60 seconds past the end of the segment (the model's clock running fast); repaired lines are listed in the warnings. Still a failure: a line more than 60 seconds past the end of its segment, or more than 5 % of the lines (at least 3) needing a guess: that is garbage, not a slip. Of the 4 attempts thrown away for this in the first real run, two in English and one in Japanese could have been kept as they were; the Thai one ran its timecodes at 1.75 times real time and fails all the same.
- The model sometimes puts a space after every word of Chinese, Japanese or Thai ("修行 者 たち に", "ญาติ โยม"): when the whole reply is like that, those spaces are removed; ordinary pause spaces in Chinese and the spaces between Thai phrases are left alone.
- A reply the model blocks (`RECITATION`, the safety filters and the like): the same request would be blocked the same way, so it is not retried but marked failed at once (the error starts with `blocked:`), and `--retry-failed` does not touch it.
- Translation: `[n]` numbering, one line for one line, nothing missing, extra or empty; Chinese must contain Chinese characters and must not be Traditional (also checked when a Traditional original is converted to Simplified); English must be in Latin letters; more than half the lines identical to the original counts as not translated; the same loop checks as above.
- Warnings only (shown in `--review`): 3 minutes or more without text at the end of a segment, a gap of 3 minutes or more in the middle (normal during sitting meditation).
- Chanting may trip the loop checks; such segments fail and are left for a person to look at.

## Output

- `data/transcribe/r2/subs/<id>/<lang>.json`: `{video_id, lang, is_auto: true, kind: "ai", source: "ai", ai_generated: true, provider: "vertex", model, prompt: "sub-1", created_at, note, lines: [{s, d, t}]}`, in milliseconds. Chinese talks: written in Traditional characters with the key `zh-Hant` when the channel's language is zh-Hant, otherwise in Simplified with the key `zh`.
- `data/transcribe/r2/tr/<id>/<lang>.json`: the site's `TrDoc` (`source: "ai"`, `model`, `glossary` = the site's GLOSSARY_VERSION, `prompt`), with the same timecodes as the original, line for line. Translated into zh and en, skipping the original's own language (a zh-Hant original still gets a zh version).
- `data/transcribe/manifest.tsv`: `<path relative to the repository>\t<R2 key>`, the same format as `site/seed/r2_manifest.txt`. Uploading is not this script's job.
- `--register` also writes `data/subs/<id>/<lang>.json.gz` (the old location that labeling and the export read), and writes `subtitles` (`kind = 'ai'`, `is_auto = 1`; an existing manual track is not overwritten) and `translations`.

What the prompts ask for: a verbatim record, no summarizing, rewording or correcting the teacher; a faithful translation that keeps the teacher's first person and tone and uses the glossary's renderings, with no added explanations and no teaching of its own.

## Upload and registration (follow this when the first transcripts go live)

The site knows a video's subtitles from `videos.ai_langs` (migration 0011, written by the Worker itself, never touched by the export), not from whether a file is in R2. So every file uploaded has to be registered once.

1. First apply migration 0011 to the live database (a schema change only: instant, writes no rows, no 503): `npx wrangler d1 migrations apply DB --remote`. Without this column the new code's page queries fail, so it has to come before the deploy.
2. R2 bucket `dharmatube-subs`; the keys match the paths under the local `data/transcribe/r2/` one to one (the second column of `manifest.tsv`):
   - transcript `subs/<video>/<lang>.json`: the format in "Output" above; `lang` must match the language in the key (`zh-Hant` is written `zh-Hant`), `video_id` must be this video, `lines` must not be empty, `s`/`d` in milliseconds. A file still being written carries `partial: true` (the site does not let browsers cache it).
   - translation `tr/<video>/<lang>.json`: a `TrDoc`, `from` = the transcript's language, each line with the same `s` as the transcript's line; register only finished ones (without `partial`). The language must be one of the site's 9 interface languages.
   - Plain JSON or `.json.gz` (add `.gz` to the key) both work. Upload: `npx wrangler r2 object put dharmatube-subs/<key> --file <local path> --content-type application/json --remote`.
3. Register each file once it is uploaded, **the transcript first, then the translations** (a translation without a transcript is refused with 409):
   ```bash
   curl -sS -X POST "https://<site>/admin/subs/register" -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"video_id":"<video>","lang":"th","kind":"transcript"}'
   curl -sS -X POST "https://<site>/admin/subs/register" -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"video_id":"<video>","lang":"zh","kind":"translation"}'
   ```
   Only `{ok: true, key, lines, ai_langs}` means success; `no_object` = the key is wrong or the file was not uploaded; for `bad_object` read `why` (language or video does not match, no lines, an unfinished translation). Registering twice does no harm.
4. A registration takes effect at once: the watch page (even an old "no subtitles" page from the edge cache) asks `/api/sub-state/<video>` once more and shows the transcript; in ranking, languages a reader can understand (the language of the transcript or of a translation) come first, and other readers count as "can be translated on opening". The lists' KV caches refresh at their usual pace (search 10 minutes, lists 1 hour, large entities 6 hours).
5. Spot check: `/api/subs/<video>/<lang>` and `/api/tr/<video>/<lang>` can be read; the watch page shows the caption bar.
6. If `export_d1.py --reset` (empty the whole table and reload) is ever run, `ai_langs` goes with the rows, and the registrations must be done again (an ordinary re-export does not affect them).

When a viewer opens a video that has a transcript but no translation into their language, `/api/translate` makes one on the spot (within the daily limit). When a transcript later grows (new pieces added at the end), the translation carries on from the first line not yet translated, and the earlier lines are not paid for again; if a line in the middle changes, translation starts again from that line.

## Pilot: 150 hours of CC talks, one command (pipeline/subs_pilot.py)

The list is `data/translate-launch/pilot/pilot-list.tsv` (made by `subs_pilot.py select`: 150 essential talks under Creative Commons, 149.4 hours, en 40 / vi 30 / th 25 / ko 20 / ja 15 / zh 20 hours, no channel more than 25 % of one language). `run` does, in order:

0. Quality test: `subs_eval.py run`, 30 pieces of 10 minutes for each of these 6 languages in the eval set (30 hours of audio in all), producing review sheets for native speakers in `pilot/eval/gemini-3.5-flash-lite/sheets/`.
1. Transcription: `transcribe.py --run --flex` (Vertex, Gemini 3.5 Flash-Lite, Flex PayGo at half price, transcripts only), 10 minutes per segment (`--segment-minutes`, the same as the quality test). The first real run on 11-29 used the default of 30 minutes per segment, and about half the replies had broken timecodes (the last line minutes to hours past the end of the segment, or the same sentence twice, 6 minutes apart); with 10 minutes it is mostly fine.
2. Translation: the site's own translator (`subs_translate.mjs` runs `site/src/ai/translate.ts`, with the same prompts, glossary, chunking and checks), into zh and en (never into the original language), Workers AI DeepSeek, as on the live site.
3. Going live (only with `--publish`): `subs_publish.py` uploads to R2, registers the transcripts first and then the translations, and reads them back to check. It publishes only CC videos or channels on the permission list.

**Money gates**: without `--paid` everything is refused; `--paid` also needs `--gcp-project` written on the command line (the environment variable does not count), and a project equal to `DHARMATUBE_GCP_PROJECT` (the labeling project, which may run on a cloud trial credit) is refused unless `--allow-trial-credit` is given (add it only when a trial credit is meant to pay for this work; with it every other gate stays, and a line before the run says that the trial credit is being spent); every paid step needs its own limit (`--eval-max-usd`, `--max-usd`, `--tr-max-usd`): if the worst case exceeds the limit before the run, not one request is sent, and the run stops when the limit is reached. Before transcription it also reads, for free, the billing account of both projects, and refuses when it is the same billing account as the trial project's (a trial credit is charged per billing account, so every project linked to that account spends it).

**Resuming**: Ctrl-C at any time, and the same command again carries on; finished segments, finished translations, and files already uploaded and unchanged are never paid for or sent again. Progress: `python3 pipeline/subs_pilot.py status`.

### A free look first (can be run at any time)

```bash
python3 pipeline/subs_pilot.py run --dry-run --check-site http://localhost:8799
```

It sends no paid request and writes nothing live: it writes every request body; in the sandbox `pilot/dryrun-run/` it makes a placeholder transcript for each of the 150 (by length, one line every 4 seconds), runs them through the site's translator (a Workers AI estimate + offline mock translation), then runs `publish --dry-run` on the sandbox (419 R2 keys, 419 registrations, listed in `pilot/dryrun-run/publish-dry-run.txt`); `--check-site` only reads `GET /api/sub-state/<id>` for each. Finally it prints the cost and the limits to fill in. `subs_publish.py` recognizes the placeholder transcripts and mock translations and refuses to publish them in a real run.

### Cost (the figures of the 2026-11-28 dry run)

| step | amount | expected | worst | limit to give |
|---|---|---|---|---|
| quality test | 180 pieces, 30 hours of audio, Flex | $2.40 | $1.99 (one call per piece, full output) | `--eval-max-usd 4` |
| transcription | 149.4 hours, 332 calls, Flex $0.058/hour | $8.67 (pessimistic $11.95) | $9.81 | `--max-usd 18` |
| translation | 258 language-hours (zh 149 videos, en 120), $0.041/hour | $10.59 | $26.32 | `--tr-max-usd 31` |
| going live | R2 + registration | $0 | — | — |
| **total** | | **about $22 (pessimistic $25)** | | **at most $53** |

Without Flex (`--standard`), transcription and the quality test cost twice as much: about $33 in all.

### What to set up first (once)

1. In Google Cloud, create a **paid project** linked to a **new billing account** (not the billing account of a free trial; see Billing → Account management); in that project, enable the Vertex AI API and the Cloud Billing API.
2. On your machine, `gcloud auth login` with an account that has the Vertex AI User role on that project (the script gets its token with `gcloud auth print-access-token`, never printed or stored).
3. Translation needs `CF_API_TOKEN` (with Workers AI permission) and `CF_ACCOUNT_ID`; going live needs `DHARMATUBE_ADMIN_TOKEN` and `wrangler login` (all set in the shell's environment). Migration 0011 must already be applied live (step 1 of the previous section).

### Then copy these

```bash
cd dharmatube                                                      # the repository root
python3 pipeline/subs_pilot.py run --dry-run                       # one more look: the figures match the table above
python3 pipeline/subs_pilot.py run --paid --gcp-project <paid project ID> --billing-account <new billing account ID> \
  --eval-max-usd 4 --max-usd 18 --tr-max-usd 31                   # paid: quality test, transcription, translation; nothing goes live
python3 pipeline/subs_pilot.py status                              # what was spent, how far it got
# native-speaker review: open data/translate-launch/pilot/eval/gemini-3.5-flash-lite/sheets/review-<lang>.html and score
python3 pipeline/subs_pilot.py publish --dry-run                   # free: the keys to upload and the registration calls
python3 pipeline/subs_pilot.py publish                             # go live: upload to R2, register, read back (can be run again)
```

To do everything in one step, add `--publish` to the paid command. To look at the quality test alone first: run `python3 pipeline/subs_eval.py run --langs en,vi,th,ko,ja,zh --flex --max-usd 4 --gcp-project <paid project ID>`, review it, then run the command above with `--skip-eval`.

## Money gates

- `--run` requires `--max-usd`. Before the run, the worst case of the whole batch is computed (every request using its full output limit, estimated input × 1.25); if it exceeds the limit, it refuses and sends nothing.
- During the run, each request first reserves its own worst-case cost and is settled from the real `usageMetadata` when it returns (audio tokens at the audio price); once spent + reserved in flight + this reservation would exceed the limit, no more requests are sent. A 401/403, or 5 API errors in a row, also stop it.
- The worst case is about 4 to 5 times the expected cost, so give `--max-usd` the worst-case figure `--estimate` prints; what is actually spent follows the measurement.

## How the cost is worked out

- **Expected** (measured in the first real run on 2026-11-15, 3.5 Flash-Lite, 8 videos of 20 minutes each): the transcript costs about **$0.16** per video-hour (calls accepted at the first attempt cost $0.075–0.111 per hour, 60 % of it output tokens; that run, failures included, came to $0.185 per hour, and replayed under today's repair rules it would take 13 calls instead of 17); each translation about **$0.06** per hour (measured $0.045–0.076). A transcript plus two translations is about $0.28 per hour: about $28 for 100 hours. 3.1 Flash-Lite costs about the same per hour (dearer audio, cheaper output).
- **Worst case** (constants in the code; prices checked against the price page on 2026-11-15): 3.1 Flash-Lite input text/video $0.25, audio $0.50, output $1.50; 3.5 Flash-Lite input (audio included) $0.30, output $2.50, per million tokens. Audio at 32 tokens a second, video at 70 tokens a frame × 0.1 fps (3.5 measured 25 a second and 66 a frame; the money gate keeps the documented values as a margin, and 3.1 is not measured yet); the transcript's output limit is 500 tokens a minute (800 for Tibetan); the translation's output limit = original tokens × 1.6 + 5 per line + 256.
- `--price-in / --price-audio / --price-out` override them; `--model` changes the model (there are constants for 2.5 and 3.5 Flash-Lite too).

## Still to confirm (cannot be checked without spending money)

- YouTube links + `videoMetadata` segments on Vertex: in the first real run all timecodes were in the time of the whole video (including the segments starting at 5:00 and 10:00; timecodes counted from the segment start are handled too, taking the reading that puts more lines inside the segment), and the low resolution took effect (66 tokens a frame).
- Whether the model blocks verbatim transcription with `RECITATION`: it does (in the first real run, one Vietnamese talk was blocked twice); now one block marks it failed, without a retry.
- The audio token count of 3.1 Flash-Lite (3.5 measured 25 a second).
- The site: when the original language is the viewer's language, `watch.js` shows only the original and no "AI" tag. AI transcripts now carry `source: "ai"` and `is_auto: true`; the site should read these two fields and tag the original "AI transcript" too.
