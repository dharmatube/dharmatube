#!/usr/bin/env python3
"""Tests for pipeline/fixup_channel.py: one channel's band / layer brought up to date in a seeded D1, on a tiny in-memory
fixture (D1 built from site/migrations, pipeline DB from db.SCHEMA). The generated SQL is applied with sqlite3 and
checked: the export's formulas over the D1's own labels, verify() says ALL APPLIED, a second plan finds nothing, a
second apply writes nothing, no other column and no other channel's row moves. Stdlib unittest.

  python3 -I pipeline/test_fixup_channel.py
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
import fixup_channel as fc  # noqa: E402
from export_d1 import series_id_of  # noqa: E402
from fixup_entities import STMT_MAX  # noqa: E402

MIGRATIONS = db.ROOT / "site" / "migrations"
C1, C2, C3 = "UC" + "1" * 22, "UC" + "2" * 22, "UC" + "3" * 22   # demoted, untouched, excluded
S1, S2, S3, S4 = (series_id_of(C1, "Course"), series_id_of(C1, "Talks"), series_id_of(C1, "Shared"), series_id_of(C2, "Other"))

# D1 as seeded: video_id, channel, essence, evergreen, quality, series_id, published_at; rank_score / rank_trad from the
# channel's D1 band and layer (C1 主推 core: +15, +100; C2 收录 major: +5, +40)
D1_VIDEOS = [
    ("a1", C1, 3, 3, 3, S1, "2024-01-03T00:00:00Z"),     # 465 / 565
    ("a2", C1, 2, 1, 2, S1, "2024-01-02T00:00:00Z"),     # 285 / 385
    ("a3", C1, None, None, None, S2, "2024-01-01T00:00:00Z"),   # unlabeled: 15 / 115
    ("a4", C1, 1, 0, 0, None, "2023-01-01T00:00:00Z"),   # 115 / 215
    ("a5", C1, 0, 0, 1, S3, "2023-02-01T00:00:00Z"),     # 35 / 135
    ("b1", C2, 3, 3, 3, S4, "2024-02-01T00:00:00Z"),     # 455 / 495
    ("b2", C2, 2, 2, 2, S3, "2024-02-02T00:00:00Z"),     # in C1's "Shared" series (a hash collision stand-in): 305 / 345
]
BAND = {C1: (0, "core", 15, 100), C2: (1, "major", 5, 40)}
ENTITIES = [("teacher", "t1", "a1"), ("topic", "x", "a1"), ("topic", "x", "a2"), ("text", "s", "b1"), ("topic", "x", "b1")]


def score(e, v, q, ch):
    return (e or 0) * 100 + (v or 0) * 30 + (q or 0) * 20 + BAND[ch][2]


def d1_db() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    for f in sorted(MIGRATIONS.glob("*.sql")):
        con.executescript(f.read_text("utf-8"))
    con.executemany("INSERT INTO channels (channel_id, name, band, band_rank, layer, score, tradition) VALUES (?,?,?,?,?,?,?)",
                    [(C1, "one", "主推", 0, "core", 85, "mahayana"), (C2, "two", "收录", 1, "major", 86, "mahayana")])
    rank = {}
    for vid, ch, e, v, q, sid, pub in D1_VIDEOS:
        s = rank[vid] = score(e, v, q, ch)
        con.execute("INSERT INTO videos (video_id, channel_id, title, essence, evergreen, quality, band_rank, layer, rank_score, rank_trad, "
                    "series_id, series, published_at, duration_sec, orig_lang, tradition, view_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (vid, ch, f"title {vid}", e, v, q, BAND[ch][0], BAND[ch][1], s, s + BAND[ch][3], sid, sid and "series", pub, 60, "ko", "mahayana", 7))
    con.executemany("INSERT INTO video_entities (type, slug, video_id, rank_score) VALUES (?,?,?,?)", [(*e, rank[e[2]]) for e in ENTITIES])
    for sid, ch, members in ((S1, C1, ("a1", "a2")), (S2, C1, ("a3",)), (S3, C1, ("a5", "b2")), (S4, C2, ("b1",))):
        con.execute("INSERT INTO series (series_id, channel_id, title, n_videos, rank_score, tradition, orig_lang, cover_video_id) "
                    "VALUES (?,?,?,?,?,?,?,?)", (sid, ch, "series", len(members), max(rank[m] for m in members), "mahayana", "ko", members[0]))
    con.commit()
    return con


def pipe_db(c1=("收录", "listed"), c2=("收录", "major")) -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(db.SCHEMA)
    con.row_factory = sqlite3.Row
    con.executemany("INSERT INTO channels (channel_id, handle, name, band, layer, score, kind, tradition, excluded) VALUES (?,?,?,?,?,?,?,?,?)",
                    [(C1, "@one", "one", *c1, 85, "official", "mahayana", 0), (C2, "@two", "two", *c2, 86, "official", "mahayana", 0),
                     (C3, "@three", "three", "收录", "listed", 70, "official", "mahayana", 1)])
    return con


def snapshot(con) -> dict:
    q = lambda sql: con.execute(sql).fetchall()  # noqa: E731
    return {"videos": q("SELECT * FROM videos ORDER BY video_id"), "ve": q("SELECT * FROM video_entities ORDER BY type, slug, video_id"),
            "series": q("SELECT * FROM series ORDER BY series_id"), "channels": q("SELECT * FROM channels ORDER BY channel_id")}


class FixupChannelTest(unittest.TestCase):
    def setUp(self):
        self.d1, self.pipe = d1_db(), pipe_db()
        self.p = fc.plan(self.d1, self.pipe, C1, jsonl=None)
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)
        self.files = fc.write(self.p, self.out, Path("d1.sqlite"), Path("pipe.db"))

    def tearDown(self):
        self.tmp.cleanup()
        self.d1.close()
        self.pipe.close()

    def apply(self, files=None) -> int:
        before = self.d1.total_changes
        for path, _size, _n in files or self.files:
            self.d1.executescript(path.read_text("utf-8"))
        return self.d1.total_changes - before

    def test_target_and_checks(self):
        self.assertEqual({k: self.p["target"][k] for k in fc.CHANNEL_COLS}, {"band": "收录", "band_rank": 1, "layer": "listed"})
        self.assertEqual(self.p["channel"], {"band": "收录", "band_rank": 1, "layer": "listed"})
        c = self.p["check"]
        self.assertEqual((c["rank_score reproduced"], c["rank_trad reproduced"], c["video_entities reproduced"]), (5, 5, 3))
        self.assertEqual((c["series rank_score reproduced"], c["series videos of other channels"]), (3, 1))
        self.assertEqual(self.p["warnings"], [])

    def test_video_values(self):
        got = {vid: new for vid, _cols, new in self.p["videos"]}
        self.assertEqual(sorted(got), ["a1", "a2", "a3", "a4", "a5"])                 # C2's videos are not looked at
        self.assertEqual(got["a1"], ("listed", 1, 455, 455))                            # 465 - 15 + 5, listed boost 0
        self.assertEqual(got["a3"], ("listed", 1, 5, 5))                                # unlabeled: band bonus only
        self.assertEqual(dict(self.p["score_shift"]), {-10: 5})

    def test_entities_and_series(self):
        self.assertEqual(self.p["video_entities"], [("a1", 455, 2), ("a2", 275, 1)])
        self.assertEqual(sorted((s, c) for s, c, _ in self.p["series"]), sorted([(S1, {"rank_score": 455}), (S2, {"rank_score": 5})]))
        self.assertEqual(self.p["series_same"], 1)                                      # S3: C2's b2 (305) stays its best

    def test_file_order(self):
        steps = [p.name.split("_", 1)[1].removesuffix(".sql") for p, _s, _n in self.files]
        self.assertEqual(steps, ["videos", "video_entities", "series", "channels"])

    def test_apply_verify_and_idempotence(self):
        before = snapshot(self.d1)
        self.assertGreater(self.apply(), 0)
        after = snapshot(self.d1)
        cols = {t: [r[1] for r in self.d1.execute(f"PRAGMA table_info({t})")] for t in ("videos", "channels", "series", "video_entities")}
        moved = set()
        for key, table in (("videos", "videos"), ("ve", "video_entities"), ("series", "series"), ("channels", "channels")):
            for old, new in zip(before[key], after[key]):
                for c, a, b in zip(cols[table], old, new):
                    if a != b:
                        moved.add((table, c, old[cols[table].index("channel_id")] if "channel_id" in cols[table] else old[2]))
        self.assertEqual({(t, c) for t, c, _ in moved}, {("videos", "layer"), ("videos", "band_rank"), ("videos", "rank_score"),
                                                         ("videos", "rank_trad"), ("video_entities", "rank_score"), ("series", "rank_score"),
                                                         ("channels", "band"), ("channels", "band_rank"), ("channels", "layer")})
        self.assertTrue(all(owner in (C1, "a1", "a2") for _t, _c, owner in moved))      # nothing of C2 moved
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(fc.verify(self.d1, self.out / "plan.json"), 0)
        self.assertIn("ALL APPLIED", out.getvalue())
        self.assertEqual(self.apply(), 0)                                                # guarded: a re-run writes nothing
        again = fc.plan(self.d1, self.pipe, C1, jsonl=None)
        self.assertEqual((again["channel"], again["videos"], again["video_entities"], again["series"]), ({}, [], [], []))
        self.assertEqual(again["check"]["rank_score reproduced"], 5)                    # consistent under the new band
        self.assertEqual(self.d1.execute("SELECT rank_score FROM series WHERE series_id = ?", (S3,)).fetchone(), (305,))

    def test_verify_before_apply_is_pending(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(fc.verify(self.d1, self.out / "plan.json"), 1)
        self.assertIn("not fully applied", out.getvalue())

    def test_layer_only_change_sets_only_layer_columns(self):
        with contextlib.closing(pipe_db(c2=("收录", "listed"))) as pipe:              # a cap on C2: major -> listed
            p = fc.plan(self.d1, pipe, C2, jsonl=None)
        self.assertEqual(p["channel"], {"layer": "listed"})
        self.assertEqual({vid: cols for vid, cols, _ in p["videos"]},
                         {"b1": {"layer": "listed", "rank_trad": 455}, "b2": {"layer": "listed", "rank_trad": 305}})
        self.assertEqual((p["video_entities"], p["series"]), ([], []))                  # rank_score does not move
        with tempfile.TemporaryDirectory() as d:
            files = fc.write(p, Path(d), Path("d1"), Path("pipe"))
            sql = "".join(f.read_text("utf-8") for f, _s, _n in files)
            self.assertIn("UPDATE videos SET layer = u.column2, rank_trad = u.column3 FROM", sql)
            self.assertNotIn("rank_score", sql)
            self.assertGreater(self.apply(files), 0)
        self.assertEqual(self.d1.execute("SELECT band_rank, layer, rank_score, rank_trad FROM videos WHERE video_id='b1'").fetchone(),
                         (1, "listed", 455, 455))

    def test_refuses_excluded_and_unknown(self):
        with self.assertRaises(SystemExit):
            fc.plan(self.d1, self.pipe, C3, jsonl=None)
        with self.assertRaises(SystemExit):
            fc.plan(self.d1, self.pipe, "UC" + "9" * 22, jsonl=None)

    def test_jsonl_warnings(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "channels-v1.jsonl"
            row = {"channel_id": C1, "band": "主推", "score": 85, "kind": "official", "layer": "core"}
            path.write_text(json.dumps(row) + "\n", "utf-8")
            w = fc.jsonl_warnings(C1, self.p["target"], path)
            self.assertEqual(len(w), 1)
            self.assertIn("pipeline/db.py", w[0])
            path.write_text(json.dumps({**row, "band": "收录", "layer": "listed", "layer_cap": "listed"}) + "\n", "utf-8")
            self.assertEqual(fc.jsonl_warnings(C1, self.p["target"], path), [])
            path.write_text(json.dumps({**row, "band": "收录", "layer": "listed"}) + "\n", "utf-8")   # score 85, no cap: major
            self.assertIn("layer_of", fc.jsonl_warnings(C1, self.p["target"], path)[0])

    def test_statement_size_cap(self):
        rows = [(f"v{i:010d}", {"layer": "listed", "band_rank": 1, "rank_score": i, "rank_trad": i}, None) for i in range(4000)]
        with tempfile.TemporaryDirectory() as d:
            w = fc.ChannelWriter(Path(d))
            fc.emit(w, "videos", "videos", "video_id", rows, " AND videos.channel_id = 'UCx'")
            w.close()
            sql = "".join(line for f, _s, _n in w.files for line in f.read_text("utf-8").splitlines(keepends=True) if not line.startswith("--"))
            stmts = [s for s in sql.split(";\n") if s.startswith("UPDATE")]
        self.assertGreater(len(stmts), 1)
        self.assertTrue(all(len(s.encode()) + 2 <= STMT_MAX for s in stmts))
        self.assertEqual(sum(s.count("('v") for s in stmts), 4000)


if __name__ == "__main__":
    unittest.main(verbosity=2)
