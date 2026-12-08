"""Shared SQLite store for the DharmaTube pipeline (channels → videos → subtitles → labels).

All pipeline scripts import this; the site export reads it. Stdlib only.
DB file: data/dharmatube.db (gitignored). Safe to call init_db() repeatedly.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DB_PATH = DATA / "dharmatube.db"
SUBS_DIR = DATA / "subs"          # data/subs/<video_id>/<lang>.json.gz
CHANNELS_JSONL = ROOT / "channels" / "channels-v1.jsonl"

SCHEMA = """
CREATE TABLE IF NOT EXISTS channels (
  channel_id TEXT PRIMARY KEY,
  handle TEXT, name TEXT, category TEXT, language TEXT, region TEXT,
  school TEXT, content TEXT, layer TEXT,  -- pipeline/taxonomy.py (school NULL = 综合)
  tradition TEXT,                        -- theravada | mahayana | vajrayana | secular | pan
  kind TEXT,                             -- official | lineage | pro | creator-pro | creator
  dharma TEXT,                           -- core | major | half
  subscribers INTEGER, video_count INTEGER, last_upload_days INTEGER,
  why TEXT, score INTEGER, band TEXT,
  uploads_playlist TEXT,                 -- 'UU' + channel_id[2:]
  api_title TEXT, api_subscribers INTEGER, api_video_count INTEGER, api_view_count INTEGER,
  api_country TEXT, api_thumbnail TEXT, api_fetched_at TEXT,
  pull_status TEXT NOT NULL DEFAULT 'pending',   -- pending | listing | listed | done | error
  pull_error TEXT, next_page_token TEXT, pulled_count INTEGER NOT NULL DEFAULT 0,
  listed_at TEXT,
  list_source TEXT,                      -- UULF | UULV | UU (which playlist the saved token belongs to)
  playlists_status TEXT NOT NULL DEFAULT 'pending',  -- pending | listing | done | error (主推 channels only)
  playlists_token TEXT,                  -- saved playlists.list page token
  excluded INTEGER NOT NULL DEFAULT 0,   -- 1 = removed from the list after verification (see exclude_channels.py)
  excluded_reason TEXT
);
CREATE TABLE IF NOT EXISTS videos (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT, description TEXT, published_at TEXT,
  duration_sec INTEGER, is_short INTEGER NOT NULL DEFAULT 0, is_live INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER, like_count INTEGER, comment_count INTEGER,
  tags TEXT,                              -- JSON array
  category_id INTEGER, default_language TEXT, default_audio_language TEXT,
  has_caption INTEGER,                    -- contentDetails.caption == 'true'
  thumbnail TEXT, privacy TEXT, licensed INTEGER,
  detail_fetched INTEGER NOT NULL DEFAULT 0,  -- 0 from playlistItems only, 1 videos.list done
  fetched_at TEXT, updated_at TEXT,
  list_source TEXT,                       -- UULF | UULV | UU (Shorts duration rule applies to UU rows only)
  embeddable INTEGER,                     -- status.embeddable; site export drops 0
  made_for_kids INTEGER,                  -- status.madeForKids 1/0; NULL = not looked up yet (pull_videos.py --refresh-stale)
  license TEXT,                           -- status.license: youtube | creativeCommon; NULL = not looked up yet
  live_broadcast TEXT,                    -- snippet.liveBroadcastContent: none | live | upcoming
  scheduled_start TEXT, actual_start TEXT -- liveStreamingDetails
);
CREATE INDEX IF NOT EXISTS idx_videos_channel ON videos(channel_id, published_at);
CREATE INDEX IF NOT EXISTS idx_videos_detail ON videos(detail_fetched);
CREATE TABLE IF NOT EXISTS playlists (
  playlist_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT, description TEXT, item_count INTEGER, published_at TEXT, thumbnail TEXT,
  items_status TEXT NOT NULL DEFAULT 'pending',  -- pending | listing | done | skipped | error
  items_token TEXT, items_error TEXT, fetched_at TEXT, items_fetched_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_playlists_channel ON playlists(channel_id);
CREATE TABLE IF NOT EXISTS playlist_videos (
  playlist_id TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER,
  PRIMARY KEY (playlist_id, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_playlist_videos_video ON playlist_videos(video_id);
CREATE TABLE IF NOT EXISTS subtitles (
  video_id TEXT NOT NULL, lang TEXT NOT NULL, is_auto INTEGER,
  path TEXT, n_lines INTEGER, chars INTEGER,
  status TEXT NOT NULL,                   -- ok | none | error
  error TEXT, fetched_at TEXT,
  kind TEXT,                              -- manual | asr | translated
  PRIMARY KEY (video_id, lang)
);
CREATE TABLE IF NOT EXISTS labels (
  video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT,
  json TEXT NOT NULL,                     -- full label object (see docs/LABELS.md)
  in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
  input_meta TEXT,                        -- JSON: subtitle lang, words used, calls, dropped and unknown values
  PRIMARY KEY (video_id, prompt_version)
);
CREATE TABLE IF NOT EXISTS label_errors (
  video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT, error TEXT, raw TEXT,
  in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
  PRIMARY KEY (video_id, prompt_version)
);
CREATE TABLE IF NOT EXISTS translations (
  video_id TEXT NOT NULL, lang TEXT NOT NULL, model TEXT, path TEXT, created_at TEXT,
  PRIMARY KEY (video_id, lang)
);
CREATE TABLE IF NOT EXISTS quota_log (
  day TEXT PRIMARY KEY,                   -- YYYY-MM-DD in America/Los_Angeles (YouTube resets at midnight PT)
  units INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, note TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""

CHANNEL_FIELDS = ["handle", "name", "school", "content", "layer", "category", "language", "region", "tradition", "kind",
                  "dharma", "subscribers", "videos", "last_upload_days", "why", "score", "band"]


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect(path: Path = DB_PATH) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, timeout=60)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.executescript(SCHEMA)
    have = {r[1] for r in con.execute("PRAGMA table_info(channels)")}
    for col in ("school", "content", "layer"):   # databases made before the taxonomy (their old tier column stays, unused)
        if col not in have:
            con.execute(f"ALTER TABLE channels ADD COLUMN {col} TEXT")
    vcols = {r[1] for r in con.execute("PRAGMA table_info(videos)")}
    if vcols and "made_for_kids" not in vcols:      # nullable, additive: safe beside a running older puller
        con.execute("ALTER TABLE videos ADD COLUMN made_for_kids INTEGER")
    if vcols and "license" not in vcols:            # same: status.license, filled by the next videos.list of each row
        con.execute("ALTER TABLE videos ADD COLUMN license TEXT")
    return con


def init_db(path: Path = DB_PATH) -> sqlite3.Connection:
    return connect(path)


# A channel list that carries no working values (no band and no score on a row: the published list, docs/STANDARD.md)
# loads every channel alike, with the first of them. Each channel then gets everything the pipeline and the site do for
# any channel: its playlists read, its new talks among the home page's newest, its uploads looked for as often as any.
# The working list has a band on every row, so this never applies to it.
EVEN_BAND, EVEN_LAYER = "主推", "core"


def seed_channels(con: sqlite3.Connection, jsonl: Path = CHANNELS_JSONL) -> int:
    """Upsert channels from channels-v1.jsonl. Keeps pull_status/progress for existing rows.

    Excluded rows are preserved: the excluded / excluded_reason columns (see
    pipeline/exclude_channels.py) are never written here, and an excluded channel is no longer in
    channels-v1.jsonl at all, so re-seeding neither deletes it nor clears its exclusion.
    A row without band and score (the published list) gets EVEN_BAND and EVEN_LAYER, the same for every channel.
    """
    n = 0
    with jsonl.open(encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            cid = r.get("channel_id")
            if not cid:
                continue
            if "band" not in r and "score" not in r:
                r = {**r, "band": EVEN_BAND, "layer": r.get("layer") or EVEN_LAYER}
            con.execute(
                """INSERT INTO channels (channel_id, handle, name, school, content, layer, category, language, region, tradition,
                     kind, dharma, subscribers, video_count, last_upload_days, why, score, band, uploads_playlist)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(channel_id) DO UPDATE SET
                     handle=excluded.handle, name=excluded.name, school=excluded.school, content=excluded.content,
                     layer=excluded.layer, category=excluded.category,
                     language=excluded.language, region=excluded.region, tradition=excluded.tradition, kind=excluded.kind,
                     dharma=excluded.dharma, subscribers=excluded.subscribers, video_count=excluded.video_count,
                     last_upload_days=excluded.last_upload_days, why=excluded.why, score=excluded.score, band=excluded.band,
                     uploads_playlist=excluded.uploads_playlist""",
                (cid, r.get("handle"), r.get("name"), r.get("school"), r.get("content"), r.get("layer"), r.get("category"), r.get("language"),
                 r.get("region"), r.get("tradition"), r.get("kind"), r.get("dharma"), r.get("subscribers"),
                 r.get("videos"), r.get("last_upload_days"), r.get("why"), r.get("score"), r.get("band"),
                 "UU" + cid[2:] if cid.startswith("UC") else None),
            )
            n += 1
    con.commit()
    return n


BAND_ORDER = {"主推": 0, "收录": 1, "候补": 2}


def channel_priority_sql() -> str:
    """ORDER BY clause: layer (core, major, listed, watch), then band for rows seeded before layers existed; higher score first."""
    return ("CASE layer WHEN 'core' THEN 0 WHEN 'major' THEN 1 WHEN 'listed' THEN 2 WHEN 'watch' THEN 3 ELSE 4 END, "
            "CASE band WHEN '主推' THEN 0 WHEN '收录' THEN 1 WHEN '候补' THEN 2 ELSE 3 END, score DESC, api_subscribers DESC")


if __name__ == "__main__":
    c = init_db()
    if not CHANNELS_JSONL.exists():
        raise SystemExit(f"{CHANNELS_JSONL} not found; run pipeline/merge_channels.py first")
    print("seeded", seed_channels(c), "channels →", DB_PATH)
    print([tuple(r) for r in c.execute("SELECT band, COUNT(*) FROM channels GROUP BY band")])
