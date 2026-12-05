#!/usr/bin/env python3
"""Tests for pull_videos.py --refresh-stale / made_for_kids and the matching export_d1.py bits. No network: the
YouTube API is a fake urlopen. Stdlib unittest.

  python3 pipeline/test_pull_refresh.py                       # synthetic database (5 channels x 60 videos)
  DHARMATUBE_TEST_DB=/path/scratch.db python3 pipeline/test_pull_refresh.py   # a copy of a scratch DB with real rows

The scratch DB is copied first; the file given is never written. Never point it at data/dharmatube.db.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import export_d1  # noqa: E402
import pull_videos as pv  # noqa: E402

OLD_VIDEO_COLS = [  # the videos table as the running (older) puller created it: no made_for_kids
    "video_id TEXT PRIMARY KEY", "channel_id TEXT NOT NULL", "title TEXT", "description TEXT", "published_at TEXT",
    "duration_sec INTEGER", "is_short INTEGER NOT NULL DEFAULT 0", "is_live INTEGER NOT NULL DEFAULT 0",
    "view_count INTEGER", "like_count INTEGER", "comment_count INTEGER", "tags TEXT", "category_id INTEGER",
    "default_language TEXT", "default_audio_language TEXT", "has_caption INTEGER", "thumbnail TEXT", "privacy TEXT",
    "licensed INTEGER", "detail_fetched INTEGER NOT NULL DEFAULT 0", "fetched_at TEXT", "updated_at TEXT",
    "list_source TEXT", "embeddable INTEGER", "live_broadcast TEXT", "scheduled_start TEXT", "actual_start TEXT"]


def iso(days_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def synthetic_db(path: Path) -> None:
    con = sqlite3.connect(path)
    con.execute(f"CREATE TABLE videos ({', '.join(OLD_VIDEO_COLS)})")   # old shape first; db.connect adds the rest
    con.commit()
    con.close()
    con = db.connect(path)
    for c in range(5):
        cid = f"UC{c:022d}"
        con.execute("INSERT INTO channels (channel_id, name, band, layer, pull_status, api_title, api_thumbnail, "
                    "api_fetched_at, excluded) VALUES (?,?,?,?,?,?,?,?,0)",
                    (cid, f"Channel {c}", "主推", "core", "done", f"API {c}", "https://i.ytimg.com/x.jpg", iso(40)))
        for i in range(60):
            con.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec,
                 privacy, detail_fetched, fetched_at, updated_at, list_source, embeddable, live_broadcast, view_count)
                 VALUES (?,?,?,?,?,?, 'public', 1, ?, ?, 'UULF', 1, 'none', 5)""",
                        (f"v{c}{i:09d}", cid, f"Talk {i}", "desc", iso(400 + i), 1800, iso(10 + i), iso(10 + i)))
    con.commit()
    con.close()


class FakeYouTube:
    """Answers videos/channels/playlists.list by id. deleted ids are left out of the response."""

    def __init__(self):
        self.deleted: set[str] = set()
        self.mfk: dict[str, bool | None] = {}   # None = field absent
        self.lic: dict[str, str | None] = {}     # status.license; None = field absent, default "youtube"
        self.calls: list[tuple[str, list[str]]] = []

    def item(self, endpoint: str, i: str) -> dict:
        if endpoint == "videos":
            st = {"privacyStatus": "public", "embeddable": True}
            m = self.mfk.get(i, False)
            if m is not None:
                st["madeForKids"] = m
            lic = self.lic.get(i, "youtube")
            if lic is not None:
                st["license"] = lic
            return {"id": i, "snippet": {"title": f"fresh {i}", "description": "d", "publishedAt": "2026-01-01T00:00:00Z",
                                         "liveBroadcastContent": "none", "thumbnails": {"high": {"url": "https://t/x"}}},
                    "contentDetails": {"duration": "PT30M", "caption": "false"}, "statistics": {"viewCount": "7"},
                    "status": st}
        if endpoint == "channels":
            return {"id": i, "snippet": {"title": f"chan {i}"}, "statistics": {"videoCount": "60"}, "contentDetails": {}}
        return {"id": i, "snippet": {"title": f"pl {i}"}, "contentDetails": {"itemCount": 3}}

    def urlopen(self, req, timeout=None):
        u = urllib.parse.urlparse(req.full_url)
        endpoint = u.path.rsplit("/", 1)[-1]
        ids = urllib.parse.parse_qs(u.query).get("id", [""])[0].split(",")
        assert len(ids) <= 50, "more than 50 ids in one call"
        assert "key=" not in req.full_url
        self.calls.append((endpoint, ids))
        body = json.dumps({"items": [self.item(endpoint, i) for i in ids if i and i not in self.deleted]}).encode()

        class R(io.BytesIO):
            headers = {}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        return R(body)


class RefreshTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-refresh-"))
        self.path = self.tmp / "t.db"
        src = os.environ.get("DHARMATUBE_TEST_DB")
        if src:
            assert Path(src).resolve() != db.DB_PATH.resolve(), "refusing to test on the live database"
            shutil.copy(src, self.path)
        else:
            synthetic_db(self.path)
        self.con = db.connect(self.path)
        pv.migrate(self.con)
        self.fake = FakeYouTube()
        self.vids = [r[0] for r in self.con.execute("SELECT video_id FROM videos WHERE detail_fetched=1 ORDER BY video_id")]
        # states: everything stale, then a few special rows
        self.con.execute("UPDATE videos SET fetched_at=?, made_for_kids=NULL, privacy='public', embeddable=1", (iso(31),))
        self.con.execute("UPDATE channels SET api_fetched_at=?", (iso(40),))
        self.fresh, self.mfk_null_recent, self.stale, self.gone, self.kid, self.nofield, self.oldmissing = self.vids[:7]
        self.con.execute("UPDATE videos SET fetched_at=?, made_for_kids=0 WHERE video_id=?", (iso(1), self.fresh))
        self.con.execute("UPDATE videos SET fetched_at=? WHERE video_id=?", (iso(2), self.mfk_null_recent))
        self.con.execute("UPDATE videos SET fetched_at=? WHERE video_id=?", (iso(90), self.stale))   # the oldest
        self.con.execute("UPDATE videos SET privacy='missing', title='old title', fetched_at=? WHERE video_id=?",
                         (iso(5), self.oldmissing))
        self.con.commit()
        self.fake.deleted = {self.gone}
        self.fake.mfk = {self.kid: True, self.nofield: None}
        self.cc, self.nolic, self.oddlic = self.vids[7:10]
        self.fake.lic = {self.cc: "creativeCommon", self.nolic: None, self.oddlic: "publicDomain"}

    def tearDown(self):
        self.con.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def yt(self, cap=10_000):
        return pv.YouTube(self.con, "TESTKEY", cap)

    def row(self, vid):
        return self.con.execute("SELECT * FROM videos WHERE video_id=?", (vid,)).fetchone()

    def run_refresh(self, cap=10_000, days=25, run_start=None):
        yt = self.yt(cap)
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen):
            n = pv.refresh_stale(yt, self.con, days, run_start or db.now_iso())
        return yt, n

    def test_old_puller_inserts_still_work_after_migration(self):
        con2 = sqlite3.connect(self.path, timeout=5)    # second connection = the running older process
        con2.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, thumbnail,
                 detail_fetched, list_source, fetched_at, updated_at) VALUES ('oldcodeVID1','UCx','t','d','p',NULL,0,'UULF',?,?)
                 ON CONFLICT(video_id) DO NOTHING""", (iso(0), iso(0)))
        con2.execute("UPDATE videos SET title=?, embeddable=?, detail_fetched=1 WHERE video_id='oldcodeVID1'", ("x", 1))
        con2.commit()
        con2.close()
        r = self.row("oldcodeVID1")
        self.assertEqual((r["title"], r["made_for_kids"]), ("x", None))
        cols = {c[1] for c in self.con.execute("PRAGMA table_info(videos)")}
        self.assertIn("made_for_kids", cols)
        self.assertIn("license", cols)                          # added to the old-shape table by db.connect()
        self.assertIsNone(r["license"])
        pv.migrate(self.con)   # idempotent

    def test_license_stored(self):
        self.run_refresh()
        self.assertEqual(self.row(self.cc)["license"], "creativeCommon")
        self.assertEqual(self.row(self.stale)["license"], "youtube")
        self.assertIsNone(self.row(self.nolic)["license"])        # field absent: not looked up
        self.assertIsNone(self.row(self.oddlic)["license"])       # an undocumented value is not stored
        self.assertIsNone(self.row(self.gone)["license"])         # deleted on YouTube: cleared with the rest
        self.assertIsNone(self.row(self.fresh)["license"])        # not asked in this run
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            pv.print_status(self.con, 9800)
        self.assertIn("Creative Commons 1 (licence unknown", out.getvalue())

    def test_refresh_cases(self):
        yt, n = self.run_refresh()
        vcalls = [ids for ep, ids in self.fake.calls if ep == "videos"]
        asked = [i for ids in vcalls for i in ids]
        self.assertNotIn(self.fresh, asked)                       # fresh and known: untouched
        self.assertNotIn(self.oldmissing, asked)                  # already gone: no API call
        self.assertIn(self.mfk_null_recent, asked)                # recent but made_for_kids unknown
        self.assertEqual(asked[0], self.stale)                    # oldest fetched first
        self.assertEqual(len(asked), len(set(asked)))             # each row once (nofield does not loop)
        self.assertEqual(n, len(self.vids) - 2)
        self.assertEqual(self.row(self.kid)["made_for_kids"], 1)
        self.assertEqual(self.row(self.stale)["made_for_kids"], 0)
        self.assertIsNone(self.row(self.nofield)["made_for_kids"])
        self.assertEqual(self.row(self.stale)["title"], f"fresh {self.stale}")
        g = self.row(self.gone)
        self.assertEqual(g["privacy"], "missing")
        self.assertTrue(all(g[c] is None for c in ("title", "description", "thumbnail", "tags", "view_count", "made_for_kids")))
        self.assertIsNone(self.row(self.oldmissing)["title"])     # cleared without an API call
        chans = [ids for ep, ids in self.fake.calls if ep == "channels"]
        self.assertTrue(chans and all(len(c) <= 50 for c in chans))
        self.assertEqual(yt.run_units, len(self.fake.calls))
        self.assertEqual(sum(len(c) for c in vcalls), n)
        self.assertEqual(len(vcalls), -(-n // 50))
        # a later run: only the row the API answered without madeForKids is asked again
        self.fake.calls.clear()
        self.con.execute("UPDATE videos SET fetched_at=? WHERE fetched_at >= ?", (iso(1), iso(0.01)))   # a day passes
        self.con.commit()
        _, n2 = self.run_refresh()
        self.assertEqual([c for c in self.fake.calls if c[0] == "videos"], [("videos", [self.nofield])])
        self.assertEqual(n2, 1)

    def test_daily_cap_stops_and_resumes_oldest_first(self):
        with self.assertRaises(pv.QuotaExhausted):
            self.run_refresh(cap=3)                                # 1 channels call + 2 videos calls, then stop
        units = self.con.execute("SELECT units FROM quota_log WHERE day=?", (pv.pt_day(),)).fetchone()[0]
        self.assertEqual(units, 3)
        first = [i for ep, ids in self.fake.calls if ep == "videos" for i in ids]
        self.assertEqual(first[0], self.stale)
        self.assertEqual(len(first), 100)
        self.fake.calls.clear()
        self.con.execute("DELETE FROM quota_log")                  # next PT day
        self.run_refresh(cap=10_000)
        second = [i for ep, ids in self.fake.calls if ep == "videos" for i in ids]
        self.assertFalse(set(first) & set(second))                 # resumed, nothing re-asked
        self.assertEqual(len(first) + len(second), len(self.vids) - 2)

    def test_main_loop_sleeps_across_days_then_finishes(self):
        sleeps = []

        def fake_sleep(yt):
            sleeps.append(1)
            self.con.execute("DELETE FROM quota_log")
            yt.cap = 10_000
        argv = ["--refresh-stale", "25", "--loop", "--daily-cap", "2"]
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen), \
                mock.patch.object(pv.db, "connect", lambda *a, **k: self.con), \
                mock.patch.object(pv, "sleep_until_next_pt_day", fake_sleep), \
                mock.patch.object(pv, "setup_logging", lambda: None), \
                mock.patch.dict(os.environ, {"DHARMATUBE_YOUTUBE_API_KEY": "TESTKEY"}):
            rc = pv.main(argv)
        self.assertEqual(rc, 0)
        self.assertEqual(len(sleeps), 1)
        left = self.con.execute(f"SELECT COUNT(*) FROM videos WHERE {pv.STALE_VIDEOS}",
                                {"cutoff": pv.cutoff_iso(25), "run_start": "0"}).fetchone()[0]
        self.assertEqual(left, 0)

    def test_main_refuses_a_generic_key(self):
        # only this project's own variable counts: a generic YOUTUBE_API_KEY may belong to another project
        err = io.StringIO()
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen), \
                mock.patch.object(pv.db, "connect", lambda *a, **k: self.con), \
                mock.patch.object(pv, "setup_logging", lambda: None), \
                mock.patch.dict(os.environ, {"YOUTUBE_API_KEY": "OTHERPROJECT"}), \
                contextlib.redirect_stderr(err):
            os.environ.pop("DHARMATUBE_YOUTUBE_API_KEY", None)
            rc = pv.main(["--refresh-stale", "25"])
        self.assertEqual(rc, 2)
        self.assertIn("DHARMATUBE_YOUTUBE_API_KEY is not set", err.getvalue())
        self.assertEqual(self.fake.calls, [])

    def test_status_counts(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            pv.print_status(self.con, 9800)
        line = [x for x in out.getvalue().splitlines() if x.startswith("30-day")][0]
        stale_n = len(self.vids) - 3      # all but fresh, mfk_null_recent, oldmissing
        self.assertIn(f"fetched > 25 days ago {stale_n:,}", line)
        self.assertIn(f"without made_for_kids {len(self.vids) - 2:,}", line)   # all but fresh and oldmissing

    def test_export_drops_and_deletes_removed(self):
        self.run_refresh()
        self.con.execute("UPDATE videos SET embeddable=0 WHERE video_id=?", (self.vids[10],))
        self.con.commit()
        ro = export_d1.open_ro(self.path)
        sql = export_d1.removed_sql(ro)
        for v in (self.gone, self.oldmissing, self.vids[10]):
            self.assertIn(f"'{v}'", sql)
        self.assertNotIn(f"'{self.kid}'", sql)
        out = self.tmp / "seed"
        argv = ["export_d1.py", "--db", str(self.path), "--out", str(out), "--made-for-kids"]
        buf = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(buf):
            self.assertEqual(export_d1.main(), 0)
        text = "".join(p.read_text() for p in sorted(out.glob("*_videos.sql")))
        self.assertIn("made_for_kids", text)
        self.assertNotIn(f"'{self.gone}'", text)
        self.assertIn(f"'{self.kid}'", text)
        self.assertTrue(list(out.glob("*_removed.sql")))
        self.assertIn("made_for_kids: yes 1", buf.getvalue())
        buf = io.StringIO()
        with mock.patch.object(sys, "argv", argv[:-1]), contextlib.redirect_stdout(buf):
            export_d1.main()
        text = "".join(p.read_text() for p in sorted(out.glob("*_videos.sql")))
        self.assertNotIn("made_for_kids", text)                   # default: D1 schema unchanged


if __name__ == "__main__":
    unittest.main(verbosity=2)
