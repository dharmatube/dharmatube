-- Anonymous usage statistics (src/lib/behavior.ts; the browser side is public/beacon.js, the privacy page says what is
-- counted under "Statistics"). In this small database, not in the library's DB: the library's database runs one query at
-- a time and is busy enough with pages, so the counting never queues there.
-- Daily totals only. No IP, no cookie, no id, no user agent and nothing per person in any table: every row is a count
-- for one ET day (America/New_York) and one key. Rows older than 13 months are deleted by the daily cron
-- (pruneBehavior). Every read goes by the primary key, whose first column is the day (EXPLAIN QUERY PLAN of each in
-- src/lib/behavior.test.mjs).
--   npx wrangler d1 migrations apply USERS --local | --remote
-- New empty tables: nothing existing is read or rewritten.

-- Playback, per day and video, for videos YouTube marks as not made for kids (the watch page says so; nothing else is
-- measured). Segments are 30-second buckets of playback position (bucket i = [30i, 30i+30) s), JSON arrays of counts;
-- a page view adds 1 to a bucket at most once per kind.
CREATE TABLE IF NOT EXISTS bh_video_day (
  day         TEXT NOT NULL,              -- YYYY-MM-DD
  video_id    TEXT NOT NULL,
  plays       INTEGER NOT NULL DEFAULT 0, -- page views where playback ran 1 s or more
  watch_s     INTEGER NOT NULL DEFAULT 0, -- seconds of playback (the page's clock while the player says PLAYING)
  ends        INTEGER NOT NULL DEFAULT 0, -- page views where the player reported ENDED (watched to the end)
  seg_watch   TEXT NOT NULL DEFAULT '[]', -- page views that played part of bucket i
  seg_rewatch TEXT NOT NULL DEFAULT '[]', -- page views that played bucket i again after seeking back
  seg_skip    TEXT NOT NULL DEFAULT '[]', -- page views that jumped over bucket i with a forward seek
  PRIMARY KEY (day, video_id)
) WITHOUT ROWID;

-- The same plays split by the interface language the page was shown in (one of the 8 codes of src/i18n), so the
-- most-watched talks can be translated into the languages of the people who watch them.
CREATE TABLE IF NOT EXISTS bh_video_lang_day (
  day       TEXT NOT NULL,
  video_id  TEXT NOT NULL,
  lang      TEXT NOT NULL,
  plays     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, video_id, lang)
) WITHOUT ROWID;

-- Clicks, per day: search words -> opened video ('search'), a teacher's, text's, subject's, practice's, channel's or
-- series' page -> opened video ('entity', k = "<type>:<slug or id>"), a name on a watch page -> that name's page ('chip',
-- k = "<type>:<slug>", target = the video the page showed), a watch page's related talks -> opened video ('related',
-- k = the video the page showed). And the AI's entrances ('ai', k = one of ENTRY_KEYS, target ''): daily totals of
-- how often each was used.
CREATE TABLE IF NOT EXISTS bh_click_day (
  day       TEXT NOT NULL,
  src       TEXT NOT NULL,              -- 'search' | 'entity' | 'chip' | 'related' | 'ai'
  k         TEXT NOT NULL,
  target    TEXT NOT NULL,
  n         INTEGER NOT NULL DEFAULT 0, -- clicks
  pos_sum   INTEGER NOT NULL DEFAULT 0, -- sum of 1-based positions in the list (average = pos_sum / n)
  PRIMARY KEY (day, src, k, target)
) WITHOUT ROWID;

-- Visits, per day, counted from page views the browser reports (a fetch that runs no script is never counted).
--   dim 'page'    val = "<page kind>|<interface language>" (behavior.ts PAGE_KINDS, the 8 language codes)
--   dim 'where'   val = "<country>|<device>" (Cloudflare's two-letter country code, XX unknown; mobile | tablet |
--                 desktop | unknown, from the window's width)
--   dim 'ref'     val = the other site's host name ("direct": none, or this site), counted on arrivals only: the first
--                 page view of the day, and a page view that came from another site
--   dim 'utm'     val = the ?utm_source= or ?ref= of the address, a short slug, on the page view that carried it
-- views = page views; visitors = first page views of the day (the browser keeps the last day it was counted);
-- new_visitors = first page views ever (the browser keeps the day it was first counted). The totals of a day are the
-- sum over one dimension (every page view has exactly one 'page' row and one 'where' row).
CREATE TABLE IF NOT EXISTS bh_visit_day (
  day          TEXT NOT NULL,
  dim          TEXT NOT NULL,
  val          TEXT NOT NULL,
  views        INTEGER NOT NULL DEFAULT 0,
  visitors     INTEGER NOT NULL DEFAULT 0,
  new_visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, dim, val)
) WITHOUT ROWID;
