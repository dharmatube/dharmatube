-- Lecture series, YouTube playlists, and the shared cache of translated titles and summaries.

-- A course or lecture series within one channel. Written by the exporter from videos.series.
-- series_id = short hash of channel_id + series name, used in URLs (/series/<id>).
CREATE TABLE IF NOT EXISTS series (
  series_id      TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  title          TEXT NOT NULL,
  n_videos       INTEGER NOT NULL DEFAULT 0,
  rank_score     INTEGER NOT NULL DEFAULT 0,  -- best video's videos.rank_score
  tier           TEXT,
  tradition      TEXT,
  orig_lang      TEXT,
  cover_video_id TEXT,                        -- lowest part number
  first_published TEXT,
  last_published  TEXT,
  total_sec      INTEGER,
  playlist_id    TEXT                         -- when the series came from a playlist
);
CREATE INDEX IF NOT EXISTS idx_series_channel ON series(channel_id, rank_score DESC);
CREATE INDEX IF NOT EXISTS idx_series_rank ON series(rank_score DESC, n_videos DESC);
CREATE INDEX IF NOT EXISTS idx_series_tradition ON series(tradition, rank_score DESC, n_videos DESC);
CREATE INDEX IF NOT EXISTS idx_series_lang ON series(orig_lang, rank_score DESC, n_videos DESC);

-- Playlists of 主推 channels (pipeline/pull_videos.py), membership limited to videos on the site.
CREATE TABLE IF NOT EXISTS playlists (
  playlist_id  TEXT PRIMARY KEY,
  channel_id   TEXT NOT NULL,
  title        TEXT,
  description  TEXT,
  item_count   INTEGER,                       -- on YouTube; playlist_videos has only the videos on the site
  published_at TEXT,
  thumbnail    TEXT
);
CREATE INDEX IF NOT EXISTS idx_playlists_channel ON playlists(channel_id, item_count DESC);

CREATE TABLE IF NOT EXISTS playlist_videos (
  playlist_id TEXT NOT NULL,
  video_id    TEXT NOT NULL,
  position    INTEGER,
  PRIMARY KEY (playlist_id, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_playlist_videos_video ON playlist_videos(video_id);
CREATE INDEX IF NOT EXISTS idx_playlist_videos_order ON playlist_videos(playlist_id, position);

-- Titles and summaries in UI languages other than zh and en (those two live on videos).
-- Filled on demand at run time and shared by every visitor, so re-imports leave this table alone.
CREATE TABLE IF NOT EXISTS video_i18n (
  video_id   TEXT NOT NULL,
  lang       TEXT NOT NULL,                   -- zh-Hant, ja, ko, vi, th, es ...
  title      TEXT,
  summary    TEXT,
  model      TEXT,                            -- which model wrote it; shown as AI translation
  created_at TEXT,
  PRIMARY KEY (video_id, lang)
) WITHOUT ROWID;
