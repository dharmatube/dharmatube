-- AI layer (site/src/ai/embed.ts): vector-embedding progress per video.
-- The embedding job selects `embedded_at IS NULL` in channel priority order, upserts bge-m3 vectors to
-- Vectorize (index dharmatube-videos, id = video_id) and stamps embedded_at (ISO 8601 UTC).
-- pipeline/export_d1.py upserts videos, so a re-export keeps embedded_at.

ALTER TABLE videos ADD COLUMN embedded_at TEXT;

-- Partial index: only rows still to embed, walked per channel newest first (shrinks as the backfill runs).
CREATE INDEX IF NOT EXISTS idx_videos_embed_todo ON videos(channel_id, published_at DESC) WHERE embedded_at IS NULL;
