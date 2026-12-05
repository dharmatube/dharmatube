#!/usr/bin/env python3
"""Tests for pipeline/backup_r2.py on a small pipeline database (db.SCHEMA): the export reads without writing, cuts
files at the size limit, records rows and digests in the manifest, and rebuild() gives every row back. No upload, no
network. Stdlib unittest.

  python3 -I pipeline/test_backup_r2.py
"""
from __future__ import annotations

import contextlib
import gzip
import hashlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_r2  # noqa: E402
import db  # noqa: E402


class BackupTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = self.dir / "pipeline.db"
        con = db.init_db(self.db)
        con.execute("INSERT INTO channels (channel_id, name, school, band, why) VALUES ('UC1', '示例道场', 'chan', '主推', '可信')")
        for i in range(5000):
            vid = f"v{i:010d}"
            con.execute("INSERT INTO videos (video_id, channel_id, title, fetched_at, made_for_kids, privacy, detail_fetched) "
                        "VALUES (?, 'UC1', 't', '2026-11-20T00:00:00Z', 0, 'public', 1)", (vid,))
            # incompressible-ish labels so a small chunk limit cuts several files
            noise = hashlib.sha256(vid.encode()).hexdigest() * 8
            con.execute("INSERT INTO labels (video_id, prompt_version, model, json, in_tokens, out_tokens, created_at, input_meta) "
                        "VALUES (?, 'v2', 'm', ?, 10, 5, '2026-11-12', '{}')", (vid, json.dumps({"essence": 3, "n": noise})))
        con.execute("INSERT INTO quota_log (day, units, calls) VALUES ('2026-11-20', 100, 2)")
        con.commit()
        con.close()
        self.verdicts = self.dir / "scan-verdict-reviewed.json"
        self.verdicts.write_text(json.dumps({"UC1": {"verdict": "keep"}}, ensure_ascii=False))
        self.out = self.dir / "out"
        self.out.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def export(self, chunk: int) -> dict:
        with contextlib.redirect_stdout(io.StringIO()):
            return backup_r2.export(self.db, self.verdicts, self.out, chunk)

    def test_export_reads_only_and_rebuild_gives_every_row_back(self) -> None:
        before = hashlib.sha256(self.db.read_bytes()).hexdigest()
        m = self.export(chunk=backup_r2.MIB)  # tiny limit: a new file every 2,000 rows
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), before, "the database is not written")
        labels = m["parts"]["labels"]
        self.assertEqual(labels["rows"], 5000)
        self.assertEqual([f["rows"] for f in labels["files"]], [2000, 2000, 1000])
        self.assertIn("CREATE TABLE", labels["schema"])
        self.assertEqual(m["parts"]["refresh-videos"]["rows"], 5000)
        self.assertEqual(m["parts"]["refresh-videos"]["columns"], ["video_id", "fetched_at", "made_for_kids", "privacy", "detail_fetched", "updated_at"])
        self.assertEqual(m["parts"]["meta"]["rows"], 0)
        for f in backup_r2.all_files(m):
            p = self.out / f["name"]
            self.assertEqual(p.stat().st_size, f["bytes"])
            self.assertEqual(backup_r2.digests(p), (f["sha256"], f["md5"]))
        with gzip.open(self.out / labels["files"][0]["name"], "rt", encoding="utf-8") as g:
            first = json.loads(g.readline())
        self.assertEqual(set(first), {"video_id", "prompt_version", "model", "json", "in_tokens", "out_tokens", "created_at", "input_meta"})
        on_disk = json.loads((self.out / "manifest.json").read_text())
        self.assertEqual(on_disk["parts"].keys(), m["parts"].keys())

        (self.verdicts).unlink()  # the restore writes it back from the backup
        with contextlib.redirect_stdout(io.StringIO()):
            restored = backup_r2.rebuild(self.out, m)
        a, b = sqlite3.connect(self.db), sqlite3.connect(restored)
        q = "SELECT video_id, prompt_version, model, json, in_tokens, out_tokens, created_at, input_meta FROM labels ORDER BY video_id"
        self.assertEqual(a.execute(q).fetchall(), b.execute(q).fetchall())
        self.assertEqual(b.execute("SELECT name, why FROM channels").fetchall(), [("示例道场", "可信")])
        self.assertEqual(b.execute("SELECT count(*), sum(made_for_kids = 0) FROM refresh_videos").fetchone(), (5000, 5000))
        self.assertEqual(b.execute("SELECT units FROM quota_log").fetchone(), (100,))
        self.assertEqual(json.loads((self.out / "scan-verdict-reviewed.json").read_text()), {"UC1": {"verdict": "keep"}})

    def test_default_chunks_fit_under_wranglers_limit(self) -> None:
        self.assertLess(200 * backup_r2.MIB, backup_r2.WRANGLER_MAX)
        m = self.export(chunk=200 * backup_r2.MIB)
        self.assertEqual(len(m["parts"]["labels"]["files"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
