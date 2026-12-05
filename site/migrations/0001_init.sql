-- DharmaTube D1 schema v1.
-- Filled by pipeline/export_d1.py -> site/seed/*.sql (INSERT OR REPLACE, idempotent).
-- Field names follow docs/BUILD-PLAN.md.

CREATE TABLE IF NOT EXISTS channels (
  channel_id    TEXT PRIMARY KEY,
  handle        TEXT COLLATE NOCASE,      -- '@plumvillage'
  name          TEXT,
  tier          TEXT,                     -- A..Z (docs/STANDARD.md)
  category      TEXT,                     -- school slug: chan, thai-forest, gelug ...
  language      TEXT,
  region        TEXT,
  tradition     TEXT,                     -- theravada | mahayana | vajrayana | secular | pan
  kind          TEXT,                     -- official | lineage | pro | creator-pro | creator
  dharma        TEXT,                     -- core | major | half
  band          TEXT,                     -- 主推 | 收录 | 候补 (featured | listed | reserve)
  band_rank     INTEGER NOT NULL DEFAULT 3,  -- 0 主推, 1 收录, 2 候补 (for ORDER BY)
  score         INTEGER,
  subscribers   INTEGER,
  video_count   INTEGER,                  -- channel's YouTube video count
  site_videos   INTEGER NOT NULL DEFAULT 0, -- videos exported to the site
  api_thumbnail TEXT,
  why           TEXT                      -- one line, zh (why we trust it)
);
CREATE INDEX IF NOT EXISTS idx_channels_handle ON channels(handle);
CREATE INDEX IF NOT EXISTS idx_channels_tier ON channels(tier, band_rank, score DESC);
CREATE INDEX IF NOT EXISTS idx_channels_band ON channels(band_rank, score DESC);
CREATE INDEX IF NOT EXISTS idx_channels_tradition ON channels(tradition, band_rank, score DESC);
CREATE INDEX IF NOT EXISTS idx_channels_language ON channels(language, band_rank, score DESC);

CREATE TABLE IF NOT EXISTS videos (
  video_id          TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  title             TEXT,
  description       TEXT,
  published_at      TEXT,                 -- ISO 8601 UTC
  duration_sec      INTEGER,
  view_count        INTEGER,              -- shown on the watch page; never used for ranking
  has_caption       INTEGER,
  thumbnail         TEXT,
  -- denormalized from channels for cheap listing filters
  tier              TEXT,
  band_rank         INTEGER NOT NULL DEFAULT 3,
  tradition         TEXT,
  -- flattened labels (NULL when not labeled yet)
  content_type      TEXT,
  is_commercial     INTEGER,
  dharma_relevance  INTEGER,
  evergreen         INTEGER,
  quality           INTEGER,
  essence           INTEGER,
  level             INTEGER,
  restricted        INTEGER NOT NULL DEFAULT 0, -- needs empowerment or transmission: left out of feeds, still watchable
  orig_lang         TEXT,                 -- spoken language, primary subtag (label, else YouTube, else channel language)
  title_zh          TEXT,
  title_en          TEXT,
  summary_en        TEXT,
  summary_zh        TEXT,
  series            TEXT,                 -- series name (label, else a playlist that looks like a course)
  series_part       INTEGER,
  series_id         TEXT,                 -- series.series_id
  -- essence*100 + evergreen*30 + quality*20 + band bonus (15 主推, 5 收录); set by the exporter, 0–465.
  -- Stored so ranked lists read an index instead of sorting; see src/lib/db.ts.
  rank_score        INTEGER NOT NULL DEFAULT 0,
  -- subtitles available in R2 at subs/<video_id>/<lang>.json (comma list, original first)
  sub_langs         TEXT
);
CREATE INDEX IF NOT EXISTS idx_videos_channel_recent ON videos(channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_recent ON videos(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_band_recent ON videos(band_rank, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_tier_recent ON videos(tier, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_rank ON videos(rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_tier_rank ON videos(tier, rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_tradition_rank ON videos(tradition, rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_lang_rank ON videos(orig_lang, rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_channel_rank ON videos(channel_id, rank_score DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_series ON videos(series_id, series_part) WHERE series_id IS NOT NULL;

-- Standalone FTS5. rowid is a deterministic 63-bit hash of video_id (see export_d1.py),
-- so INSERT OR REPLACE re-imports are idempotent. CJK, Thai, Lao, Burmese and Khmer text is indexed one character
-- per token (spaces inserted by the exporter; the query side does the same), so substring search works.
-- title_zh and title_en make a Burmese talk findable from Chinese or English; `entities` holds the multilingual
-- names of its teachers, texts, topics and practices, so 一行禅师 finds Thích Nhất Hạnh's videos.
-- Filter by spoken language by joining videos (v.orig_lang, idx_videos_lang_rank): it does not need to be in here.
-- Column order matters: the bm25() weights in src/lib/db.ts and src/ai/retrieve.ts are positional.
CREATE VIRTUAL TABLE IF NOT EXISTS video_fts USING fts5(
  video_id UNINDEXED, title, description, summary_en, summary_zh, title_zh, title_en, entities,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- One row per teacher, text, topic or practice that has at least one video. Pages: /teacher/<slug> /text/<slug>
-- /topic/<slug> /practice/<slug>, so a slug is unique within its type only (metta can be a topic and a practice).
CREATE TABLE IF NOT EXISTS entities (
  type         TEXT NOT NULL,             -- teacher | text | topic | practice
  slug         TEXT NOT NULL,
  name         TEXT NOT NULL,             -- fallback display name (English from the glossary, else as written)
  names        TEXT,                      -- JSON {lang: name} from glossary/, e.g. {"zh":"心经","en":"Heart Sutra","ja":"般若心経"}
  search       TEXT,                      -- every name and alias, lowercased, for searchEntities()
  gloss_zh     TEXT,                      -- short definition (terms)
  gloss_en     TEXT,
  note         TEXT,                      -- how traditions translate or read it differently (terms)
  tradition    TEXT,                      -- teachers and texts
  school       TEXT,                      -- teachers
  years        TEXT,                      -- teachers
  count        INTEGER NOT NULL DEFAULT 0,
  n_traditions INTEGER NOT NULL DEFAULT 0, -- how many traditions have videos on it (cross-tradition shelves)
  PRIMARY KEY (type, slug)
);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type, count DESC);
CREATE INDEX IF NOT EXISTS idx_entities_cross ON entities(type, n_traditions DESC, count DESC);
CREATE INDEX IF NOT EXISTS idx_entities_slug ON entities(slug, count DESC);

CREATE TABLE IF NOT EXISTS video_entities (
  type     TEXT NOT NULL,
  slug     TEXT NOT NULL,
  video_id TEXT NOT NULL,
  PRIMARY KEY (type, slug, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_entities_video ON video_entities(video_id);

-- Videos per entity and tradition, written by the exporter: the tradition page's top texts and teachers read this
-- instead of joining video_entities to videos over the whole library.
CREATE TABLE IF NOT EXISTS entity_traditions (
  type      TEXT NOT NULL,
  slug      TEXT NOT NULL,
  tradition TEXT NOT NULL,
  count     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (type, slug, tradition)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_entity_traditions ON entity_traditions(tradition, type, count DESC);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
