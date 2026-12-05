-- An entity's best videos straight from an index. A common topic can hold hundreds of thousands of videos; joining all
-- of them to videos and sorting by rank costs time in proportion to that, on every watch and entity page. With the
-- video's rank_score copied here (the exporter writes it with every row), "best N of this entity" reads N index entries.
ALTER TABLE video_entities ADD COLUMN rank_score INTEGER NOT NULL DEFAULT 0;
UPDATE video_entities SET rank_score = COALESCE((SELECT v.rank_score FROM videos v WHERE v.video_id = video_entities.video_id), 0);
CREATE INDEX IF NOT EXISTS idx_video_entities_rank ON video_entities(type, slug, rank_score DESC);
