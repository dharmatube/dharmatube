"""D: export data/dharmatube.db -> site/seed/*.sql (D1) + site/seed/r2_manifest.txt (R2).

Reads the shared SQLite store READ-ONLY (never writes to it) and writes batched
INSERT OR REPLACE files that `wrangler d1 execute DB --file ...` can apply. Re-running
is idempotent (FTS rowids are a deterministic hash of video_id).

  python3 pipeline/export_d1.py                 # real export (channels + whatever videos exist)
  python3 pipeline/export_d1.py --fixture       # no database or no videos yet: ~400 fictional videos for the preview
  python3 pipeline/export_d1.py --force-fixture # fixture even when real videos exist (UI work)
  python3 pipeline/export_d1.py --reset         # also write 0000_reset.sql (DELETE everything first)

Fixture mode uses only fictional channels, teachers and titles ("Example Monastery", "示例道场"). Real channels and
teachers never get invented text: mock labels (prompt_version *-mock) are also left out of real exports unless
--include-mock-labels is given for a pipeline test on a throwaway database.

Video filter: skip is_short=1, privacy missing/not public, embeddable=0, channels with excluded=1, and — when the
video has labels — is_commercial true or dharma_relevance <= 1. The newest real label row per video wins.

rank_score = essence*100 + evergreen*30 + quality*20 + band bonus (15 主推, 5 收录). View counts play no part.
rank_trad = rank_score + the channel layer's boost (taxonomy.LAYER_BOOST: core +100, major +40, listed 0, watch -40).
Layers only compare within one tradition, so the site orders by rank_trad only on lists pinned to one tradition or school.

Channels carry school / content / layer (pipeline/taxonomy.py): from the DB when it was seeded after the taxonomy,
otherwise derived on the fly from category and the old tier letter. The old tier columns are no longer written.

teachers, texts, topics and practices go through glossary/ again here, so a value the glossary learned after
labeling still merges; what it does not know becomes a slug of the value as written (slugify(): Latin accents fold,
marks of other scripts stay, NFC). A teacher or text the glossary gives no tradition takes the tradition of >= 80 % of its
videos when it has >= 3 (majority_tradition()); pipeline/fixup_entities.py brings an already seeded D1 up to both rules.

Live streams are exported (not dropped) with videos.live_status:
  live | upcoming   from videos.live_broadcast (snippet.liveBroadcastContent, set by pull_videos.py)
  archive           a finished stream: duration > 0 and (from the UULV live tab or has actual_start)
  none              everything else
Rows with is_live=1 but no live_broadcast yet are guessed only when published in the last 2 days, otherwise
skipped; run `pull_videos.py --refresh-live` before exporting.
Excluded channels also get DELETE statements (NNNN_excluded.sql) so a non --reset import drops them from D1.
Videos the API no longer returns (privacy 'missing': deleted or private, metadata already cleared by
pull_videos.py), that are no longer public, or no longer embeddable get the same treatment (NNNN_removed.sql), so
D1 does not keep data the 30-day rule says to delete. Re-export at least every 30 days for the same reason.

made_for_kids (status.madeForKids, YouTube policy III.E.4.j) is exported only with --made-for-kids, because D1
needs the column first (site migration: ALTER TABLE videos ADD COLUMN made_for_kids INTEGER). The counts are
printed either way.

Outputs (the seed dir is cleared of old *.sql first):
  site/seed/NNNN_<table>.sql       each file < --max-file-mb, each statement < ~90 KB (D1 limit 100 KB)
  site/seed/r2_manifest.txt        "<local path>\t<r2 key>" per line (subs/ and tr/)
  site/seed/fixture-subs/...       only in fixture mode: fake subtitle/translation JSON for local R2

Stdlib only (Python 3.14).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import shutil
import sqlite3
import sys
import unicodedata
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import data_rules  # noqa: E402
import db  # noqa: E402  (paths only; we never call db.connect, it writes schema)
import excluded_teachers  # noqa: E402
import glossary  # noqa: E402
import script_lang  # noqa: E402
import taxonomy  # noqa: E402
from subs_util import base_lang  # noqa: E402

ROOT = db.ROOT
SEED_DIR = ROOT / "site" / "seed"
STMT_MAX = 90_000  # bytes per INSERT statement (D1 caps a statement at 100 KB)

BAND_RANK = {"主推": 0, "收录": 1, "候补": 2}
BAND_BONUS = {0: 15, 1: 5}
ENTITY_KEYS = {"teachers": "teacher", "texts": "text", "topics": "topic", "practices": "practice"}  # label key -> entity type
GLOSSARY_KIND = {"teacher": "teacher", "text": "text", "topic": "term", "practice": "term"}
FTS_ENTITY_CHARS = 400
# One FTS token per character for scripts written without spaces between words: Han, kana, Thai, Lao, Burmese, Khmer.
# src/lib/db.ts ftsQuery() splits queries with the same ranges.
NOSPACE_RE = re.compile("([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ"
                        "฀-๿຀-໿က-႟ក-៿])")
# A playlist counts as a series when it is course-sized and its title is not a catch-all.
SERIES_MIN_ITEMS, SERIES_MAX_ITEMS = 3, 300
GENERIC_PLAYLIST = re.compile(r"(?i)\b(uploads?|favou?rites?|liked|all (videos|talks)|shorts?|live ?streams?|highlights?|recent|"
                              r"new|popular|best of|misc\w*|others?|various)\b|全部|所有|精选|精選|最新|直播|短视频|短影音|短片|其他|其它|未分类|未分類")


# ---------------------------------------------------------------- helpers

def sql_lit(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v) if v == v else "NULL"
    s = str(v).replace("\x00", "")
    return "'" + s.replace("'", "''") + "'"


def fts_split(s: str | None) -> str:
    """One token per character for scripts without word spaces, so FTS5 unicode61 can match substrings
    (the query side does the same)."""
    if not s:
        return ""
    return re.sub(r"\s+", " ", NOSPACE_RE.sub(r" \1 ", s)).strip()


def fts_rowid(video_id: str) -> int:
    return int.from_bytes(hashlib.blake2b(video_id.encode(), digest_size=8).digest(), "big") >> 1


SLUG_MAX = 80
JOINERS = "‌‍"  # ZWNJ / ZWJ: part of a word in Indic scripts (Sinhala ශ්‍රී)


def _latin_base(ch: str) -> bool:
    """Accents on these fold away (glossary.norm_key draws the same line); marks on anything else are spelling."""
    return ch < "ɐ" or unicodedata.name(ch, "").startswith("LATIN ")


def _is_mark(ch: str) -> bool:
    return unicodedata.category(ch)[0] == "M"


def slugify(name: str) -> str:
    """URL slug of a name the glossary does not know. Latin accents fold (Thích Đạo Thịnh -> thich-dao-thinh) exactly as
    before; vowel signs, viramas, dakuten and the like in every other script stay, and the result is NFC (Hangul
    syllables, not jamo), so the URL a browser sends matches. Runs of anything else become one '-'. The cap of
    SLUG_MAX code points never separates a letter from its marks."""
    kept: list[str] = []
    base = ""                                  # last non-mark character
    for ch in unicodedata.normalize("NFKD", name):
        if _is_mark(ch):
            if base.isalnum() and not _latin_base(base):
                kept.append(ch)
            elif not unicodedata.combining(ch):
                kept.append(" ")               # a spacing mark on Latin or on nothing: a separator, as before
            continue                           # an accent on a Latin letter: dropped, as before
        if ch in JOINERS:
            joins = base.isalnum() and not _latin_base(base) and kept and (kept[-1].isalnum() or _is_mark(kept[-1]))
            kept.append(ch if joins else " ")
            continue
        base = ch
        kept.append(ch)
    s = "".join(kept).lower().replace("đ", "d")
    s = "".join(ch if ch.isalnum() or ch == "_" or _is_mark(ch) or ch in JOINERS else "\0" for ch in s)
    s = "-".join(part.strip(JOINERS) for part in re.split("\0+", s)).strip("-_")
    s = unicodedata.normalize("NFC", s)
    if len(s) <= SLUG_MAX:
        return s
    cut = SLUG_MAX
    while cut > 0 and (_is_mark(s[cut]) or s[cut] in JOINERS or s[cut - 1] in JOINERS):
        cut -= 1
    if cut == SLUG_MAX:
        return s[:cut]                         # unchanged from before, a trailing '-' included
    return unicodedata.normalize("NFC", s[:cut].rstrip("-_" + JOINERS)) if cut else s[:SLUG_MAX]


TRADITION_PCT = 80        # a teacher or text the glossary gives no tradition takes the one holding this share of its videos
TRADITION_MIN_VIDEOS = 3  # ... once it has at least this many


def majority_tradition(traditions: dict[str, int]) -> str | None:
    """{tradition: videos} -> the tradition holding >= TRADITION_PCT % of all the entity's videos, or None. 'pan'
    (channels of no one tradition) counts toward the total but is never the answer: NULL already means that."""
    total = sum(c for c in traditions.values() if c)
    if total < TRADITION_MIN_VIDEOS:
        return None
    best = max(((t, c) for t, c in traditions.items() if t and t != "pan" and c), key=lambda tc: tc[1], default=None)
    return best[0] if best and best[1] * 100 >= total * TRADITION_PCT else None


def as_int(v):
    if v is None or v == "":
        return None
    if isinstance(v, bool):
        return int(v)
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def as_bool_int(v):
    if v is None:
        return None
    if isinstance(v, str):
        return 1 if v.strip().lower() in ("1", "true", "yes") else 0
    return 1 if v else 0


ESSENCE_CAP_TYPES = ("ritual", "chanting", "news")   # records of a ceremony, a chant, a news item: not the teaching itself
ESSENCE_CAP_SHORT = 120                               # seconds: clips under 2 minutes
ESSENCE_CAP_LONG = 21600                              # seconds: 6 h and longer are stream recordings ...
ESSENCE_CAP_LONG_OK = ("retreat", "commentary")       # ... unless the label says retreat or commentary


def capped_essence(lab: dict, duration_sec, title: str | None = None, lang: str | None = None) -> int | None:
    """The label's essence, at most 1 for ritual / chanting / news, clips under 2 minutes and 6 h+ recordings that are
    not a retreat or commentary (audit 2026-11-26 F1: the label model gave essence 2 to ceremonies and clips as readily
    as to a sutra lecture). Chanting stays reachable on its own shelf; the cap only stops it outranking talks.
    A Sinhala all-night sermon (data_rules.si_all_night_sermon: spoken language si, a teaching / lecture / story whose
    title calls it a sermon or names the night) is exempt from the 6 h rule; `lang` is the exported orig_lang.
    pipeline/fixup_final.py rerank applies the same rule to a seeded D1."""
    e = as_int(lab.get("essence"))
    if e is None or e <= 1:
        return e
    ct, d = lab.get("content_type"), as_int(duration_sec)
    if ct in ESSENCE_CAP_TYPES or (d and 0 < d < ESSENCE_CAP_SHORT):
        return 1
    if d and d >= ESSENCE_CAP_LONG and ct not in ESSENCE_CAP_LONG_OK and not data_rules.si_all_night_sermon(ct, title, lang):
        return 1
    return e


def rank_score(lab: dict, band_rank: int) -> int:
    return (as_int(lab.get("essence")) or 0) * 100 + (as_int(lab.get("evergreen")) or 0) * 30 \
        + (as_int(lab.get("quality")) or 0) * 20 + BAND_BONUS.get(band_rank, 0)


def series_id_of(channel_id: str, title: str) -> str:
    key = re.sub(r"\s+", " ", unicodedata.normalize("NFKC", title)).strip().casefold()
    return hashlib.blake2b(f"{channel_id}\0{key}".encode(), digest_size=6).hexdigest()


def spoken_lang(lab: dict, v: dict, ch: dict) -> str | None:
    """Label, else what YouTube declares, else the channel's language. Primary subtag: zh-Hant is spoken zh.
    A Latin-script language on a title written in Thai, Tibetan, Burmese, Korean, Khmer, Sinhala or Japanese script
    gives way to the script's language (script_lang.overrides: the uploader's default-audio setting, copied by the
    label, audit 2026-11-26 F2); pipeline/fixup_sync.py orig-lang applies the same rule to an already seeded D1."""
    ol = lab.get("orig_lang")
    ol = base_lang(ol) if isinstance(ol, str) else None
    declared = base_lang(v.get("default_audio_language")) or base_lang(v.get("default_language"))
    chl = base_lang(ch.get("language"))
    # No label yet (a stream still running): "en" is the uploader's untouched default more often than the truth. On a
    # channel listed in another language, a title with letters outside ASCII takes the channel's language.
    if not ol and declared == "en" and chl and chl != "en" and any(ord(c) > 127 and c.isalpha() for c in (v.get("title") or "")):
        declared = chl
    lang = ol or declared or chl
    return script_lang.overrides(lang, v.get("title"), v.get("description")) or lang


class SeedWriter:
    """Batched INSERT OR REPLACE writer, rotating files at max_bytes. Numbering is global."""

    def __init__(self, out: Path, max_bytes: int):
        self.out = out
        self.max_bytes = max_bytes
        self.counter = 0
        self.streams: dict[str, dict] = {}
        self.files: list[Path] = []
        self.rows: dict[str, int] = {}

    def reserve(self) -> int:
        self.counter += 1
        return self.counter

    def _open(self, table: str, number: int | None = None):
        n = number if number is not None else self.reserve()
        path = self.out / f"{n:04d}_{table}.sql"
        f = path.open("w", encoding="utf-8")
        f.write(f"-- DharmaTube seed: {table} (generated by pipeline/export_d1.py)\n")
        self.files.append(path)
        return {"f": f, "size": 0, "path": path}

    def add(self, table: str, cols: list[str], values: list, number: int | None = None):
        st = self.streams.get(table)
        if st is None:
            st = self.streams[table] = {"file": self._open(table, number), "cols": cols, "buf": [], "buf_size": 0}
        row = "(" + ",".join(sql_lit(v) for v in values) + ")"
        if st["buf"] and st["buf_size"] + len(row.encode()) > STMT_MAX:
            self._flush(table)
        st["buf"].append(row)
        st["buf_size"] += len(row.encode()) + 2
        self.rows[table] = self.rows.get(table, 0) + 1

    def _flush(self, table: str):
        st = self.streams[table]
        if not st["buf"]:
            return
        if table == "videos":
            # UPSERT so re-exports keep server-side columns (embedded_at; ai_langs, the subtitles the Worker stored, site
            # migration 0011) instead of resetting them: never add those to vcols (pipeline/test_export_ai_langs.py)
            sets = ", ".join(f"{c}=excluded.{c}" for c in st["cols"] if c != "video_id")
            stmt = (f"INSERT INTO videos ({','.join(st['cols'])}) VALUES\n" + ",\n".join(st["buf"])
                    + f"\nON CONFLICT(video_id) DO UPDATE SET {sets};\n")
        else:
            stmt = f"INSERT OR REPLACE INTO {table} ({','.join(st['cols'])}) VALUES\n" + ",\n".join(st["buf"]) + ";\n"
        b = len(stmt.encode())
        fh = st["file"]
        if fh["size"] and fh["size"] + b > self.max_bytes:
            fh["f"].close()
            fh = st["file"] = self._open(table)
        fh["f"].write(stmt)
        fh["size"] += b
        st["buf"], st["buf_size"] = [], 0

    def raw(self, name: str, sql: str, number: int | None = None):
        n = number if number is not None else self.reserve()
        path = self.out / f"{n:04d}_{name}.sql"
        path.write_text(sql, encoding="utf-8")
        self.files.append(path)

    def close(self):
        for table, st in self.streams.items():
            self._flush(table)
            st["file"]["f"].close()


# ---------------------------------------------------------------- sources

def open_ro(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=60)
    con.row_factory = sqlite3.Row
    return con


def columns(con, table: str) -> set[str]:
    """Columns present right now. Other scripts add columns with ALTER TABLE (pull_videos.migrate, the
    exclusion pass), so every optional column is checked instead of assumed."""
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


def is_excluded(c: dict) -> bool:
    return as_int(c.get("excluded")) == 1


def classified(c: dict) -> dict:
    """school / content / layer from the row when it has them (seeded after the taxonomy), else derived."""
    if c.get("layer"):
        return c
    return taxonomy.classify({k: v for k, v in c.items() if k not in ("school", "content", "layer")})


def load_channels(con) -> list[dict]:
    rows = [classified(dict(r)) for r in con.execute("SELECT * FROM channels").fetchall()]
    rows.sort(key=lambda c: (taxonomy.LAYERS.index(c["layer"]), BAND_RANK.get(c.get("band") or "", 3),
                             -(c.get("score") or 0), -(c.get("api_subscribers") or 0)))
    return rows


LIVE_GUESS_DAYS = 2  # is_live=1 rows without live_broadcast: only trust them when this fresh


def live_status(v: dict, now: datetime) -> str | None:
    """'live' | 'upcoming' | 'archive' | 'none', or None = do not export (unknown/stale live row)."""
    lb = (v.get("live_broadcast") or "").lower() or None
    dur = as_int(v.get("duration_sec"))
    if lb in ("live", "upcoming"):
        return lb
    if as_int(v.get("is_live")) == 1:
        if lb is not None:  # liveBroadcastContent none but zero duration: processing / broken row
            return None
        pub = v.get("published_at") or ""
        if pub >= (now - timedelta(days=LIVE_GUESS_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ"):
            return "live" if dur == 0 else "upcoming"
        return None
    if dur and dur > 0 and (v.get("list_source") == "UULV" or v.get("actual_start")):
        return "archive"
    return "none"


def playlist_series(con) -> dict[str, tuple[str, int, str]]:
    """video_id -> (series name, part, playlist_id) from course-sized playlists; a video in several takes the smallest."""
    out: dict[str, tuple[str, int, str, int]] = {}
    try:
        rows = con.execute("""SELECT pv.video_id, pv.position, p.playlist_id, p.title, p.item_count
            FROM playlist_videos pv JOIN playlists p ON p.playlist_id = pv.playlist_id
            WHERE p.items_status='done' AND p.item_count BETWEEN ? AND ?""", (SERIES_MIN_ITEMS, SERIES_MAX_ITEMS))
        for r in rows:
            title = (r["title"] or "").strip()
            if not title or GENERIC_PLAYLIST.search(title):
                continue
            prev = out.get(r["video_id"])
            if prev is None or r["item_count"] < prev[3]:
                out[r["video_id"]] = (title, (r["position"] or 0) + 1, r["playlist_id"], r["item_count"])
    except sqlite3.OperationalError:     # no playlist tables in this database
        return {}
    return {k: v[:3] for k, v in out.items()}


def real_videos(con, args, channels_by_id):
    """Yield (video dict, label dict|None, sub_langs list, sub paths list) for exportable videos."""
    have = columns(con, "videos")
    opt = [f"v.{c}" if c in have else f"NULL AS {c}"
           for c in ("list_source", "embeddable", "live_broadcast", "scheduled_start", "actual_start", "made_for_kids")]
    mock_filter = "" if args.include_mock_labels else "AND l.prompt_version NOT LIKE '%-mock'"
    sql = f"""
      SELECT v.video_id, v.channel_id, v.title, v.description, v.published_at, v.duration_sec,
             v.is_short, v.is_live, v.view_count, v.has_caption, v.thumbnail, v.privacy,
             v.default_audio_language, v.default_language, {', '.join(opt)},
             (SELECT json FROM labels l WHERE l.video_id = v.video_id {mock_filter}
                ORDER BY l.created_at DESC LIMIT 1) AS label_json
      FROM videos v
      WHERE v.is_short = 0 AND v.privacy IS NOT NULL AND v.privacy = 'public'
      ORDER BY v.channel_id, v.published_at DESC"""
    skipped = {"label": 0, "channel": 0, "excluded": 0, "not_embeddable": 0, "live_unknown": 0}
    live_counts: dict[str, int] = {}
    now = datetime.now(timezone.utc)
    pl_series = playlist_series(con)
    for r in con.execute(sql):
        v = dict(r)
        ch = channels_by_id.get(v["channel_id"])
        if not ch:
            skipped["channel"] += 1
            continue
        if is_excluded(ch):
            skipped["excluded"] += 1
            continue
        if as_int(v.get("embeddable")) == 0:
            skipped["not_embeddable"] += 1
            continue
        status = live_status(v, now)
        if status is None:
            skipped["live_unknown"] += 1
            continue
        v["live_status"] = status
        live_counts[status] = live_counts.get(status, 0) + 1
        label = None
        if v["label_json"]:
            try:
                label = json.loads(v["label_json"])
            except json.JSONDecodeError:
                label = None
        if label:
            if as_bool_int(label.get("is_commercial")) == 1:
                skipped["label"] += 1
                continue
            dr = as_int(label.get("dharma_relevance"))
            if dr is not None and dr <= 1:
                skipped["label"] += 1
                continue
        lab_series = (label or {}).get("series")
        if isinstance(lab_series, str) and lab_series.strip():
            v["series"], v["series_part"] = lab_series.strip(), as_int((label or {}).get("series_part"))
        elif v["video_id"] in pl_series:
            v["series"], v["series_part"], v["playlist_id"] = pl_series[v["video_id"]]
        subs = con.execute(
            "SELECT lang, path FROM subtitles WHERE video_id=? AND status='ok'", (v["video_id"],)
        ).fetchall()
        orig = (v.get("default_audio_language") or ch.get("language") or "").split("-")[0]
        subs = sorted(subs, key=lambda s: (0 if s["lang"].split("-")[0] == orig else 1, s["lang"]))
        langs, paths = [], []
        for s in subs:
            local = Path(s["path"]) if s["path"] else db.SUBS_DIR / v["video_id"] / f"{s['lang']}.json.gz"
            if not local.is_absolute():
                local = ROOT / local
            if local.exists():
                langs.append(s["lang"])
                paths.append((local, f"subs/{v['video_id']}/{s['lang']}.json"))
        yield v, label, langs, paths
    real_videos.skipped = skipped  # type: ignore[attr-defined]
    real_videos.live_counts = live_counts  # type: ignore[attr-defined]


def excluded_sql(con, channels: list[dict]) -> str | None:
    """DELETEs that drop excluded channels and everything of theirs from D1 (no-op on a fresh import).
    FTS rows are removed by rowid (the same hash the exporter assigns), so no FTS scan is needed."""
    ids = [c["channel_id"] for c in channels if is_excluded(c)]
    if not ids:
        return None
    out = ["-- channels marked excluded=1 in the pipeline DB: remove them and their videos from D1"]
    for chunk in (ids[i:i + 400] for i in range(0, len(ids), 400)):
        q = ",".join(sql_lit(x) for x in chunk)
        vids = [r[0] for r in con.execute(
            f"SELECT video_id FROM videos WHERE channel_id IN ({','.join('?' * len(chunk))})", chunk)]
        for vchunk in (vids[i:i + 1500] for i in range(0, len(vids), 1500)):
            vq = ",".join(sql_lit(x) for x in vchunk)
            out.append(f"DELETE FROM video_fts WHERE rowid IN ({','.join(str(fts_rowid(x)) for x in vchunk)});")
            out.append(f"DELETE FROM video_entities WHERE video_id IN ({vq});")
            out.append(f"DELETE FROM playlist_videos WHERE video_id IN ({vq});")
        out.append(f"DELETE FROM series WHERE channel_id IN ({q});")
        out.append(f"DELETE FROM playlists WHERE channel_id IN ({q});")
        out.append(f"DELETE FROM videos WHERE channel_id IN ({q});")
        out.append(f"DELETE FROM channels WHERE channel_id IN ({q});")
    return "\n".join(out) + "\n"


def removed_sql(con) -> str | None:
    """DELETEs for videos that left YouTube or stopped being playable here: privacy 'missing' (deleted/private;
    pull_videos.py cleared their metadata), any other non-public privacy, or embeddable=0. Shorts are never
    exported, so they are left out. A no-op on a fresh import; on an incremental one it removes what D1 still has."""
    have = columns(con, "videos")
    cond = "v.privacy IS NOT NULL AND v.privacy != 'public'" + (" OR v.embeddable = 0" if "embeddable" in have else "")
    vids = [r[0] for r in con.execute(f"SELECT v.video_id FROM videos v WHERE v.is_short = 0 AND v.detail_fetched = 1 "
                                      f"AND ({cond}) ORDER BY v.video_id")]
    if not vids:
        return None
    out = [f"-- {len(vids)} videos deleted/private/unlisted/not embeddable on YouTube: remove them from D1"]
    for vchunk in (vids[i:i + 1500] for i in range(0, len(vids), 1500)):
        vq = ",".join(sql_lit(x) for x in vchunk)
        out.append(f"DELETE FROM video_fts WHERE rowid IN ({','.join(str(fts_rowid(x)) for x in vchunk)});")
        out.append(f"DELETE FROM video_entities WHERE video_id IN ({vq});")
        out.append(f"DELETE FROM playlist_videos WHERE video_id IN ({vq});")
        out.append(f"DELETE FROM video_i18n WHERE video_id IN ({vq});")
        out.append(f"DELETE FROM videos WHERE video_id IN ({vq});")
    return "\n".join(out) + "\n"


def translation_paths(con) -> list[tuple[Path, str]]:
    out = []
    try:
        rows = con.execute("SELECT video_id, lang, path FROM translations").fetchall()
    except sqlite3.OperationalError:
        return out
    for r in rows:
        if not r["path"]:
            continue
        p = Path(r["path"])
        if not p.is_absolute():
            p = ROOT / p
        if p.exists():
            out.append((p, f"tr/{r['video_id']}/{r['lang']}.json"))
    return out


def export_playlists(con, w: SeedWriter, video_ids: set[str], channel_ids: set[str]) -> None:
    """Playlists that have at least one video on the site, with membership limited to those videos."""
    try:
        rows = con.execute("SELECT playlist_id, channel_id, title, description, item_count, published_at, thumbnail "
                           "FROM playlists WHERE items_status='done'").fetchall()
    except sqlite3.OperationalError:
        return
    for p in rows:
        if p["channel_id"] not in channel_ids:
            continue
        members = [m for m in con.execute("SELECT video_id, position FROM playlist_videos WHERE playlist_id=?", (p["playlist_id"],))
                   if m["video_id"] in video_ids]
        if not members:
            continue
        w.add("playlists", PLAYLIST_COLS, [p["playlist_id"], p["channel_id"], p["title"], (p["description"] or "")[:1000],
                                           p["item_count"], p["published_at"], p["thumbnail"]])
        for m in members:
            w.add("playlist_videos", PLAYLIST_VIDEO_COLS, [p["playlist_id"], m["video_id"], m["position"]])


PLAYLIST_COLS = ["playlist_id", "channel_id", "title", "description", "item_count", "published_at", "thumbnail"]
PLAYLIST_VIDEO_COLS = ["playlist_id", "video_id", "position"]


# ---------------------------------------------------------------- fixture
# Everything below is fictional and says so: channels, teachers, titles, summaries, subtitles. The scriptures and
# subjects are real, so the cross-tradition pages can be previewed; no real teacher or channel appears.

FIX_CHANNELS = [  # (code, tradition, category, spoken languages → one channel each); school/content via taxonomy.classify
    ("TF", "theravada", "thai-forest", ["th", "lo", "en"]), ("MM", "theravada", "mahasi", ["my", "en"]),
    ("LK", "theravada", "sri-lanka", ["si", "km", "bn"]), ("CH", "mahayana", "chan", ["zh", "zh-Hant"]),
    ("PL", "mahayana", "pure-land", ["zh", "zh-Hant"]), ("TT", "mahayana", "tiantai", ["zh", "zh-Hant"]),
    ("HB", "mahayana", "humanistic", ["zh-Hant", "en"]), ("NY", "vajrayana", "nyingma", ["bo", "en"]),
    ("KA", "vajrayana", "kagyu", ["en", "zh-Hant", "bo"]), ("SA", "vajrayana", "sakya", ["bo", "en"]),
    ("GE", "vajrayana", "gelug", ["en", "bo"]), ("RI", "vajrayana", "rime", ["en", "zh"]),
    ("ZE", "mahayana", "soto", ["ja", "en"]), ("JO", "mahayana", "jodo", ["ja", "ja"]), ("SE", "mahayana", "seon", ["ko", "ko"]),
    ("PV", "mahayana", "plum-village", ["vi", "en", "fr"]), ("IN", "theravada", "insight", ["en", "de"]),
    ("SC", "secular", "secular", ["en"]), ("NV", "pan", "navayana", ["hi", "ne", "id", "mn", "ru", "es", "pt"]),
    ("AC", "pan", "academic", ["en", "de"]), ("CA", "pan", "canon", ["en", "zh"]), ("ME", "pan", "media", ["ko", "en"]),
    ("DO", "pan", "documentary", ["en", "es"]), ("CN", "pan", "chant", ["pi", "sa", "zh"]), ("AR", "mahayana", "art", ["en", "fr"]),
    ("BE", "theravada", "beginner", ["zh", "es", "en"]), ("SI", "pan", "science", ["en", "it"]), ("GM", "theravada", "guided", ["en"]),
    ("HO", "mahayana", "hospice", ["zh-Hant"]),
]
FIX_PLACE = {"en": "Example Monastery {c}", "zh": "示例道场 {c}", "zh-Hant": "示例道場 {c}", "ja": "サンプル道場 {c}", "ko": "예시 도량 {c}",
             "vi": "Tu viện Ví dụ {c}", "th": "วัดตัวอย่าง {c}", "es": "Monasterio de Ejemplo {c}", "my": "နမူနာ ကျောင်း {c}", "si": "නිදසුන් විහාරය {c}",
             "km": "វត្តគំរូ {c}", "lo": "ວັດຕົວຢ່າງ {c}", "bo": "དཔེར་བརྗོད་དགོན་པ {c}", "hi": "उदाहरण विहार {c}", "ne": "उदाहरण विहार {c}", "bn": "উদাহরণ বিহার {c}",
             "id": "Vihara Contoh {c}", "pt": "Mosteiro Exemplo {c}", "fr": "Monastère Exemple {c}", "de": "Beispielkloster {c}", "ru": "Монастырь-пример {c}",
             "mn": "Жишээ хийд {c}", "it": "Monastero Esempio {c}"}
FIX_CHANNEL = {"en": "Example Channel {c}", "zh": "示例频道 {c}", "ko": "예시 채널 {c}", "es": "Canal de Ejemplo {c}", "de": "Beispielkanal {c}",
               "fr": "Chaîne Exemple {c}", "it": "Canale Esempio {c}", "pi": "Example Chanting Hall {c}", "sa": "Example Chanting Hall {c}"}
FIX_TITLE = {"en": "[Example] {x}, talk {n}", "zh": "【示例】{x} 第{n}讲", "zh-Hant": "【示例】{x} 第{n}講", "ja": "【サンプル】{x} 第{n}回", "ko": "[예시] {x} {n}강",
             "vi": "[Ví dụ] {x} – bài {n}", "th": "[ตัวอย่าง] {x} ตอนที่ {n}", "es": "[Ejemplo] {x}, charla {n}", "my": "[နမူနာ] {x} ({n})", "si": "[නිදසුන] {x} {n}",
             "km": "[គំរូ] {x} {n}", "lo": "[ຕົວຢ່າງ] {x} {n}", "bo": "[དཔེར་བརྗོད] {x} {n}", "hi": "[उदाहरण] {x} {n}", "ne": "[उदाहरण] {x} {n}", "bn": "[উদাহরণ] {x} {n}",
             "id": "[Contoh] {x}, ceramah {n}", "pt": "[Exemplo] {x}, palestra {n}", "fr": "[Exemple] {x}, causerie {n}", "de": "[Beispiel] {x}, Vortrag {n}",
             "ru": "[Пример] {x}, беседа {n}", "mn": "[Жишээ] {x} {n}", "it": "[Esempio] {x}, discorso {n}", "pi": "[Example] {x}, recitation {n}", "sa": "[Example] {x}, recitation {n}"}
FIX_EXAMPLE = {"en": "example", "zh": "示例", "zh-Hant": "示例", "ja": "サンプル", "ko": "예시", "vi": "ví dụ", "th": "ตัวอย่าง", "es": "ejemplo", "my": "နမူနာ", "si": "නිදසුන",
               "km": "គំរូ", "lo": "ຕົວຢ່າງ", "bo": "དཔེར་བརྗོད", "hi": "उदाहरण", "ne": "उदाहरण", "bn": "উদাহরণ", "id": "contoh", "pt": "exemplo", "fr": "exemple", "de": "Beispiel",
               "ru": "пример", "mn": "жишээ", "it": "esempio"}
FIX_I18N_SUMMARY = {"zh-Hant": "這段講了{x}（示例資料，並非真實影片）。", "ja": "{x}を扱う動画です（サンプルデータで、実在の動画ではありません）。",
                    "ko": "{x}을(를) 다루는 영상입니다(예시 데이터이며 실제 영상이 아닙니다).", "vi": "Video này nói về {x} (dữ liệu mẫu, không phải video thật).",
                    "th": "วิดีโอนี้พูดถึง {x} (ข้อมูลตัวอย่าง ไม่ใช่วิดีโอจริง)", "es": "Este video trata de {x} (datos de ejemplo, no es un video real)."}
FIX_I18N_LANGS = list(FIX_I18N_SUMMARY)
FIX_SUBS = {"en": "(Sample subtitle {j}) Placeholder text for the local preview, not anyone's teaching.",
            "zh": "（示例字幕 {j}）本地预览用的占位文字，不是任何老师的话。", "zh-Hant": "（示例字幕 {j}）本地預覽用的佔位文字，不是任何老師的話。",
            "ja": "（サンプル字幕 {j}）ローカル確認用のダミー文で、どなたの言葉でもありません。", "ko": "(예시 자막 {j}) 로컬 미리보기용 자리표시 문장입니다.",
            "vi": "(Phụ đề mẫu {j}) Văn bản giữ chỗ cho bản xem trước.", "th": "(คำบรรยายตัวอย่าง {j}) ข้อความสำหรับทดสอบในเครื่องเท่านั้น", "es": "(Subtítulo de ejemplo {j}) Texto de relleno para la vista previa.",
            "my": "(နမူနာ စာတန်းထိုး {j}) စမ်းသပ်ရန် စာသားသာ ဖြစ်သည်။", "fr": "(Sous-titre d'exemple {j}) Texte factice pour l'aperçu local.", "de": "(Beispieluntertitel {j}) Platzhaltertext für die lokale Vorschau."}


def _n(en, zh, zh_hant, ja, ko, vi, th, es, **more):
    return {"en": en, "zh": zh, "zh_Hant": zh_hant, "ja": ja, "ko": ko, "vi": vi, "th": th, "es": es, **more}


FIX_TEXTS = [  # (real scriptures, so cross-tradition pages have something to group)
    {"slug": "heart-sutra", **_n("Heart Sutra", "心经", "心經", "般若心経", "반야심경", "Bát Nhã Tâm Kinh", "ปรัชญาปารมิตาหฤทัยสูตร", "Sutra del Corazón", skt="Prajñāpāramitāhṛdaya"), "tradition": "mahayana",
     "_in": ("mahayana", "vajrayana", "secular", "pan", "theravada")},
    {"slug": "dhammapada", **_n("Dhammapada", "法句经", "法句經", "法句経", "법구경", "Kinh Pháp Cú", "ธรรมบท", "Dhammapada", pali="Dhammapada"), "tradition": "theravada",
     "_in": ("theravada", "mahayana", "secular", "pan")},
    {"slug": "satipatthana-sutta", **_n("Satipatthana Sutta", "念处经", "念處經", "念処経", "염처경", "Kinh Niệm Xứ", "สติปัฏฐานสูตร", "Satipatthana Sutta", pali="Satipaṭṭhāna Sutta"), "tradition": "theravada",
     "_in": ("theravada", "mahayana", "vajrayana", "secular", "pan")},
    {"slug": "diamond-sutra", **_n("Diamond Sutra", "金刚经", "金剛經", "金剛般若経", "금강경", "Kinh Kim Cương", "วัชรสูตร", "Sutra del Diamante", skt="Vajracchedikā"), "tradition": "mahayana",
     "_in": ("mahayana", "vajrayana", "pan", "secular")},
    {"slug": "lotus-sutra", **_n("Lotus Sutra", "法华经", "法華經", "法華経", "법화경", "Kinh Pháp Hoa", "สัทธรรมปุณฑรีกสูตร", "Sutra del Loto", skt="Saddharmapuṇḍarīka"), "tradition": "mahayana",
     "_in": ("mahayana", "pan")},
    {"slug": "bodhicaryavatara", **_n("The Way of the Bodhisattva", "入菩萨行论", "入菩薩行論", "入菩薩行論", "입보리행론", "Nhập Bồ Tát Hạnh", "โพธิจรรยาวตาร", "Bodhicharyavatara", skt="Bodhicaryāvatāra"), "tradition": "mahayana",
     "_in": ("vajrayana", "mahayana", "secular", "pan")},
]
FIX_TOPICS = [
    {"slug": "emptiness", **_n("emptiness", "空性", "空性", "空", "공", "tánh Không", "ศูนยตา", "vacuidad", skt="śūnyatā", pali="suññatā"), "gloss_zh": "诸法没有独立不变的自性", "gloss_en": "Things lack independent, fixed existence"},
    {"slug": "bodhicitta", **_n("bodhicitta", "菩提心", "菩提心", "菩提心", "보리심", "Bồ-đề tâm", "โพธิจิต", "bodichita", skt="bodhicitta"), "gloss_zh": "为利众生而求觉悟的心", "gloss_en": "The wish to awaken for the benefit of all beings"},
    {"slug": "four-noble-truths", **_n("the Four Noble Truths", "四圣谛", "四聖諦", "四諦", "사성제", "Tứ Diệu Đế", "อริยสัจ 4", "las Cuatro Nobles Verdades"), "gloss_zh": "苦、集、灭、道", "gloss_en": "Suffering, its cause, its end, and the path"},
    {"slug": "dependent-origination", **_n("dependent origination", "缘起", "緣起", "縁起", "연기", "duyên khởi", "ปฏิจจสมุปบาท", "origen dependiente", pali="paṭiccasamuppāda"), "gloss_zh": "一切现象依条件而生起", "gloss_en": "All phenomena arise from conditions"},
    {"slug": "impermanence", **_n("impermanence", "无常", "無常", "無常", "무상", "vô thường", "อนิจจัง", "impermanencia", pali="anicca"), "gloss_zh": "一切有为法都在变化", "gloss_en": "All conditioned things change"},
    {"slug": "non-self", **_n("non-self", "无我", "無我", "無我", "무아", "vô ngã", "อนัตตา", "no-yo", pali="anattā"), "gloss_zh": "五蕴中没有恒常不变的我", "gloss_en": "No fixed self in the aggregates"},
    {"slug": "compassion", **_n("compassion", "慈悲", "慈悲", "慈悲", "자비", "từ bi", "กรุณา", "compasión", skt="karuṇā"), "gloss_zh": "愿众生离苦", "gloss_en": "The wish that beings be free from suffering"},
    {"slug": "mindfulness", **_n("mindfulness", "正念", "正念", "正念", "정념", "chánh niệm", "สติ", "atención plena", pali="sati"), "gloss_zh": "对当下的觉知和忆念", "gloss_en": "Remembering and attending to present experience"},
]
FIX_PRACTICES = [
    {"slug": "anapanasati", **_n("anapanasati", "安般念", "安般念", "安般念", "아나파나사티", "niệm hơi thở", "อานาปานสติ", "anapanasati"), "_in": ("theravada", "secular", "pan")},
    {"slug": "metta", **_n("metta", "慈心禅", "慈心禪", "慈悲の瞑想", "자애 명상", "thiền tâm từ", "เมตตาภาวนา", "metta"), "_in": ("theravada", "secular", "pan", "mahayana")},
    {"slug": "tonglen", **_n("tonglen", "自他交换", "自他交換", "トンレン", "통렌", "tonglen", "ตงเลน", "tonglen"), "_in": ("vajrayana", "secular")},
    {"slug": "nianfo", **_n("nianfo", "念佛", "念佛", "念仏", "염불", "niệm Phật", "เนียนโฟ", "nianfo"), "_schools": ("pure-land", "humanistic", "japanese-pure-land")},
    {"slug": "shikantaza", **_n("shikantaza", "只管打坐", "只管打坐", "只管打坐", "지관타좌", "chỉ quản đả tọa", "ชิกันตะซะ", "shikantaza"), "_schools": ("japanese-zen",)},
    {"slug": "huatou", **_n("huatou", "话头禅", "話頭禪", "話頭禅", "화두 참선", "thoại đầu", "ฮวาโถว", "huatou"), "_schools": ("chan", "korean")},
]
FIX_TYPES = {"academic": ["lecture"], "canon": ["commentary", "lecture"], "media": ["news", "interview"], "talk": ["documentary", "interview"],
             "chant": ["chanting"], "art": ["documentary", "lecture"], "beginner": ["story", "teaching"],
             "meditation": ["guided-meditation"], "science": ["guided-meditation", "lecture"], "care": ["teaching", "interview"]}
FIX_TYPES_DEFAULT = ["teaching", "teaching", "commentary", "commentary", "qa", "retreat", "guided-meditation"]


def _name_for(entry: dict, lang: str) -> str:
    key = "zh_Hant" if lang == "zh-Hant" else lang
    return entry.get(key) or entry.get("en") or entry["slug"]


def fixture_channels() -> list[dict]:
    out = []
    i = 0
    for prefix, tradition, category, langs in FIX_CHANNELS:
        for k, lang in enumerate(langs, 1):
            i += 1
            code = f"{prefix}{k}"
            band = "主推" if i % 3 == 1 else "收录" if i % 3 == 2 else "候补"
            c = taxonomy.classify({
                "channel_id": f"UCfx{prefix}{k:03d}{'0' * 15}".ljust(24, "0")[:24], "handle": f"@example-{code.lower()}", "name": "",
                "category": category, "language": lang, "region": "global", "tradition": tradition,
                "kind": "official" if i % 2 else "pro", "dharma": "core", "band": band,
                "score": {"主推": 88, "收录": 86 if i % 4 == 2 else 70, "候补": 52}[band],
                "subscribers": 1000 + i * 137, "video_count": 40 + i, "api_thumbnail": None,
                "why": "示例频道，只用于本地预览，不是真实频道。",
            })
            place = FIX_CHANNEL if c["content"] != "teaching" else FIX_PLACE
            c["name"] = place.get(lang, place["zh"] if lang == "zh-Hant" and "zh" in place else place["en"]).format(c=code)
            out.append(c)
    return out


def fixture_teachers(channels: list[dict]) -> list[dict]:
    rows = []
    for c in channels:
        code = c["handle"].rsplit("-", 1)[1].upper()
        rows.append({"slug": f"example-teacher-{code.lower()}", "tradition": c["tradition"], "school": c["category"], "_channel": c["channel_id"],
                     "names": {"en": f"Example Teacher {code}", "zh": f"示例法师 {code}", "zh_Hant": f"示例法師 {code}", "ja": f"サンプル法師 {code}",
                               "ko": f"예시 법사 {code}", "vi": f"Thầy Ví dụ {code}", "th": f"พระอาจารย์ตัวอย่าง {code}", "es": f"Maestro de Ejemplo {code}"}})
    rows.append({"slug": "example-scholar", "tradition": "pan", "school": "academic", "_channel": None,
                 "names": {"en": "Example Scholar", "zh": "示例学者", "zh_Hant": "示例學者", "ja": "サンプル研究者", "ko": "예시 학자", "vi": "Học giả Ví dụ", "th": "นักวิชาการตัวอย่าง", "es": "Académico de Ejemplo"}})
    return rows


def fixture_glossary(teachers: list[dict]) -> glossary.Glossary:
    clean = lambda rows: [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows]  # noqa: E731
    return glossary.Glossary(root=None, entries={"teacher": clean(teachers), "text": clean(FIX_TEXTS), "term": clean(FIX_TOPICS + FIX_PRACTICES)})


def fixture_videos(channels: list[dict], teachers: list[dict], out: Path, n_videos: int, extras: dict):
    rng = random.Random(20261104)
    now = datetime.now(timezone.utc).replace(microsecond=0)
    subs_root = out / "fixture-subs"
    if subs_root.exists():
        shutil.rmtree(subs_root)
    by_channel_teacher = {t["_channel"]: t for t in teachers if t["_channel"]}
    parts: Counter = Counter()
    series_of: dict[str, dict] = {}
    playlists: dict[str, dict] = {}
    for i in range(n_videos):
        ch = channels[i % len(channels)]
        tradition, school, content, lang = ch["tradition"], ch["school"], ch["content"], ch["language"]
        vid = f"fx{i:09d}"
        texts_here = [t for t in FIX_TEXTS if tradition in t["_in"]]
        text = rng.choice(texts_here)
        practices_here = [p for p in FIX_PRACTICES if tradition in p.get("_in", ()) or school in p.get("_schools", ())]
        topics = rng.sample(FIX_TOPICS, rng.randint(2, 3))
        ctype = rng.choice(FIX_TYPES.get(content, FIX_TYPES_DEFAULT))
        about_text = ctype in ("commentary", "chanting", "lecture") or rng.random() < 0.45
        practice = rng.choice(practices_here) if practices_here and (ctype == "guided-meditation" or rng.random() < 0.35) else None
        subject = text if about_text else topics[0]
        # about a third of the channels run a numbered course on one text
        series = series_id = playlist_id = None
        part = None
        if (i % len(channels)) % 3 == 0 and about_text and content != "chant":
            text = series_of.setdefault(ch["channel_id"], text)
            subject = text
            series = f"{_name_for(text, lang)} ({FIX_EXAMPLE.get(lang, 'example')})"
            parts[ch["channel_id"]] += 1
            part = parts[ch["channel_id"]]
            playlist_id = f"PLfx{ch['handle'].rsplit('-', 1)[1].upper()}".ljust(34, "0")
            pl = playlists.setdefault(playlist_id, {"channel_id": ch["channel_id"], "title": series, "members": []})
            pl["members"].append((vid, part - 1))
        n = part or (i % 40) + 1
        title = FIX_TITLE.get(lang, FIX_TITLE["en"]).format(x=_name_for(subject, lang), n=n)
        teacher = by_channel_teacher.get(ch["channel_id"])
        speaker = next(t for t in teachers if t["slug"] == "example-scholar") if content in ("academic", "canon") and rng.random() < 0.5 else teacher
        restricted = tradition == "vajrayana" and rng.random() < 0.12
        label = {
            "content_type": "ritual" if restricted and rng.random() < 0.5 else ctype,
            "is_commercial": False,
            "dharma_relevance": rng.choice([2, 3, 3]),
            "evergreen": rng.choices([0, 1, 2, 3], [10, 20, 35, 35])[0],
            "quality": rng.choices([0, 1, 2, 3], [5, 25, 45, 25])[0],
            "essence": rng.choices([0, 1, 2, 3], [15, 35, 30, 20])[0],
            "level": 3 if restricted else rng.choices([0, 1, 2, 3], [30, 35, 25, 10])[0],
            "restricted": restricted,
            "orig_lang": lang,
            "title_zh": FIX_TITLE["zh"].format(x=_name_for(subject, "zh"), n=n),
            "title_en": FIX_TITLE["en"].format(x=_name_for(subject, "en"), n=n),
            "summary_zh": f"这段讲了{_name_for(subject, 'zh')}（示例数据，并非真实视频）。",
            "summary_en": f"Covers {_name_for(subject, 'en')} (sample data, not a real video).",
            "teachers": [speaker["slug"]] if speaker else [],
            "texts": [text["slug"]] if about_text else [],
            "topics": [t["slug"] for t in topics],
            "practices": [practice["slug"]] if practice else [],
            "series": series,
            "series_part": part,
        }
        days = int(rng.random() ** 1.5 * 2400)   # the library is mostly not new, as a dharma archive would be
        published = now - timedelta(days=days, minutes=rng.randint(0, 1440))
        dur = rng.choice([rng.randint(600, 1800), rng.randint(1800, 3600), rng.randint(3600, 7200)])
        v = {
            "video_id": vid, "channel_id": ch["channel_id"], "title": title,
            "description": (f"[示例 / Example] 本地预览用的虚构视频，不是真实内容。Fictional video for the local preview: {ch['name']}. "
                            "Quotes ' and \" and semicolons; are here to test escaping.\n\n0:00 Intro\n5:00 Part one"),
            "published_at": published.strftime("%Y-%m-%dT%H:%M:%SZ"), "duration_sec": dur,
            "view_count": rng.randint(50, 5000), "has_caption": 1, "thumbnail": None, "live_status": "none",
            "series": series, "series_part": part, "playlist_id": playlist_id,
        }
        if i in (3, 4):  # two fake streams so /live has something locally: one live, one upcoming
            v["live_status"], v["duration_sec"] = ("live", 0) if i == 3 else ("upcoming", 0)
            v["published_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
            v["scheduled_start"] = (now + timedelta(hours=-1 if i == 3 else 30)).strftime("%Y-%m-%dT%H:%M:%SZ")
            v["actual_start"] = v["scheduled_start"] if i == 3 else None
        elif i % 25 == 7:
            v["live_status"] = "archive"
        if i < 180:     # translated titles for the /api/i18n preview
            for tl in FIX_I18N_LANGS:
                extras["video_i18n"].append([vid, tl, FIX_TITLE[tl].format(x=_name_for(subject, tl), n=n),
                                             FIX_I18N_SUMMARY[tl].format(x=_name_for(subject, tl)), "fixture", now.strftime("%Y-%m-%dT%H:%M:%SZ")])
        langs, paths = [], []
        if i < 30 or i % 20 == 0:   # local R2: the first 30 videos cover most schools and many languages
            n_lines = max(20, min(120, dur // 30))
            pool = FIX_SUBS.get(lang, FIX_SUBS["en"])
            lines, tr_lines, t = [], [], 0
            for j in range(n_lines):
                d = rng.randint(2500, 6000)
                lines.append({"s": t, "d": d, "t": pool.format(j=j + 1)})
                tr_lines.append({"s": t, "d": d, "t": FIX_SUBS["zh"].format(j=j + 1)})
                t += d + rng.randint(0, 400)
            doc = {"video_id": vid, "lang": lang, "is_auto": False, "source": "fixture", "lines": lines}
            p = subs_root / "subs" / vid / f"{lang}.json"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
            langs.append(lang)
            paths.append((p, f"subs/{vid}/{lang}.json"))
            if i % 2 == 0 and not lang.startswith("zh"):  # half of them get a zh translation in tr/
                tp = subs_root / "tr" / vid / "zh.json"
                tp.parent.mkdir(parents=True, exist_ok=True)
                tp.write_text(json.dumps({**doc, "lang": "zh", "source": "fixture-tr", "lines": tr_lines}, ensure_ascii=False), encoding="utf-8")
                paths.append((tp, f"tr/{vid}/zh.json"))
        yield v, label, langs, paths
    for pid, pl in playlists.items():
        extras["playlists"].append([pid, pl["channel_id"], pl["title"], "[示例 / Example] Fictional playlist for the local preview.",
                                    len(pl["members"]), None, None])
        for vid, pos in pl["members"]:
            extras["playlist_videos"].append([pid, vid, pos])


# ---------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=db.DB_PATH)
    ap.add_argument("--out", type=Path, default=SEED_DIR)
    ap.add_argument("--fixture", action="store_true", help="generate ~400 fictional videos when there is no database or no videos")
    ap.add_argument("--force-fixture", action="store_true", help="fixture even if real videos exist (UI work)")
    ap.add_argument("--fixture-count", type=int, default=400)
    ap.add_argument("--reset", action="store_true", help="also write 0000_reset.sql that empties every table (not video_i18n)")
    ap.add_argument("--max-file-mb", type=float, default=4.8)
    ap.add_argument("--desc-max", type=int, default=1500, help="truncate descriptions stored in D1")
    ap.add_argument("--fts-desc-max", type=int, default=600, help="description chars indexed in FTS")
    ap.add_argument("--min-entity-count", type=int, default=1)
    ap.add_argument("--glossary-dir", type=Path, help="default glossary/")
    ap.add_argument("--made-for-kids", action="store_true",
                    help="write videos.made_for_kids (needs the D1 column: ALTER TABLE videos ADD COLUMN made_for_kids INTEGER)")
    ap.add_argument("--include-mock-labels", action="store_true",
                    help="also use *-mock labels. Pipeline tests only: mock text must never reach real channels on a site")
    args = ap.parse_args()

    con = open_ro(args.db) if args.db.exists() else None
    n_videos_db = con.execute("SELECT COUNT(*) FROM videos").fetchone()[0] if con else 0
    use_fixture = args.force_fixture or (args.fixture and n_videos_db == 0)
    if con is None and not use_fixture:
        print(f"no database at {args.db} (use --fixture for the preview data)", file=sys.stderr)
        return 1
    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.sql"):
        old.unlink()

    extras: dict[str, list] = {"video_i18n": [], "playlists": [], "playlist_videos": []}
    if use_fixture:
        all_channels = fixture_channels()
        teachers = fixture_teachers(all_channels)
        gl = fixture_glossary(teachers)
        channels = all_channels
        has_excluded = False
        source = fixture_videos(channels, teachers, out, args.fixture_count, extras)
    else:
        if args.fixture:
            print(f"--fixture ignored: videos table has {n_videos_db} rows, exporting real data")
        all_channels = load_channels(con)
        has_excluded = "excluded" in columns(con, "channels")
        channels = [c for c in all_channels if not is_excluded(c)]
        gl = glossary.load(args.glossary_dir) if args.glossary_dir else glossary.load()
        source = real_videos(con, args, {c["channel_id"]: c for c in all_channels})
    n_excluded = len(all_channels) - len(channels)
    by_id = {c["channel_id"]: c for c in all_channels}

    w = SeedWriter(out, int(args.max_file_mb * 1024 * 1024))
    if args.reset:
        # video_i18n stays: it is filled at run time and costs tokens to rebuild. The videos rows go, and with them the
        # Worker's own columns (embedded_at, ai_langs): after a reset, register the R2 subtitles again
        # (POST /admin/subs/register, docs/SUBTITLES.md) or the watch pages and lists will not know them
        w.raw("reset", "-- empty every table before a full re-import\n"
              "-- (also loses videos.embedded_at and videos.ai_langs: register the R2 subtitles again afterwards)\n"
              "DELETE FROM playlist_videos;\nDELETE FROM playlists;\nDELETE FROM series;\n"
              "DELETE FROM entity_traditions;\nDELETE FROM video_entities;\nDELETE FROM entities;\n"
              "INSERT INTO video_fts(video_fts) VALUES('delete-all');\n"
              "DELETE FROM videos;\nDELETE FROM channels;\nDELETE FROM meta;\n", number=0)
    ex_sql = excluded_sql(con, all_channels) if con and not use_fixture else None
    if ex_sql:
        w.raw("excluded", ex_sql)
    rm_sql = removed_sql(con) if con and not use_fixture else None
    if rm_sql:
        w.raw("removed", rm_sql)
    ch_number = w.reserve()  # channels file is written last (needs site_videos) but sorts first

    vcols = ["video_id", "channel_id", "title", "description", "published_at", "duration_sec", "view_count",
             "has_caption", "school", "content", "layer", "band_rank", "tradition", "content_type", "is_commercial",
             "dharma_relevance", "evergreen", "quality", "essence", "level", "restricted", "orig_lang", "title_zh", "title_en",
             "summary_en", "summary_zh", "series", "series_part", "series_id", "rank_score", "rank_trad", "sub_langs", "live_status",
             "scheduled_start", "actual_start", "fts_rowid"] + (["made_for_kids"] if args.made_for_kids else [])
    mfk_counts: Counter = Counter()
    # video_fts is contentless (site migration 0008): no video_id column; its rowid is fts_rowid(video_id), also on videos
    fcols = ["rowid", "title", "description", "summary_en", "summary_zh", "title_zh", "title_en", "entities"]
    site_videos: Counter = Counter()
    video_ids: set[str] = set()
    ent: dict[tuple[str, str], dict] = {}   # (type, slug) -> {"names": Counter, "count": n, "traditions": Counter}
    series: dict[str, dict] = {}
    lang_stats: dict[str, dict] = {}
    trad_stats: dict[str, dict] = {}
    manifest: list[tuple[Path, str]] = []
    # excluded teachers (channels/excluded-teachers.jsonl): their talks on any channel are not exported, and no video
    # links to their pages (pipeline/fixup_sync.py excluded-teachers applies the same rule to a seeded D1)
    ex_teachers = [] if use_fixture else excluded_teachers.load()
    ex_keys = excluded_teachers.entity_keys(ex_teachers)
    ex_skipped: Counter = Counter()
    essence_capped = 0
    n = 0
    for v, label, langs, paths in source:
        ch = by_id[v["channel_id"]]
        lab = label or {}
        desc = (v.get("description") or "")[: args.desc_max]
        if ex_teachers:
            names = lab.get("teachers") or []
            names = [names] if isinstance(names, str) else names
            linked = {ex_keys[("teacher", s)] for s in (gl.resolve("teachers", x.strip()[:120]) or slugify(x.strip()[:120])
                                                        for x in names if isinstance(x, str) and x.strip()) if ("teacher", s) in ex_keys}
            hit = excluded_teachers.talk_of(ex_teachers, v.get("title"), desc, linked, ch.get("api_title") or ch.get("name"))
            if hit:
                ex_skipped[hit[0]] += 1
                continue
        orig = spoken_lang(lab, v, ch)
        cap = capped_essence(lab, v.get("duration_sec"), v.get("title"), orig)
        if cap != as_int(lab.get("essence")):
            lab = {**lab, "essence": cap}       # stored essence and rank_score both use the capped value
            essence_capped += 1
        band_rank = BAND_RANK.get(ch.get("band") or "", 3)
        score = rank_score(lab, band_rank)
        tradition = ch.get("tradition")
        series_name, series_key = v.get("series"), None
        if series_name:
            series_key = series_id_of(v["channel_id"], series_name)
            s = series.setdefault(series_key, {"channel_id": v["channel_id"], "title": series_name, "n": 0, "rank": 0,
                                               "tradition": tradition, "langs": Counter(), "cover": None, "first": None, "last": None,
                                               "sec": 0, "playlist_id": v.get("playlist_id"), "parts": set()})
            s["n"] += 1
            s["rank"] = max(s["rank"], score)
            s["langs"][orig] += 1
            s["sec"] += as_int(v.get("duration_sec")) or 0
            pub, part = v.get("published_at"), as_int(v.get("series_part"))
            if part is not None:
                s["parts"].add(part)
            s["first"] = min(x for x in (s["first"], pub) if x) if (s["first"] or pub) else None
            s["last"] = max(x for x in (s["last"], pub) if x) if (s["last"] or pub) else None
            sort_key = (part if part is not None else 10**6, pub or "")
            if s["cover"] is None or sort_key < s["cover"][0]:
                s["cover"] = (sort_key, v["video_id"])
        w.add("videos", vcols, [
            v["video_id"], v["channel_id"], v.get("title"), desc, v.get("published_at"), as_int(v.get("duration_sec")),
            as_int(v.get("view_count")), as_int(v.get("has_caption")), ch.get("school"), ch.get("content"), ch.get("layer"),
            band_rank, tradition, lab.get("content_type"), as_bool_int(lab.get("is_commercial")),
            as_int(lab.get("dharma_relevance")), as_int(lab.get("evergreen")), as_int(lab.get("quality")),
            as_int(lab.get("essence")), as_int(lab.get("level")), as_bool_int(lab.get("restricted")) or 0, orig,
            lab.get("title_zh") or None, lab.get("title_en") or None,
            lab.get("summary_en") or None, lab.get("summary_zh") or None,
            series_name, as_int(v.get("series_part")), series_key, score, score + taxonomy.LAYER_BOOST.get(ch.get("layer"), 0), ",".join(langs) or None,
            v.get("live_status") or "none", v.get("scheduled_start"), v.get("actual_start"), fts_rowid(v["video_id"]),
        ] + ([as_int(v.get("made_for_kids"))] if args.made_for_kids else []))
        mfk_counts[{1: "yes", 0: "no"}.get(as_int(v.get("made_for_kids")), "unknown")] += 1
        fts_names: list[str] = []
        seen_ent = set()
        for key, etype in ENTITY_KEYS.items():
            vals = lab.get(key) or []
            if isinstance(vals, str):
                vals = [vals]
            for name in vals:
                if not isinstance(name, str) or not name.strip():
                    continue
                name = name.strip()[:120]
                slug = gl.resolve(key, name) or slugify(name)
                if etype == "teacher" and slug:
                    slug = data_rules.teacher_slug(slug)    # bare titles dropped, aliases merged (fixup_final.py entities)
                if not slug or (etype, slug) in seen_ent or (etype, slug) in ex_keys:
                    continue
                seen_ent.add((etype, slug))
                e = ent.setdefault((etype, slug), {"names": Counter(), "count": 0, "traditions": Counter()})
                e["names"][name] += 1
                e["count"] += 1
                e["traditions"][tradition or "pan"] += 1
                w.add("video_entities", ["type", "slug", "video_id", "rank_score"], [etype, slug, v["video_id"], score])
                names = gl.names(GLOSSARY_KIND[etype], slug)
                fts_names += [x for lang_key, x in names.items() if lang_key not in ("wylie",)] or [name]
        w.add("video_fts", fcols, [
            fts_rowid(v["video_id"]), fts_split(v.get("title")),
            fts_split(desc[: args.fts_desc_max]), fts_split(lab.get("summary_en")), fts_split(lab.get("summary_zh")),
            fts_split(lab.get("title_zh")), fts_split(lab.get("title_en")),
            fts_split(" ".join(dict.fromkeys(fts_names))[:FTS_ENTITY_CHARS]),
        ])
        manifest.extend(paths)
        site_videos[v["channel_id"]] += 1
        video_ids.add(v["video_id"])
        ls = lang_stats.setdefault(orig or "und", {"videos": 0, "channels": set()})
        ls["videos"] += 1
        ls["channels"].add(v["channel_id"])
        ts = trad_stats.setdefault(tradition or "pan", {"videos": 0, "channels": set()})
        ts["videos"] += 1
        ts["channels"].add(v["channel_id"])
        n += 1
        if n % 50_000 == 0:
            print(f"  … {n} videos", flush=True)

    # entities (counts known now). Entities under --min-entity-count are dropped; their
    # video_entities rows stay harmless (pages join through entities).
    ecols = ["type", "slug", "name", "names", "search", "gloss_zh", "gloss_en", "note", "tradition", "school", "years", "count", "n_traditions"]
    for (etype, slug), e in sorted(ent.items(), key=lambda kv: -kv[1]["count"]):
        if e["count"] < args.min_entity_count:
            continue
        kind = GLOSSARY_KIND[etype]
        names = gl.names(kind, slug)
        written = e["names"].most_common(1)[0][0]
        display = names.get("en") or names.get("zh") or written
        terms = list(dict.fromkeys([slug, *names.values(), *gl.aliases(kind, slug), *e["names"]]))
        tradition = gl.field(kind, slug, "tradition")
        if not tradition and etype in ("teacher", "text"):  # outside the glossary: where its videos are
            tradition = majority_tradition(e["traditions"])
        w.add("entities", ecols, [
            etype, slug, display, json.dumps(names, ensure_ascii=False) if names else None, " ".join(terms).lower(),
            gl.field(kind, slug, "gloss_zh"), gl.field(kind, slug, "gloss_en"), gl.field(kind, slug, "note"),
            tradition, gl.field(kind, slug, "school"), gl.field(kind, slug, "years"),
            e["count"], len(e["traditions"]),
        ])
        for tradition, count in e["traditions"].items():
            w.add("entity_traditions", ["type", "slug", "tradition", "count"], [etype, slug, tradition, count])

    scols = ["series_id", "channel_id", "title", "n_videos", "rank_score", "tradition", "orig_lang", "cover_video_id",
             "first_published", "last_published", "total_sec", "playlist_id"]
    # a series named only for its format ("Dharma Talk", "法会") and not one session in parts: not a series; its videos
    # are detached after every video file (data_rules.detach_series; pipeline/fixup_final.py series does the same)
    detached = {sid for sid, s in series.items()
                if data_rules.detach_series(s["title"], s["n"], s["first"], s["last"], len(s["parts"]), bool(s["playlist_id"]))}
    for sid, s in series.items():
        if sid in detached:
            continue
        w.add("series", scols, [sid, s["channel_id"], s["title"], s["n"], s["rank"], s["tradition"],
                                s["langs"].most_common(1)[0][0], s["cover"][1], s["first"], s["last"], s["sec"], s["playlist_id"]])

    if use_fixture:
        for row in extras["playlists"]:
            w.add("playlists", PLAYLIST_COLS, row)
        for row in extras["playlist_videos"]:
            w.add("playlist_videos", PLAYLIST_VIDEO_COLS, row)
        for row in extras["video_i18n"]:
            w.add("video_i18n", ["video_id", "lang", "title", "summary", "model", "created_at"], row)
    else:
        export_playlists(con, w, video_ids, {c["channel_id"] for c in channels})

    ccols = ["channel_id", "handle", "name", "school", "content", "layer", "category", "language", "region", "tradition", "kind", "dharma", "band",
             "band_rank", "score", "subscribers", "video_count", "site_videos", "api_thumbnail", "why"]
    for c in channels:
        w.add("channels", ccols, [
            c["channel_id"], c.get("handle"), c.get("api_title") or c.get("name"), c.get("school"), c.get("content"), c.get("layer"), c.get("category"),
            c.get("language"), c.get("region"), c.get("tradition"), c.get("kind"), c.get("dharma"), c.get("band"),
            BAND_RANK.get(c.get("band") or "", 3), as_int(c.get("score")),
            # YouTube API values only (channels.list): the old subscribers / video_count columns were scraped from
            # YouTube's pages by verify_channels.py, which the API policies forbid (compliance audit P0-1)
            as_int(c.get("api_subscribers")), as_int(c.get("api_video_count")),
            site_videos.get(c["channel_id"], 0), c.get("api_thumbnail"), c.get("why"),
        ], number=ch_number)

    def stats_json(stats: dict) -> str:
        return json.dumps({k: {"videos": x["videos"], "channels": len(x["channels"])} for k, x in stats.items()}, ensure_ascii=False)

    exported_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    # fixture=1 shows the site's sample-data banner and makes seed-remote.sh refuse; mock labels count as sample data
    for k, val in {"exported_at": exported_at, "fixture": "1" if use_fixture or args.include_mock_labels else "0", "videos": str(n),
                   "channels": str(len(channels)), "entities": str(len(ent)), "series": str(len(series) - len(detached)),
                   "language_stats": stats_json(lang_stats), "tradition_stats": stats_json(trad_stats)}.items():
        w.add("meta", ["key", "value"], [k, val])
    w.close()
    if detached:    # numbered after every other file, so it runs after the last video insert
        ids = sorted(detached)
        w.raw("generic_series", "-- series named only for their format: videos detached (data_rules.detach_series)\n" + "".join(
            f"UPDATE videos SET series = NULL, series_part = NULL, series_id = NULL WHERE series_id IN ({g});\n"
            f"DELETE FROM series WHERE series_id IN ({g});\n"       # a re-export without the reset file
            for g in (",".join(sql_lit(x) for x in ids[i:i + 300]) for i in range(0, len(ids), 300))))

    if con and not use_fixture:
        manifest.extend(translation_paths(con))
    with (out / "r2_manifest.txt").open("w", encoding="utf-8") as f:
        f.write("# local file (relative to repo root)\tR2 key in the SUBS bucket. *.gz = gzip bytes; "
                "the Worker decompresses on read.\n")
        for src, key in manifest:
            try:
                rel = src.resolve().relative_to(ROOT)
            except ValueError:
                rel = src
            f.write(f"{rel}\t{key}\n")

    total = sum(p.stat().st_size for p in w.files)
    print(f"exported {'FIXTURE ' if use_fixture else ''}{n} videos, {len(channels)} channels, "
          f"{len(ent)} entities, {len(series)} series, {len(manifest)} R2 objects")
    print(f"  {len(w.files)} SQL files, {total / 1e6:.1f} MB -> {out}")
    print("  spoken languages: " + ", ".join(f"{k} {x['videos']}" for k, x in sorted(lang_stats.items(), key=lambda kv: -kv[1]["videos"])))
    print("  traditions: " + ", ".join(f"{k} {x['videos']}" for k, x in sorted(trad_stats.items(), key=lambda kv: -kv[1]["videos"])))
    skipped = getattr(real_videos, "skipped", None)
    if skipped and not use_fixture:
        print(f"  skipped by labels: {skipped['label']}, unknown channel: {skipped['channel']}, "
              f"excluded channels' videos: {skipped['excluded']}, not embeddable: {skipped['not_embeddable']}, "
              f"live rows without status (stale; run pull_videos.py --refresh-live): {skipped['live_unknown']}")
        print(f"  essence capped at 1 (ritual/chanting/news, clips < 2 min, 6 h+ recordings): {essence_capped}")
        print(f"  generic-named series detached (data_rules.detach_series): {len(detached)}")
        print("  excluded teachers' talks (channels/excluded-teachers.jsonl): "
              + (", ".join(f"{k} {v}" for k, v in ex_skipped.most_common()) or "none"))
        lc = getattr(real_videos, "live_counts", {})
        print("  live_status: " + ", ".join(f"{k} {lc.get(k, 0)}" for k in ("live", "upcoming", "archive", "none")))
        print(f"  made_for_kids: yes {mfk_counts['yes']}, no {mfk_counts['no']}, not looked up {mfk_counts['unknown']}"
              + ("" if args.made_for_kids else " (not written to D1; --made-for-kids once the D1 column exists)")
              + (f"  ← run pull_videos.py --refresh-stale 25 first" if mfk_counts["unknown"] else ""))
        if rm_sql:
            print(f"  removed on YouTube (DELETEs in *_removed.sql): {rm_sql.splitlines()[0].split()[1]} videos")
    if not use_fixture:
        print(f"  channels: {len(channels)} exported" + (f", {n_excluded} excluded (DELETEs in *_excluded.sql)"
              if has_excluded else " (no channels.excluded column yet)"))
    if n == 0 and not use_fixture:
        print("  note: videos table is empty; run with --fixture to generate local test videos")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
