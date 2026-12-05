# DharmaTube runbook

What to do when the site alerts, and the routine operations around it. Commands run from `site/` unless they say
otherwise. `A` below is `-H "Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN"`; the site is
`https://dharmatube.tv` (`SITE_ORIGIN` in `site/wrangler.jsonc`; see [The domain](#the-domain)).

## How alerting works

- The cron (every 5 min, `src/ai/worker.ts`) runs the health check at minute 0 of every hour (`src/lib/health.ts`).
  Each probe has its own timeout; a failing probe or channel never affects pages.
- A problem is pushed to Bark and Telegram once, again at most every 6 hours while it lasts (title "仍未恢复", "still
  not recovered"), and once more when it clears ("已恢复", "recovered"). The alerts are written in Chinese. State: KV
  `RL`, keys `ops:alert:<key>`.
- Every morning at `OPS_DIGEST_HOUR_ET` (08:00 ET) a one-line digest of the day before goes to Telegram. No digest by
  09:00 ET means the cron is not running or Telegram is unreachable: check `npx wrangler tail` and the Cloudflare
  dashboard (Workers > dharmatube > Triggers).
- After every deploy: `curl -s -X POST $A https://…/admin/health | jq '.ok, (.checks[] | [.key, .ok, .detail])'`
  (HTTP 503 when a probe fails). `?alert=1` also sends a test message; `.channels` says which channels have secrets.

## Alerts: what each means and the first thing to do

Each alert's message ends with `docs/RUNBOOK.md#<key>`.

### ai_chat
The primary chat model (`AI_CF_MODEL`) failed the probe twice, or Workers AI says it is retired (error 5028 / HTTP 410).
The message says whether a fallback is answering. First: if retired, pick a model that is on sale (see
[Switch the AI model](#switch-the-ai-model)) and deploy. If it is only failing, check https://www.cloudflarestatus.com
and `npx wrangler tail` for `workers-ai error`; switch if it lasts more than a few hours.

### ai_breaker
The provider's circuit breaker (`ai:model:<id>` in KV RL) marked a fallback model retired, or the primary failing real
requests in the last 2 hours while the small probe still passes (long answers timing out). First: replace a retired
fallback in `AI_CF_FALLBACK_MODELS`; for a failing primary, read `npx wrangler tail` for the reason (timeout, empty
replies) and consider `AI_TIMEOUT_MS` or another model.

### embed
The embedding model (`@cf/qwen/qwen3-embedding-0.6b`) did not answer, or gave the canary text a different vector than
the first time (`ops:canary:*` in KV). Not answering: search falls back to keywords by itself; check the model is not
retired (`npx wrangler ai models --json`). A changed vector means the stored index no longer matches new queries: plan a
re-embed into a new index (`src/ai/embed-model.ts` header), then delete the `ops:canary:*` key to accept the new baseline.

### vectorize
The index did not answer `describe()` or a 1-vector query, or its vector count fell more than 1 % (or 1,000) below the
highest count seen. First: Cloudflare status for Vectorize. For a drop: find what deleted vectors (a re-export?); if
it was deliberate, `curl -X POST $A "https://…/admin/health?rebaseline=1"`.

### db
One primary-key read of D1 failed twice. Uncached pages show the busy page; edge copies still serve. First: Cloudflare
status for D1, `npx wrangler d1 insights dharmatube --timePeriod 1h`. If data is damaged or missing, see
[Restore the database (D1 Time Travel)](#restore-the-database-d1-time-travel).

### db_busy
In the last hour D1 itself refused work for at least 1 minute, or the site guard (`SITE_D1_UNITS_PER_MIN`) refused work
for 5 minutes or more (`ops:busy:*` minute marks, `src/lib/busy.ts`). First: who is asking (`npx wrangler tail`, look
for one crawler or address), `npx wrangler d1 insights dharmatube --timePeriod 1h --sort-by time`. Short bursts need
nothing; a steady load needs a cheaper query or a lower guard budget, not a higher one.

### home
The home page's data in KV (`pd3:home` in PAGE_DATA) is missing or older than 20 minutes: the cron's home refresh is
failing or the cron stopped. First: `npx wrangler tail` around minute 0/5 for `home refresh` errors; Workers > dharmatube
> Triggers to see the cron runs.

### render
A random watch page, rendered by the app itself (uncached, `?lang=en`), did not answer 200 with a full page. First:
`npx wrangler tail` for the error; if a deploy just went out, roll back (`npx wrangler rollback`) and look at it calmly.

### library
The newest video in the library is older than `HEALTH_LIBRARY_MAX_DAYS` (default 45; checked once a day; at most 3 days
while the daily ingest is on). First: with the ingest on, look at its state (`POST /admin/ingest`, see
[Daily ingest](#daily-ingest)); with it off, pull, label, export and seed new videos from the pipeline machine
(`pipeline/pull_videos.py`, `label_run.py`, `export_d1.py`, `scripts/seed-remote.sh` at night). The day the ingest is
turned on this fires once (the newest video is from 11-17) until the first pass has written new uploads.

### refresh
The library's export (`meta.exported_at`) is older than `HEALTH_REFRESH_MAX_DAYS` (default 25; checked once a day). The
YouTube API Services policies want stored API data (titles, descriptions, thumbnails, counts) refreshed or deleted
within 30 days, and the site's copy is only as fresh as its last export. First: on the pipeline machine, `pipeline/pull_videos.py
--refresh-stale 25 --loop` (re-fetches every row older than 25 days, drops what YouTube no longer has), then
`export_d1.py` and `scripts/seed-remote.sh` at night. The daily ingest alone does not refresh the snapshot: it rechecks
only the videos it added itself.

### ingest
Only while `INGEST_ENABLED` is `"1"`. Three cases, by the title:
- **自动收录 N 分钟没跑** ("ingest has not run for N minutes"): no run for 45 minutes. The cron is not firing, or every run dies before it can write
  `ingest_state`. First: `npx wrangler tail` and look for `ingest` lines; Workers > dharmatube > Triggers.
- **YouTube 拒绝了 API 密钥** ("YouTube refused the API key"): the Data API answered 400/403 with something other than the day's quota (key revoked,
  restricted, API disabled in the Google Cloud project). First: check the key in the Google Cloud console; rotate with
  `npx wrangler secret put DHARMATUBE_YOUTUBE_API_KEY`.
- **自动收录出错** ("ingest failed"): a phase threw (usually D1 refusing work). The next run retries by itself; the alert clears an hour
  after the last failure. If it repeats: `curl -s -X POST $A https://…/admin/ingest | jq .state.last_err`, and to stop it
  set `INGEST_ENABLED` to `"0"` and deploy.
The day's YouTube quota running out is not an alert (see [quota](#sharing-the-youtube-quota)); it shows in the digest.

### health
The health check itself threw. First: `npx wrangler tail` around minute 0 for `health` lines.

## Daily ingest

New uploads of the library's own channels, added by the Worker's cron (`src/ingest/ingest.ts`; every 5 minutes, one
KV lock). Each new upload goes through the same rules as `pipeline/export_d1.py` (checked row for row by
`src/ingest/ingest.test.mjs`): not public, not embeddable, channel not on the curated list, Shorts and anything under
`INGEST_MIN_SECONDS` (181 s), excluded teachers, then the v2 label (`label_batch` prompt and validation) for
commercial / dharma relevance / restricted content, spoken language, essence cap, entity links, series, FTS row, and
`made_for_kids` as YouTube reports it. The embedding job gives it a vector on its next run (`embedded_at` NULL).
Ingest-added videos are rechecked for 30 days (gone, private or no longer embeddable: taken down with their counts,
vectors and R2 objects). Re-running is safe: an id already in `videos` or `ingest_videos` is never discovered again
and every write is an upsert by video id.

**It is off** (`INGEST_ENABLED: "0"` in `wrangler.jsonc`). To turn it on:

1. Check what it would do, without writing anything (no model call; spends the units you allow, max 200):
   `node scripts/ingest-dry-run.mjs --db <local D1 .sqlite> --units 20` on the pipeline machine (`DHARMATUBE_YOUTUBE_API_KEY` set), or
   after a deploy `curl -s -X POST $A "https://…/admin/ingest?dry=1&max_units=20" | jq '.fetch, .would[:20]'`.
2. Make sure the quota is free (next section): not before `pull_videos.py --refresh-licence` has finished
   (about 12-01 07:30 ET), or with `INGEST_UNITS_DAY` lowered to what that job leaves.
3. `npx wrangler secret put DHARMATUBE_YOUTUBE_API_KEY` (the same key as the pipeline machine's `$DHARMATUBE_YOUTUBE_API_KEY`).
4. Set `"INGEST_ENABLED": "1"` in `wrangler.jsonc`, deploy. The first run creates its own tables (no migration).
5. An hour later: `curl -s -X POST $A https://…/admin/ingest | jq` (switch, caps, `state.last`, today's counters, queue)
   and `…/admin/health` shows an `ingest` check. The digest gets an ingest part (收录) the next morning.

To stop it: `"INGEST_ENABLED": "0"` and deploy (the next cron run does nothing). What it added stays.
`POST /admin/ingest?run=1` runs one pass now (only while on).

**Budgets** (per day; a run stops cleanly at each and the rest waits for the next day):
| var | default | what |
|---|---|---|
| `INGEST_UNITS_DAY` | 4000 | YouTube units per Pacific day (the quota's day), paced: by any hour, at most that share of the day |
| `INGEST_LABEL_DAILY_USD` | 0.5 | labelling spend per ET day, each request fenced with its worst case first |
| `INGEST_LABEL_DAILY_TOKENS` | 1,500,000 | labelling tokens (in + out) per ET day, same fence |
| `INGEST_LABEL_DAY` | 1000 | videos sent to the model per ET day |
| `INGEST_ROWS_DAY` | 100,000 | D1 rows written per ET day (as D1 counts them, index entries included) |

Expected use, from the 11-17 library (3,704 channels, ~500 kept new videos a day over 14 days): ~3,900 playlist reads
a day (core channels every 1-12 h by how often they post, others every 6-24 h, a non-core channel silent for 14 days
every 48 h) + ~20 units of videos.list and rechecks; labelling ~50 requests, ~300k tokens, ~$0.20 a day on DeepSeek
V4.1 Flash (Workers AI); ~60k D1 rows (~90 per added video, plus staging, channel and usage rows). With fewer units every channel simply waits longer in proportion. The first days
after turning it on also catch up on everything since 11-17 (start date = the export's `exported_at` minus 3 days, or
`INGEST_SINCE`): the label caps spread that backlog over several days.

### Sharing the YouTube quota

The Worker and the pipeline machine's `pipeline/pull_videos.py` use the same key, so the same Google Cloud project and its one
quota of 10,000 units per Pacific day. Neither sees the other's count (the pipeline keeps `quota_log`, the Worker
`ingest_usage`), so split the day explicitly: `INGEST_UNITS_DAY` + the pipeline machine's `--daily-cap` ≤ ~9,800.
- Now (until ~12-01 07:30 ET) the pipeline machine's `--refresh-licence --daily-cap 9800` takes nearly all of it: keep the ingest
  off, or turn it on with `INGEST_UNITS_DAY` ≤ 150.
- Afterwards: `INGEST_UNITS_DAY` 4000 and pipeline pulls with `--daily-cap 5800` or less.
- If the sum is too high nothing breaks: whichever asks last gets `quotaExceeded` and stops until 00:00 PT (the Worker
  marks the day exhausted and makes no further call; pull_videos.py does the same). The Worker's own units are in
  `POST /admin/ingest` (`today.yt_units`) and in the digest.

### With the pipeline machine's export

The pipeline machine's pipeline does not know what the ingest added. A normal `export_d1.py` + seed (INSERT OR REPLACE) keeps the
ingest's videos but rewrites the counts it carries (`meta`, `channels.site_videos`, entity and series counts) from the
Mac's view until the next ingest write adjusts them; an `--reset` import deletes them, and since `ingest_videos` still
lists them as done they are not found again. After a `--reset` import run
`DELETE FROM ingest_videos WHERE state IN ('done','kept','live')` on D1 so the next passes re-add whatever is newer
than the start date. The labels the ingest made are kept in D1 `ingest_labels` (the pipeline's `labels` columns).

## The domain

`SITE_ORIGIN` (`site/wrangler.jsonc` vars, read by `src/lib/origin.ts`) is the site's one address: canonical,
hreflang, `og:url`, `og:image`, JSON-LD, `robots.txt` and the sitemap are written with it. `routes` attaches
`dharmatube.tv` and `www.dharmatube.tv` as custom domains (DNS records and certificates are made on deploy).

- Any other host (the workers.dev address, `www.`): `GET`/`HEAD` of a page answers 301 to the same path and query on
  `SITE_ORIGIN` (`src/lib/https.ts`). `/admin/*` and `/api/*` answer on every host, so scripts and old open tabs keep
  working on `https://dharmatube.example.workers.dev`. `pipeline/backup_r2.py` and `pipeline/subs_publish.py`
  default to `https://dharmatube.tv` and fall back to the workers.dev address when it cannot be reached
  (`DHARMATUBE_SITE` picks one).
- Turnstile accepts a token solved on the request's host, `SITE_ORIGIN` or its `www.` (`src/ai/guard.ts`); the widget's
  hostname list in the dashboard must name them.
- The sitemap needs no rebuild for a new domain: R2 holds paths after a placeholder and `/sitemap.xml` and
  `/sitemaps/*` put `SITE_ORIGIN` in when served. Check: `curl -s https://dharmatube.tv/sitemap.xml | head -5` (every
  `<loc>` starts with `https://dharmatube.tv/`). The cron still builds a new one once a New York day by itself.
- Another domain later: change `SITE_ORIGIN` and `routes`, deploy, add the hostname to the Turnstile widget.
- Check after deploy: `curl -sI https://dharmatube.example.workers.dev/v/iQ1pSotHrG0?lang=th` → 301 to
  `https://dharmatube.tv/v/iQ1pSotHrG0?lang=th`; `curl -sI https://www.dharmatube.tv/` → 301 to the apex;
  `curl -s https://dharmatube.tv/ | grep -o '<link rel="canonical"[^>]*>'`.

## Accounts

Optional accounts (src/account/, ported from FashionTube on 11-29): sign-in by an emailed 6-digit code or one-tap link,
no password; the account keeps Watch later, history with resume positions, follows, For You signals, language and the
side-menu choice on every device (public/sync.js), and later /learn progress (table `learn_progress`). Free; no paid
features. Their own database `dharmatube-users` (binding USERS, `site/migrations-users/`); nothing touches the content DB.
Off until `ACCOUNTS_OPEN` is "1": while off, no page shows an entry, `/account` and every account route answer 404 and
`/api/me` says signed out.

Go live, in this order (from `site/`):

1. Email sending for the domain, in the dashboard: Compute > Email Service > Email Sending > Onboard Domain >
   `dharmatube.tv`. It adds DNS records (on `cf-bounce` and, when none exists, `_dmarc`); Email Routing for `hello@`
   keeps working. Workers Paid includes 3,000 mails a month, then $0.35 per 1,000. The sender is `noreply@dharmatube.tv`
   (`MAIL_FROM` and the `send_email` binding in `wrangler.jsonc`; change both together).
2. The database: `npx wrangler d1 create dharmatube-users`, put the printed `database_id` in `wrangler.jsonc` (binding
   USERS, now a placeholder), then `npx wrangler d1 migrations apply USERS --remote`.
3. The secret: `openssl rand -base64 48 | npx wrangler secret put AUTH_SECRET` (keys the HMAC of the codes; changing it
   later only voids codes in flight, not sessions).
4. Turnstile: the widget accepts the action `signin` as it is (no change in the dashboard); its hostnames already list
   dharmatube.tv.
5. Deploy with `ACCOUNTS_OPEN` "0", sign in yourself once by setting it to "1" in a test deploy or `--var` (check the mail
   arrives, `/account`, export, delete), then set `"ACCOUNTS_OPEN": "1"` in `wrangler.jsonc` and deploy. Pages carry the
   switch in their edge-cache key, so no copy from before is served after.

Limits (src/account/auth.ts): codes 5 an hour and 10 a day per address, 20 an hour per IP; 60 tries an hour per IP;
10 new accounts a day per IP; 20 list saves a minute per account; `AUTH_MAIL_DAILY_MAX` (2,000) sign-in mails a UTC day
for the whole site, which alerts when reached; a refused mail alerts once per 6 hours. Expired codes and counters are
swept by the cron. AI: a signed-in person's daily limits are `AI_SIGNED_IN_FACTOR` (2) times the per-visitor ones,
counted on the account and on the network (src/ai/guard.ts).

Local: `npx wrangler d1 migrations apply USERS --local`, then
`npx wrangler dev --port 8815 --host 127.0.0.1:8815 --var ACCOUNTS_OPEN:1`; the code is printed in the terminal.

## Restore the database (D1 Time Travel)

D1 keeps 30 days of point-in-time history. A restore replaces the whole database in place, so note where you are first.

```bash
npx wrangler d1 time-travel info dharmatube                                   # current bookmark: write it down (undo point)
npx wrangler d1 time-travel info dharmatube --timestamp=2026-11-27T13:00:00Z  # the bookmark at a time before the damage
npx wrangler d1 time-travel restore dharmatube --bookmark=<bookmark>          # or --timestamp=<RFC3339 or unix seconds>
```

Pick a quiet hour: queries may fail while D1 restores. Afterwards `POST /admin/health`. Undo a wrong restore with the
bookmark you wrote down. Beyond 30 days the database can only be rebuilt from the pipeline database (`export_d1.py`,
`scripts/seed-remote.sh`; hours of writes). `video_i18n` (titles and summaries generated on the site) exists only in D1.

## Rotate a secret

Each is a Worker secret: `npx wrangler secret put <NAME>` (takes effect at once, no deploy), then update your own copy
(shell profile) where noted. Never paste a value into chat, code or git.

| Secret | New value from | Also update |
|---|---|---|
| `ADMIN_TOKEN` | any long random string (`openssl rand -hex 32`) | `DHARMATUBE_ADMIN_TOKEN` in your shell profile |
| `TURNSTILE_SECRET` | Cloudflare dashboard > Turnstile > the site's widget > Rotate secret key | — |
| `BARK_KEY` | the Bark app (device key in its server list); reinstalling Bark changes it | — |
| `TELEGRAM_BOT_TOKEN` | @BotFather: `/revoke`, then `/token` for the bot | — |
| `TELEGRAM_CHAT_ID` | the ops chat's id (send a message, read `getUpdates` once) | — |
| `CF_ANALYTICS_TOKEN` | dashboard > My Profile > API Tokens: a token with Account Analytics: Read only | — |
| `AI_API_KEY` (only if used) | the provider's console | — |

After rotating a notification secret: `curl -X POST $A "https://…/admin/health?alert=1"` and check the phone.

## Switch the AI model

1. Find a replacement that is on sale and not marked for retirement: `npx wrangler ai models --json` (look at
   `planned_deprecation`; retirements come with about 15 days' notice).
2. Try it locally on the answer set (no Turnstile locally):
   `npx wrangler dev --port 8811 --var AI_PROVIDER:workers-ai --var AI_CF_MODEL:<model>` and
   `node scripts/eval-answers.mjs --url http://127.0.0.1:8811 --label <name> --max-calls 40`; compare with the last run
   (`--compare a.jsonl b.jsonl`). This spends real tokens (a few cents).
3. Set `AI_CF_MODEL` (and `AI_CF_FALLBACK_MODELS`, comma list) in `wrangler.jsonc`, update the price comments next to
   the budgets, deploy, then `POST /admin/health`.

## Load test and answer evaluation

- Load test (uncached pages until D1 refuses work): `node scripts/load-test.mjs --lists <dir> --make-lists` once, then
  `node scripts/load-test.mjs --lists <dir> --base https://… --start 0.5 --step 0.5 --max 8`. Live site, quiet hour, one
  machine; it stops itself at 2 % errors. Raise `RATE_PAGES_PER_MIN` for the run or it measures the per-visitor limit.
- Answer evaluation: `node scripts/eval-answers.mjs` as in step 2 above (`--set crisis` checks the crisis replies, which
  need no model call).

## Backup of the pipeline data (R2)

`pipeline/backup_r2.py` copies what exists only on the pipeline machine: the labels table (1.88M rows), the channel table and
reviewed channel decisions, and the 30-day refresh state. Measured 11-27: 169 MB compressed in 7 files.

```bash
python3 pipeline/backup_r2.py --dry-run     # export + compress to a temp dir, print the sizes, upload nothing
python3 pipeline/backup_r2.py               # upload to dharmatube-subs/backup/<ET date>/, verify, keep the newest 4
python3 pipeline/backup_r2.py --list
```

Needs `npx wrangler login` (or `CLOUDFLARE_API_TOKEN`) and `DHARMATUBE_ADMIN_TOKEN` (the listing goes through
`POST /admin/backups`, so the site must be deployed with that route). Run it weekly, and before any risky pipeline step.

### Restore from the R2 backup

```bash
python3 pipeline/backup_r2.py --list
python3 pipeline/backup_r2.py --restore 2026-11-27 --out ~/dt-restore   # downloads, checks sha256, builds restore.db
```

`restore.db` holds `labels`, `channels`, `refresh_videos`, `refresh_playlists`, `quota_log`, `meta`, and
`scan-verdict-reviewed.json` is written next to it. Into a rebuilt pipeline database (`python3 -c "import sys;
sys.path.insert(0,'pipeline'); import db; db.init_db()"`, then the channels and a new pull):

```sql
ATTACH '/path/to/dt-restore/restore.db' AS r;
INSERT OR IGNORE INTO labels SELECT * FROM r.labels;          -- same columns, same order
INSERT OR REPLACE INTO quota_log SELECT * FROM r.quota_log;
UPDATE videos SET fetched_at = rv.fetched_at, made_for_kids = rv.made_for_kids, privacy = rv.privacy,
       detail_fetched = rv.detail_fetched FROM r.refresh_videos AS rv WHERE videos.video_id = rv.video_id;
```

Channels: compare `r.channels` with the seeded table before copying decisions (`excluded`, `why`, `band`, `school` …)
column by column; the schema may have gained columns since the backup.
