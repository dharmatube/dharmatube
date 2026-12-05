#!/usr/bin/env python3
"""Tests for subs_pilot.py (selection; the translation step through subs_translate.mjs with the mock provider; the
replay dry run). Nothing is sent anywhere, nothing is paid.

  python3 pipeline/test_subs_pilot.py

A small synthetic database and cc-essence.tsv in a temp dir. Stdlib unittest.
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import subs_pilot as sp  # noqa: E402

# channel id, name, language, excluded; videos: (lang, minutes, views, licence)
CHANNELS = {
    "UCen1aaaaaaaaaaaaaaaaaaa": ("English Sangha One", "en", 0),
    "UCen2bbbbbbbbbbbbbbbbbbb": ("English Sangha Two", "en", 0),
    "UCen3ccccccccccccccccccc": ("English Sangha Three", "en", 0),
    "UCexclddddddddddddddddd1": ("Excluded Channel", "en", 1),
    "UCjaonlyeeeeeeeeeeeeeeee": ("Only Zen Temple", "ja", 0),
    "UCzhhantffffffffffffffff": ("台灣佛學院", "zh-Hant", 0),
}


def vid(n: int) -> str:
    return f"v{n:010d}"


def build(tmp: Path) -> tuple[Path, Path]:
    dbp = tmp / "t.db"
    con = db.connect(dbp)
    for cid, (name, lang, ex) in CHANNELS.items():
        con.execute("INSERT INTO channels (channel_id, name, language, excluded, tradition) VALUES (?,?,?,?,?)",
                    (cid, name, lang, ex, "theravada"))
    rows, n = [], 0

    def add(cid, lang, minutes, views, licence="creativeCommon", privacy="public"):
        nonlocal n
        n += 1
        v = vid(n)
        con.execute("""INSERT INTO videos (video_id, channel_id, title, description, duration_sec, privacy, detail_fetched,
                       embeddable, license, live_broadcast, is_live) VALUES (?,?,?,?,?,?,1,1,?,?,0)""",
                    (v, cid, f"Talk {n}", "A talk.", minutes * 60, privacy, licence, "none"))
        con.execute("INSERT INTO labels (video_id, prompt_version, model, json, created_at) VALUES (?,?,?,?,?)",
                    (v, "v2", "test", json.dumps({"essence": 3, "orig_lang": lang, "teachers": []}), db.now_iso()))
        rows.append((v, CHANNELS[cid][0], f"Talk {n}", lang, minutes, views))
        return v

    # English: channel one has the most views; it must stop at the cap (25% of 3 h = 45 min)
    for i in range(6):
        add("UCen1aaaaaaaaaaaaaaaaaaa", "en", 30, 10_000 - i)
    for i in range(6):
        add("UCen2bbbbbbbbbbbbbbbbbbb", "en", 30, 5_000 - i)
    for i in range(6):
        add("UCen3ccccccccccccccccccc", "en", 30, 1_000 - i)
    add("UCen1aaaaaaaaaaaaaaaaaaa", "en", 150, 99_999)                  # over 120 minutes
    add("UCen1aaaaaaaaaaaaaaaaaaa", "en", 30, 88_888, licence="youtube")  # the licence changed since the list
    add("UCexclddddddddddddddddd1", "en", 30, 77_777)                   # channel excluded since
    add("UCen2bbbbbbbbbbbbbbbbbbb", "en", 30, 66_666, privacy="private")
    # Japanese: one channel only, so the cap has to give way
    for i in range(8):
        add("UCjaonlyeeeeeeeeeeeeeeee", "ja", 20, 500 - i)
    # Chinese from a Traditional-script channel: transcript zh-Hant, translations zh and en
    for i in range(4):
        add("UCzhhantffffffffffffffff", "zh", 40, 300 - i)
    con.commit()
    con.close()
    launch = tmp / "translate-launch"
    launch.mkdir()
    with (launch / "cc-essence.tsv").open("w", encoding="utf-8") as f:
        f.write("video_id\tchannel\ttitle\tspoken_lang\tminutes\tviews\n")
        for r in rows:
            f.write("\t".join(map(str, r)) + "\n")
    return dbp, launch


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-pilot-"))
        self.db, self.launch = build(self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def sp(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            rc = sp.main([*argv[:1], "--db", str(self.db), "--launch", str(self.launch), *argv[1:]])
        return rc, buf.getvalue()

    def pilot_rows(self) -> list[list[str]]:
        text = (self.launch / "pilot" / "pilot-list.tsv").read_text(encoding="utf-8")
        return [l.split("\t") for l in text.splitlines() if l and not l.startswith("#")]


class Select(Base):
    def test_mix_cap_and_checks(self):
        rc, out = self.sp("select", "--mix", "en=3,ja=2,zh=2")
        self.assertEqual(rc, 0, out)
        rows = self.pilot_rows()
        ids = {r[0] for r in rows}
        en = [r for r in rows if r[2] == "en"]
        self.assertAlmostEqual(sum(int(r[1]) for r in en) / 60, 3, delta=0.1)
        per = {}
        for r in en:
            per[r[6]] = per.get(r[6], 0) + int(r[1])
        self.assertEqual(sorted(per.values()), [60, 60, 60])               # 25% cannot fill 3 h from 3 channels:
        self.assertIn("relaxed to 38%", out)                                # raised one step, spread evenly
        self.assertEqual(en[0][4], "10000")                                 # most viewed first
        for bad in (vid(19), vid(20), vid(21), vid(22)):                    # >120 min, licence, excluded, private
            self.assertNotIn(bad, ids)
        self.assertIn("licence youtube 1", out)
        ja = [r for r in rows if r[2] == "ja"]
        self.assertAlmostEqual(sum(int(r[1]) for r in ja) / 60, 2, delta=0.07)  # one channel: the cap gave way
        self.assertIn("cap relaxed", out)
        zh = [r for r in rows if r[2] == "zh"]
        self.assertEqual({r[3] for r in zh}, {"zh-Hant"})
        self.assertIn("Flex PayGo", out)
        self.assertIn("money gate", out)
        # cost: zh-Hant talks get zh and en, English talks only zh, Japanese both
        c = sp.cost_lines([{"hours": 1, "tlang": "zh-Hant"}, {"hours": 1, "tlang": "en"}, {"hours": 1, "tlang": "ja"}],
                          ["zh", "en"])
        self.assertEqual(c["tr_hours"], 5)
        self.assertAlmostEqual(c["flex"], 3 * 0.058 + 5 * 0.041)
        self.assertAlmostEqual(c["standard"], 3 * 0.117 + 5 * 0.041)

    def test_list_feeds_transcribe(self):
        self.sp("select", "--mix", "en=1")
        import transcribe as tx
        ids = tx.read_pick(self.launch / "pilot" / "pilot-list.tsv")
        self.assertEqual(ids, [r[0] for r in self.pilot_rows()])
        self.assertTrue(ids)


class FakeWorkersAi:
    """Workers AI's REST API on localhost: '[n] 〔zh〕<line>' for every numbered line, with usage. out_tokens: what every
    reply says it cost in output tokens (large = an expensive reply, to test the ceiling)."""

    def __init__(self, out_tokens: int = 50):
        import http.server
        import threading
        self.requests: list[dict] = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                outer.requests.append({"path": self.path, "auth": self.headers.get("authorization"), "body": body})
                user = body["messages"][-1]["content"]
                lang = re.search(r"Target language: ([^.\n]+)", user).group(1)
                tag = {"Simplified Chinese": "zh", "English": "en"}.get(lang, lang)
                block = user.split("LINES:\n", 1)[1]
                lines = [m for m in re.findall(r"^\[(\d+)\] (.*)$", block, flags=re.M)]
                text = "\n".join(f"[{n}] 〔{tag}〕{t}" for n, t in lines)
                out = json.dumps({"success": True, "result": {"response": text, "usage": {
                    "prompt_tokens": 500, "completion_tokens": outer.out_tokens}}}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        self.out_tokens = out_tokens
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/client/v4"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()


import re  # noqa: E402
import os  # noqa: E402
from unittest import mock  # noqa: E402

HAVE_NODE = shutil.which("node") is not None


@unittest.skipUnless(HAVE_NODE, "node is needed for the translation step")
class Translate(Base):
    def setUp(self):
        super().setUp()
        import transcribe as tx
        self.sp("select", "--mix", "en=1,zh=1")
        con = sqlite3.connect(self.db)
        tx.migrate(con)
        root = self.launch / "pilot" / "transcribe" / "r2"
        self.ids = []
        for r in self.pilot_rows():
            vid, lang = r[0], r[3]
            text = ("阿姜查說，業是心的意圖。第{i}句" if lang == "zh-Hant" else "Ajahn Chah taught that karma is intention, line {i}.")
            lines = [{"s": i * 4000, "d": 3500, "t": text.format(i=i)} for i in range(100)]
            doc = {"video_id": vid, "lang": lang, "source": "ai", "is_auto": True, "lines": lines}
            (root / "subs" / vid).mkdir(parents=True, exist_ok=True)
            (root / "subs" / vid / f"{lang}.json").write_text(json.dumps(doc, ensure_ascii=False))
            con.execute("INSERT INTO transcribe_videos (video_id, status, lang, created_at, updated_at) VALUES (?,?,?,?,?)",
                        (vid, "done", lang, "t", "t"))
            self.ids.append((vid, lang))
        con.commit()
        con.close()
        self.root = root

    def doc(self, vid, lang):
        p = self.root / "tr" / vid / f"{lang}.json"
        return json.loads(p.read_text()) if p.exists() else None

    def test_mock_writes_the_sites_trdoc_and_resumes(self):
        rc, out = self.sp("translate", "--provider", "mock")
        self.assertEqual(rc, 0, out)
        for vid, lang in self.ids:
            want = ["zh", "en"] if lang == "zh-Hant" else ["zh"]
            for t in want:
                d = self.doc(vid, t)
                self.assertEqual(set(d) - {"partial", "done", "failed"},
                                 {"video_id", "lang", "from", "source", "provider", "model", "glossary", "prompt",
                                  "created_at", "lines"})
                self.assertEqual((d["source"], d["from"], d["lang"], d["provider"], d["prompt"]),
                                 ("ai", lang, t, "mock", "tr-2"))
                self.assertEqual(len(d["lines"]), 100)
                self.assertTrue(all(set(x) == {"s", "d", "t", "h"} for x in d["lines"]))
                self.assertTrue(d["lines"][0]["t"].startswith(f"〔mock {t}〕"))
            self.assertIsNone(self.doc(vid, "en") if lang == "en" else None)
        en_vid = next(v for v, l in self.ids if l == "en")
        self.assertIn("⟦阿姜查⟧", self.doc(en_vid, "zh")["lines"][0]["t"])      # the glossary reached the prompt
        jobs = [json.loads(l) for l in (self.launch / "pilot" / "translate" / "jobs.jsonl").read_text().splitlines()]
        self.assertEqual({tuple(j["targets"]) for j in jobs}, {("zh",), ("zh", "en")})
        rc, out = self.sp("translate", "--provider", "mock")                   # all done: nothing to translate
        self.assertRegex(out, r"translate: 0 of \d+ \(talk, language\) to do \(none\)")

    def test_paid_provider_gate_stop_and_resume(self):
        fake = FakeWorkersAi(out_tokens=400_000)                               # every reply far over its worst case
        self.addCleanup(fake.close)
        env = {"CF_API_TOKEN": "cf-test-token", "CF_ACCOUNT_ID": "acct-test", "CF_API_BASE": fake.url}
        with mock.patch.dict(os.environ, env):
            rc, out = self.sp("translate")                                      # --tr-max-usd is mandatory
            self.assertEqual(rc, 2)
            rc, out = self.sp("translate", "--estimate")
            worst = float(re.search(r"worst case \$([\d.]+)", out).group(1))
            self.assertGreater(worst, 0)
            rc, out = self.sp("translate", "--tr-max-usd", f"{worst / 3:.4f}")  # below the worst case: nothing sent
            self.assertEqual(rc, 2)
            self.assertIn("refused", out)
            self.assertEqual(fake.requests, [])
            rc, out = self.sp("translate", "--tr-max-usd", f"{worst + 0.001:.4f}", "--parallel", "1")
            self.assertEqual(rc, 1, out)                                         # stopped at the ceiling
            self.assertIn("max-usd", out)
            n_first = len(fake.requests)
            self.assertGreater(n_first, 0)
            r0 = fake.requests[0]
            self.assertEqual(r0["auth"], "Bearer cf-test-token")
            self.assertTrue(r0["path"].startswith("/client/v4/accounts/acct-test/ai/run/@cf/deepseek-ai/"))
            self.assertEqual(r0["body"].get("reasoning_effort"), "none")       # as the site sends it
            self.assertNotIn("cf-test-token", out)
            ledger = [json.loads(l) for l in (self.launch / "pilot" / "translate" / "ledger.jsonl").read_text().splitlines()]
            self.assertTrue(any(r.get("error") for r in ledger))
            tasks = [(v, l) for v, l0 in self.ids for l in (["zh", "en"] if l0 == "zh-Hant" else ["zh"])]
            finished = [t for t in tasks if self.doc(*t) and not self.doc(*t).get("partial")]
            self.assertTrue(0 < len(finished) < len(tasks))
            fake.out_tokens = 50
            rc, out = self.sp("translate", "--tr-max-usd", "5")                 # continue: done ones are not asked again
            self.assertEqual(rc, 0, out)
            self.assertEqual(len(fake.requests) - n_first, 3 * (len(tasks) - len(finished)))   # 100 lines = 3 chunks
            for v, l0 in self.ids:
                for l in (["zh", "en"] if l0 == "zh-Hant" else ["zh"]):
                    d = self.doc(v, l)
                    self.assertFalse(d.get("partial"))
                    self.assertEqual(d["provider"], "workers-ai")
                    self.assertTrue(d["lines"][0]["t"].startswith(f"〔{l}〕"))


class Run(Base):
    """`run`: the money gate, the full dry run, and a paid run against fakes (Vertex, the mock translator, R2 and the
    Worker), stopped and resumed: nothing is paid twice."""

    def setUp(self):
        super().setUp()
        import test_transcribe as ttx
        import transcribe as tx
        self.ttx, self.tx = ttx, tx
        self.sp("select", "--mix", "en=1,zh=1")
        self.env = mock.patch.dict(os.environ, {"GOOGLE_ACCESS_TOKEN": "test-token", "DHARMATUBE_GCP_PROJECT": "trial-test",
                                                "DHARMATUBE_SUBS_GCP_PROJECT": "subs-test",
                                                "DHARMATUBE_ADMIN_TOKEN": "admin-secret-token-123"})
        self.env.start()
        self.addCleanup(self.env.stop)
        for patch in (mock.patch.object(tx.time, "sleep", lambda s: None),
                      mock.patch.object(sp, "MODEL", "gemini-3.1-flash-lite")):   # the model FakeVertex answers as
            patch.start()
            self.addCleanup(patch.stop)

    def run_sp(self, *argv, fake=None, live=None):
        import subs_publish
        fake = fake or self.ttx.FakeVertex()
        with mock.patch.object(self.tx.urllib.request, "urlopen", fake), \
                mock.patch.object(subs_publish.subprocess, "run", live or (lambda *a, **k: self.fail("live write"))):
            rc, out = self.sp("run", *argv)
        return rc, out, fake

    def tables(self):
        con = sqlite3.connect(self.db)
        try:
            return {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            con.close()

    def test_money_gate(self):
        caps = ("--skip-eval", "--max-usd", "5", "--tr-max-usd", "1")
        for argv, want in (((*caps,), "--paid"),                                   # no explicit flag
                           (("--paid", *caps), "--gcp-project"),                   # env project is not enough
                           (("--paid", "--gcp-project", "trial-test", *caps), "trial-credit"),
                           (("--paid", "--gcp-project", "subs-test", "--skip-eval", "--max-usd", "5"), "--tr-max-usd"),
                           (("--paid", "--gcp-project", "subs-test", "--max-usd", "5", "--tr-max-usd", "1"),
                            "--eval-max-usd")):
            rc, out, fake = self.run_sp(*argv)
            self.assertEqual(rc, 2, out)
            self.assertIn(want, out)
            self.assertIn("Nothing was sent", out)
            self.assertEqual((fake.calls, fake.billing_reads), ([], []))
        self.assertNotIn("transcribe_parts", self.tables())
        self.assertIn("--allow-trial-credit", self.run_sp("--paid", "--gcp-project", "trial-test", *caps)[1])
        rc, out, fake = self.run_sp("--paid", "--gcp-project", "subs-test", "--skip-eval", "--max-usd", "0.001",
                                    "--tr-max-usd", "1", "--provider", "mock")
        self.assertEqual(rc, 2, out)                                             # below the worst case: refused up front
        self.assertIn("refused", out)
        self.assertEqual(fake.calls, [])

    def test_trial_credit_opt_in(self):
        """--allow-trial-credit lets the trial-credit project pay, says so, passes --use-trial-project down, and keeps
        the other guards: --paid, the ceilings, the up-front worst-case refusal."""
        caps = ("--skip-eval", "--max-usd", "5", "--tr-max-usd", "1")
        for argv, want in ((("--allow-trial-credit", *caps), "--paid"),
                           (("--paid", "--allow-trial-credit", *caps), "--gcp-project"),
                           (("--paid", "--allow-trial-credit", "--gcp-project", "trial-test", "--skip-eval",
                             "--max-usd", "5"), "--tr-max-usd")):
            rc, out, fake = self.run_sp(*argv)
            self.assertEqual(rc, 2, out)
            self.assertIn(want, out)
            self.assertEqual((fake.calls, fake.billing_reads), ([], []))
        rc, out, fake = self.run_sp("--paid", "--allow-trial-credit", "--gcp-project", "trial-test", "--skip-eval",
                                    "--max-usd", "0.001", "--tr-max-usd", "1", "--provider", "mock")
        self.assertEqual(rc, 2, out)                                             # the worst-case ceiling still refuses
        self.assertIn("trial credit", out)
        self.assertEqual(fake.calls, [])
        (self.tmp / "pick.tsv").write_text("v1\tc1\ten\n", encoding="utf-8")
        args = sp.build_parser().parse_args(["run", "--launch", str(self.launch), "--pick-file", str(self.tmp / "pick.tsv"), "--paid", "--allow-trial-credit", "--gcp-project", "trial-test",
                                             "--max-usd", "5", "--eval-max-usd", "1", "--tr-max-usd", "1"])
        self.assertIn("--use-trial-project", sp.transcribe_argv(args, "--run"))
        self.assertIn("--use-trial-project", sp.eval_argv(args, "run"))
        a = sp.transcribe_argv(args, "--run")
        self.assertEqual(a[a.index("--segment-minutes") + 1], str(sp.SEGMENT_MIN))
        args = sp.build_parser().parse_args(["run", "--launch", str(self.launch), "--pick-file", str(self.tmp / "pick.tsv"), "--paid", "--gcp-project", "subs-test", "--max-usd", "5",
                                             "--eval-max-usd", "1", "--tr-max-usd", "1"])
        self.assertNotIn("--use-trial-project", sp.transcribe_argv(args, "--run"))
        self.assertNotIn("--use-trial-project", sp.eval_argv(args, "run"))
        rc, out, fake = self.run_sp("--paid", "--allow-trial-credit", "--gcp-project", "trial-test", "--skip-eval",
                                    "--max-usd", "5", "--tr-max-usd", "1", "--provider", "mock")
        self.assertIn("--allow-trial-credit: Google spend", out)
        self.assertGreater(len(fake.calls), 0)                                   # the trial project is used
        con = sqlite3.connect(self.db)
        self.assertEqual([r[0] for r in con.execute("SELECT DISTINCT project FROM transcribe_runs")], ["trial-test"])
        con.close()

    def test_dry_run_end_to_end(self):
        rc, out, fake = self.run_sp("--dry-run", "--skip-eval")
        self.assertEqual(rc, 0, out)
        self.assertEqual((fake.calls, fake.billing_reads), ([], []))
        self.assertNotIn("transcribe_parts", self.tables())                     # the database was only read
        self.assertFalse((self.launch / "pilot" / "transcribe" / "r2").exists())  # the pilot's real files untouched
        box = self.launch / "pilot" / "dryrun-run"
        ids = [r[0] for r in self.pilot_rows()]
        self.assertEqual(sorted(p.name for p in (box / "r2" / "subs").iterdir()), sorted(ids))
        self.assertTrue(list((box / "r2" / "tr").glob("*/zh.json")))
        plan = (box / "publish-dry-run.txt").read_text()
        for v in ids:
            self.assertIn(f"dharmatube-subs/subs/{v}/", plan)
        self.assertIn("a placeholder transcript, listed for this dry run", plan)
        self.assertIn("worst case $", out)
        self.assertRegex(out, r"total +≈ \$ *[\d.]+")
        self.assertIn("run --paid --gcp-project <PAYING_PROJECT>", out)
        rc, out, _ = self.run_sp("--dry-run", "--skip-eval")                    # again: the sandbox starts afresh
        self.assertEqual(rc, 0, out)

    def test_paid_run_stubbed_resumes_without_paying_twice(self):
        import test_subs_publish as tsp
        live = tsp.FakeLive()
        argv = ("--paid", "--gcp-project", "subs-test", "--skip-eval", "--max-usd", "5", "--tr-max-usd", "1",
                "--provider", "mock", "--publish")
        rc, out, fake = self.run_sp(*argv, live=live)
        self.assertIn("2. translate", out)
        ids = [r[0] for r in self.pilot_rows()]
        n_calls = len(fake.calls)
        self.assertGreater(n_calls, 0)
        con = sqlite3.connect(self.db)
        self.assertEqual([r[0] for r in con.execute("SELECT DISTINCT project FROM transcribe_runs")], ["subs-test"])
        self.assertEqual(con.execute("SELECT COUNT(*) FROM transcribe_videos WHERE status='done'").fetchone()[0], len(ids))
        con.close()
        regs = [l for l in live.log if l.startswith("register subs/")]
        self.assertEqual(len(regs), len(ids))                                    # every transcript uploaded and registered
        self.assertFalse([l for l in live.log if "tr/" in l])                   # mock translations are never published
        self.assertIn("a mock translation (offline test output) is never published", out)
        n_live = len(live.log)
        fake2 = self.ttx.FakeVertex()
        rc, out, _ = self.run_sp(*argv, fake=fake2, live=live)                   # run again: nothing new is paid or sent
        self.assertEqual([c for c in fake2.calls], [])
        self.assertEqual(len(live.log), n_live)
        self.assertRegex(out, r"translate: 0 of \d+ \(talk, language\) to do")


if __name__ == "__main__":
    unittest.main(verbosity=2)
