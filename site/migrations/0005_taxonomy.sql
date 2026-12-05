-- Two-line taxonomy replaces the A–Z tiers (pipeline/taxonomy.py, docs/STANDARD.md).
-- The old tier columns stay (dropping a column in D1 is awkward); nothing reads or writes them any more.

ALTER TABLE channels ADD COLUMN school TEXT;   -- school slug (lineage and school); NULL = no single school ("General" within its tradition)
ALTER TABLE channels ADD COLUMN content TEXT;  -- content type: teaching | meditation | canon | academic | science | media | talk | chant | art | beginner | care
ALTER TABLE channels ADD COLUMN layer TEXT;    -- core | major | listed | watch
CREATE INDEX IF NOT EXISTS idx_channels_school ON channels(school, band_rank, score DESC);
CREATE INDEX IF NOT EXISTS idx_channels_content ON channels(content, band_rank, score DESC);

-- denormalized from channels, like tradition
ALTER TABLE videos ADD COLUMN school TEXT;
ALTER TABLE videos ADD COLUMN content TEXT;
ALTER TABLE videos ADD COLUMN layer TEXT;
-- rank_score + layer boost (core +100, major +40, listed 0, watch -40). Layers only compare within one tradition,
-- so only lists pinned to one tradition or school order by it; everything else keeps rank_score.
ALTER TABLE videos ADD COLUMN rank_trad INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_videos_school_rank ON videos(school, rank_trad DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_content_rank ON videos(content, rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_tradition_trad ON videos(tradition, rank_trad DESC, published_at DESC);

DROP INDEX IF EXISTS idx_channels_tier;
DROP INDEX IF EXISTS idx_videos_tier_recent;
DROP INDEX IF EXISTS idx_videos_tier_rank;
