#!/usr/bin/env python3
"""Tests for pipeline/fixup_series.py: the diff between a seeded D1 and what export_d1 would now give for series,
on a tiny in-memory fixture (D1 built from site/migrations, pipeline DB from db.SCHEMA). The generated SQL is applied
with sqlite3 and checked: verify() says ALL APPLIED, a second plan finds nothing, a second apply writes nothing,
no other video column moves. Stdlib unittest.

  python3 -I pipeline/test_fixup_series.py
"""
from __future__ import annotations

import contextlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import fixup_series as fs  # noqa: E402
from export_d1 import series_id_of  # noqa: E402
from fixup_entities import STMT_MAX  # noqa: E402

MIGRATIONS = db.ROOT / "site" / "migrations"
C1, C2 = "UC" + "1" * 22, "UC" + "2" * 22
QUIET = lambda *a, **k: None  # noqa: E731
SID = {t: series_id_of(c, t) for c, t in ((C1, "Sutta Course"), (C1, "Big Course"), (C2, "Old List"), (C2, "Label Series"),
                                          (C1, "Heart Sutra Talks"), (C1, "Small Course"))}

# D1 as seeded: video_id, channel, series, part, rank_score, published_at, duration_sec, orig_lang, tradition
D1_VIDEOS = [
    ("a1", C1, "Sutta Course", 1, 300, "2024-01-03T00:00:00Z", 100, "en", "theravada"),
    ("a2", C1, "Sutta Course", 2, 200, "2024-01-02T00:00:00Z", 100, "en", "theravada"),
    ("a3", C1, "Sutta Course", 3, 100, "2024-01-01T00:00:00Z", 100, "en", "theravada"),
    ("b1", C1, None, None, 90, "2022-03-01T00:00:00Z", 40, "en", "theravada"),
    ("b2", C1, None, None, 80, "2022-03-04T00:00:00Z", 40, "th", "theravada"),
    ("b3", C1, None, None, 70, "2022-03-03T00:00:00Z", 40, "th", "theravada"),
    ("b4", C1, None, None, 95, "2022-03-02T00:00:00Z", None, "th", "theravada"),
    ("c1", C1, "Big Course", 1, 50, "2023-05-03T00:00:00Z", 60, "th", "theravada"),
    ("c2", C1, "Big Course", 2, 40, "2023-05-02T00:00:00Z", 60, "th", "theravada"),
    ("c3", C1, "Big Course", 3, 30, "2023-05-01T00:00:00Z", 60, "th", "theravada"),
    ("d1", C2, "Old List", 1, 10, "2022-01-01T00:00:00Z", 30, "zh", "mahayana"),
    ("e1", C2, "Label Series", 2, 5, "2021-01-01T00:00:00Z", 10, "zh", "mahayana"),
    ("f1", C2, None, None, 1, "2020-01-01T00:00:00Z", 10, "zh", "mahayana"),
]
D1_SERIES = [  # what the 2026-11-20 export wrote (SERIES_COLS)
    (SID["Sutta Course"], C1, "Sutta Course", 3, 300, "theravada", "en", "a1", "2024-01-01T00:00:00Z", "2024-01-03T00:00:00Z", 300, None),
    (SID["Big Course"], C1, "Big Course", 3, 50, "theravada", "th", "c1", "2023-05-01T00:00:00Z", "2023-05-03T00:00:00Z", 180, "PL2"),
    (SID["Old List"], C2, "Old List", 1, 10, "mahayana", "zh", "d1", "2022-01-01T00:00:00Z", "2022-01-01T00:00:00Z", 30, "PL4"),
    (SID["Label Series"], C2, "Label Series", 1, 5, "mahayana", "zh", "e1", "2021-01-01T00:00:00Z", "2021-01-01T00:00:00Z", 10, None),
]
# playlist_id, channel, title, item_count, items_status, members (video_id, position)
PIPE_PLAYLISTS = [
    ("PL1", C1, "Heart Sutra Talks", 4, "done", [("b1", 0), ("b2", 1), ("b3", 2), ("b4", 3)]),   # finished after the export
    ("PL2", C1, "Big Course", 50, "done", [("c1", 0), ("c2", 1), ("c3", 2)]),
    ("PL3", C1, "Small Course", 3, "done", [("c1", 0), ("zz", 1), ("c2", 2)]),                   # smaller: takes c1, c2
    ("PL4", C2, "Uploads", 5, "done", [("d1", 0)]),                                              # renamed to a catch-all
    ("PL5", C2, "Pending Course", 4, "listing", [("f1", 0)]),                                    # not done: ignored
]


def d1_db() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    for f in sorted(MIGRATIONS.glob("*.sql")):
        con.executescript(f.read_text("utf-8"))
    con.execute("INSERT INTO channels (channel_id, name) VALUES (?, 'one'), (?, 'two')", (C1, C2))
    for vid, ch, s, part, rank, pub, dur, lang, trad in D1_VIDEOS:
        con.execute("INSERT INTO videos (video_id, channel_id, title, series, series_part, series_id, rank_score, published_at, "
                    "duration_sec, orig_lang, tradition, rank_trad, view_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (vid, ch, f"title {vid}", s, part, series_id_of(ch, s) if s else None, rank, pub, dur, lang, trad, rank + 100, 7))
    con.executemany(f"INSERT INTO series ({', '.join(fs.SERIES_COLS)}) VALUES ({','.join('?' * 12)})", D1_SERIES)
    con.executemany("INSERT INTO playlists VALUES (?,?,?,?,?,?,?)",
                    [("PL2", C1, "Big Course", "", 50, "2023-01-01T00:00:00Z", None), ("PL4", C2, "Old List", "", 5, None, None)])
    con.executemany("INSERT INTO playlist_videos VALUES (?,?,?)", [("PL2", "c1", 0), ("PL2", "c2", 1), ("PL2", "c3", 2), ("PL4", "d1", 0)])
    con.commit()
    return con


def pipe_db() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(db.SCHEMA)
    con.row_factory = sqlite3.Row
    con.executemany("INSERT INTO channels (channel_id, name, layer, tradition, band) VALUES (?,?,?,?,?)",
                    [(C1, "one", "core", "theravada", "主推"), (C2, "two", "major", "mahayana", "收录")])
    for vid, ch, _s, _p, _r, pub, dur, *_ in D1_VIDEOS:
        con.execute("INSERT INTO videos (video_id, channel_id, published_at, duration_sec, privacy) VALUES (?,?,?,?, 'public')",
                    (vid, ch, pub, dur))
    con.execute("INSERT INTO videos (video_id, channel_id, published_at, privacy) VALUES ('zz', ?, '2023-05-02T12:00:00Z', 'public')", (C1,))

    def label(vid, created, version="v2", **kw):
        con.execute("INSERT INTO labels (video_id, prompt_version, json, created_at) VALUES (?,?,?,?)",
                    (vid, version, json.dumps({"essence": 1, "series": None, **kw}), created))
    for i, vid in enumerate(("a1", "a2", "a3"), 1):
        label(vid, "2026-11-01", series=" Sutta Course ", series_part=i)
    label("a1", "2026-11-21", version="v2-mock", series="MOCK SERIES", series_part=9)   # mock labels never count
    for vid in ("b1", "b2", "b3", "b4", "c1"):
        label(vid, "2026-11-01")                                                         # "series": null -> playlist
    label("e1", "2026-11-01", series="Label Series", series_part=2)
    label("e1", "2026-11-21", version="v2-ab", series="Label Series", series_part="3")  # newest wins; "3" -> 3
    for pid, ch, title, n, status, members in PIPE_PLAYLISTS:
        con.execute("INSERT INTO playlists (playlist_id, channel_id, title, description, item_count, published_at, items_status) "
                    "VALUES (?,?,?,?,?,?,?)", (pid, ch, title, "", n, "2023-01-01T00:00:00Z" if pid == "PL2" else None, status))
        con.executemany("INSERT INTO playlist_videos VALUES (?,?,?)", [(pid, v, pos) for v, pos in members])
    return con


def other_columns(con) -> list:
    return con.execute("SELECT video_id, channel_id, title, rank_score, rank_trad, published_at, duration_sec, orig_lang, "
                       "view_count FROM videos ORDER BY video_id").fetchall()


class FixupSeriesTest(unittest.TestCase):
    def setUp(self):
        self.d1, self.pipe = d1_db(), pipe_db()
        self.p = fs.plan(self.d1, self.pipe, log=QUIET)
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)
        self.files = fs.write(self.p, self.out, Path("d1.sqlite"), Path("pipe.db"))

    def tearDown(self):
        self.tmp.cleanup()

    def apply(self) -> int:
        before = self.d1.total_changes
        for path, _size, _n in self.files:
            self.d1.executescript(path.read_text("utf-8"))
        return self.d1.total_changes - before

    def test_formula_reproduces_the_seeded_series(self):
        self.assertEqual(self.p["check"]["reproduced"], len(D1_SERIES))
        self.assertEqual(self.p["check"]["differs"], 0)

    def test_video_changes(self):
        ch = {vid: (old, new) for vid, old, new, _src in self.p["changes"]}
        self.assertEqual(sorted(ch), ["b1", "b2", "b3", "b4", "c1", "c2", "d1", "e1"])   # a*, c3, f1 unchanged
        self.assertEqual(ch["b3"][1], ("Heart Sutra Talks", 3, SID["Heart Sutra Talks"]))
        self.assertEqual(ch["c2"][1], ("Small Course", 3, SID["Small Course"]))          # position 2 (zz is not on the site)
        self.assertEqual(ch["d1"][1], (None, None, None))
        self.assertEqual(ch["e1"], (("Label Series", 2, SID["Label Series"]), ("Label Series", 3, SID["Label Series"])))
        k = self.p["kinds"]
        self.assertEqual((k["gained"], k["moved"], k["lost"], k["same series, part/title"]), (4, 2, 1, 1))

    def test_series_rows(self):
        ins = {r[0]: r for r in self.p["series_insert"]}
        self.assertEqual(ins[SID["Heart Sutra Talks"]],
                         (SID["Heart Sutra Talks"], C1, "Heart Sutra Talks", 4, 95, "theravada", "th", "b1",
                          "2022-03-01T00:00:00Z", "2022-03-04T00:00:00Z", 120, "PL1"))
        self.assertEqual(ins[SID["Small Course"]][1:], (C1, "Small Course", 2, 50, "theravada", "th", "c1",
                                                        "2023-05-02T00:00:00Z", "2023-05-03T00:00:00Z", 120, "PL3"))
        self.assertEqual([(s, cols) for s, cols, _ in self.p["series_update"]],
                         [(SID["Big Course"], {"n_videos": 1, "rank_score": 30, "cover_video_id": "c3",
                                               "last_published": "2023-05-01T00:00:00Z", "total_sec": 60})])
        self.assertEqual(self.p["series_delete"], [SID["Old List"]])
        self.assertEqual(self.p["series_same"], 1)                                       # Label Series: part only

    def test_playlists(self):
        self.assertEqual(sorted(r[0] for r in self.p["pl_insert"]), ["PL1", "PL3"])
        self.assertEqual([(k, c) for k, c, _ in self.p["pl_update"]], [("PL4", {"title": "Uploads"})])
        self.assertEqual(sorted(self.p["pv_insert"]),
                         [("PL1", "b1", 0), ("PL1", "b2", 1), ("PL1", "b3", 2), ("PL1", "b4", 3), ("PL3", "c1", 0), ("PL3", "c2", 2)])
        self.assertEqual((self.p["pv_update"], self.p["stale_pl"], self.p["stale_pv"]), ([], 0, 0))

    def test_file_order(self):
        steps = [p.name.split("_", 1)[1].removesuffix(".sql") for p, _s, _n in self.files]
        self.assertEqual(steps, ["playlists", "playlists_update", "playlist_videos", "series_insert", "series_update",
                                 "videos", "series_delete"])

    def test_apply_verify_and_idempotence(self):
        before = other_columns(self.d1)
        self.assertGreater(self.apply(), 0)
        self.assertEqual(other_columns(self.d1), before)                                 # only series columns moved
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(fs.verify(self.d1, self.out / "plan.json"), 0)
        self.assertIn("ALL APPLIED", out.getvalue())
        self.assertEqual(self.apply(), 0)                                                # guarded: a re-run writes nothing
        again = fs.plan(self.d1, self.pipe, log=QUIET)
        self.assertEqual((again["changes"], again["series_insert"], again["series_update"], again["series_delete"],
                          again["pl_insert"], again["pl_update"], again["pv_insert"]), ([], [], [], [], [], [], []))
        self.assertEqual(again["check"]["reproduced"], 5)                                # all series consistent again
        self.assertEqual(self.d1.execute("SELECT series_id, series_part FROM videos WHERE video_id='c2'").fetchone(),
                         (SID["Small Course"], 3))

    def test_verify_before_apply_is_pending(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(fs.verify(self.d1, self.out / "plan.json"), 1)
        self.assertIn("not fully applied", out.getvalue())

    def test_update_sets_only_changed_columns(self):
        sql = "".join(p.read_text("utf-8") for p, _s, _n in self.files if p.name.split("_", 1)[1] == "videos.sql")
        stmts = [s for s in sql.split(";\n") if s.startswith("UPDATE")]
        self.assertTrue(any(s.startswith("UPDATE videos SET series_part = u.column2 FROM") for s in stmts))  # e1
        self.assertTrue(all("IS NOT u.column" in s for s in stmts))

    def test_statement_size_cap(self):
        rows = [(f"v{i:06d}", f"series title {i} " + "x" * 80, i, f"{i:012x}") for i in range(3000)]
        render = lambda g: fs.update_stmt("videos", ["video_id"], ["series", "series_part", "series_id"], g)  # noqa: E731
        groups = list(fs.batches(rows, render))
        self.assertGreater(len(groups), 1)
        self.assertTrue(all(len(render(g).encode()) <= STMT_MAX for g in groups))


if __name__ == "__main__":
    unittest.main(verbosity=2)
