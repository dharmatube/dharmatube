-- 0008: video_fts keeps only its index, not a copy of the text (FTS5 contentless + contentless_delete).
--
-- Why: the 1.38M-video rehearsal (2026-11-14) measured video_fts_content at 1,291 MiB of a 4.9 GiB database, a second
-- copy of title + 600 chars of description + labels that nothing reads back (search returns ids and joins videos).
-- At ~1.85M labeled videos that copy alone was ~2.3 GB, with D1's limit at 10 GB.
--
-- contentless_delete=1 (SQLite 3.43+, checked in workerd's D1 on 2026-11-14) keeps DELETE and INSERT OR REPLACE by
-- rowid working, so re-exports and the removed/excluded DELETEs behave as before. What changes:
--   * columns cannot be read back (they return NULL), so there is no video_id column any more: the FTS rowid is the
--     exporter's hash fts_rowid(video_id) (pipeline/export_d1.py), stored on videos.fts_rowid, and queries join
--     videos ON v.fts_rowid = video_fts.rowid (index below). videos keeps its own rowid order.
--   * bm25() weights are positional: title, description, summary_en, summary_zh, title_zh, title_en, entities
--     (src/lib/db.ts FTS_WEIGHTS and src/ai/retrieve.ts).
--   * emptying the table: INSERT INTO video_fts(video_fts) VALUES('delete-all').
-- Same tokenizer and the same per-character splitting of Han, kana, Thai, Lao, Burmese and Khmer (done by the exporter).
--
-- The site was never deployed, so the old table is dropped, not migrated; re-seed after applying this
-- (bash scripts/seed-local.sh, or seed-remote.sh with a --reset export).
DROP TABLE IF EXISTS video_fts;
CREATE VIRTUAL TABLE video_fts USING fts5(
  title, description, summary_en, summary_zh, title_zh, title_en, entities,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Not UNIQUE: a 63-bit hash collision is vanishingly unlikely, and a unique index would let INSERT OR REPLACE silently
-- drop another video if one ever happened. ADD COLUMN is instant; build the index before seeding on a big table.
ALTER TABLE videos ADD COLUMN fts_rowid INTEGER;
CREATE INDEX IF NOT EXISTS idx_videos_fts_rowid ON videos(fts_rowid);
