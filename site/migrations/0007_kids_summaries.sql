-- 1. made_for_kids: YouTube's status.madeForKids for the video. 1 = made for kids, 0 = not, NULL = not looked up yet.
--    YouTube API Services policies III.E.4.j: on such a video's page the site collects no viewer data (watch.js reads
--    the flag from the watch-data JSON: no history entry, no For You signal, no watch time).
--    pipeline/export_d1.py --made-for-kids fills it once this column exists.
--    ADD COLUMN with no default only changes the schema, so it is instant on the ~1.8M-row videos table (no rewrite,
--    no index build): safe under D1's 30-second statement limit, before or after seeding.
ALTER TABLE videos ADD COLUMN made_for_kids INTEGER;

-- 2. Generated summaries need no schema change: they live in video_i18n (video_id, lang), zh and en included, with the
--    model in `model` (lib/db.ts putSummary), because re-exports upsert videos.summary_zh / summary_en from the labels.
