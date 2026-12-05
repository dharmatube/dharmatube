-- 0011: ai_langs, what the site itself has stored for a video in R2 (a server-side column, like embedded_at).
-- A comma list of entries, each "subs:<lang>" (a transcript, R2 subs/<id>/<lang>.json, the talk's own words) or
-- "tr:<lang>" (a translation, R2 tr/<id>/<lang>.json), in the order they were stored, e.g. "subs:th,tr:zh,tr:en".
-- Written only by the Worker: POST /admin/subs/register after a batch upload (pipeline/transcribe.py's files), and
-- POST /api/translate when a translation is finished (src/ai/subs.ts addAiLang, one UPDATE by primary key).
-- pipeline/export_d1.py never lists it, so a re-export (an UPSERT of the columns it lists) keeps it; sub_langs stays the
-- export's own (YouTube tracks). Only `--reset` (DELETE FROM videos, a full re-import) loses it, as it loses embedded_at:
-- register the uploads again after one.
-- Read by lib/reader-first.ts (a talk with a track or translation in the reader's language is understood; one with any
-- stored transcript can be translated when it is opened), the watch page and /api/translate (which transcript is the
-- original: the doc's own `lang`, never a list position).
-- No index: nothing looks rows up by it (every read and write is by video_id). An index, even a partial one, would read
-- the whole table to build (16 s on the local 1.6M-row copy, with D1 answering 503 meanwhile).
-- ADD COLUMN with no default only changes the schema: instant on the filled table, no row written, no 503.
--   npx wrangler d1 migrations apply DB --local | --remote

ALTER TABLE videos ADD COLUMN ai_langs TEXT;
