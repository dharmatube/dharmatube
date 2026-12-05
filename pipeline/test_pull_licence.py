#!/usr/bin/env python3
"""Tests for pull_videos.py --refresh-licence (status.license lookup in essence order). No network: the YouTube API is
the fake urlopen from test_pull_refresh.py. Stdlib unittest.

  python3 pipeline/test_pull_licence.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import pull_videos as pv  # noqa: E402
from test_pull_refresh import FakeYouTube, iso, synthetic_db  # noqa: E402


class LicenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-licence-"))
        self.path = self.tmp / "t.db"
        synthetic_db(self.path)                       # 5 channels x 60 videos, all detailed, licence unknown
        self.con = db.connect(self.path)
        pv.migrate(self.con)
        self.fake = FakeYouTube()
        self.vids = [r[0] for r in self.con.execute("SELECT video_id FROM videos ORDER BY video_id")]
        # labels: 20 essence 3, 100 essence 2, 120 essence 1, 60 unlabelled; durations spread so the order is checkable
        self.ess = {}
        for i, v in enumerate(self.vids):
            e = 3 if i < 20 else 2 if i < 120 else 1 if i < 240 else None
            self.ess[v] = e
            self.con.execute("UPDATE videos SET duration_sec=?, fetched_at=?, made_for_kids=NULL WHERE video_id=?",
                             (600 + (i * 37) % 300 * 10, iso(5), v))
            if e is not None:
                self.con.execute("INSERT INTO labels (video_id, prompt_version, json) VALUES (?, 'v2', ?)",
                                 (v, json.dumps({"essence": e, "content_type": "teaching"})))
        self.con.execute("INSERT INTO labels (video_id, prompt_version, json) VALUES (?, 'v1', ?)",
                         (self.vids[200], json.dumps({"essence": 3})))   # another prompt version does not count
        # special rows
        self.known, self.gone, self.oldmissing, self.nofield, self.cc, self.undetailed = (
            self.vids[1], self.vids[2], self.vids[130], self.vids[3], self.vids[4], self.vids[250])
        self.con.execute("UPDATE videos SET license='youtube' WHERE video_id=?", (self.known,))
        self.con.execute("UPDATE videos SET privacy='missing' WHERE video_id=?", (self.oldmissing,))
        self.con.execute("UPDATE videos SET detail_fetched=0 WHERE video_id=?", (self.undetailed,))
        self.con.commit()
        self.fake.deleted = {self.gone}
        self.fake.lic = {self.nofield: None, self.cc: "creativeCommon"}
        self.fake.mfk = {self.cc: True}
        self.due = [v for v in self.vids if v not in (self.known, self.oldmissing, self.undetailed)]
        self.run_start = db.now_iso()     # one run unless a test says otherwise (a second ticking must not matter)

    def tearDown(self):
        self.con.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def row(self, vid):
        return self.con.execute("SELECT * FROM videos WHERE video_id=?", (vid,)).fetchone()

    def run_licence(self, limit=0, cap=10_000, run_start=None, state=None, essence_min=None):
        yt = pv.YouTube(self.con, "TESTKEY", cap)
        state = {"done": 0} if state is None else state
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen):
            n = pv.refresh_licence(yt, self.con, limit, run_start or self.run_start, state, essence_min)
        return yt, n

    def asked(self):
        return [i for ep, ids in self.fake.calls if ep == "videos" for i in ids]

    def test_priority_order(self):
        self.run_licence()
        asked = self.asked()
        self.assertEqual(sorted(asked), sorted(self.due))          # every due row once, nothing else
        self.assertEqual(len(asked), len(set(asked)))
        tiers = [self.tier(v) for v in asked]
        self.assertEqual(tiers, sorted(tiers))                       # essence 3, then 2, then the rest (v1 label = rest)
        self.assertNotIn(self.known, asked)
        self.assertNotIn(self.oldmissing, asked)
        self.assertNotIn(self.undetailed, asked)
        self.assertTrue(all(len(ids) <= 50 for ep, ids in self.fake.calls))

    def tier(self, v):
        return {3: 0, 2: 1}.get(self.ess[v], 2)

    def test_longer_first_within_tier(self):
        before = {v: self.row(v)["duration_sec"] for v in self.vids}  # the fake answers PT30M for all, so read before
        self.run_licence()
        asked = self.asked()
        for t in (0, 1, 2):
            d = [before[v] for v in asked if self.tier(v) == t]
            self.assertGreater(len(d), 10)
            self.assertEqual(d, sorted(d, reverse=True))

    def test_writes_like_refresh_stale(self):
        yt, n = self.run_licence()
        self.assertEqual(n, len(self.due))
        self.assertEqual(yt.run_units, -(-len(self.due) // 50))
        c = self.row(self.cc)
        self.assertEqual((c["license"], c["made_for_kids"], c["privacy"], c["embeddable"]), ("creativeCommon", 1, "public", 1))
        self.assertGreater(c["fetched_at"], iso(0.01))               # fetched_at moved: this was also its 30-day refresh
        self.assertEqual(self.row(self.vids[0])["license"], "youtube")
        self.assertEqual(self.row(self.vids[0])["made_for_kids"], 0)
        g = self.row(self.gone)
        self.assertEqual(g["privacy"], "missing")
        self.assertIsNone(g["title"])
        self.assertIsNone(self.row(self.nofield)["license"])          # answered without the field: stays unknown

    def test_no_field_asked_once_per_run(self):
        self.run_licence()
        self.fake.calls.clear()
        _, n = self.run_licence()                                    # same run (as after a --loop sleep): nothing again
        self.assertEqual((n, self.asked()), (0, []))
        self.con.execute("UPDATE videos SET fetched_at=? WHERE video_id=?", (iso(1), self.nofield))   # a later run
        self.con.commit()
        _, n = self.run_licence(run_start=iso(0.5))
        self.assertEqual(self.asked(), [self.nofield])

    def test_limit_and_essence_filter(self):
        yt, n = self.run_licence(limit=120)
        self.assertEqual(n, 120)
        self.assertEqual([len(ids) for ep, ids in self.fake.calls], [50, 50, 20])
        self.fake.calls.clear()
        _, n = self.run_licence(essence_min=3)
        self.assertEqual(n, 0)                                        # essence 3 was in the first 120 already
        self.con.execute("UPDATE videos SET license=NULL, fetched_at=? WHERE video_id IN (?, ?, ?)",
                         (iso(5), self.vids[5], self.vids[50], self.vids[290]))
        self.con.commit()
        _, n = self.run_licence(essence_min=3)
        self.assertEqual(self.asked(), [self.vids[5]])
        self.fake.calls.clear()
        _, n = self.run_licence(essence_min=2)
        self.assertEqual(self.asked(), [self.vids[50]])

    def test_daily_cap_stops_and_resumes(self):
        with self.assertRaises(pv.QuotaExhausted):
            self.run_licence(cap=3)
        first = self.asked()
        self.assertEqual(len(first), 150)
        self.assertEqual(self.con.execute("SELECT units FROM quota_log").fetchone()[0], 3)
        self.fake.calls.clear()
        self.con.execute("DELETE FROM quota_log")                    # next PT day
        self.run_licence()
        second = self.asked()
        self.assertFalse(set(first) & set(second))
        self.assertEqual(sorted(first + second), sorted(self.due))

    def test_main_loop_with_limit_across_days(self):
        sleeps = []

        def fake_sleep(yt):
            sleeps.append(1)
            self.con.execute("DELETE FROM quota_log")
        argv = ["--refresh-licence", "180", "--loop", "--daily-cap", "2"]
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen), \
                mock.patch.object(pv.db, "connect", lambda *a, **k: self.con), \
                mock.patch.object(pv, "sleep_until_next_pt_day", fake_sleep), \
                mock.patch.object(pv, "setup_logging", lambda: None), \
                mock.patch.dict(os.environ, {"DHARMATUBE_YOUTUBE_API_KEY": "TESTKEY"}):
            rc = pv.main(argv)
        self.assertEqual(rc, 0)
        self.assertEqual(len(sleeps), 1)                              # 100 on day one, 80 on day two
        self.assertEqual(len(self.asked()), 180)                      # the limit holds across the sleep
        self.assertEqual(len(set(self.asked())), 180)


    def test_channel_description_kept_and_cleared(self):
        cids = [r[0] for r in self.con.execute("SELECT channel_id FROM channels ORDER BY channel_id")]
        orig = self.fake.item

        def item(endpoint, i):
            it = orig(endpoint, i)
            if endpoint == "channels" and i == cids[0]:
                it["snippet"]["description"] = "Contact: info@example.org"
            if endpoint == "channels" and i == cids[1]:
                it["brandingSettings"] = {"channel": {"description": "www.example.net"}}
            return it
        self.fake.item = item
        self.fake.deleted = {cids[2]}
        yt = pv.YouTube(self.con, "TESTKEY", 10_000)
        with mock.patch.object(pv.urllib.request, "urlopen", self.fake.urlopen):
            pv.refresh_channels(yt, self.con, cids)
        d = {r[0]: r[1] for r in self.con.execute("SELECT channel_id, api_description FROM channels")}
        self.assertEqual(d[cids[0]], "Contact: info@example.org")
        self.assertEqual(d[cids[1]], "www.example.net")              # brandingSettings when the snippet has none
        self.assertIsNone(d[cids[2]])                                 # gone: cleared like the other api_* fields
        self.assertEqual(d[cids[3]], "")                              # asked, none given (NULL = never asked)
        self.assertEqual(yt.run_units, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
