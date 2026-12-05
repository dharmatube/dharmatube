#!/usr/bin/env python3
"""Tests for subs_eval.py with transcribe.py's fake Vertex (urlopen mocked; nothing is sent, nothing is paid).

  python3 pipeline/test_subs_eval.py
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import subs_eval as ev  # noqa: E402
import test_transcribe as tt  # noqa: E402
import transcribe as tx  # noqa: E402

COLS = ["lang", "n", "video_id", "channel", "channel_id", "title", "content_type", "licence", "video_minutes", "start",
        "end", "start_sec", "excerpt_start", "excerpt_end", "start_basis", "year", "live_archive", "interpreted", "url"]


def eval_row(lang: str, n: int, vid: str, start: int, cid: str) -> dict:
    return {"lang": lang, "n": n, "video_id": vid, "channel": "Channel", "channel_id": cid, "title": f"Talk {vid}",
            "content_type": "teaching", "licence": "cc", "video_minutes": 60, "start": tx.fmt_ts(start),
            "end": tx.fmt_ts(start + 600), "start_sec": start, "excerpt_start": tx.fmt_ts(start + 240),
            "excerpt_end": tx.fmt_ts(start + 360), "start_basis": "15% in", "year": 2020, "live_archive": "no",
            "interpreted": "", "url": ""}


class Eval(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-eval-"))
        self.db = self.tmp / "main.db"
        tt.build_db(self.db)
        self.set = self.tmp / "eval-set.tsv"
        rows = [eval_row("en", 1, tt.vid_of(1, 1), 540, tt.CHANNELS[1][0]),
                eval_row("en", 2, tt.vid_of(1, 2), 600, tt.CHANNELS[1][0]),
                eval_row("en", 3, tt.vid_of(2, 1), 540, tt.CHANNELS[2][0]),
                eval_row("zh", 1, tt.vid_of(0, 1), 540, tt.CHANNELS[0][0]),
                eval_row("zh", 2, tt.vid_of(0, 2), 900, tt.CHANNELS[0][0])]
        with self.set.open("w", encoding="utf-8") as f:
            f.write("\t".join(COLS) + "\n")
            for r in rows:
                f.write("\t".join(str(r[c]) for c in COLS) + "\n")
        self.out = self.tmp / "eval"
        self.env = mock.patch.dict(os.environ, {"GOOGLE_ACCESS_TOKEN": "test-token", "DHARMATUBE_GCP_PROJECT": "trial-test",
                                                "DHARMATUBE_SUBS_GCP_PROJECT": "subs-test"})
        self.env.start()
        self.sleep = mock.patch.object(tx.time, "sleep", lambda s: None)
        self.sleep.start()

    def tearDown(self):
        self.env.stop()
        self.sleep.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ev(self, *argv, fake=None):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf), \
                mock.patch.object(tx.urllib.request, "urlopen", fake or tt.FakeVertex()):
            rc = ev.main([*argv, "--db", str(self.db), "--eval-set", str(self.set), "--out", str(self.out),
                          "--model", "gemini-3.1-flash-lite"])
        return rc, buf.getvalue()

    def test_gate_run_sheets_resume(self):
        main_before = self.db.read_bytes()
        rc, out = self.ev("estimate")
        self.assertEqual(rc, 0, out)
        worst = float(re.search(r"worst case \$([\d.]+)", out).group(1))
        self.assertIn("5 of 5 clips", out)
        fake = tt.FakeVertex()
        rc, out = self.ev("run", "--max-usd", f"{worst / 2:.4f}", fake=fake)       # under the worst case: nothing sent
        self.assertEqual(rc, 2)
        self.assertIn("refused", out)
        self.assertEqual(fake.calls, [])
        rc, out = self.ev("run", fake=fake)                                         # --max-usd is mandatory
        self.assertEqual(rc, 2)

        fake = tt.FakeVertex()
        fake.script[(tt.vid_of(2, 1), 540)] = ["recitation"]                       # refused: not retried
        fake.script[(tt.vid_of(1, 2), 600)] = ["loop", "loop"]                     # a loop twice: failed
        rc, out = self.ev("run", "--max-usd", "1", fake=fake)
        self.assertEqual(rc, 0, out)
        self.assertEqual(sorted(c[2] for c in fake.calls), [540, 540, 540, 600, 600, 900])
        self.assertTrue(all(b - a == 600 for _, _, a, b in fake.calls))             # 10-minute windows
        clip = json.loads((self.out / "clips" / "en" / f"01-{tt.vid_of(1, 1)}.json").read_text())
        self.assertEqual(clip["status"], "ok")
        self.assertEqual(clip["lines"][0]["s"], 540_000)
        self.assertEqual(len(clip["lines"]), 40)                                    # a line every 15 s, merged none
        au = clip["auto"]
        self.assertEqual((au["lines_per_min"], au["monotonic"], au["inside_window"]), (4.0, True, True))
        self.assertEqual(au["flags"], [])
        self.assertEqual(json.loads((self.out / "clips" / "en" / f"03-{tt.vid_of(2, 1)}.json").read_text())["status"],
                         "blocked")
        loop = json.loads((self.out / "clips" / "en" / f"02-{tt.vid_of(1, 2)}.json").read_text())
        self.assertEqual((loop["status"], loop["auto"]["flags"][0]), ("failed", "loop"))
        zh = json.loads((self.out / "clips" / "zh" / f"02-{tt.vid_of(0, 2)}.json").read_text())
        self.assertTrue(zh["lines"][0]["t"].startswith("這是第900秒"))
        self.assertFalse(zh["auto"]["lang_mismatch"])

        sheet = (self.out / "sheets" / "review-en.html").read_text()
        self.assertIn("Scoring excerpt 13:00–15:00", sheet)                       # the excerpt of clip 1 (9:00 + 4–6)
        self.assertIn("Sentence at second 780 of the talk.", sheet)
        self.assertIn("refused by the model", sheet)
        self.assertEqual(sheet.count("data-k='terms_right'"), 3)
        tsv = (self.out / "sheets" / "scores-en.tsv").read_text().splitlines()
        self.assertEqual(tsv[1].split("\t")[-len(ev.HUMAN_COLS):], ev.HUMAN_COLS)
        self.assertEqual(len(tsv), 2 + 3)
        summ = (self.out / "sheets" / "summary.tsv").read_text()
        self.assertIn("en\t3\t3\t1\t0\t1\t1\t", summ)

        rc, out = self.ev("status")
        self.assertIn("en   blocked 1 | failed 1 | ok 1", out)
        fake2 = tt.FakeVertex()
        rc, out = self.ev("run", "--max-usd", "1", fake=fake2)                     # nothing left: no call, no billing read
        self.assertEqual((rc, fake2.calls, fake2.billing_reads), (0, [], []))
        self.assertEqual(self.db.read_bytes(), main_before)                         # the main database was only read

    def test_flex_and_project_rule(self):
        with mock.patch.dict(os.environ, {"DHARMATUBE_SUBS_GCP_PROJECT": ""}):
            fake = tt.FakeVertex()
            rc, out = self.ev("run", "--max-usd", "1", "--langs", "zh", fake=fake)
            self.assertEqual(rc, 2)
            self.assertIn("--use-trial-project", out)
            self.assertEqual(fake.calls, [])
        _, std = self.ev("estimate", "--langs", "zh")
        _, flex = self.ev("estimate", "--langs", "zh", "--flex")
        w = lambda s: float(re.search(r"worst case \$([\d.]+)", s).group(1))  # noqa: E731
        self.assertAlmostEqual(w(flex), w(std) / 2, delta=0.006)
        fake = tt.FakeVertex(traffic="ON_DEMAND_FLEX")
        rc, out = self.ev("run", "--max-usd", "1", "--langs", "zh", "--flex", fake=fake)
        self.assertEqual(rc, 0, out)
        self.assertEqual(fake.headers[0].get("X-vertex-ai-llm-shared-request-type"), "flex")
        con = sqlite3.connect(self.out / "state.db")
        usd, std_usd = con.execute("SELECT SUM(usd), SUM(std_usd) FROM transcribe_parts").fetchone()
        self.assertAlmostEqual(usd, std_usd / 2)
        clip = json.loads((self.out / "clips" / "zh" / f"01-{tt.vid_of(0, 1)}.json").read_text())
        self.assertTrue(clip["flex_billed"])

    def test_measures_flags(self):
        doc = {"lang": "ja", "start": 0, "end": 600, "status": "ok", "errors": [], "warnings": ["repaired 4 timestamps"],
               "reported_lang": "en", "ts_mode": ["relative"], "model_lines": 3, "usd": 0.01,
               "lines": [{"s": 0, "d": 1000, "t": "hello there"}, {"s": 200_000, "d": 1000, "t": "more words here"},
                         {"s": 400_000, "d": 1000, "t": "and more"}]}
        m = ev.measures(doc, None, None)
        flags = " | ".join(m["flags"])
        for want in ("few lines", "4 timestamps repaired", "200 s without a line", "last line 200 s before the end",
                     "Japanese characters", "model says en", "clip start"):
            self.assertIn(want, flags)


if __name__ == "__main__":
    import unittest as _u
    _u.main(verbosity=2)
