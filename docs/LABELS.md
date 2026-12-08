# Video labels (C · label_videos.py)

A model reads each long video once (the channel's details, the title, the description and the start of the subtitles) and returns a JSON label: the content type, whether it sells goods or raises money, five scores from 0 to 3, the spoken language, the title translated into Chinese and English, summaries in Chinese and English, four kinds of entities (teachers, texts, topics, practices) and series information.
The site uses it to drop videos (selling, unrelated to the Dharma), to rank them (essence, evergreen, quality), and for entity pages, search and series.

Files: `pipeline/label_videos.py` (the main program), `pipeline/llm.py` (model adapters), `pipeline/glossary.py` (normalizing names against the glossary), `pipeline/prompts/label_v1.md` (the prompt, v1).

## How to run it

```bash
# progress (read-only)
python3 pipeline/label_videos.py --status

# mock: offline, fake labels, to run the whole flow (the default mode)
python3 pipeline/label_videos.py --sample 200          # draw a stratified sample of 200 and give them mock labels
python3 pipeline/label_videos.py --limit 500           # or the first 500 by channel priority
python3 pipeline/label_videos.py --purge-mock          # delete every mock label

# estimate (no API call): the sample, extrapolated to every video that can be labeled
python3 pipeline/label_videos.py --sample 200 --estimate --price-in <USD per million in> --price-out <USD per million out>

# the prompt actually sent for one video
python3 pipeline/label_videos.py --show-prompt <video_id>

# live run (paid: estimate first, and run only once the budget is agreed)
export ANTHROPIC_API_KEY=… ANTHROPIC_MODEL=…            # or OPENAI_COMPAT_BASE_URL / _API_KEY / _MODEL
python3 pipeline/label_videos.py --live --provider anthropic --sample 200 --max-usd 1 \
    --price-in <input price> --price-out <output price> --concurrency 4 --rate 60
```

- **Can be labeled** = `is_short=0 AND is_live=0 AND detail_fetched=1`, and no label yet from this version of the prompt (and not in `label_errors` either, unless `--retry-errors` is given).
- **Sample**: stratified by the channel's working band (an internal value of the pipeline, never published: `docs/STANDARD.md`, "How talks are placed") × school (channels with no school form one stratum); every stratum gets at least 1, the rest is shared out in proportion to each stratum's videos. The seed is fixed (default `--seed 20261103`), and the draw is written to `data/label_sample.json`. Running again with the same N and seed reuses that file, so the 200 videos a mock run labeled are the same 200 a live run labels. A different N, or `--resample`, draws again; the old file is kept as `label_sample.prev-<time>.json`.
- **Resuming**: every result is written to the database at once; Ctrl-C stops sending new requests, waits for those in flight, saves and exits. A rerun skips what is done.
- `--db PATH` uses another database (for tests); the subtitles directory then defaults to `<the database's directory>/subs`, and the sample file and the log go there too. `--glossary-dir PATH` uses another glossary.

### The gates of --live

If any of these is missing, it refuses to start (exit status 2) and sends nothing: `--provider`, `--sample N`, `--max-usd X`, `--price-in`/`--price-out`, and the matching environment variables. `--live` does not accept `--limit`/`--all`: a full run must first pass on a sample.

Spending control: before each call, a cost is reserved for "estimated input × 1.25 + the full max_tokens as output"; after the call it is settled from the real usage. Once spent + reserved in flight + this reservation would pass `--max-usd`, no more requests are sent, so the limit is never crossed. Five API errors in a row, or a 401/403, stop the whole run.

## Fields

| field | type | meaning |
|---|---|---|
| `content_type` | enum | `teaching` talk · `commentary` teaching on a sutra or treatise · `guided-meditation` guided meditation · `chanting` chanting and liturgy · `qa` questions and answers · `retreat` recording of a retreat · `lecture` academic lecture · `interview` interview · `documentary` documentary · `story` life of the Buddha, Jātaka tales · `ritual` ceremony and ritual · `news` news · `other` |
| `is_commercial` | bool | mainly selling goods or soliciting donations. **Videos where it is true are dropped from the site.** A monastery's ordinary note on how to support it, or one mention of a course at the end, does not count |
| `dharma_relevance` | 0–3 | 0 unrelated · 1 in passing · 2 mostly · 3 throughout. **≤ 1 is dropped** |
| `evergreen` | 0–3 | 0 useful only that week · 1 out of date within a year · 2 still useful years later · 3 worth studying for a long time |
| `quality` | 0–3 | how solid it is, judging from the text: 0 almost empty or clickbait · 1 thin · 2 solid · 3 clear, complete, authoritative |
| `essence` | 0–3 | how essential: 3 = worth recommending to everyone studying this subject (systematic, deep, clearly taught); 0 = everyday greetings, glimpses of a ceremony. Popularity plays no part |
| `level` | 0–3 | 0 introductory · 1 foundational · 2 advanced · 3 needs a lineage or a teacher's guidance |
| `restricted` | bool | the input says plainly that it may be studied only after an empowerment, a transmission or a teacher's permission. The site does not recommend it to beginners and shows a gentle note on its page; the video can still be watched |
| `orig_lang` | ISO | the spoken language, main language code (`zh-Hant` is written `zh`); chanting may be `pi` or `sa`; no speech, or cannot tell: `und` |
| `title_zh` `title_en` | string | the title in Simplified Chinese and in English; copied as is when the original is already in that language. Buddhist terms follow the glossary |
| `summary_en` | string | ≤ 60 words: what a viewer can learn |
| `summary_zh` | string | ≤ 80 characters (whitespace not counted), in the form 「这段讲了…」 ("this talk covers…") |
| `teachers` | string[] | the teachers who teach in this video (not those merely mentioned): glossary slugs; names not in the glossary as written |
| `texts` | string[] | the sutras and treatises taught or recited: glossary slugs; others as written |
| `topics` | string[] | 2–6 topics, glossary slugs (`emptiness`, `bodhicitta`, `four-noble-truths`) |
| `practices` | string[] | practices (`anapanasati`, `metta`, `tonglen`, `nianfo`, `shikantaza`, `huatou`) |
| `series` `series_part` | string, int | the series name and the part number; null when it is not a series. Both keys may be left out |

Entities are recorded only when the input names or plainly shows them, never filled in from general knowledge; at most 10 per list, without duplicates, the important ones first.

### Attribution and voice (checked by the validator)

A summary describes the video from outside: it does not speak for the teacher and does not make up quotations. The validator stops the following, and a reply it stops is asked again with the error attached:

- English first person: `I am`, `I think`, `we`, `our`, `my` and the like.
- Chinese first person: `我们`, `咱们`, `贫僧`, `我` at the start of a sentence, `我想/我要/我说/我讲` and the like. Doctrinal words such as `无我`, `自我`, `我执`, `人我` do not count.
- Quotations: ≥ 4 English words, or ≥ 8 characters, inside quotation marks. Book titles in 《》 do not count.

These rules are a safety net, not a guarantee; read the summaries of a sample by hand before a real run.

### Normalizing against the glossary (hints in the prompt, and a second pass in code before storing)

- `pipeline/glossary.py` reads `glossary/teachers.jsonl`, `texts.jsonl` and `terms.jsonl`. A file that is missing, incomplete or being written does no harm: bad lines are skipped, and what cannot be found counts as unknown.
- Every value of `teachers`, `texts`, `topics` and `practices` is looked up in the alias table and replaced by its slug when known: `一行禪師`, `Thích Nhất Hạnh`, `ティク・ナット・ハン` and `틱낫한` all become `thich-nhat-hanh`. The comparison ignores case, spaces, punctuation and the diacritics of Latin letters, and drops prefixes such as `Ven.` and `Dr.`; the vowel signs of other scripts are kept. `topics` and `practices` are both looked up in `terms.jsonl`.
- Unknown names are **kept as written** and recorded in `input_meta.unknown_entities` (`{"teachers":["…"], "texts":[…]}`), so the glossary can be filled in later. The export looks them up again, so names added to the glossary afterwards are normalized too; those still unknown become slugs of their original text.
- The `{{glossary}}` slot of the prompt: the title and the start of the description (800 characters) are scanned, and the entries found (at most 12, longer ones first) are given to the model with their Chinese and English names, so that the title translations and the entities use the glossary's words.

## How the prompt works

`pipeline/prompts/label_v1.md` has two parts: `=== SYSTEM ===` (fixed, about 4,400 characters ≈ 1,100 tokens) and `=== USER ===` (slots filled per video).

USER slots:

| slot | source |
|---|---|
| `channel_name` `school_name` `content_name` `tradition` `category` `band` `region` `language` | the channels table; `school_name` and `content_name` are the English names in `pipeline/taxonomy.py` (General when there is no school); `band` is the channel's working band with an English word (主推/featured), an internal value that is not published (`docs/STANDARD.md`, "How talks are placed") |
| `published` `duration` | the videos table |
| `declared_lang` | `default_audio_language` → `default_language`; `not set` when neither is there |
| `title` | videos.title |
| `description` | URLs first become `[domain]` (fewer tokens, and the signs of selling are kept), blank lines are merged, and it is cut at 1,500 characters |
| `transcript_info` `transcript` | subtitles: the original language first (`default_audio_language` → `default_language` → the channel's language), then English; manual subtitles before automatic ones. The subtitles table (status=ok) is read first, then `data/subs/<id>/*.json.gz`. The `lines[].t` are joined; the first 1,200 words for English and the like, the first 1,500 characters for Chinese, Japanese and Korean (no spaces). `not available` when there are none |
| `glossary` | see the previous section; `(none)` when nothing matched |

After the model replies: code fences are removed → the text from the first `{` to the last `}` is taken → strict validation (missing keys, enums, booleans, integers 0–3, language codes, summary lengths, Chinese characters required in title_zh and summary_zh, voice, list types). What can be fixed without loss is fixed (`"true"` → true, `"2"` → 2, `Guided Meditation` → `guided-meditation`, `Dharma Talk` → `teaching`, `zh-Hant` → `zh`, extra keys dropped). If validation fails, the model is **asked once more with the specific errors** (repair); if that fails too, the reply goes to `label_errors`, not to `labels`.

No assistant prefill (the newer Claude models do not support it): the prompt, the validation and one repair do the job.

### Version rule

Once v1 has live labels it does not change. `label_v2.md` is already the batch format (used by `label_batch.py`); to change the per-video prompt, copy it to `label_v3.md` and run `--prompt-version v3`. The primary key of labels is `(video_id, prompt_version)`, so the two versions sit side by side and can be compared before switching.

## Storage

- `labels`: `json` is the full object above; `model` looks like `anthropic:<model>` / `openai-compat:<model>` / `mock`; `in_tokens`/`out_tokens` include the repair call.
- **Mock labels are stored with `prompt_version = 'v1-mock'`**, so they never block or mix with real labels. `export_d1.py` exports only versions without `-mock`, so mock text never ends up under real channels and teachers (add `--include-mock-labels` to test the flow).
- `labels.input_meta`: JSON with `orig_lang`, `transcript_lang`, `transcript_auto`, `transcript_used/total/unit`, `desc_chars`, `prompt_chars`, `calls` (1 or 2), `unknown_entities`.
- `label_errors(video_id, prompt_version, model, error, raw, in_tokens, out_tokens, created_at)`, primary key `(video_id, prompt_version)`: replies still invalid after the repair, `raw` cut at 4,000 characters.
- Log: `data/label.log`, one line per video (never a key).

## Estimates

`--estimate` builds the real prompt for every video of the sample; input tokens ≈ characters / 4, output 450 tokens per video (`--assume-out` changes it; this version writes two title translations and two summaries, more than the earlier one). It gives the sample's total, then the mean per band × school stratum times the number of videos that can be labeled in each stratum, extrapolated to the whole library. It also gives a figure estimated by writing system (Chinese, Japanese and Korean 1 character ≈ 1 token, other non-Latin scripts 0.5): for Japanese, Korean and Chinese videos characters / 4 comes out about 40 % too low, so that column is the safer one to quote. Not included: repair calls (only for invalid replies, at most 1 per video) and the model's thinking tokens (some models bill thinking as output).

A video without subtitles comes to about 1,220 input tokens (with a short description; the system prompt is about 1,100); once subtitles are there, each video adds 1,300–1,600. When there is more real data, recompute with `--sample 200 --resample --estimate`.

The sample file is reused only when N and the seed match; if the number of videos that can be labeled is now more than twice what it was at the draw, it suggests `--resample` (while the listing is still running, an early sample covers only a few strata).

## Batch labeling v2 (pipeline/label_batch.py, the one for the full library)

The same input, validation and glossary normalization as v1 (it imports `label_videos.py`), only much cheaper: it uses the batch interface (half price), 10 videos per request, one system prompt; within a request, the channel's details, the glossary hints, and lines that every description of the channel carries (social links, addresses) are written once; the output is a JSON array with short keys (`n ct dr ev q es lv cm rs ol tz te se sz tc tx tp pr sr sp`), false and empty values left out, and titles already in the target language are not repeated (the code copies the original title); **no summaries** (decided 2026-11-13: the site writes one when someone opens the video, `GET /api/summary/:id`, called automatically when the watch page has no summary; the A/B rows of 11-12 still have summaries); thinking off or at its lowest. When the results are back, the code expands the short keys to the v1 field names, runs the same validation and stores them in `labels` with `prompt_version = 'v2'`, apart from v1 and mock. The prompt is `pipeline/prompts/label_v2.md` (batch format; `label_videos.py` refuses it). Everything is plain REST calls with the standard library.

Each provider is a thin adapter (request body, submit, poll, download, parse results, prices):
- `--provider vertex` (the default): Vertex AI batch prediction. The request JSONL goes to Cloud Storage → a `batchPredictionJob` is created (`publishers/google/models/<model>`, default `--location global`) → the prediction JSONL is read back from Cloud Storage. Default model `gemini-3.1-flash-lite` (the 2.5 models returned 404 for this project, and 3.x is only in global; it uses thinkingLevel MINIMAL and the default temperature); `gemini-2.5-flash-lite` uses thinkingBudget 0 and temperature 0.2. With a responseSchema (short keys, the ct enum, scores 0–3). Vertex's output lines have no id field but echo the request, so the request id is a hash of "prompt version + request body", recomputed from the echoed body when the results come back.
- `--provider anthropic`: Claude Message Batches (`claude-haiku-5-5`, `ANTHROPIC_API_KEY`).

Prices are constants in the code (per million tokens, batch prices): 2.5 Flash-Lite 0.05/0.20, 3.1 Flash-Lite 0.125/0.75, 3.5 Flash-Lite 0.15/1.25, Haiku 5.5 0.05/0.25; cached input at 20 % of the batch price for 2.5 and 10 % for 3.x and Haiku; thinking tokens count as output. `--price-in/--price-out` override them.

```bash
python3 pipeline/label_batch.py --status                                   # progress per version, batches in flight, measured tokens/USD per video
python3 pipeline/label_batch.py --estimate                                 # free: four models × core / whole library (EXTRAPOLATE constant)
python3 pipeline/label_batch.py --submit --requests 20 --dry-run           # free: writes the request JSONL only; sends nothing, writes nothing to the database
python3 pipeline/label_batch.py --submit --sample 200 --model gemini-2.5-flash-lite --max-usd 1   # A/B, paid
python3 pipeline/label_batch.py --submit --sample 200 --model gemini-3.1-flash-lite --max-usd 2   # A/B, paid
python3 pipeline/label_batch.py --collect --wait                           # collect finished jobs; the result files stay in data/label_batches/
python3 pipeline/label_batch.py --ab-report --sample 200                   # side-by-side review file data/label_ab-<time>.md
python3 pipeline/label_batch.py --submit --requests 5000 --max-usd 10 [--layer core] [--model M]  # the real run, paid
python3 pipeline/label_batch.py --ingest results.jsonl --requests-file requests.jsonl --db test.db   # store local results (tests / replay)
```

- **Paid calls**: estimate first; run only once the budget is agreed.
- **Order**: channel layer core → major → listed → watch (then band, score, subscribers), a channel's newest videos first; `--layer core` runs one layer only. Eligibility as in v1 (long videos, not live, details fetched, channel not excluded).
- **A/B**: `--sample N` uses the stratified sample (same N and `--seed` → the same videos), stored as `prompt_version = 'v2-ab-<model>'` (the primary key of labels is `(video_id, prompt_version)`, so two models cannot both be stored as v2). Once a model is chosen, the whole library is run as v2, and the A/B rows stay for comparison. Note that `export_d1.py` takes each video's newest non-mock label, so the A/B rows are exported until the real v2 ones exist.
- **Resumable**: videos that already have a label of this version, that are in this version's `label_errors` (unless `--retry-errors`), or that are in a batch submitted but not yet collected are skipped. Batches are recorded in `label_batches` (provider, model, estimate, worst case, actual cost, tokens) and `label_batch_reqs` (request id → list of videos). The videos of a request that failed or expired as a whole go into no table and are queued again at the next submit.
- **Money gate**: `--submit` requires `--max-usd`; if this run's worst case (estimated input × `--worst-in-x` (default 1.5), every request using its full output limit = videos × `--max-out-per-video` (default 400)) plus the worst case of the batches not yet collected exceeds it, it refuses and sends nothing. There is one money-gate function, `money_guard`; `label_run.py` goes through the same one, and also counts what has already been spent.
- **Storing rules**: a video missing from the reply (usually cut off by the output limit), an object that is not valid JSON, a voice or quotation failure, a title that should have been translated and was not → `label_errors`; names the glossary does not know are kept as they are and recorded in `input_meta.unknown_entities`; `input_meta.copied` records which titles were copied from the original title.
- **Measured, and decided (2026-11-13)**: 3.1 Flash-Lite with summaries measured $0.000190 per video (525 in / 166 out tokens; estimating by characters puts the input about 40 % too low). Without summaries the quote was about $0.000133 per video: about $133 for the 1.002 million core videos, about $238 for the whole library of about 1.79 million. Decided on 11-13: **label the whole library in one go once the listing is complete** (around 11-16), fix two places in the site code first, and estimate and agree the budget before the real run.
- **Estimate (2026-11-12, 790,000 core videos, no subtitles yet, by characters, no caching)**: input about 365 tokens per video (Gemini adds about 28 per video for the schema), output 190 tokens per video (the real count of three samples of the new format × 1.5). Core 980,000 / whole library 1.67 million: 2.5 Flash-Lite ≈ $56 / $96; Haiku 5.5 ≈ $64 / $110; 3.1 Flash-Lite ≈ $188 / $320; 3.5 Flash-Lite ≈ $291 / $495. The v1 per-video version ≈ $183 / $311. Once subtitles are there, each video's input grows by 1,300–1,600 tokens.

### Measuring batch, report, rolling run over the library (2026-11-17, plan 1.1–1.2)

```bash
python3 -I pipeline/label_batch.py --submit --measure-channels 200 --max-usd 10 --dry-run   # free: see what is drawn
python3 -I pipeline/label_batch.py --submit --measure-channels 200 --max-usd 10             # paid, about $2.2
python3 -I pipeline/label_batch.py --collect --wait
python3 -I pipeline/label_batch.py --measure-report                    # data/label_measure-<time>.md + .reading.md
python3 -I pipeline/label_run.py --max-usd 280 --dry-run --sim-every 10                  # free: rehearse the whole library wave by wave
nohup caffeinate -i python3 -I pipeline/label_run.py --max-usd 280 --worst-in-x X \
    --max-out-per-video N --baseline-usd-per-video U >> data/label_run.out 2>&1 &       # paid, the real run
```

- **Measuring batch** (`--measure-channels N`): the N channel places are first shared out by the channel's language (in proportion to the videos waiting; languages under 0.5 % are merged into other, at least 10 channels; every language gets at least 1, so it gets a unit price), then by layer within each language; within a layer, channels are drawn weighted by their video count, without replacement (fixed `--seed`). Each channel gives 100 consecutive videos in the order of the real run (`--measure-per-channel`), from a random starting point; one with fewer than 100 gives what it has, and the next channel drawn in the same layer makes up the rest. Ordered by channel priority, they are packed like the real run (10 videos per request). The whole batch is one job, stored as the real `v2` (`kind = measure`), and the run over the library skips it.
- **Report** (`--measure-report [--out PATH]`, read-only): per language, actual vs estimated input, output (thinking included), unit price per video; the projection for the whole library = Σ videos of each language × that language's unit price, also summed by layer; for every job, the time from submit → start → end, videos per hour, and the quota or queue errors recorded; invalid and failed shares, the `content_type` distribution, the distribution of each score (`essence = 3` share against 4.5 %), the reasons for invalid replies; and finally the two numbers that drive the run (the largest actual/estimated ratio across languages, the 99.9th percentile of output per video) and suggested parameters. In the same directory, `.reading.md`: 5 videos for every language with ≥ 1 % of the library, the original title, the channel and every label field side by side.
- **The driver** `pipeline/label_run.py`: a loop of "collect finished jobs (`collect_once`, i.e. `--collect`) → check the stop rules → spent = the actual cost of every collected job (measuring batch and A/B included) → room = the cap − spent − the worst case of everything in flight → submit what fits (`submit_planned` + `money_guard`, i.e. `--submit`), as many jobs as fit in one round → sleep 5 minutes (in 30-second naps, so it carries on after the lid is closed and opened)". A job is 10,000 requests = 100,000 videos by default. With nothing in flight and a whole job that does not fit, it makes the job smaller; when even `--min-job-requests` (100 requests) does not fit, the cap is reached: it stops, and the log says which layers are left.
- **Automatic stop** (the reason goes to the log and the screen, exit status 3; jobs in flight run to the end, and a restarted driver or `--collect` collects them): the unit price per video of the last 3 jobs > 1.25 × `--baseline-usd-per-video` (if not given, the measuring batch's measured price); invalid + failed > 3 % in one job (failed includes requests missing from the results); a job state FAILED / CANCELLED / EXPIRED. A job that caused a stop is marked `checked = -1`, and after a restart it no longer stops the run (restarting is the manual release). A 429 / quota error on submit: try again next round; an upload failure (the job was certainly not created): try again next round, stop only after 12 in a row; the network dropping or a 5xx while creating the job (the job may exist): a `pending:…` row is left with its worst-case cost counted as in flight, the driver stops, and you check the console; if there is no such job, `label_batch.py --forget pending:…`.
- Lock file `data/label_run.lock` (flock, released when the process dies), log `data/label_run.log`; all state is in the database, so after an interruption a restart carries on. Once a job is collected, its result file is compressed to `.gz` and the request file deleted (the database maps requests to videos, and the results echo the requests).
- `--dry-run`: the same loop, with the real database opened read-only, the labeling tables shadowed by TEMP tables, and the jobs handed to a simulated provider in memory (cost as estimated, everything valid, finished after `--sim-job-rounds` rounds), printing wave by wave what would be submitted. `--sim-every 10` builds only one request in ten for real and extrapolates the rest from the mean, ten times faster.
- **Truncated replies**: the parser takes complete `{…}` objects one by one; the videos after the cut go to `label_errors` ("not valid JSON (stop=MAX_TOKENS)" or "missing in reply"), and those before it are stored as usual (tested).
- **New tables and columns** (added on the first real submit or collect; safe to run again): `label_batches.kind / started_at / ended_at / job_info / checked`; `label_batch_reqs.est_in / max_tokens / state / in_tok / cache_r / out_tok / think_tok / cost / stop / error`; the new table `label_events`.
- **Vertex job size**: the documented limit written in the code is 200,000 requests and 1 GB of input per job; the code holds itself to 20,000 requests and 900 MB. A 10,000-request job, extrapolated from the measuring batch, comes to about 80 MB of prompt text plus about 6 KB of system prompt and configuration per line ≈ 140 MB, within the limit. The quotas for concurrent jobs and for the queue were not found; the speeds and errors in the measuring report are what to go by.
- Reminder: `GOOGLE_ACCESS_TOKEN` expires after about an hour; do not set it for long runs, and let the script ask gcloud for a fresh one each time.

### Vertex setup, once

```bash
brew install --cask gcloud-cli            # formerly google-cloud-sdk
gcloud auth login
gcloud config set project dharmatube
gcloud billing accounts list               # find the billing account to use
gcloud billing projects link dharmatube --billing-account=<account ID>
gcloud services enable aiplatform.googleapis.com storage.googleapis.com
gcloud storage buckets create gs://<bucket> --location=us-central1 --uniform-bucket-level-access
gcloud beta services identity create --service=aiplatform.googleapis.com   # make sure the Vertex service agent exists
gcloud storage buckets add-iam-policy-binding gs://<bucket> \
  --member=serviceAccount:service-$(gcloud projects describe dharmatube --format='value(projectNumber)')@gcp-sa-aiplatform.iam.gserviceaccount.com \
  --role=roles/storage.objectUser
export DHARMATUBE_GCP_PROJECT=dharmatube DHARMATUBE_GCS_BUCKET=<bucket>
```

Token: the script first looks at `GOOGLE_ACCESS_TOKEN`, and otherwise runs `gcloud auth print-access-token`; the token is never printed or written to disk.

## Adapters (pipeline/llm.py)

One interface, `complete(system, user, max_tokens) -> (text, in_tokens, out_tokens)`. Timeout 120 seconds (`LLM_TIMEOUT`); 429/5xx/529/network errors are retried with exponential backoff up to 5 times (`LLM_MAX_RETRIES`), honoring Retry-After. Keys are read only from environment variables, and a key in an error message is scrubbed.

| adapter | environment variables | notes |
|---|---|---|
| OpenAI-compatible (DeepSeek and others) | `OPENAI_COMPAT_BASE_URL` (such as `https://api.deepseek.com`; `/chat/completions` is added), `OPENAI_COMPAT_API_KEY`, `OPENAI_COMPAT_MODEL` | sends `response_format: json_object` by default, and drops it when the server does not accept it. `OPENAI_COMPAT_JSON_MODE=0` turns it off; `OPENAI_COMPAT_EXTRA_JSON='{"temperature":0.3}'` is merged into the request body |
| Anthropic | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | `anthropic-version: 2023-06-01`; takes only text blocks (skips thinking blocks); `ANTHROPIC_EXTRA_JSON` is merged into the request body |
| Mock | none | builds valid labels deterministically from the title, picking the various spellings of teachers and texts from it (`一行禅师`, `Heart Sutra`) to exercise the normalization |

A note on Anthropic's small models: the newer models use adaptive thinking by default, and thinking tokens count toward `max_tokens` and the output bill. For classification work like labeling, `ANTHROPIC_EXTRA_JSON='{"output_config":{"effort":"low"}}'` is advised; before a real run, look at the mean `out_tokens` over 20 videos and then estimate.

## Open questions

1. Do a monastery's promotions of its own courses, or sign-ups for a ceremony, count as `is_commercial`? For now they count as notes on supporting the monastery, not as commercial, unless the whole video is a sales pitch.
2. The model judges `essence` from text alone: a long talk with a vague title, a one-line description and no subtitles yet scores low. Should scores made before subtitles are in place count only as a guide?
3. `restricted` only reflects what the input says plainly, so tantric content that is not marked as such slips through; should `level = 3` also be kept from beginners? For now the feed only leaves out `restricted`.
4. When the spoken language and the subtitle language differ (dubbing, bilingual talks), record the main language, or both? For now only one is recorded.
5. Settled (11-13, site cbd6131): a summary written on demand is generated once and kept for good in D1's `video_i18n` (zh and en are stored there too, not in `videos.summary_*`, so a new export does not overwrite them), shared by everyone; the next time, the server shows it directly, marked "AI-generated". Summaries have their own daily token limit, `AI_SUMMARY_DAILY_TOKEN_BUDGET` (5 million), which does not take from the curator's budget and does not count toward the 5 questions per person per day; the one generating request is still limited per IP (100 a day) and goes through Turnstile.

## Known limits

- The model cannot see the picture and judges from text alone; chanting and ceremony recordings without subtitles depend mostly on the title and description.
- The subtitles are taken from the start, so the second half of a long talk may be missed.
- Summaries are written by AI and always marked AI on the site, clearly apart from the teacher's own words.
- `--estimate` without `--sample` reads the subtitles of every video that can be labeled, one by one, which takes a long time with many videos; use a sample normally.
