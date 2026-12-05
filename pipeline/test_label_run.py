#!/usr/bin/env python3
"""Tests for label_batch.py's measuring batch / report / money guard and label_run.py's rolling driver.
No network: the Vertex adapter is replaced by FakeVertex (real request bodies in, Vertex-shaped result lines out,
parsed by the real VertexBatches.parse). Synthetic databases in temp dirs. Stdlib unittest.

  python3 -I pipeline/test_label_run.py
"""
from __future__ import annotations

import contextlib
import io
import json
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import label_batch as lb  # noqa: E402
import label_run as lr  # noqa: E402
import label_videos as lv  # noqa: E402
import llm  # noqa: E402

# language, layer, channels, videos each. "other" languages are each < 0.5% of the total.
BIG = [("th", "core", 4, 600), ("th", "listed", 3, 300), ("zh-Hant", "core", 3, 500), ("zh-Hant", "major", 2, 400),
       ("zh-Hant", "listed", 4, 50), ("en", "core", 2, 700), ("en", "listed", 5, 150), ("ko", "core", 2, 800),
       ("ko", "watch", 2, 75), ("vi", "core", 2, 600)]
SMALL = [(f"x{k:02d}", "listed" if k % 2 else "core", 1, 15 if k < 8 else 40) for k in range(14)]


def build_db(path: Path) -> None:
    con = db.connect(path)
    c = 0
    for lang, layer, n_ch, n_vid in BIG + SMALL + [("en", "core", 1, 30)]:
        for _ in range(n_ch):
            cid = f"UC{c:022d}"
            excluded = 1 if (lang, layer, n_ch, n_vid) == ("en", "core", 1, 30) else 0
            con.execute("INSERT INTO channels (channel_id, name, language, layer, band, score, subscribers, excluded, "
                        "tradition, region) VALUES (?,?,?,?,?,?,?,?,?,?)",
                        (cid, f"Channel {c} ({lang})", lang, layer, "主推", 100 - c, 1000 * c, excluded, "theravada", "TH"))
            for i in range(n_vid):
                con.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec,
                               is_short, is_live, detail_fetched, privacy) VALUES (?,?,?,?,?,?,?,?,?,?)""",
                            (f"{c:03d}v{i:07d}", cid, f"Dharma talk {i} of channel {c}", "A talk.\nwww.example.org",
                             f"2025-{1 + i % 12:02d}-{1 + i % 28:02d}T{i % 24:02d}:00:00Z", 1800, 0, 0, 1, "public"))
            con.execute("""INSERT INTO videos (video_id, channel_id, title, published_at, is_short, is_live, detail_fetched,
                           privacy) VALUES (?,?,?,?,1,0,1,'public')""", (f"{c:03d}short00", cid, "a short", "2025-01-01"))
            c += 1
    con.commit()
    lb.migrate(con)
    con.close()


class FakeVertex(lb.VertexBatches):
    """Vertex batch prediction in memory. Class-level state = the provider's side, which outlives a crashed driver."""
    jobs: dict = {}
    submit_errors: list = []
    next_state = "JOB_STATE_SUCCEEDED"
    rounds = 1
    in_x = 1.2
    out_per_video = 60
    think = 5
    bad_every = 0

    @classmethod
    def reset(cls):
        cls.jobs, cls.submit_errors, cls.next_state, cls.rounds = {}, [], "JOB_STATE_SUCCEEDED", 1
        cls.in_x, cls.out_per_video, cls.think, cls.bad_every = 1.2, 60, 5, 0

    def submit(self, bodies, model, tag):
        if FakeVertex.submit_errors:
            e = FakeVertex.submit_errors.pop(0)
            if e is not None:
                raise e
        bid = f"projects/1/locations/global/batchPredictionJobs/{len(FakeVertex.jobs) + 1}"
        FakeVertex.jobs[bid] = {"bodies": bodies, "polls": 0, "state": FakeVertex.next_state, "t": time.time()}
        return bid, "JOB_STATE_PENDING"

    def poll(self, batch_id):
        j = FakeVertex.jobs[batch_id]
        j["polls"] += 1
        if j["polls"] < FakeVertex.rounds:
            return False, "JOB_STATE_RUNNING {}", {}
        iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t))  # noqa: E731
        return True, f"{j['state']} {{}}", {"state": j["state"], "createTime": iso(j["t"]) + "Z",
                                            "startTime": iso(j["t"] + 300) + ".123456789Z",
                                            "endTime": iso(j["t"] + 2100) + "Z",
                                            "completionStats": {"successfulCount": str(len(j["bodies"]))}}

    def download(self, batch_id, info, dest):
        j = FakeVertex.jobs[batch_id]
        lines = []
        if j["state"] == "JOB_STATE_SUCCEEDED":
            k = 0
            for body in j["bodies"]:
                req = body["request"]
                user = req["contents"][0]["parts"][0]["text"]
                n = int(re.search(r"^(\d+) videos:$", user, re.M).group(1))
                objs = []
                for i in range(1, n + 1):
                    k += 1
                    bad = FakeVertex.bad_every and k % FakeVertex.bad_every == 0
                    objs.append({"n": i, "ct": "bogus-type" if bad else ("teaching" if i % 3 else "chanting"),
                                 "dr": 3, "ev": 2, "q": 2, "es": i % 4, "lv": 1, "ol": "th", "tz": "佛法开示",
                                 "te": "A Dharma Talk", "tp": ["mindfulness"]})
                est = lv.est_tokens_script(req["systemInstruction"]["parts"][0]["text"] + user) + self.extra_in_tokens()
                lines.append({"status": "", "processed_time": "2026-11-17T10:30:00Z", "request": req, "response": {
                    "candidates": [{"content": {"parts": [{"text": json.dumps(objs, ensure_ascii=False)}]},
                                    "finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": int(est * FakeVertex.in_x),
                                      "candidatesTokenCount": n * (FakeVertex.out_per_video - FakeVertex.think),
                                      "thoughtsTokenCount": n * FakeVertex.think},
                    "modelVersion": "gemini-3.1-flash-lite"}})
        dest.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines), "utf-8")
        return dest


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = Path(tempfile.mkdtemp(prefix="dt-lr-tpl-")) / "t.db"
        build_db(cls.template)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.template.parent, ignore_errors=True)

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-lr-"))
        self.db = self.tmp / "t.db"
        shutil.copy(self.template, self.db)
        (self.tmp / "gloss").mkdir()
        FakeVertex.reset()
        self.p = mock.patch.dict(lb.PROVIDERS, {"vertex": FakeVertex})
        self.p.start()
        self.env = mock.patch.dict("os.environ", {"DHARMATUBE_GCP_PROJECT": "t", "DHARMATUBE_GCS_BUCKET": "b"})
        self.env.start()

    def tearDown(self):
        self.p.stop()
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def common(self):
        return ["--db", str(self.db), "--glossary-dir", str(self.tmp / "gloss")]

    def lb(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            try:
                rc = lb.main([*argv, *self.common()])
            except SystemExit as e:
                rc = e.code
        if isinstance(rc, str):
            return 1, buf.getvalue() + rc
        return rc, buf.getvalue()

    def lr(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            try:
                rc = lr.main([*argv, *self.common(), "--log", str(self.tmp / "run.log"),
                              "--lock", str(self.tmp / "run.lock")], sleep=lambda s: None)
            except SystemExit as e:
                rc = e.code
        if isinstance(rc, str):
            return 1, buf.getvalue() + rc
        return rc, buf.getvalue()

    def reset_db(self):
        for x in (self.db, self.db.with_name("t.db-wal"), self.db.with_name("t.db-shm")):
            x.unlink(missing_ok=True)
        shutil.copy(self.template, self.db)

    def con(self):
        c = sqlite3.connect(self.db)
        c.row_factory = sqlite3.Row
        return c

    def ro(self):
        return lb.connect_ro(self.db)


class MeasureTest(Base):
    def test_apportion(self):
        a = lb.apportion({"a": 50, "b": 30, "c": 20}, 10)
        self.assertEqual(a, {"a": 5, "b": 3, "c": 2})
        a = lb.apportion({"a": 98, "b": 1, "c": 1}, 10, {"b": 3, "c": 1})
        self.assertEqual((a["b"], a["c"], sum(a.values())), (3, 1, 10))
        a = lb.apportion({"a": 90, "b": 10}, 10, None, {"a": 4})
        self.assertEqual(a, {"a": 4, "b": 6})
        self.assertEqual(lb.apportion({"a": 0, "b": 5}, 3), {"a": 0, "b": 3})

    def test_allocation_strata_and_other_bucket(self):
        ids, info = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        st = info["strata"]
        by_b = Counter()
        for (b, _), v in st.items():
            by_b[b] += v["slots"]
        self.assertEqual(sum(by_b.values()), 20)
        self.assertEqual(by_b["other"], 10)                       # 14 small languages pooled, at least 10 channels
        self.assertTrue(all(by_b[b] >= 1 for b in ("th", "zh-Hant", "en", "ko", "vi")))
        self.assertGreaterEqual(by_b["th"], by_b["vi"])
        self.assertNotIn("x00", by_b)
        self.assertEqual(set(info["other_langs"]), {f"x{k:02d}" for k in range(14)})
        # each stratum's videos reach its slots x 20 (15-video channels topped up by the next channel drawn)
        for s, v in st.items():
            if v["slots"]:
                self.assertGreaterEqual(v["videos"], v["slots"] * 20 - 0, s)
                self.assertLess(v["videos"], v["slots"] * 20 + 10, s)
        self.assertEqual(len(ids), len(set(ids)))
        con = self.ro()
        ex = {r[0] for r in con.execute("SELECT v.video_id FROM videos v JOIN channels c USING(channel_id) "
                                        "WHERE c.excluded=1 OR v.is_short=1")}
        self.assertFalse(ex & set(ids))

    def test_determinism_and_real_order(self):
        a, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        b, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        c, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=8)
        self.assertEqual(a, b)
        self.assertNotEqual(a, c)
        con = self.ro()
        ch = {v: r for v, r in con.execute("SELECT video_id, channel_id FROM videos")}
        blocks: dict = {}
        for v in a:
            blocks.setdefault(ch[v], []).append(v)
        order = list(dict.fromkeys(ch[v] for v in a))
        self.assertEqual(len(order), len(blocks))                  # one contiguous block per channel
        for cid, vs in blocks.items():                             # consecutive in the real run's order
            full = lb.channel_todo(con, cid, "v2", False, set())
            i = full.index(vs[0])
            self.assertEqual(full[i:i + len(vs)], vs)
        real = [r[0] for r in con.execute(f"SELECT c.channel_id FROM channels c ORDER BY {db.channel_priority_sql()}, "
                                          "c.channel_id") if r[0] in blocks]
        self.assertEqual(order, real)                              # channels in the real priority order

    def test_dry_run_table_and_same_channel_packing(self):
        out = self.tmp / "m.requests.jsonl"
        rc, text = self.lb("--submit", "--measure-channels", "20", "--measure-per-channel", "20", "--dry-run",
                           "--seed", "7", "--out", str(out))
        self.assertEqual(rc, 0, text)
        self.assertIn("measuring batch: videos (channels) per channel language x layer", text)
        self.assertRegex(text, r"other\s+\d")
        self.assertIn("dry run: nothing sent", text)
        self.assertEqual(self.con().execute("SELECT COUNT(*) FROM label_batches").fetchone()[0], 0)
        reqs = [json.loads(x) for x in out.read_text().splitlines()]
        ch = {v: r for v, r in self.con().execute("SELECT video_id, channel_id FROM videos")}
        sizes = Counter(ch[v] for g in reqs for v in g["video_ids"])
        blocks = list(dict.fromkeys(ch[v] for g in reqs for v in g["video_ids"]))
        cum, unaligned = 0, 0
        for cid in blocks[:-1]:
            cum += sizes[cid]
            unaligned += cum % 10 != 0
        multi = sum(1 for g in reqs if len({ch[v] for v in g["video_ids"]}) > 1)
        self.assertLessEqual(multi, unaligned)                     # a request spans channels only at an odd boundary
        self.assertGreater(sum(1 for g in reqs if len(g["video_ids"]) == 10), 0.8 * len(reqs))

    def test_measure_requires_max_usd(self):
        rc, text = self.lb("--submit", "--measure-channels", "20")
        self.assertNotEqual(rc, 0)
        self.assertIn("--max-usd", text)

    def submit_and_collect_measure(self):
        rc, text = self.lb("--submit", "--measure-channels", "20", "--measure-per-channel", "20", "--seed", "7",
                           "--max-usd", "5")
        self.assertEqual(rc, 0, text)
        rc, text = self.lb("--collect")
        self.assertEqual(rc, 0, text)

    def test_stored_as_v2_and_skipped_later(self):
        ids, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        self.submit_and_collect_measure()
        con = self.con()
        self.assertEqual(con.execute("SELECT kind, n_videos FROM label_batches").fetchone()[:], ("measure", len(ids)))
        n = con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version='v2'").fetchone()[0]
        self.assertEqual(n, len(ids))
        self.assertEqual(con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version LIKE 'v2-ab%'").fetchone()[0], 0)
        todo = lb.todo_ids(self.ro(), "v2", 100_000, None, False)
        self.assertFalse(set(ids) & set(todo))                     # the full run skips them
        again, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        self.assertFalse(set(ids) & set(again))
        r = con.execute("SELECT * FROM label_batch_reqs LIMIT 1").fetchone()
        self.assertEqual(r["state"], "ok")
        self.assertGreater(r["in_tok"], r["est_in"])               # in_x 1.2
        self.assertEqual(r["think_tok"], 5 * len(json.loads(r["video_ids"])))

    def test_pending_videos_are_skipped(self):
        rc, text = self.lb("--submit", "--measure-channels", "20", "--measure-per-channel", "20", "--seed", "7",
                           "--max-usd", "5")
        self.assertEqual(rc, 0, text)
        sent = {v for (x,) in self.con().execute("SELECT video_ids FROM label_batch_reqs") for v in json.loads(x)}
        self.assertFalse(sent & set(lb.todo_ids(self.ro(), "v2", 100_000, None, False)))
        again, _ = lb.measure_ids(self.ro(), "v2", 20, 20, seed=7)
        self.assertFalse(sent & set(again))

    def test_report(self):
        FakeVertex.bad_every = 50
        self.submit_and_collect_measure()
        out = self.tmp / "rep.md"
        rc, text = self.lb("--measure-report", "--out", str(out), "--max-usd", "280")
        self.assertEqual(rc, 0, text)
        rep = out.read_text()
        self.assertIn("Projected whole library", rep)
        for lang in ("th", "zh-Hant", "en", "ko", "vi", "other"):
            self.assertRegex(rep, rf"\| {re.escape(lang)} \| [\d,]+ \| [\d,]+ \|")
        self.assertRegex(rep, r"\| th \|[^\n]*\| 1\.2\d \|")       # actual / estimate = in_x
        self.assertIn("**1.2", rep)                                  # the max ratio
        self.assertIn("output tokens per video (incl. thinking, over", rep)
        self.assertIn("**60**", rep)                                 # p99.9 out per video
        self.assertIn("--max-out-per-video 200", rep)                # 60 x 1.25 < 200
        self.assertIn("--worst-in-x 1.3", rep)
        self.assertIn("essence = 3", rep)
        self.assertIn("| chanting |", rep)
        self.assertIn("invalid", rep)
        self.assertIn("content_type", rep)
        self.assertRegex(rep, r"\| `\d+` \| JOB_STATE_SUCCEEDED \|.*\| 5\.0 \| 30\.0 \| 35\.0 \|")
        reading = out.with_name("rep.reading.md").read_text()
        heads = re.findall(r"^## (\S+) ", reading, re.M)
        self.assertEqual(set(heads), {"th", "zh-Hant", "en", "ko", "vi"})   # >= 1% languages, not "other"
        self.assertEqual(len(re.findall(r"^### ", reading, re.M)), 25)
        self.assertIn("title_zh: 佛法开示", reading)
        # projection = sum over languages of library videos x measured $/video
        con = self.ro()
        lib = lb.library_counts(con, "v2")
        self.assertGreater(sum(n for n, _ in lib.values()), 10_000)


class ParserTest(Base):
    def test_truncated_reply_loses_only_the_last(self):
        con = self.con()
        vids = [r[0] for r in con.execute("SELECT video_id FROM videos WHERE is_short=0 ORDER BY video_id LIMIT 10")]
        objs = [{"n": i, "ct": "teaching", "dr": 3, "ev": 3, "q": 2, "es": 2, "lv": 1, "ol": "en", "tz": "讲座",
                 "te": "Talk"} for i in range(1, 11)]
        text = json.dumps(objs, ensure_ascii=False)
        cut = text[:text.rindex('{"n": 10') + 30]                   # cut inside object 10
        c = lb.store_reply(con, "v2", "test", vids, cut, {"in": 100, "out": 50}, "MAX_TOKENS", None, ref="t")
        con.commit()
        self.assertEqual((c["ok"], c["invalid"]), (9, 1))
        e = con.execute("SELECT video_id, error FROM label_errors").fetchall()
        self.assertEqual([r[0] for r in e], [vids[9]])
        self.assertIn("not valid JSON (stop=MAX_TOKENS)", e[0][1])
        cut2 = text[:text.rindex('{"n": 9')]                         # cut between objects 8 and 9
        c = lb.store_reply(con, "v2b", "test", vids, cut2, {"in": 100, "out": 50}, "MAX_TOKENS", None, ref="t")
        self.assertEqual((c["ok"], c["invalid"]), (8, 2))

    def test_missing_result_lines_count_as_failed(self):
        rc, text = self.lb("--submit", "--requests", "3", "--max-usd", "5", "--layer", "watch")
        self.assertEqual(rc, 0, text)
        bid = next(iter(FakeVertex.jobs))
        FakeVertex.jobs[bid]["bodies"] = FakeVertex.jobs[bid]["bodies"][:2]    # provider returns 2 of 3 lines
        rc, text = self.lb("--collect")
        r = self.con().execute("SELECT ok, invalid, failed FROM label_batches").fetchone()
        self.assertEqual(tuple(r), (20, 0, 10))
        self.assertEqual(self.con().execute("SELECT COUNT(*) FROM label_batch_reqs WHERE state='missing'").fetchone()[0], 1)
        self.assertEqual(len(lb.todo_ids(self.ro(), "v2", 1000, ["watch"], False)), 150 - 20)

    def test_money_guard(self):
        self.assertEqual(lb.money_guard(10, 2, 3, 5), (True, 10))
        self.assertEqual(lb.money_guard(10, 2, 3, 5.01)[0], False)
        p = lb.Prices(0.125, 0.75)
        self.assertAlmostEqual(p.worst(1000, 4000, 1.0), (1000 * 0.125 + 4000 * 0.75) / 1e6)
        self.assertAlmostEqual(p.worst(1000, 4000), (1500 * 0.125 + 4000 * 0.75) / 1e6)


class DriverTest(Base):
    def job_worst(self, videos=50):
        """Worst case of the first job of the watch layer as the driver would build it."""
        con = self.ro()
        args = lb.argparse.Namespace(per_request=10, max_out_per_video=400, assume_out=None, worst_in_x=1.5)
        ctx = lv.Ctx(con=con, db_path=self.db, base=self.tmp, glossary=None, subs_dir=self.tmp / "subs")
        p = lb.plan(ctx, lv.Prompt("v2"), args, lb.todo_ids(con, "v2", videos, ["watch"], False),
                    self.tmp / "x.jsonl", lb.Prices(0.125, 0.75), "v2", lb.VertexBatches().extra_in_tokens())
        return p["worst_usd"]

    def run_args(self, fence, *extra):
        return ["--max-usd", f"{fence:.6f}", "--layer", "watch", "--requests-per-job", "5", "--interval", "0",
                "--baseline-usd-per-video", "0.001", *extra]

    def guarded(self):
        calls = []
        orig = lb.money_guard

        def g(max_usd, spent, open_worst, this_worst):
            r = orig(max_usd, spent, open_worst, this_worst)
            calls.append((max_usd, spent, open_worst, this_worst, r[0]))
            return r
        return calls, mock.patch.object(lb, "money_guard", g)

    def test_headroom_waits_then_fills_then_done(self):
        w1 = self.job_worst()
        calls, patch = self.guarded()
        with patch:
            rc, text = self.lr(*self.run_args(2.5 * w1))
        self.assertEqual(rc, 0, text)
        self.assertIn("DONE", text)
        self.assertEqual([c[4] for c in calls], [True, True, True])
        for fence, spent, ow, tw, ok in calls:
            self.assertEqual(ok, spent + ow + tw <= fence)
        self.assertGreater(calls[2][1], 0)                                       # spent counted after collecting
        con = self.con()
        self.assertEqual(con.execute("SELECT COUNT(*), SUM(collected_at IS NULL), SUM(kind='run') FROM label_batches")
                         .fetchone()[:], (3, 0, 3))
        self.assertEqual(con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version='v2'").fetchone()[0], 150)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM label_batches WHERE checked=1").fetchone()[0], 3)
        log = (self.tmp / "run.log").read_text()
        self.assertLess(log.index("collected projects"), log.index("submitted job 3"))   # 3rd waited for headroom
        self.assertIn("waiting: headroom", log)
        self.assertFalse(list((self.tmp / "label_batches").glob("*.requests.jsonl")))   # tidied
        self.assertEqual(len(list((self.tmp / "label_batches").glob("*.results.jsonl.gz"))), 3)

    def test_stop_on_price(self):
        rc, text = self.lr("--max-usd", "100", "--layer", "watch", "--requests-per-job", "5",
                           "--baseline-usd-per-video", "0.0000001")
        self.assertEqual(rc, lr.EXIT_STOP, text)
        self.assertIn("STOP: price: the last 3 jobs", text)
        self.assertIn("STOP: price", (self.tmp / "run.log").read_text())

    def test_price_needs_three_jobs(self):
        rc, text = self.lr("--max-usd", "100", "--layer", "watch", "--requests-per-job", "8",
                           "--baseline-usd-per-video", "0.0000001")
        self.assertEqual(rc, 0, text)                                 # only 2 jobs (80 + 70): no 3-job window

    def test_stop_on_invalid_share(self):
        FakeVertex.bad_every = 20                                      # 5% invalid
        rc, text = self.lr("--max-usd", "100", "--layer", "watch", "--requests-per-job", "5",
                           "--baseline-usd-per-video", "1")
        self.assertEqual(rc, lr.EXIT_STOP, text)
        self.assertIn("invalid + failed = 4.00%", text)
        self.assertEqual(self.con().execute("SELECT COUNT(*) FROM label_batches WHERE checked=-1").fetchone()[0], 3)

    def test_stop_on_failed_job(self):
        FakeVertex.next_state = "JOB_STATE_FAILED"
        rc, text = self.lr("--max-usd", "100", "--layer", "watch", "--requests-per-job", "5",
                           "--baseline-usd-per-video", "1")
        self.assertEqual(rc, lr.EXIT_STOP, text)
        self.assertIn("ended JOB_STATE_FAILED", text)
        for state in ("JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"):
            self.assertIn(state.replace("JOB_STATE_", ""), lb.STOP_STATES)

    def test_429_is_retried_next_round(self):
        FakeVertex.submit_errors = [llm.LLMError("POST x: HTTP 429: RESOURCE_EXHAUSTED quota", status=429)]
        rc, text = self.lr(*self.run_args(100))
        self.assertEqual(rc, 0, text)
        self.assertIn("quota / 429 on submit, not a failure", text)
        self.assertIn("DONE", text)
        con = self.con()
        self.assertEqual(con.execute("SELECT COUNT(*) FROM label_batches WHERE batch_id LIKE 'pending:%'").fetchone()[0], 0)
        self.assertEqual(con.execute("SELECT kind FROM label_events WHERE source='submit'").fetchone()[0], "quota")
        self.assertEqual(con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version='v2'").fetchone()[0], 150)

    def test_upload_failure_is_retried_unknown_outcome_stops(self):
        e = llm.LLMError("upload: connection reset", retryable=True)
        e.no_job = True
        FakeVertex.submit_errors = [e]
        rc, text = self.lr(*self.run_args(100))
        self.assertEqual(rc, 0, text)
        self.assertIn("submit failed before any job existed", text)
        # a timeout on job creation: the job may exist -> keep its worst case in flight, stop
        self.reset_db()
        FakeVertex.reset()
        FakeVertex.submit_errors = [llm.LLMError("POST jobs: timed out", retryable=True)]
        rc, text = self.lr(*self.run_args(100))
        self.assertEqual(rc, lr.EXIT_SUBMIT, text)
        self.assertIn("outcome unknown", text)
        con = self.con()
        row = con.execute("SELECT batch_id, status, worst_usd FROM label_batches").fetchone()
        self.assertTrue(row[0].startswith("pending:"))
        self.assertEqual(row[1], "UNKNOWN")
        self.assertAlmostEqual(lb.inflight_worst(con)[1], row[2])
        rc, text = self.lr(*self.run_args(100))                         # restart: still refuses
        self.assertEqual(rc, lr.EXIT_SUBMIT, text)
        rc, text = self.lb("--forget", row[0])
        self.assertEqual(rc, 0, text)
        rc, text = self.lr(*self.run_args(100))
        self.assertEqual(rc, 0, text)

    def test_lock_refuses_second_copy(self):
        lock = lr.Lock(self.tmp / "run.lock")
        self.assertTrue(lock.acquire())
        try:
            rc, text = self.lr(*self.run_args(100))
            self.assertEqual(rc, lr.EXIT_LOCKED, text)
            self.assertIn("another label_run.py holds", text)
            self.assertFalse(lr.Lock(self.tmp / "run.lock").acquire())
        finally:
            lock.release()
        again = lr.Lock(self.tmp / "run.lock")
        self.assertTrue(again.acquire())
        again.release()

    def test_resume_after_crash(self):
        w1 = self.job_worst()
        FakeVertex.rounds = 3                                             # jobs take a while
        rc, text = self.lr(*self.run_args(2.5 * w1, "--max-rounds", "1"))   # "crash" after round 1
        self.assertEqual(rc, 0, text)
        con = self.con()
        self.assertEqual(con.execute("SELECT COUNT(*) FROM label_batches WHERE collected_at IS NULL").fetchone()[0], 2)
        rc, text = self.lr(*self.run_args(2.5 * w1))                       # restart: collects, continues, finishes
        self.assertEqual(rc, 0, text)
        self.assertIn("DONE", text)
        con = self.con()
        self.assertEqual(con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version='v2'").fetchone()[0], 150)
        sent = [v for (x,) in con.execute("SELECT video_ids FROM label_batch_reqs") for v in json.loads(x)]
        self.assertEqual(len(sent), len(set(sent)))                      # nothing submitted twice
        self.assertEqual(len(FakeVertex.jobs), 3)

    def test_fence_reached_shrinks_then_stops(self):
        w1 = self.job_worst()
        calls, patch = self.guarded()
        with patch:
            rc, text = self.lr(*self.run_args(0.6 * w1, "--min-job-requests", "2"))
        self.assertEqual(rc, 0, text)
        self.assertIn("FENCE REACHED", text)
        self.assertIn("shrinking the job", text)
        con = self.con()
        spent = lb.spent_usd(con)
        self.assertLessEqual(spent, 0.6 * w1)
        for fence, sp, ow, tw, ok in calls:
            if ok:
                self.assertLessEqual(sp + ow + tw, fence + 1e-12)
        self.assertLess(con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version='v2'").fetchone()[0], 150)

    def test_refuses_without_baseline(self):
        rc, text = self.lr("--max-usd", "100", "--layer", "watch")
        self.assertEqual(rc, lr.EXIT_REFUSED, text)
        rc, text = self.lr("--layer", "watch")
        self.assertNotEqual(rc, 0)

    def test_dry_run_on_read_only_db(self):
        before = self.db.read_bytes()
        w1 = self.job_worst()
        rc, text = self.lr(*self.run_args(2.5 * w1, "--dry-run"))
        self.assertEqual(rc, 0, text)
        self.assertIn("DRY RUN", text)
        self.assertEqual(len(re.findall(r"submitted job \d+: sim/", text)), 3)
        self.assertIn("DONE", text)
        con = self.con()
        self.assertEqual(con.execute("SELECT COUNT(*) FROM label_batches").fetchone()[0], 0)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM labels").fetchone()[0], 0)
        self.assertFalse((self.tmp / "run.log").exists())
        self.assertEqual(self.db.read_bytes(), before)
        rc, text = self.lr(*self.run_args(2.5 * w1, "--dry-run", "--sim-every", "3"))
        self.assertEqual(rc, 0, text)
        self.assertIn("DONE", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
