#!/usr/bin/env python3
"""A. pull_videos.py — pull every channel's video list from the YouTube Data API v3 into data/dharmatube.db.

Stdlib only. Resumable (Ctrl-C any time, rerun to continue) and quota-aware (10,000 units/day, resets 00:00 PT).
Only channels.list / playlistItems.list / videos.list / playlists.list are used (1 unit each). search.list is never called.

The daily cap defaults to 3000 units, a cautious share of the day's 10,000 that leaves room for anything else drawing
on the same key. quota_log only sees this script's own use, so raise --daily-cap (9800 uses nearly the whole day)
only when nothing else uses the key.

  Step 1  channels.list  (50 per call)  → channels.api_* + uploads_playlist
  Step 2  playlistItems.list on UULF<id> (long-form uploads, no Shorts); 404 → fall back to UU<id> + duration filter.
          next_page_token is saved after every page; pull_status pending → listing → listed.
  Step 3  videos.list (50 per call, batched across channels) → full video fields; detail_fetched=1;
          a channel whose videos are all detailed → pull_status done.
  Step 4  主推 channels only, after the listing above is finished for the selection:
          playlists.list → playlists; playlistItems.list on each playlist with 2–500 items → playlist_videos
          (export_d1.py uses them to detect lecture series). Page tokens saved, same quota handling.
          --no-playlists skips this; --playlists-only runs just this.

Usage
  python3 pipeline/pull_videos.py --status
  python3 pipeline/pull_videos.py --band 主推 --loop          # run until 主推 is finished, sleeping across PT days
  python3 pipeline/pull_videos.py --loop                      # everything (主推 → 收录 → 候补)
  python3 pipeline/pull_videos.py --channel UCxxxx [--channel UCyyyy]
  python3 pipeline/pull_videos.py --since-days 3              # incremental (daily cron): new uploads of done channels
  python3 pipeline/pull_videos.py --refresh-live              # re-check live/upcoming rows only (1 unit per 50), then exit
  python3 pipeline/pull_videos.py --refresh-stale 25 --loop    # 30-day rule: re-fetch rows older than 25 days, oldest first
  python3 pipeline/pull_videos.py --refresh-licence 0 --licence-essence 3   # Creative Commons lookup, essence-3 talks only
  python3 pipeline/pull_videos.py --refresh-licence 0 --loop --daily-cap 9800   # every row without a licence, by priority
  python3 pipeline/pull_videos.py --playlists-only            # 主推 playlists and their membership only
  python3 pipeline/pull_videos.py --playlists-only --refresh-playlists   # the same, from scratch

The API key is read only from $DHARMATUBE_YOUTUBE_API_KEY and sent as the X-Goog-Api-Key header (never in a URL, log
or error). There is no fallback to a generic $YOUTUBE_API_KEY, so this pull can never spend another project's quota.
"""
from __future__ import annotations

import argparse
import gzip
import http.client
import json
import logging
import math
import os
import random
import re
import signal
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402

API = "https://www.googleapis.com/youtube/v3/"
MEDIA_CAP = 1000          # content=media channels (Buddhist TV / news): list only the newest this many
PT = ZoneInfo("America/Los_Angeles")
LOG_PATH = db.DATA / "pull.log"
BATCH = 50
DEFAULT_DAILY_CAP = 3000          # a cautious share of the 10,000 daily units; see the module docstring
PLAYLIST_BAND = "主推"
PLAYLIST_MIN_ITEMS, PLAYLIST_MAX_ITEMS = 2, 500   # outside this: not a series, membership not worth the units
CAP_ITEMS = 20000                 # uploads playlists stop at ~20k items
MAX_HTTP_RETRIES = 6              # 429 / 5xx / rate-limit 403
MAX_NET_RETRIES = 10              # connection errors, timeouts, truncated bodies
EXHAUSTED_REASONS = {"quotaExceeded", "dailyLimitExceeded"}
RATE_REASONS = {"rateLimitExceeded", "userRateLimitExceeded"}
FATAL_REASONS = {"keyInvalid", "keyExpired", "accessNotConfigured", "ipRefererBlocked", "forbidden_key"}

log = logging.getLogger("pull")


# ───────────────────────── helpers ─────────────────────────

def setup_logging() -> None:
    log.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(message)s", "%Y-%m-%d %H:%M:%S %Z")
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    for h in (logging.FileHandler(LOG_PATH, encoding="utf-8"), logging.StreamHandler(sys.stdout)):
        h.setFormatter(fmt)
        log.addHandler(h)


_KEY = ""


def redact(s: object) -> str:
    """Strip any key= parameter and the literal key value from text before it is logged or raised."""
    t = re.sub(r"(?i)\b(key=)[^&\s\"']+", r"\1***", str(s))
    if _KEY:
        t = t.replace(_KEY, "***")
    return t


def pt_day() -> str:
    return datetime.now(PT).strftime("%Y-%m-%d")


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def to_int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


_DUR = re.compile(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$")


def parse_duration(s: str | None) -> int | None:
    """ISO 8601 duration (PT1H2M3S, P1DT2H, P0D) → seconds."""
    if not s:
        return None
    m = _DUR.match(s)
    if not m:
        return None
    w, d, h, mi, se = m.groups()
    return (int(w or 0) * 604800 + int(d or 0) * 86400 + int(h or 0) * 3600 + int(mi or 0) * 60
            + int(float(se or 0)))


def best_thumb(th: dict | None) -> str | None:
    th = th or {}
    for k in ("maxres", "standard", "high", "medium", "default"):
        if k in th and th[k].get("url"):
            return th[k]["url"]
    return None


def migrate(con: sqlite3.Connection) -> None:
    """Columns this script needs beyond db.SCHEMA (to be merged into db.py)."""
    want = {
        "channels": [("list_source", "TEXT"),        # playlist prefix being/been listed: UULF | UULV | UU
                     ("playlists_status", "TEXT NOT NULL DEFAULT 'pending'"),  # pending | listing | done | error
                     ("playlists_token", "TEXT"),    # saved playlists.list page token
                     ("api_description", "TEXT")],   # snippet.description (contact routes for outreach); same 30-day rule
        "videos": [("list_source", "TEXT"),          # where the row came from: UULF | UULV | UU
                   ("embeddable", "INTEGER"),        # status.embeddable — the site plays via iframe
                   ("made_for_kids", "INTEGER"),     # status.madeForKids 1/0, NULL = not looked up yet (policy III.E.4.j)
                   ("license", "TEXT"),              # status.license: youtube | creativeCommon, NULL = not looked up yet
                   ("live_broadcast", "TEXT"),       # snippet.liveBroadcastContent: none | live | upcoming
                   ("scheduled_start", "TEXT"),      # liveStreamingDetails.scheduledStartTime (streams/premieres)
                   ("actual_start", "TEXT")],        # liveStreamingDetails.actualStartTime (set once it went live)
    }
    for table, cols in want.items():
        have = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        for name, typ in cols:
            if name not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {name} {typ}")
    # --refresh-stale walks videos oldest-fetched first; one-off build of a few seconds on a large table
    con.execute("CREATE INDEX IF NOT EXISTS idx_videos_fetched ON videos(fetched_at)")
    con.commit()


# ───────────────────────── API client ─────────────────────────

class QuotaExhausted(Exception):
    pass


class ApiError(Exception):
    def __init__(self, status: int, reason: str, message: str, endpoint: str):
        self.status, self.reason, self.endpoint = status, reason, endpoint
        super().__init__(redact(f"{endpoint}: HTTP {status} {reason}: {message}"))


class YouTube:
    def __init__(self, con: sqlite3.Connection, key: str, daily_cap: int):
        self.con, self.key, self.cap = con, key, daily_cap
        self.day = pt_day()
        self.run_units = 0

    # quota bookkeeping (shared through quota_log so several processes stay consistent)
    def usage(self, day: str | None = None):
        r = self.con.execute("SELECT units, calls, note FROM quota_log WHERE day=?", (day or pt_day(),)).fetchone()
        return (r["units"], r["calls"], r["note"]) if r else (0, 0, None)

    def exhausted(self) -> bool:
        units, _, note = self.usage()
        return units + 1 > self.cap or note == "exhausted"

    def _roll_day(self) -> None:
        d = pt_day()
        if d != self.day:
            u, c, _ = self.usage(self.day)
            log.info(f"quota day {self.day} PT closed: {u} units, {c} calls")
            self.day = d

    def _charge(self, units: int = 1) -> None:
        self._roll_day()
        self.con.execute(
            "INSERT INTO quota_log(day, units, calls) VALUES(?,?,1) "
            "ON CONFLICT(day) DO UPDATE SET units=units+excluded.units, calls=calls+1",
            (self.day, units))
        self.con.commit()
        self.run_units += units

    def _mark_exhausted(self) -> None:
        self.con.execute("INSERT INTO quota_log(day, note) VALUES(?, 'exhausted') "
                         "ON CONFLICT(day) DO UPDATE SET note='exhausted'", (pt_day(),))
        self.con.commit()

    @staticmethod
    def _sleep_backoff(attempt: int, cap: float = 300.0) -> float:
        d = min(cap, 2.0 * (2 ** attempt)) * random.uniform(0.5, 1.5)
        time.sleep(d)
        return d

    def get(self, endpoint: str, **params) -> dict:
        url = API + endpoint + "?" + urllib.parse.urlencode(params)   # no key in the URL
        headers = {"X-Goog-Api-Key": self.key, "Accept-Encoding": "gzip",
                   "User-Agent": "dharmatube-pull/1.0 (gzip)", "Accept": "application/json"}
        http_tries = net_tries = 0
        while True:
            if self.exhausted():
                raise QuotaExhausted()
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=40) as r:
                    body = r.read()
                    gz = (r.headers.get("Content-Encoding") or "").lower() == "gzip"
                self._charge()
                if gz:
                    body = gzip.decompress(body)
                return json.loads(body)
            except urllib.error.HTTPError as e:
                self._charge()
                try:
                    raw = e.read()
                    if (e.headers.get("Content-Encoding") or "").lower() == "gzip":
                        raw = gzip.decompress(raw)
                    err = json.loads(raw).get("error", {})
                except Exception:
                    err = {}
                errs = err.get("errors") or [{}]
                reason = errs[0].get("reason") or (err.get("status") or "")
                msg = err.get("message") or e.reason or ""
                code = e.code
                if code == 403 and reason in EXHAUSTED_REASONS:
                    self._mark_exhausted()
                    raise QuotaExhausted() from None
                if code == 429 or code >= 500 or (code == 403 and reason in RATE_REASONS):
                    if http_tries >= MAX_HTTP_RETRIES:
                        raise ApiError(code, reason, msg, endpoint) from None
                    d = self._sleep_backoff(http_tries)
                    http_tries += 1
                    log.info(redact(f"  {endpoint} HTTP {code} {reason}; retry {http_tries}/{MAX_HTTP_RETRIES} after {d:.0f}s"))
                    continue
                raise ApiError(code, reason, msg, endpoint) from None
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, EOFError) as e:
                # network trouble, timeouts, truncated gzip/json; no HTTP response → not charged
                if net_tries >= MAX_NET_RETRIES:
                    raise ApiError(0, "network", type(e).__name__ + ": " + redact(e), endpoint) from None
                d = self._sleep_backoff(net_tries)
                net_tries += 1
                log.info(redact(f"  {endpoint} network error {type(e).__name__}; retry {net_tries}/{MAX_NET_RETRIES} after {d:.0f}s"))


# ───────────────────────── step 1: channels.list ─────────────────────────

def refresh_channels(yt: YouTube, con: sqlite3.Connection, ids: list[str]) -> None:
    for chunk in chunks(ids, BATCH):   # brandingSettings rides along in the same call (1 unit whatever the parts)
        data = yt.get("channels", part="snippet,statistics,contentDetails,brandingSettings", id=",".join(chunk))
        now = db.now_iso()
        seen = set()
        for it in data.get("items", []):
            cid = it["id"]
            seen.add(cid)
            sn, st, cd = it.get("snippet", {}), it.get("statistics", {}), it.get("contentDetails", {})
            uploads = (cd.get("relatedPlaylists") or {}).get("uploads") or ("UU" + cid[2:])
            desc = sn.get("description") or ((it.get("brandingSettings") or {}).get("channel") or {}).get("description")
            con.execute(
                """UPDATE channels SET api_title=?, api_subscribers=?, api_video_count=?, api_view_count=?,
                     api_country=?, api_thumbnail=?, api_fetched_at=?, uploads_playlist=?, api_description=?
                   WHERE channel_id=?""",
                (sn.get("title"), None if st.get("hiddenSubscriberCount") else to_int(st.get("subscriberCount")),
                 to_int(st.get("videoCount")), to_int(st.get("viewCount")), sn.get("country"),
                 best_thumb(sn.get("thumbnails")), now, uploads, desc or "", cid))
            if uploads != "UU" + cid[2:]:
                log.info(f"  note: {cid} uploads playlist is {uploads} (expected UU{cid[2:]})")
        for cid in chunk:
            if cid not in seen:      # terminated/hidden: drop the stored API data as well (30-day rule)
                con.execute("UPDATE channels SET pull_status='error', pull_error='channelNotFound', api_fetched_at=?, "
                            "api_title=NULL, api_subscribers=NULL, api_video_count=NULL, api_view_count=NULL, "
                            "api_country=NULL, api_thumbnail=NULL, api_description=NULL WHERE channel_id=?", (now, cid))
                log.info(f"  channel {cid} not returned by channels.list → error channelNotFound")
        con.commit()


# ───────────────────────── step 3: videos.list ─────────────────────────

def pending_count(con: sqlite3.Connection) -> int:
    return con.execute("SELECT COUNT(*) FROM videos WHERE detail_fetched=0").fetchone()[0]


# liveStreamingDetails rides along in the same videos.list call (1 unit per call whatever the parts).
VIDEO_PARTS = "snippet,contentDetails,statistics,status,liveStreamingDetails"


def detail_batch(yt: YouTube, con: sqlite3.Connection) -> int:
    rows = con.execute("SELECT video_id, channel_id, list_source FROM videos WHERE detail_fetched=0 "
                       "ORDER BY rowid LIMIT ?", (BATCH,)).fetchall()
    if not rows:
        return 0
    data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in rows))
    apply_details(con, rows, data)
    return len(rows)


# A video videos.list no longer returns (deleted, private, blocked) keeps only its ids and these flags; everything
# else the API gave us is cleared (YouTube API policy III.E.4: refresh or delete within 30 days). export_d1.py drops
# privacy='missing' rows and writes DELETEs for them, so a non --reset import removes them from D1 too.
CLEAR_MISSING = ("privacy='missing', title=NULL, description=NULL, tags=NULL, thumbnail=NULL, view_count=NULL, "
                 "like_count=NULL, comment_count=NULL, default_language=NULL, default_audio_language=NULL, "
                 "category_id=NULL, has_caption=NULL, licensed=NULL, embeddable=NULL, made_for_kids=NULL, license=NULL")
VIDEO_LICENSES = ("youtube", "creativeCommon")   # status.license values the API documents; anything else is stored as NULL


def apply_details(con: sqlite3.Connection, rows: list, data: dict) -> None:
    """Write one videos.list response into the rows it was asked for (missing ids → privacy 'missing', data cleared)."""
    got = {it["id"]: it for it in data.get("items", [])}
    now = db.now_iso()
    for r in rows:
        it = got.get(r["video_id"])
        if not it:
            con.execute(f"UPDATE videos SET {CLEAR_MISSING}, detail_fetched=1, fetched_at=?, updated_at=? "
                        "WHERE video_id=?", (now, now, r["video_id"]))
            continue
        sn, cd, st, ss = it.get("snippet", {}), it.get("contentDetails", {}), it.get("statistics", {}), it.get("status", {})
        lsd = it.get("liveStreamingDetails") or {}
        dur = parse_duration(cd.get("duration"))
        lbc = sn.get("liveBroadcastContent") or "none"
        live = 1 if (lbc != "none" or dur == 0) else 0
        short = 0
        if r["list_source"] == "UU" and dur and not live:
            text = ((sn.get("title") or "") + " " + (sn.get("description") or "")).lower()
            short = 1 if (dur <= 60 or (dur <= 180 and "#shorts" in text)) else 0
        con.execute(
            """UPDATE videos SET title=?, description=?, published_at=?, duration_sec=?, is_short=?, is_live=?,
                 view_count=?, like_count=?, comment_count=?, tags=?, category_id=?, default_language=?,
                 default_audio_language=?, has_caption=?, thumbnail=COALESCE(?, thumbnail), privacy=?, licensed=?,
                 embeddable=?, live_broadcast=?, scheduled_start=?, actual_start=?, made_for_kids=?, license=?,
                 detail_fetched=1, fetched_at=?, updated_at=? WHERE video_id=?""",
            (sn.get("title"), sn.get("description"), sn.get("publishedAt"), dur, short, live,
             to_int(st.get("viewCount")), to_int(st.get("likeCount")), to_int(st.get("commentCount")),
             json.dumps(sn.get("tags") or [], ensure_ascii=False), to_int(sn.get("categoryId")),
             sn.get("defaultLanguage"), sn.get("defaultAudioLanguage"),
             1 if cd.get("caption") == "true" else 0, best_thumb(sn.get("thumbnails")), ss.get("privacyStatus"),
             1 if cd.get("licensedContent") else 0,
             None if ss.get("embeddable") is None else (1 if ss.get("embeddable") else 0),
             lbc, lsd.get("scheduledStartTime"), lsd.get("actualStartTime"),
             None if ss.get("madeForKids") is None else (1 if ss.get("madeForKids") else 0),
             ss.get("license") if ss.get("license") in VIDEO_LICENSES else None,
             now, now, r["video_id"]))
    cids = sorted({r["channel_id"] for r in rows})
    con.executemany(
        """UPDATE channels SET pull_status='done' WHERE channel_id=? AND pull_status='listed'
             AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.channel_id=channels.channel_id AND v.detail_fetched=0)""",
        [(c,) for c in cids])
    con.commit()


def refresh_live(yt: YouTube, con: sqlite3.Connection) -> int:
    """--refresh-live: re-run videos.list for rows that are (or were last seen) live/upcoming, 50 per call.
    Rows detailed before the live columns existed only have is_live=1, so they are included too.
    A stream that has ended comes back as liveBroadcastContent=none with a real duration → is_live 0 (archive)."""
    rows = con.execute(
        """SELECT video_id, channel_id, list_source FROM videos
           WHERE detail_fetched=1 AND (is_live=1 OR live_broadcast IN ('live','upcoming'))
             AND COALESCE(privacy, '') != 'missing'
           ORDER BY COALESCE(scheduled_start, published_at) DESC""").fetchall()
    calls = math.ceil(len(rows) / BATCH)
    log.info(f"refresh-live: {len(rows)} live/upcoming rows → {calls} videos.list calls ({calls} units)")
    done = 0
    for chunk in chunks(rows, BATCH):
        data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in chunk))
        apply_details(con, chunk, data)
        done += len(chunk)
    a = con.execute("""SELECT SUM(live_broadcast='live') l, SUM(live_broadcast='upcoming') u,
                         SUM(is_live=1 AND COALESCE(privacy,'') != 'missing') still FROM videos""").fetchone()
    log.info(f"refresh-live: refreshed {done} rows | now live {a['l'] or 0} | upcoming {a['u'] or 0} | "
             f"still flagged is_live {a['still'] or 0} (the rest ended → archive, or were removed)")
    return done


STALE_STATUS_DAYS = 25   # --status counts rows older than this (refresh well before the 30-day limit)
# rows --refresh-stale re-fetches: detailed, not already gone, and old or without made_for_kids.
# made_for_kids IS NULL only counts for rows not touched in this run (run_start), so a video the API answers without
# status.madeForKids is asked once per run instead of in an endless loop.
STALE_VIDEOS = ("detail_fetched=1 AND COALESCE(privacy,'') != 'missing' AND (fetched_at IS NULL OR fetched_at < :cutoff "
                "OR (made_for_kids IS NULL AND fetched_at < :run_start))")


def cutoff_iso(days: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")


def refresh_stale(yt: YouTube, con: sqlite3.Connection, days: int, run_start: str) -> int:
    """--refresh-stale DAYS. YouTube API Developer Policies III.E.4: stored API data must be refreshed or deleted
    within 30 calendar days; III.E.4.j: the Made for Kids status of every embedded video must be looked up.

    1. Rows already flagged missing by an older version of this script get their stored metadata cleared (no API).
    2. channels.list (50 per unit) for channels whose api_fetched_at is older than DAYS (excluded ones too: their
       data is stored all the same). A channel no longer returned has its api_* data cleared.
    3. playlists.list by id (50 per unit) for playlists fetched more than DAYS ago; gone ones are cleared and get
       items_status 'missing' (export_d1 only exports 'done'). Membership is not re-listed here.
    4. videos.list (50 per unit) on detailed rows fetched more than DAYS ago or still without made_for_kids,
       oldest fetched_at first. Deleted/private videos come back missing and are cleared (apply_details).
    Quota: the same YouTube client and quota_log as the normal pass, so --daily-cap covers both and a second process
    shares the same cap. Raises QuotaExhausted at the cap; rerunning (or --loop) carries on where it stopped."""
    cutoff = cutoff_iso(days)
    n = con.execute(f"UPDATE videos SET {CLEAR_MISSING} WHERE privacy='missing' AND "
                    "(title IS NOT NULL OR description IS NOT NULL OR thumbnail IS NOT NULL)").rowcount
    if n:
        con.commit()
        log.info(f"refresh-stale: cleared stored metadata of {n:,} videos already flagged missing")
    chans = [r[0] for r in con.execute(
        "SELECT channel_id FROM channels WHERE api_fetched_at IS NULL OR api_fetched_at < ? ORDER BY api_fetched_at",
        (cutoff,))]
    if chans:
        log.info(f"refresh-stale: {len(chans)} channels older than {days} days ({math.ceil(len(chans) / BATCH)} units)")
        refresh_channels(yt, con, chans)
    pls = [r[0] for r in con.execute(
        "SELECT playlist_id FROM playlists WHERE items_status != 'missing' AND (fetched_at IS NULL OR fetched_at < ?) "
        "ORDER BY fetched_at", (cutoff,))]
    for chunk in chunks(pls, BATCH):
        data = yt.get("playlists", part="snippet,contentDetails", id=",".join(chunk))
        now = db.now_iso()
        got = {it["id"]: it for it in data.get("items", [])}
        for pid in chunk:
            it = got.get(pid)
            if it is None:
                con.execute("UPDATE playlists SET title=NULL, description=NULL, thumbnail=NULL, item_count=NULL, "
                            "items_status='missing', fetched_at=? WHERE playlist_id=?", (now, pid))
                continue
            sn, cd = it.get("snippet", {}), it.get("contentDetails", {})
            con.execute("UPDATE playlists SET title=?, description=?, item_count=?, thumbnail=?, fetched_at=? "
                        "WHERE playlist_id=?", (sn.get("title"), sn.get("description"), to_int(cd.get("itemCount")),
                                                best_thumb(sn.get("thumbnails")), now, pid))
        con.commit()
    if pls:
        log.info(f"refresh-stale: {len(pls)} playlists refreshed")
    done = 0
    q = {"cutoff": cutoff, "run_start": run_start}
    while True:   # one index walk per 5,000 due rows, then videos.list in chunks of 50
        due = con.execute(f"SELECT video_id, channel_id, list_source FROM videos WHERE {STALE_VIDEOS} "
                          "ORDER BY fetched_at LIMIT 5000", q).fetchall()
        if not due:
            break
        for rows in chunks(due, BATCH):
            data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in rows))
            apply_details(con, rows, data)
            done += len(rows)
        log.info(f"refresh-stale: {done:,} videos refreshed this run")
    log.info(f"refresh-stale: done, {done:,} videos refreshed; nothing older than {days} days is left")
    return done


LICENCE_TIERS = ("essence 3", "essence 2", "the rest")   # tier 0, 1, 2 of temp.licence_order
# rows --refresh-licence asks: detailed, not gone, licence never seen. fetched_at < :run_start means a row the API
# answered without status.license is asked once per run, not in an endless loop (same idea as made_for_kids above).
LICENCE_DUE = ("v.detail_fetched=1 AND COALESCE(v.privacy,'') != 'missing' AND v.license IS NULL "
               "AND (v.fetched_at IS NULL OR v.fetched_at < :run_start)")


def licence_queue(con: sqlite3.Connection, run_start: str, essence_min: int | None = None,
                  prompt_version: str = "v2") -> list[int]:
    """Build temp.licence_order(pos, video_id, tier): the due rows in priority order, essence 3 first, then essence 2,
    then everything else (lower essence or no label); longer talks first inside each tier. One pass over the labels
    (about a minute on the full DB); the walk then reads it by pos. Returns the row count per tier."""
    con.execute("DROP TABLE IF EXISTS temp.licence_order")
    con.execute("CREATE TEMP TABLE licence_order (pos INTEGER PRIMARY KEY, video_id TEXT NOT NULL, tier INTEGER NOT NULL)")
    tier = ("CASE CASE WHEN json_valid(l.json) THEN CAST(json_extract(l.json, '$.essence') AS INTEGER) END "
            "WHEN 3 THEN 0 WHEN 2 THEN 1 ELSE 2 END")
    keep = 2 if not essence_min or essence_min <= 1 else (1 if essence_min == 2 else 0)   # last tier kept
    con.execute(f"""INSERT INTO temp.licence_order (pos, video_id, tier)
        SELECT ROW_NUMBER() OVER (ORDER BY t.tier, t.dur DESC, t.video_id), t.video_id, t.tier FROM (
          SELECT v.video_id, COALESCE(v.duration_sec, 0) AS dur, {tier} AS tier
          FROM videos v LEFT JOIN labels l ON l.video_id = v.video_id AND l.prompt_version = :pv
          WHERE {LICENCE_DUE}) t WHERE t.tier <= :keep""",
                {"pv": prompt_version, "run_start": run_start, "keep": keep})
    counts = [0, 0, 0]
    for r in con.execute("SELECT tier, COUNT(*) FROM temp.licence_order GROUP BY tier"):
        counts[r[0]] = r[1]
    return counts


def refresh_licence(yt: YouTube, con: sqlite3.Connection, limit: int, run_start: str, state: dict,
                    essence_min: int | None = None) -> int:
    """--refresh-licence N. Look up status.license (Creative Commons or not) for rows that never had it, in the order of
    licence_queue(), with the same videos.list call and apply_details() write as --refresh-stale. Every row asked is
    therefore also a full 30-day refresh (made_for_kids, privacy, embeddable, stats, fetched_at); deleted/private
    videos come back missing and are cleared.
    limit = videos at most for the whole run (0 = all due); state['done'] carries the count across --loop days.
    Raises QuotaExhausted at the daily cap; rerun (or --loop) rebuilds the queue and carries on."""
    counts = licence_queue(con, run_start, essence_min)
    total = sum(counts)
    log.info(f"refresh-licence: {total:,} rows without a licence (" + ", ".join(
        f"{name} {n:,}" for name, n in zip(LICENCE_TIERS, counts) if n or essence_min is None) +
        f") ≈ {math.ceil(total / BATCH):,} units" + (f"; this run stops after {limit:,}" if limit else ""))
    state.setdefault("done", 0)
    last, tier_now, logged = 0, None, state["done"]
    while not limit or state["done"] < limit:
        take = BATCH if not limit else min(BATCH, limit - state["done"])
        rows = con.execute(f"""SELECT o.pos, o.tier, v.video_id, v.channel_id, v.list_source
            FROM temp.licence_order o JOIN videos v ON v.video_id = o.video_id
            WHERE o.pos > :last AND {LICENCE_DUE} ORDER BY o.pos LIMIT :take""",
                           {"last": last, "run_start": run_start, "take": take}).fetchall()
        if not rows:
            if tier_now is not None:
                log.info(f"refresh-licence: {LICENCE_TIERS[tier_now]} done")
            break
        data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in rows))
        apply_details(con, rows, data)
        last = rows[-1]["pos"]
        state["done"] += len(rows)
        for t in range(rows[0]["tier"] if tier_now is None else tier_now, rows[-1]["tier"]):   # tiers passed
            log.info(f"refresh-licence: {LICENCE_TIERS[t]} done ({state['done']:,} videos this run)")
        tier_now = rows[-1]["tier"]
        if state["done"] - logged >= 5000:
            logged = state["done"]
            log.info(f"refresh-licence: {state['done']:,} videos this run (now in {LICENCE_TIERS[tier_now]})")
    return state["done"]


def detail_full_batches(yt: YouTube, con: sqlite3.Connection) -> None:
    while pending_count(con) >= BATCH:
        detail_batch(yt, con)


def detail_all(yt: YouTube, con: sqlite3.Connection) -> None:
    while detail_batch(yt, con):
        pass


# ───────────────────────── step 2: playlistItems.list ─────────────────────────

def insert_items(con: sqlite3.Connection, cid: str, source: str, items: list[dict]) -> tuple[int, int]:
    """Insert minimal rows (detail_fetched=0). Returns (new rows, items already in the DB)."""
    now = db.now_iso()
    new = known = 0
    for it in items:
        sn, cd = it.get("snippet", {}), it.get("contentDetails", {})
        vid = cd.get("videoId") or (sn.get("resourceId") or {}).get("videoId")
        if not vid:
            continue
        cur = con.execute(
            """INSERT INTO videos (video_id, channel_id, title, description, published_at, thumbnail,
                 detail_fetched, list_source, fetched_at, updated_at)
               VALUES (?,?,?,?,?,?,0,?,?,?) ON CONFLICT(video_id) DO NOTHING""",
            (vid, cid, sn.get("title"), sn.get("description"), cd.get("videoPublishedAt") or sn.get("publishedAt"),
             best_thumb(sn.get("thumbnails")), source, now, now))
        if cur.rowcount == 1:
            new += 1
        else:
            known += 1
    return new, known


def sources_for(ch: sqlite3.Row, live_tab: bool) -> list[str]:
    if ch["list_source"] == "UU":
        return ["UU"]
    return ["UULF", "UULV"] if live_tab else ["UULF"]


def finish_listing(con: sqlite3.Connection, cid: str, pulled: int, err: str | None = None) -> None:
    cap = "cap20000" if pulled >= CAP_ITEMS - 50 else None
    con.execute("""UPDATE channels SET pull_status='listed', next_page_token=NULL, pulled_count=?, listed_at=?,
                     pull_error=? WHERE channel_id=?""", (pulled, db.now_iso(), err or cap, cid))
    con.execute("""UPDATE channels SET pull_status='done' WHERE channel_id=? AND NOT EXISTS
                     (SELECT 1 FROM videos v WHERE v.channel_id=? AND v.detail_fetched=0)""", (cid, cid))


def list_channel(yt: YouTube, con: sqlite3.Connection, cid: str, live_tab: bool) -> str:
    """List one channel to the end (resuming from its saved page token). Returns the final pull_status."""
    ch = con.execute("SELECT * FROM channels WHERE channel_id=?", (cid,)).fetchone()
    if ch is None or ch["pull_status"] not in ("pending", "listing"):
        return ch["pull_status"] if ch else "missing"
    name, band = ch["name"] or ch["api_title"] or cid, ch["band"] or "-"
    api_count = ch["api_video_count"]
    if ch["pull_status"] == "pending" or not ch["list_source"]:
        source, token, pulled = "UULF", None, 0
        con.execute("""UPDATE channels SET pull_status='listing', list_source='UULF', next_page_token=NULL,
                         pulled_count=0, pull_error=NULL WHERE channel_id=?""", (cid,))
        con.commit()
        resumed = ""
    else:
        source, token, pulled = ch["list_source"], ch["next_page_token"], ch["pulled_count"] or 0
        resumed = f" (resumed {source} at item {pulled})" if token or source != "UULF" else ""
    pages = new_total = 0
    per_source: dict[str, int] = {}
    bad_token_retry = False
    cap = MEDIA_CAP if ch["content"] == "media" else None   # TV and news channels: newest MEDIA_CAP only (decided 11-09)
    capped = False
    while True:
        params = {"part": "snippet,contentDetails", "playlistId": source + cid[2:], "maxResults": BATCH}
        if token:
            params["pageToken"] = token
        try:
            data = yt.get("playlistItems", **params)
        except ApiError as e:
            if e.status == 404:
                if source == "UULF":
                    if (api_count or 0) > 0:
                        log.info(f"  {name}: UULF 404 ({e.reason}) with {api_count} videos → fall back to UU + duration filter")
                        source, token = "UU", None
                        con.execute("UPDATE channels SET list_source='UU', next_page_token=NULL WHERE channel_id=?", (cid,))
                        con.commit()
                        continue
                    if live_tab:          # no long-form uploads; still check the live tab
                        source, token = "UULV", None
                        con.execute("UPDATE channels SET list_source='UULV', next_page_token=NULL WHERE channel_id=?", (cid,))
                        con.commit()
                        continue
                    finish_listing(con, cid, pulled, "empty")
                    con.commit()
                    log.info(f"{name} [{band}] no uploads (UULF 404, api videos {api_count}) → done")
                    return "done"
                if source == "UULV":      # no live streams: normal
                    break
                con.execute("UPDATE channels SET pull_status='error', pull_error=? WHERE channel_id=?",
                            (f"{source} 404 {e.reason}", cid))
                con.commit()
                log.info(f"{name} [{band}] ERROR {source} 404 {e.reason}")
                return "error"
            if e.status == 400 and e.reason == "invalidPageToken" and not bad_token_retry:
                bad_token_retry = True
                log.info(f"  {name}: page token rejected, restarting {source} from page 1 (duplicates are ignored)")
                token = None
                continue
            if e.status in (400, 403) and e.reason not in FATAL_REASONS:
                con.execute("UPDATE channels SET pull_status='error', pull_error=? WHERE channel_id=?",
                            (f"{source} {e.status} {e.reason}", cid))
                con.commit()
                log.info(f"{name} [{band}] ERROR {source} {e.status} {e.reason}")
                return "error"
            raise
        items = data.get("items", [])
        new, _known = insert_items(con, cid, source, items)
        pages += 1
        new_total += new
        pulled += len(items)
        per_source[source] = per_source.get(source, 0) + len(items)
        token = data.get("nextPageToken")
        if cap and pulled >= cap:            # uploads come newest first, so stopping here keeps the newest
            token, capped = None, True
        if token:
            con.execute("UPDATE channels SET next_page_token=?, pulled_count=? WHERE channel_id=?", (token, pulled, cid))
            con.commit()
            detail_full_batches(yt, con)
            continue
        if capped:
            break
        # this source is exhausted → next source or finished
        srcs = sources_for(ch, live_tab) if source != "UU" else ["UU"]
        nxt = srcs[srcs.index(source) + 1] if source in srcs and srcs.index(source) + 1 < len(srcs) else None
        if nxt:
            source = nxt
            con.execute("UPDATE channels SET list_source=?, next_page_token=NULL, pulled_count=? WHERE channel_id=?",
                        (nxt, pulled, cid))
            con.commit()
            continue
        break
    finish_listing(con, cid, pulled)
    con.commit()
    src_s = " ".join(f"{k}={v}" for k, v in per_source.items()) or source
    log.info(f"{name} [{band}/{ch['layer'] or '?'}] pages={pages} items={src_s} new={new_total} "
             f"total={pulled} api_videos={api_count}{resumed}")
    detail_full_batches(yt, con)
    return "listed"


def list_incremental(yt: YouTube, con: sqlite3.Connection, cid: str, since_days: int, live_tab: bool) -> None:
    """For done channels: read the newest pages until a known video_id or one older than since_days."""
    ch = con.execute("SELECT * FROM channels WHERE channel_id=?", (cid,)).fetchone()
    if ch is None or ch["pull_status"] != "done":
        return
    cutoff = (datetime.now(timezone.utc) - timedelta(days=since_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    name, band = ch["name"] or cid, ch["band"] or "-"
    pages = new_total = 0
    for source in sources_for(ch, live_tab):
        token = None
        while True:
            params = {"part": "snippet,contentDetails", "playlistId": source + cid[2:], "maxResults": BATCH}
            if token:
                params["pageToken"] = token
            try:
                data = yt.get("playlistItems", **params)
            except ApiError as e:
                if e.status == 404:
                    break
                if e.status in (400, 403) and e.reason not in FATAL_REASONS:
                    log.info(f"  {name}: incremental {source} {e.status} {e.reason} (skipped)")
                    break
                raise
            items = data.get("items", [])
            new, known = insert_items(con, cid, source, items)
            pages += 1
            new_total += new
            old = any(((it.get("contentDetails") or {}).get("videoPublishedAt") or "9") < cutoff for it in items)
            con.execute("UPDATE channels SET pulled_count=pulled_count+? WHERE channel_id=?", (new, cid))
            con.commit()
            token = data.get("nextPageToken")
            if known or old or not token:
                break
    if new_total:
        log.info(f"{name} [{band}] incremental pages={pages} new={new_total}")
    detail_full_batches(yt, con)


# ───────────────────────── step 4: playlists (主推 channels) ─────────────────────────

def list_playlists(yt: YouTube, con: sqlite3.Connection, cid: str) -> str:
    """playlists.list for one channel, resuming from its saved page token. Returns its playlists_status."""
    ch = con.execute("SELECT name, playlists_token FROM channels WHERE channel_id=?", (cid,)).fetchone()
    token, n = ch["playlists_token"], 0
    con.execute("UPDATE channels SET playlists_status='listing' WHERE channel_id=?", (cid,))
    con.commit()
    while True:
        params = {"part": "snippet,contentDetails", "channelId": cid, "maxResults": BATCH}
        if token:
            params["pageToken"] = token
        try:
            data = yt.get("playlists", **params)
        except ApiError as e:
            if e.status == 404 or (e.status in (400, 403) and e.reason not in FATAL_REASONS):
                con.execute("UPDATE channels SET playlists_status='error', playlists_token=NULL WHERE channel_id=?", (cid,))
                con.commit()
                log.info(f"  {ch['name'] or cid}: playlists {e.status} {e.reason} (skipped)")
                return "error"
            raise
        now = db.now_iso()
        for it in data.get("items", []):
            sn, cd = it.get("snippet", {}), it.get("contentDetails", {})
            con.execute(
                """INSERT INTO playlists (playlist_id, channel_id, title, description, item_count, published_at, thumbnail, fetched_at)
                   VALUES (?,?,?,?,?,?,?,?)
                   ON CONFLICT(playlist_id) DO UPDATE SET title=excluded.title, description=excluded.description,
                     item_count=excluded.item_count, thumbnail=excluded.thumbnail, fetched_at=excluded.fetched_at""",
                (it["id"], cid, sn.get("title"), sn.get("description"), to_int(cd.get("itemCount")), sn.get("publishedAt"),
                 best_thumb(sn.get("thumbnails")), now))
            n += 1
        token = data.get("nextPageToken")
        con.execute("UPDATE channels SET playlists_token=? WHERE channel_id=?", (token, cid))
        con.commit()
        if not token:
            break
    con.execute("UPDATE channels SET playlists_status='done' WHERE channel_id=?", (cid,))
    con.commit()
    log.info(f"{ch['name'] or cid} playlists: {n} this run")
    return "done"


def list_playlist_items(yt: YouTube, con: sqlite3.Connection, pid: str) -> None:
    """Membership of one playlist, resuming from its saved page token."""
    p = con.execute("SELECT items_token FROM playlists WHERE playlist_id=?", (pid,)).fetchone()
    token = p["items_token"]
    con.execute("UPDATE playlists SET items_status='listing' WHERE playlist_id=?", (pid,))
    con.commit()
    while True:
        params = {"part": "snippet,contentDetails", "playlistId": pid, "maxResults": BATCH}
        if token:
            params["pageToken"] = token
        try:
            data = yt.get("playlistItems", **params)
        except ApiError as e:
            if e.status == 404 or (e.status in (400, 403) and e.reason not in FATAL_REASONS):
                con.execute("UPDATE playlists SET items_status='error', items_error=?, items_token=NULL WHERE playlist_id=?",
                            (f"{e.status} {e.reason}", pid))
                con.commit()
                return
            raise
        for it in data.get("items", []):
            sn, cd = it.get("snippet", {}), it.get("contentDetails", {})
            vid = cd.get("videoId") or (sn.get("resourceId") or {}).get("videoId")
            if vid:
                con.execute("INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position) VALUES (?,?,?)",
                            (pid, vid, to_int(sn.get("position"))))
        token = data.get("nextPageToken")
        con.execute("UPDATE playlists SET items_token=? WHERE playlist_id=?", (token, pid))
        con.commit()
        if not token:
            break
    con.execute("UPDATE playlists SET items_status='done', items_error=NULL, items_fetched_at=? WHERE playlist_id=?", (db.now_iso(), pid))
    con.commit()


def pull_playlists(yt: YouTube, con: sqlite3.Connection, args) -> None:
    """Playlists of 主推 channels, then their membership. Raises QuotaExhausted like every other step; resumes on rerun."""
    if args.band and args.band != PLAYLIST_BAND:
        return
    q = (f"SELECT channel_id FROM channels WHERE band=? AND excluded=0 AND playlists_status IN ('pending','listing')"
         + (f" AND channel_id IN ({','.join('?' * len(args.channel))})" if args.channel else "")
         + " ORDER BY " + db.channel_priority_sql())
    channels = [r[0] for r in con.execute(q, [PLAYLIST_BAND] + (args.channel or []))]
    for cid in channels:
        list_playlists(yt, con, cid)
    con.execute("""UPDATE playlists SET items_status='skipped' WHERE items_status='pending'
                   AND (item_count IS NULL OR item_count < ? OR item_count > ?)""", (PLAYLIST_MIN_ITEMS, PLAYLIST_MAX_ITEMS))
    con.commit()
    q = """SELECT p.playlist_id FROM playlists p JOIN channels c ON c.channel_id=p.channel_id
           WHERE c.band=? AND c.excluded=0 AND p.items_status IN ('pending','listing')""" \
        + (f" AND p.channel_id IN ({','.join('?' * len(args.channel))})" if args.channel else "") \
        + " ORDER BY c.score DESC, p.channel_id, p.item_count"
    todo = [r[0] for r in con.execute(q, [PLAYLIST_BAND] + (args.channel or []))]
    for pid in todo:
        list_playlist_items(yt, con, pid)
    if channels or todo:
        log.info(f"playlists: {len(channels)} channels listed, {len(todo)} playlists' membership pulled")


# ───────────────────────── orchestration ─────────────────────────

def select_ids(con: sqlite3.Connection, args) -> list[str]:
    statuses = ["pending", "listing"] + (["done"] if args.since_days is not None else [])
    q = f"SELECT channel_id FROM channels WHERE pull_status IN ({','.join('?' * len(statuses))})"
    p: list = list(statuses)
    if args.channel:
        q += f" AND channel_id IN ({','.join('?' * len(args.channel))})"
        p += args.channel
    if args.band:
        q += " AND band=?"
        p.append(args.band)
    q += " ORDER BY " + db.channel_priority_sql()
    if args.limit_channels:
        q += " LIMIT ?"
        p.append(args.limit_channels)
    return [r[0] for r in con.execute(q, p)]


def run_pass(yt: YouTube, con: sqlite3.Connection, args) -> int:
    ids = select_ids(con, args)
    if not ids:
        detail_all(yt, con)
        return 0
    stale = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    need = [r[0] for r in con.execute(
        f"SELECT channel_id FROM channels WHERE channel_id IN ({','.join('?' * len(ids))}) "
        f"AND (api_fetched_at IS NULL {'OR api_fetched_at < ?' if args.since_days is not None else ''})",
        ids + ([stale] if args.since_days is not None else []))]
    if need:
        log.info(f"channels.list: refreshing {len(need)} channels ({math.ceil(len(need) / BATCH)} calls)")
        order = {c: i for i, c in enumerate(ids)}
        refresh_channels(yt, con, sorted(need, key=order.get))
    errors_in_a_row = 0
    for cid in ids:
        st = con.execute("SELECT pull_status FROM channels WHERE channel_id=?", (cid,)).fetchone()[0]
        if st == "done" and args.since_days is not None:
            list_incremental(yt, con, cid, args.since_days, args.live_tab)
            continue
        errors_in_a_row = errors_in_a_row + 1 if list_channel(yt, con, cid, args.live_tab) == "error" else 0
        if errors_in_a_row >= 15:     # something systemic (key/API change) — stop instead of marking everything
            raise ApiError(0, "tooManyChannelErrors", "15 channels in a row failed; check pull.log", "playlistItems")
    detail_all(yt, con)
    return len(ids)


def sleep_until_next_pt_day(yt: YouTube) -> None:
    now = datetime.now(PT)
    target = datetime.combine(now.date() + timedelta(days=1), datetime.min.time(), PT) + timedelta(minutes=2)
    et = target.astimezone(ZoneInfo("America/New_York"))
    log.info(f"daily cap reached; sleeping until {target:%Y-%m-%d %H:%M} PT ({et:%H:%M} ET)")
    while True:                      # short naps survive laptop sleep / clock changes
        left = (target - datetime.now(PT)).total_seconds()
        if left <= 0:
            break
        time.sleep(min(left, 300))
    yt._roll_day()


def print_status(con: sqlite3.Connection, cap: int, live_tab: bool = True) -> None:
    c = con.execute("""SELECT COUNT(*) n,
          SUM(pull_status='done') done, SUM(pull_status='listed') listed, SUM(pull_status='listing') listing,
          SUM(pull_status='pending') pending, SUM(pull_status='error') error FROM channels""").fetchone()
    print(f"channels  total {c['n']} | done {c['done'] or 0} | listed {c['listed'] or 0} | listing {c['listing'] or 0}"
          f" | pending {c['pending'] or 0} | error {c['error'] or 0}")
    for r in con.execute(f"""SELECT band, COUNT(*) n, SUM(pull_status='done') d FROM channels GROUP BY band
                             ORDER BY CASE band WHEN '主推' THEN 0 WHEN '收录' THEN 1 WHEN '候补' THEN 2 ELSE 3 END"""):
        print(f"  {r['band']}: done {r['d'] or 0}/{r['n']}")
    v = con.execute("""SELECT COUNT(*) n, SUM(detail_fetched) d, SUM(is_short) s, SUM(is_live) l,
          SUM(privacy='missing') m, SUM(embeddable=0) ne FROM videos""").fetchone()
    print(f"videos    total {v['n']} | detailed {v['d'] or 0} | pending detail {v['n'] - (v['d'] or 0)}"
          f" | shorts {v['s'] or 0} | live/upcoming {v['l'] or 0} | missing {v['m'] or 0} | not embeddable {v['ne'] or 0}")
    lv = con.execute("""SELECT SUM(live_broadcast='live') l, SUM(live_broadcast='upcoming') u,
          SUM(is_live=1 AND live_broadcast IS NULL) unk, SUM(list_source='UULV' AND is_live=0) arc FROM videos""").fetchone()
    print(f"live      now {lv['l'] or 0} | upcoming {lv['u'] or 0} | is_live without status {lv['unk'] or 0}"
          f" (run --refresh-live) | stream archives (UULV) {lv['arc'] or 0}")
    cut = cutoff_iso(STALE_STATUS_DAYS)
    st = con.execute("""SELECT SUM(fetched_at IS NULL OR fetched_at < :c) old, SUM(made_for_kids IS NULL) nomfk,
          SUM(made_for_kids=1) mfk, SUM(license='creativeCommon') cc, SUM(license IS NULL) nolic FROM videos WHERE detail_fetched=1 AND COALESCE(privacy,'') != 'missing'""",
                     {"c": cut}).fetchone()
    ch_old = con.execute("SELECT COUNT(*) FROM channels WHERE api_fetched_at IS NULL OR api_fetched_at < ?",
                         (cut,)).fetchone()[0]
    print(f"30-day    videos fetched > {STALE_STATUS_DAYS} days ago {st['old'] or 0:,} | without made_for_kids "
          f"{st['nomfk'] or 0:,} | made for kids {st['mfk'] or 0:,} | Creative Commons {st['cc'] or 0:,} (licence unknown "
          f"{st['nolic'] or 0:,}) | channels > {STALE_STATUS_DAYS} days {ch_old:,}"
          f"  (--refresh-stale {STALE_STATUS_DAYS} --loop; ≈ 1 unit per 50 videos)")
    day = pt_day()
    q = con.execute("SELECT units, calls, note FROM quota_log WHERE day=?", (day,)).fetchone()
    u, calls, note = (q["units"], q["calls"], q["note"]) if q else (0, 0, None)
    print(f"quota     today {day} PT: {u}/{cap} units, {calls} calls{' (EXHAUSTED)' if note == 'exhausted' else ''}")
    # remaining estimate. keep = share of api videoCount that the listing actually yields (UULF drops Shorts).
    k = con.execute("""SELECT SUM(pulled_count) p, SUM(api_video_count) a, COUNT(*) n FROM channels
                       WHERE pull_status IN ('listed','done') AND api_video_count > 0""").fetchone()
    keep = (k["p"] / k["a"]) if k["n"] and k["n"] >= 5 and k["a"] else 1.0
    list_units = rem_videos = raw_rem = 0
    for r in con.execute("""SELECT COALESCE(api_video_count, video_count, 0) expct, pulled_count FROM channels
                            WHERE pull_status IN ('pending','listing')"""):
        raw = max(r["expct"] - (r["pulled_count"] or 0), 0)
        rem = max(r["expct"] * keep - (r["pulled_count"] or 0), 0)
        raw_rem += raw
        rem_videos += rem
        list_units += max(1, math.ceil(rem / BATCH)) + (1 if live_tab else 0)   # + one UULV call
    pend = v["n"] - (v["d"] or 0)
    detail_units = math.ceil((rem_videos + pend) / BATCH)
    total = list_units + detail_units
    print(f"estimate  remaining ≈ {int(rem_videos):,} videos to list (keep ratio {keep:.2f}"
          f"{' measured on ' + str(k['n']) + ' channels' if keep != 1.0 else ', unmeasured'}) + {pend:,} to detail")
    print(f"          ≈ {list_units:,} list + {detail_units:,} detail = {total:,} units ≈ {total / max(cap, 1):.1f} days at {cap}/day"
          f"  (simple: {raw_rem:,}/50×2 = {math.ceil(raw_rem / 50 * 2):,} units)")
    pc = con.execute("""SELECT COUNT(*) n, SUM(playlists_status='done') d, SUM(playlists_status='error') e FROM channels
                        WHERE band=? AND excluded=0""", (PLAYLIST_BAND,)).fetchone()
    pp = con.execute("""SELECT COUNT(*) n, SUM(items_status='done') d, SUM(items_status='skipped') s, SUM(items_status='error') e,
                          SUM(CASE WHEN items_status IN ('pending','listing') THEN MAX(1, (item_count + 49) / 50) ELSE 0 END) units
                        FROM playlists""").fetchone()
    members = con.execute("SELECT COUNT(*) FROM playlist_videos").fetchone()[0]
    print(f"playlists {PLAYLIST_BAND} channels done {pc['d'] or 0}/{pc['n']} (errors {pc['e'] or 0}) | playlists {pp['n']}"
          f" | membership done {pp['d'] or 0}, skipped {pp['s'] or 0}, errors {pp['e'] or 0}, ≈ {pp['units'] or 0} units left"
          f" | {members:,} memberships")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Pull DharmaTube video lists from the YouTube Data API (quota-aware, resumable).")
    ap.add_argument("--status", action="store_true", help="print progress and quota (no API calls)")
    ap.add_argument("--loop", action="store_true", help="when the daily cap is hit, sleep until 00:02 PT and continue")
    ap.add_argument("--once", action="store_true", help="(default) exit when the daily cap is hit")
    ap.add_argument("--daily-cap", type=int, default=DEFAULT_DAILY_CAP,
                    help=f"units per PT day (default {DEFAULT_DAILY_CAP}, a cautious share of the 10,000; other use of the "
                         "same key is not visible here, so raise this only when nothing else draws on it)")
    ap.add_argument("--band", choices=["主推", "收录", "候补"])
    ap.add_argument("--channel", action="append", help="UC… channel id (repeatable or comma-separated)")
    ap.add_argument("--limit-channels", type=int)
    ap.add_argument("--since-days", type=int, help="incremental mode for done channels (daily cron)")
    ap.add_argument("--live-tab", action=argparse.BooleanOptionalAction, default=True,
                    help="also list UULV (archived live streams, e.g. streamed talks and retreats); --no-live-tab to skip")
    ap.add_argument("--playlists", action=argparse.BooleanOptionalAction, default=True,
                    help="after the listing, also pull playlists and membership for 主推 channels (series detection); "
                         "--no-playlists to skip. Not run with --since-days")
    ap.add_argument("--playlists-only", action="store_true", help="only the playlist step, then exit")
    ap.add_argument("--refresh-playlists", action="store_true", help="pull 主推 playlists and membership again from the start")
    ap.add_argument("--retry-errors", action="store_true", help="reset selected channels in error back to pending")
    ap.add_argument("--refresh-stale", type=int, metavar="DAYS",
                    help="30-day rule: re-fetch channels, playlists and videos fetched more than DAYS ago (or without "
                         "made_for_kids), oldest first, 50 per unit; deleted/private videos are cleared. Same --daily-cap "
                         "and quota_log as the normal pass; with --loop it sleeps across PT days until nothing is due")
    ap.add_argument("--refresh-licence", type=int, metavar="N",
                    help="look up status.license (Creative Commons or not) for up to N videos that never had it (0 = all), "
                         "essence 3 first, then essence 2, then the rest, longer talks first; same videos.list call and "
                         "write as --refresh-stale, so it is also their 30-day refresh. Same --daily-cap; with --loop it "
                         "sleeps across PT days until every row has been asked")
    ap.add_argument("--licence-essence", type=int, choices=[2, 3], metavar="E",
                    help="with --refresh-licence: only rows labelled essence >= E (3 or 2)")
    ap.add_argument("--refresh-live", action="store_true",
                    help="only re-run videos.list for live/upcoming rows (is_live=1 or live_broadcast live|upcoming), "
                         "50 per call, then exit; safe to run beside a --loop puller")
    args = ap.parse_args(argv)
    if args.channel:
        args.channel = [c.strip() for s in args.channel for c in s.split(",") if c.strip()]

    con = db.connect()
    migrate(con)
    if args.status:
        print_status(con, args.daily_cap)
        return 0

    global _KEY
    _KEY = os.environ.get("DHARMATUBE_YOUTUBE_API_KEY", "").strip()
    if not _KEY:
        print("DHARMATUBE_YOUTUBE_API_KEY is not set", file=sys.stderr)
        return 2
    setup_logging()
    def _term(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, _term)

    if args.retry_errors:
        q = "UPDATE channels SET pull_status='pending', pull_error=NULL, next_page_token=NULL, list_source=NULL WHERE pull_status='error'"
        p: list = []
        if args.channel:
            q += f" AND channel_id IN ({','.join('?' * len(args.channel))})"
            p += args.channel
        if args.band:
            q += " AND band=?"
            p.append(args.band)
        n = con.execute(q, p).rowcount
        con.commit()
        log.info(f"reset {n} error channels to pending")
    if args.refresh_live:
        yt = YouTube(con, _KEY, args.daily_cap)
        try:
            refresh_live(yt, con)
        except QuotaExhausted:
            log.info(f"refresh-live: daily cap {args.daily_cap} reached; rerun after 00:00 PT ({yt.run_units} units used)")
        except KeyboardInterrupt:
            log.info(f"refresh-live interrupted; {yt.run_units} units used (batches already written are kept)")
            return 130
        except ApiError as e:
            log.info(f"FATAL {e}")
            return 1
        return 0
    if args.since_days is not None:
        # re-check recent live/upcoming rows (old zero-duration streams stay as they are)
        con.execute("UPDATE videos SET detail_fetched=0 WHERE is_live=1 AND detail_fetched=1 "
                    "AND (published_at IS NULL OR published_at >= date('now','-60 days'))")
        con.commit()

    if args.refresh_playlists:
        con.execute("UPDATE channels SET playlists_status='pending', playlists_token=NULL")
        con.execute("UPDATE playlists SET items_status='pending', items_token=NULL, items_error=NULL")
        con.commit()

    yt = YouTube(con, _KEY, args.daily_cap)
    run_start = db.now_iso()
    sel = " ".join(f"{k}={v}" for k, v in vars(args).items() if v not in (None, False) and k != "status")
    u0 = yt.usage()[0]
    log.info(f"start: {sel or 'all channels'} | today {yt.day} PT used {u0}/{args.daily_cap}")
    licence_state = {"done": 0}
    try:
        while True:
            try:
                if args.refresh_licence is not None:
                    n = refresh_licence(yt, con, args.refresh_licence, run_start, licence_state, args.licence_essence)
                    log.info(f"refresh-licence finished: {n:,} videos; {yt.run_units} units this run")
                    break
                if args.refresh_stale is not None:
                    n = refresh_stale(yt, con, args.refresh_stale, run_start)
                    log.info(f"refresh-stale finished: {n:,} videos; {yt.run_units} units this run")
                    break
                if not args.playlists_only:
                    n = run_pass(yt, con, args)
                    log.info(f"finished: {n} channels in selection processed; {yt.run_units} units this run")
                if (args.playlists or args.playlists_only) and args.since_days is None:
                    pull_playlists(yt, con, args)
                break
            except QuotaExhausted:
                u, calls, _ = yt.usage()
                log.info(f"quota day {pt_day()} PT: {u} units, {calls} calls — cap {args.daily_cap} reached")
                if not args.loop:
                    log.info(f"stopped (--once); {yt.run_units} units this run. Rerun after 00:00 PT to continue.")
                    print_status(con, args.daily_cap)
                    return 0
                sleep_until_next_pt_day(yt)
    except KeyboardInterrupt:
        con.rollback()
        log.info(f"interrupted; progress saved up to the last page. {yt.run_units} units this run. Rerun to resume.")
        return 130
    except ApiError as e:
        con.rollback()
        log.info(f"FATAL {e}")
        return 1
    u, calls, _ = yt.usage()
    log.info(f"quota day {pt_day()} PT so far: {u} units, {calls} calls")
    return 0


if __name__ == "__main__":
    sys.exit(main())
