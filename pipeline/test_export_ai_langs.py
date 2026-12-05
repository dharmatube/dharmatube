#!/usr/bin/env python3
"""videos.ai_langs (site migration 0011) belongs to the Worker: a re-export must leave it as it is.
The export runs on a throwaway synthetic database; its seed files are applied to a SQLite database built from the site's
own migrations, in which the Worker had already stored a transcript and a translation for one video.

  python3 -I pipeline/test_export_ai_langs.py
"""
from __future__ import annotations

import contextlib
import io
import json
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import export_d1  # noqa: E402

MIGRATIONS = Path(__file__).resolve().parent.parent / "site" / "migrations"


class ExportKeepsAiLangsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-ailangs-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def export(self, path: Path, out: Path) -> list[Path]:
        gl_dir = self.tmp / "glossary"
        gl_dir.mkdir(exist_ok=True)
        argv = ["export_d1.py", "--db", str(path), "--out", str(out), "--glossary-dir", str(gl_dir)]
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(export_d1.main(), 0)
        return sorted(out.glob("*.sql"))

    def test_reexport_keeps_ai_langs(self):
        path = self.tmp / "t.db"
        con = db.connect(path)
        con.execute("INSERT INTO channels (channel_id, name, band, layer, pull_status, api_title, tradition, excluded) "
                    "VALUES (?,?,?,?,?,?,?,0)", ("UC" + "T" * 22, "Channel T", "主推", "core", "done", "API T", "theravada"))
        ids = [f"v{k:010d}" for k in range(3)]
        for k, vid in enumerate(ids):
            con.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec,
                 privacy, detail_fetched, embeddable, live_broadcast) VALUES (?,?,?,?,?,1800,'public',1,1,'none')""",
                        (vid, "UC" + "T" * 22, f"Talk {k}", "desc", f"2025-01-{k + 1:02d}T00:00:00Z"))
            con.execute("INSERT INTO labels (video_id, prompt_version, model, json, created_at) VALUES (?,?,?,?,?)",
                        (vid, "v1", "m", json.dumps({"dharma_relevance": 3, "is_commercial": False}), "2026-01-01T00:00:00Z"))
        con.commit()
        con.close()

        files = self.export(path, self.tmp / "seed")
        videos_sql = "".join(f.read_text("utf-8") for f in files if f.name.endswith("_videos.sql"))
        self.assertIn("ON CONFLICT(video_id) DO UPDATE SET", videos_sql)
        self.assertNotIn("ai_langs", videos_sql, "the export never lists the Worker's column")
        self.assertIn("sub_langs=excluded.sub_langs", videos_sql, "sub_langs stays the export's own")

        site = sqlite3.connect(":memory:")
        for m in sorted(MIGRATIONS.glob("*.sql")):
            site.executescript(m.read_text("utf-8"))
        for f in files:
            if not f.name.startswith("0000_"):
                site.executescript(f.read_text("utf-8"))
        # the Worker registers an upload (POST /admin/subs/register) and finishes a translation (/api/translate)
        site.execute("UPDATE videos SET ai_langs = 'subs:th,tr:zh' WHERE video_id = ?", (ids[1],))
        site.commit()
        # the same export again (a re-export over the live table)
        for f in files:
            if not f.name.startswith("0000_"):
                site.executescript(f.read_text("utf-8"))
        rows = dict(site.execute("SELECT video_id, ai_langs FROM videos"))
        self.assertEqual(rows[ids[1]], "subs:th,tr:zh")
        self.assertIsNone(rows[ids[0]])
        self.assertEqual(len(rows), 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
