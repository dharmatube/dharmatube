-- 0010: the content-type browse line reads the per-video label (videos.content_type, 13 values, docs/LABELS.md) instead
-- of the channel-level `content` (one value, "teaching", covered 3,024 of 3,704 channels).
-- /c/<type> lists one type best first (rank_score, like every cross-tradition list) and pages deep; this index is that
-- list, the way idx_videos_content_rank is the channel-level one. Without it a rare type (documentary, 0.2-0.3%) walks
-- idx_videos_rank and reads ~750k rows to fill page 1. It is also the type side of the ?type= filter on tradition, school,
-- language and channel pages (src/lib/db.ts scanCandSql): whichever range is smaller, the page's own or the type's, drives
-- the read, never more than 20,000 rows.
-- Cost on a filled table: it reads the table once and writes one index row per video (1.6M rows written, about $1.60),
-- and D1 answers 503 while it builds. Local build (11-22, 1,601,955 videos): 9.4 s, 63.0 MB (16,130 pages of 4 KB),
-- the size of idx_videos_content_rank (70.2 MB).
--   npx wrangler d1 migrations apply DB --local | --remote

CREATE INDEX IF NOT EXISTS idx_videos_type_rank ON videos(content_type, rank_score DESC, published_at DESC);
