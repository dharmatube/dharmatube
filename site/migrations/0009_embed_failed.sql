-- 0009: videos the embedding model refuses on their own are set aside, so one bad text cannot hold up the queue.
-- src/ai/embed.ts retries a failed call one text at a time; a video still refused gets embedded_at = 'failed:<ISO time>'
-- (it no longer matches idx_videos_embed_todo, so the job does not pick it again). This partial index holds only those
-- rows, a handful, so POST /admin/embed?n=0 counts them without reading the videos table, and they can be listed and
-- retried the same way:
--   SELECT video_id, embedded_at FROM videos WHERE embedded_at LIKE 'failed:%';
--   UPDATE videos SET embedded_at = NULL WHERE embedded_at LIKE 'failed:%';   -- the next run tries them again
-- Write the condition exactly so (a literal LIKE 'failed:%'): SQLite uses a partial index only when the query repeats its
-- WHERE term, and otherwise reads the whole table.
-- Same release: vectors move to @cf/qwen/qwen3-embedding-0.6b cut to 256 dims, index dharmatube-videos-q256
-- (src/ai/embed-model.ts). Nothing had been embedded yet, so no embedded_at needs resetting.
-- Apply before seeding (empty table: instant); on a filled table it reads the table once.
--   npx wrangler d1 migrations apply DB --local | --remote

CREATE INDEX IF NOT EXISTS idx_videos_embed_failed ON videos(embedded_at) WHERE embedded_at LIKE 'failed:%';
