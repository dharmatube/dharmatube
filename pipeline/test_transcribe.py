#!/usr/bin/env python3
"""Tests for transcribe.py with a fake Vertex (urlopen is mocked; nothing is sent, nothing is paid).

  python3 pipeline/test_transcribe.py

Builds a small synthetic database in a temp dir (5 channels, a few hundred videos, v2 labels). Stdlib unittest.
"""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import export_d1  # noqa: E402
import transcribe as tx  # noqa: E402

CHANNELS = [  # id, school, tradition, language, n videos, excluded
    ("UCaaaaaaaaaaaaaaaaaaaaaa", "chan", "mahayana", "zh-Hant", 40, 0),
    ("UCbbbbbbbbbbbbbbbbbbbbbb", "thai-forest", "theravada", "en", 20, 0),
    ("UCcccccccccccccccccccccc", None, "vajrayana", "en", 30, 0),
    ("UCdddddddddddddddddddddd", "zen", "mahayana", "ja", 10, 0),
    ("UCeeeeeeeeeeeeeeeeeeeeee", "zen", "mahayana", "en", 10, 1),
]


def vid_of(c: int, i: int) -> str:
    return f"{'abcde'[c]}{i:010d}"


def build_db(path: Path) -> None:
    con = db.connect(path)
    for c, (cid, school, trad, lang, n, ex) in enumerate(CHANNELS):
        con.execute("INSERT INTO channels (channel_id, name, school, tradition, language, layer, band, excluded) "
                    "VALUES (?,?,?,?,?,?,?,?)", (cid, f"Channel {c}", school, trad, lang, "core", "主推", ex))
        for i in range(n):
            vid = vid_of(c, i)
            minutes = 60 if i % 5 else 95
            con.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec,
                 privacy, detail_fetched, embeddable, live_broadcast, is_live, fetched_at)
                 VALUES (?,?,?,?,?,?,?,1,?,?,?,?)""",
                        (vid, cid, f"Talk {i} on the Heart Sutra", "Dharma talk.", f"20{10 + i % 15}-01-01T00:00:00Z",
                         minutes * 60, "public", 1, "none", 0, db.now_iso()))
            lab = {"essence": 3, "quality": 3 - i % 2, "evergreen": 3, "dharma_relevance": 3, "is_commercial": False,
                   "orig_lang": {"zh-Hant": "zh"}.get(lang, lang), "teachers": []}
            con.execute("INSERT INTO labels (video_id, prompt_version, model, json, created_at) VALUES (?,?,?,?,?)",
                        (vid, "v2", "test", json.dumps(lab), db.now_iso()))
    # rows that must never be picked
    a = CHANNELS[1][0]
    bad = [("short0000001", 10 * 60, {}, {}), ("live00000001", 60 * 60, {"live_broadcast": "live", "is_live": 1}, {}),
           ("noembed00001", 60 * 60, {"embeddable": 0}, {}), ("private00001", 60 * 60, {"privacy": "private"}, {}),
           ("essence20001", 60 * 60, {}, {"essence": 2}), ("commerce0001", 60 * 60, {}, {"is_commercial": True}),
           ("restrict0001", 60 * 60, {}, {"restricted": True}), ("long00000001", 150 * 60, {}, {})]
    for vid, sec, vx, lx in bad:
        row = {"privacy": "public", "embeddable": 1, "live_broadcast": "none", "is_live": 0, **vx}
        con.execute("""INSERT INTO videos (video_id, channel_id, title, duration_sec, privacy, detail_fetched, embeddable,
                     live_broadcast, is_live) VALUES (?,?,?,?,?,1,?,?,?)""",
                    (vid, a, "x", sec, row["privacy"], row["embeddable"], row["live_broadcast"], row["is_live"]))
        lab = {"essence": 3, "quality": 3, "evergreen": 3, "dharma_relevance": 3, "orig_lang": "en", **lx}
        con.execute("INSERT INTO labels (video_id, prompt_version, model, json, created_at) VALUES (?,?,?,?,?)",
                    (vid, "v2", "test", json.dumps(lab), db.now_iso()))
    con.commit()
    con.close()


class Resp(io.BytesIO):
    headers: dict = {}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeVertex:
    """transcript requests: a line every 15 s, LANG from the channel; translations: '[n] …' in the target language.
    `script[(video_id, start)]` = list of replies to use (one per attempt): 'loop', 'max_tokens', 'relative', 'bad_ts',
    'recitation', '403'. usage: small numbers unless worst=True (then each call costs exactly its worst case)."""

    def __init__(self, worst: bool = False, traffic: str | None = None, billing: dict | None = None):
        self.script: dict = {}
        self.calls: list[tuple] = []
        self.worst = worst
        self.traffic = traffic                    # usageMetadata.trafficType of every reply (None: not sent)
        self.billing = billing if billing is not None else {"subs-test": "PAID-0001", "trial-test": "TRIAL-0001"}
        self.billing_reads: list[str] = []
        self.headers: list[dict] = []
        self.timeouts: list = []

    def __call__(self, req, timeout=None):
        assert req.headers.get("Authorization") == "Bearer test-token"
        m = re.match(r"^https://cloudbilling\.googleapis\.com/v1/projects/([^/]+)/billingInfo$", req.full_url)
        if m:                                     # the free preflight: which billing account a project is on
            self.billing_reads.append(m.group(1))
            acct = self.billing.get(m.group(1))
            if acct is None:
                raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b"{}"))
            return Resp(json.dumps({"name": f"projects/{m.group(1)}/billingInfo", "billingEnabled": acct != "",
                                    "billingAccountName": f"billingAccounts/{acct}" if acct else ""}).encode())
        assert "/projects/subs-test/" in req.full_url or "/projects/trial-test/" in req.full_url, req.full_url
        assert req.full_url.endswith("/locations/global/publishers/google/models/gemini-3.1-flash-lite:generateContent")
        self.headers.append(dict(req.header_items()))
        self.timeouts.append(timeout)
        body = json.loads(req.data)
        parts = body["contents"][0]["parts"]
        gc = body["generationConfig"]
        if "fileData" in parts[0]:
            vid = parts[0]["fileData"]["fileUri"].split("v=")[1]
            vm = parts[0]["videoMetadata"]
            a, b = int(vm["startOffset"][:-1]), int(vm["endOffset"][:-1])
            assert vm["fps"] == 0.1 and gc["mediaResolution"] == "MEDIA_RESOLUTION_LOW"
            self.calls.append(("orig", vid, a, b))
            kind = (self.script.get((vid, a)) or ["ok"]).pop(0) if self.script.get((vid, a)) else "ok"
            if kind == "403":
                raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b'{"error":"denied"}'))
            zh = "in Traditional characters" in body["systemInstruction"]["parts"][0]["text"]
            lang = "zh" if zh else "en"
            off = a if kind == "relative" else 0
            lines = [f"LANG: {lang}"]
            for t in range(a, b, 15):
                words = f"這是第{t}秒的話" if zh else f"Sentence at second {t} of the talk."
                lines.append(f"{tx.fmt_ts(t - off)} {words}")
            if kind == "loop":
                lines += [f"{tx.fmt_ts(b - 5)} again and again"] * 8
            if kind == "bad_ts":
                lines.append(f"{tx.fmt_ts(b + 600)} too late")
            text = "\n".join(lines)
            finish = {"max_tokens": "MAX_TOKENS", "recitation": "RECITATION"}.get(kind, "STOP")
            if kind == "recitation":
                text = "\n".join(lines[:3])
            sec = b - a
            if self.worst:
                usage = {"promptTokenCount": int(1.25 * (sec * tx.AUDIO_TPS + sec * 0.1 * tx.FRAME_TOKENS + 1500)),
                         "promptTokensDetails": [{"modality": "AUDIO", "tokenCount": int(1.25 * sec * tx.AUDIO_TPS)}],
                         "candidatesTokenCount": gc["maxOutputTokens"]}
            else:
                usage = {"promptTokenCount": sec * 40, "promptTokensDetails": [{"modality": "AUDIO", "tokenCount": sec * 32}],
                         "candidatesTokenCount": sec * 4, "thoughtsTokenCount": 10}
        else:
            user = parts[0]["text"]
            sysm = body["systemInstruction"]["parts"][0]["text"]
            dst = "zh" if "into Simplified Chinese" in sysm else "en"
            nums = [int(m) for m in re.findall(r"^\[(\d+)\] ", user.split("\nLines (")[1], flags=re.M)]
            self.calls.append((dst, nums[0], nums[-1]))
            out = [f"[{n}] 第{n}句的译文。" if dst == "zh" else f"[{n}] Line {n} in English." for n in nums]
            text, finish = "\n".join(out), "STOP"
            usage = {"promptTokenCount": 2000, "candidatesTokenCount": 1500}
        if self.traffic:
            usage["trafficType"] = self.traffic
        return Resp(json.dumps({"candidates": [{"content": {"parts": [{"text": text}]}, "finishReason": finish}],
                                "usageMetadata": usage}).encode())


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-tx-"))
        self.db = self.tmp / "t.db"
        self.out = self.tmp / "out"
        build_db(self.db)
        # the paid subtitles project, and the trial-credit labelling project that must never be the default
        self.env = mock.patch.dict(os.environ, {"GOOGLE_ACCESS_TOKEN": "test-token", "DHARMATUBE_GCP_PROJECT": "trial-test",
                                                "DHARMATUBE_SUBS_GCP_PROJECT": "subs-test"})
        self.env.start()
        self.sleep = mock.patch.object(tx.time, "sleep", lambda s: None)
        self.sleep.start()

    def tearDown(self):
        self.env.stop()
        self.sleep.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def tx(self, *argv, fake=None):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf), \
                mock.patch.object(tx.urllib.request, "urlopen", fake or FakeVertex()):
            rc = tx.main([*argv, "--db", str(self.db), "--out", str(self.out)])
        return rc, buf.getvalue()

    def pick_file(self, ids: list[str]) -> Path:
        p = self.out / "picks" / "pick-test.tsv"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("# test\n" + "".join(f"{v}\t60\n" for v in ids))
        return p

    def ro(self):
        con = sqlite3.connect(self.db)
        con.row_factory = sqlite3.Row
        return con


class Units(unittest.TestCase):
    def test_segments(self):
        self.assertEqual(tx.plan_segments(25 * 60), [(0, 1500)])
        self.assertEqual(tx.plan_segments(37 * 60), [(0, 2220)])                  # short tail joins
        self.assertEqual(tx.plan_segments(38 * 60), [(0, 1800), (1800, 2280)])
        self.assertEqual(tx.plan_segments(61 * 60), [(0, 1800), (1800, 3660)])
        self.assertEqual(len(tx.plan_segments(120 * 60)), 4)
        for a, b in tx.plan_segments(119 * 60):
            self.assertLessEqual(b - a, 38 * 60)                                  # under the ~45 min limit

    def test_timestamps_relative_absolute_and_stitch(self):
        rel = tx.parse_transcript("LANG: en\n0:05 Hello.\n0:20 Next.\n")
        lines, err, mode, _ = tx.check_transcript(rel, 1800, 3600, last=True)
        self.assertIsNone(err)
        self.assertEqual((mode, lines[0]["s"]), ("relative", 1805000))
        ab = tx.parse_transcript("LANG: en\n30:05 Hello.\n1:00:00 End.\n")
        lines2, err, mode, _ = tx.check_transcript(ab, 1800, 3600, last=True)
        self.assertEqual((err, mode, lines2[-1]["s"]), (None, "absolute", 3600000))
        s1 = tx.check_transcript(tx.parse_transcript("LANG: en\n0:00 a\n29:58 boundary line"), 0, 1800, False)[0]
        s2 = tx.check_transcript(tx.parse_transcript("LANG: en\n29:57 boundary line\n30:02 b\n59:59 c"), 1800, 3600, True)[0]
        st = tx.stitch([s1, s2], 3600000, merge=False)
        self.assertEqual([x["s"] for x in st], [0, 1798000, 1802000, 3599000])  # the earlier repeat at 29:57 is dropped
        self.assertTrue(all(x["d"] > 0 and x["t"] for x in st))
        self.assertEqual(st[1]["d"], 4000)
        self.assertEqual(st[-1]["d"], 1000)                                       # clipped at the end of the video

    def test_transcript_failures(self):
        def err(text, a=0, b=1800):
            return tx.check_transcript(tx.parse_transcript(text), a, b, last=True)[1]
        self.assertIsNone(err("LANG: en\n0:10 a\n0:05 b\n0:20 c"))               # one line out of order: repaired
        shuffled = "".join(f"{tx.fmt_ts(t)} line {t}\n" for t in [10, 60, 20, 70, 30, 80, 40, 90, 50, 100])
        self.assertIn("goes back", err("LANG: en\n" + shuffled))                  # half the lines: garbage
        self.assertIn("outside", err("LANG: en\n0:10 a\n45:00 b"))
        self.assertIn("empty", err("LANG: en\n0:10 a\n0:12\n0:20 c"))
        self.assertIn("repeated", err("LANG: en\n" + "".join(f"0:{10 + i} Thank you.\n" for i in range(7))))
        self.assertIn("inside a line", err("LANG: en\n0:10 " + "na mo " * 12))
        self.assertIn("LANG", err("0:10 a\n0:12 b"))
        self.assertIn("no lines", err("LANG: en\n"))
        self.assertIsNone(err("LANG: und\nNO SPEECH"))
        self.assertIn("characters", err("LANG: zh\n0:10 hello there\n0:12 more words\n0:14 and more"))
        self.assertIsNone(err("LANG: zh\n0:10 這是說法\n0:12 我們來學\n0:14 好的"))   # Traditional is fine in a transcript

    def test_translation_failures(self):
        src = [f"source line {i}" for i in range(1, 6)]
        ok = "\n".join(f"[{i}] 第{i}句。" for i in range(1, 6))
        self.assertEqual(tx.parse_translation(ok, 5, src, "zh", "en")[1], None)
        self.assertIn("missing", tx.parse_translation(ok.replace("[3] 第3句。\n", ""), 5, src, "zh", "en")[1])
        self.assertIn("beyond", tx.parse_translation(ok + "\n[6] 多", 5, src, "zh", "en")[1])
        self.assertIn("empty", tx.parse_translation(ok.replace("[2] 第2句。", "[2] "), 5, src, "zh", "en")[1])
        eng = "\n".join(f"[{i}] English line {i}" for i in range(1, 6))
        self.assertIn("Chinese characters", tx.parse_translation(eng, 5, src, "zh", "en")[1])
        trad = "\n".join(f"[{i}] 這是我們說的話{i}，還有時間。" for i in range(1, 6))
        self.assertIn("Traditional", tx.parse_translation(trad, 5, src, "zh", "zh-Hant")[1])
        self.assertIn("English", tx.parse_translation(ok, 5, src, "en", "zh")[1])
        echo = "\n".join(f"[{i}] {s}" for i, s in enumerate(src, 1))
        self.assertIn("source text", tx.parse_translation(echo, 5, src, "zh", "en")[1])
        loop = "\n".join(f"[{i}] 一样的话。" for i in range(1, 8))
        self.assertIn("repeated", tx.parse_translation(loop, 7, [f"s{i} xyz" for i in range(7)], "zh", "en")[1])

    def test_glossary_lines_include_label_teachers(self):
        gl = tx.gloss.Glossary(None, entries={
            "teacher": [{"slug": "ajahn-chah", "names": {"en": "Ajahn Chah", "th": "หลวงพ่อชา", "zh": "阿姜查"}}],
            "term": [{"slug": "metta", "en": "loving-kindness", "pali": "metta", "zh": "慈"}]})
        out = tx.glossary_lines(gl, "a talk on metta", ["Ajahn Chah"], "th", "zh", 10)
        self.assertEqual(out[0], "หลวงพ่อชา → 阿姜查")                         # the label's teacher, in the source script
        self.assertTrue(any("慈" in x for x in out))
        self.assertEqual(tx.glossary_lines(gl, "", ["ajahn-chah", "Nobody Known"], "en", "zh", 10), ["Ajahn Chah → 阿姜查"])

    def test_budget(self):
        b = tx.Budget(1.0)
        self.assertTrue(b.reserve(0.6))
        self.assertFalse(b.reserve(0.5))
        b.settle(0.6, 0.3)
        self.assertTrue(b.reserve(0.7))
        self.assertFalse(b.reserve(0.01))
        self.assertAlmostEqual(b.spent, 0.3)

    def test_prices_from_usage(self):
        p = tx.Prices(0.25, 0.5, 1.5)
        usd, other, audio, out = p.cost({"promptTokenCount": 1000, "candidatesTokenCount": 100, "thoughtsTokenCount": 20,
                                         "promptTokensDetails": [{"modality": "AUDIO", "tokenCount": 600},
                                                                 {"modality": "VIDEO", "tokenCount": 300}]})
        self.assertEqual((other, audio, out), (400, 600, 120))
        self.assertAlmostEqual(usd, (400 * 0.25 + 600 * 0.5 + 120 * 1.5) / 1e6)


def reply(times_texts, lang="en") -> str:
    return f"LANG: {lang}\n" + "".join(f"{tx.fmt_ts(t)} {w}\n" for t, w in times_texts)


class Repairs(unittest.TestCase):
    """The shapes of the first real run (2026-11-15, data/translate-ab/transcribe-notes.md in the trtest worktree)."""

    def check(self, text, a=0, b=1200):
        return tx.check_transcript(tx.parse_transcript(text), a, b, last=False)

    def test_small_regression_repaired(self):
        # English a2: one line 6 s ahead (6:49 among 6:43 … 6:48) failed all 20 minutes
        t = [(i * 3, f"Words {i}.") for i in range(130, 134)] + [(409, "Ahead."), (403, "Back."), (405, "On."), (408, "On.")]
        lines, err, _, warns = self.check(reply(t))
        self.assertIsNone(err)
        s = [x["s"] for x in lines]
        self.assertEqual(s[-5:], [399000, 401000, 403000, 405000, 408000])  # the line that ran ahead moves, the rest stay
        self.assertIn("repaired 1 timestamps", warns)
        # Burmese: three lines up to 14 s ahead, then the talk carries on at 16:33
        t = [(980 + i * 4, f"l{i}") for i in range(10)] + [(1030, "x"), (1034, "y"), (1038, "z")] + \
            [(1020 + i * 3, f"m{i}") for i in range(10)]
        lines, err, _, warns = self.check(reply(t, "my"))
        self.assertIsNone(err)
        self.assertEqual([x["s"] for x in lines], sorted(x["s"] for x in lines))
        self.assertIn("repaired 3 timestamps", warns[0])

    def test_minute_slip_repaired_exactly(self):
        # Japanese a2: "2:58" then "2:04 … 2:19" for 3:04–3:19, then 3:25
        t = [(150 + i * 4, f"前{i}") for i in range(8)] + [(178, "二分五十八秒")] + \
            [(124 + i * 3, f"後{i}") for i in range(6)] + [(205, "三分二十五秒"), (210, "続き")]
        lines, err, _, warns = self.check(reply(t, "ja"))
        self.assertIsNone(err)
        self.assertEqual([x["s"] // 1000 for x in lines[9:15]], [184, 187, 190, 193, 196, 199])
        self.assertIn("6 with the minute one off", warns[0])

    def test_lines_past_the_end(self):
        # English a1: the clock ran ahead in the last minutes, 9 of 424 lines up to 57 s past the end of 0–20:00
        t = [(i * 3, f"Sentence {i}.") for i in range(398)] + [(1207 + i * 6, f"Late {i}.") for i in range(9)]
        lines, err, _, warns = self.check(reply(t))
        self.assertIsNone(err)
        self.assertTrue(all(x["s"] <= 1200000 for x in lines))
        self.assertEqual([x["s"] for x in lines], sorted(x["s"] for x in lines))
        self.assertGreater(lines[-1]["s"], lines[-9]["s"])                  # spread out, not stacked on the end
        self.assertIn("repaired 9 timestamps", warns[0])
        # Thai a1: timestamps running at 1.75× (138 of 420 lines past the end, the last at 40:07): still a failure
        t = [(i * 5.7, f"l{i}") for i in range(420)]
        self.assertIn("outside the segment", self.check(reply(t, "th"))[1])
        # 30 lines a little past the end out of 100: too many to be a slip
        t = [(i * 12, f"l{i}.") for i in range(70)] + [(1205 + i, f"p{i}.") for i in range(30)]
        self.assertIn("need repair", self.check(reply(t))[1])

    def test_relative_mode_by_majority(self):
        # a split segment 5:00–10:00 written from 0:00, one line slipping past its end: still read as relative
        t = [(i * 10, f"l{i}.") for i in range(30)] + [(302, "x.")]
        lines, err, mode, _ = self.check(reply(t), 300, 600)
        self.assertEqual((err, mode, lines[0]["s"]), (None, "relative", 300000))

    def test_empty_line_loop_named_a_loop(self):
        # Japanese a1: 173 identical empty "9:37" lines
        text = reply([(560, "前の行")] + [(577, "")] * 173 + [(600, "後")], "ja")
        err = self.check(text)[1]
        self.assertIn("generation loop", err)
        self.assertIn("9:37", err)
        self.assertIn("empty lines", self.check(reply([(10, "a"), (12, ""), (20, "c")]))[1])   # a few: still the empty rule

    def test_spaced_scripts_closed_up(self):
        ja = [(i * 4, w) for i, w in enumerate(["修行 者 たち に", "ペンネーム かり さん 、", "お 悩み です 。", "今日 は 晴れ"] * 5)]
        lines, err, _, warns = self.check(reply(ja, "ja"))
        self.assertIsNone(err)
        self.assertEqual([x["t"] for x in lines[:3]], ["修行者たちに", "ペンネームかりさん、", "お悩みです。"])
        self.assertIn("closed up word spacing on 20 lines", warns)
        th = [(i * 4, w) for i, w in enumerate(["ญาติ โยม ทั้ง หลาย", "วัด นี้ ไม่ มี ใคร ปฏิบัติ เลย เหรอ", "นะ"] * 5)]
        self.assertEqual(self.check(reply(th, "th"))[0][0]["t"], "ญาติโยมทั้งหลาย")
        # not word-spaced: a Chinese pause space and Thai spaces between phrases stay
        zh = [(i * 4, w) for i, w in enumerate(["我们今天 来讲心经", "所以说修行 是要在生活里面", "大家好"] * 5)]
        self.assertEqual(self.check(reply(zh, "zh"))[0][0]["t"], "我们今天 来讲心经")
        th2 = [(i * 4, w) for i, w in enumerate(["แต่ว่ามันมีประโยชน์ในทางโลก อย่างเราจะทำมาหากินเราก็ต้องคิดนะ"] * 5)]
        self.assertIn(" ", self.check(reply(th2, "th"))[0][0]["t"])
        self.assertEqual(tx.normalize_spacing(["Hello there", "x y"]), (["Hello there", "x y"], 0))

    def test_merge_fragments(self):
        en = [(0, "Okay, so,"), (1, "as Dennis said,"), (2, "I just interrupted"), (4, "a meditation retreat."),
              (6, "Recycling is all the rage."), (8, "But not just"), (9, "to recycle it.")]
        got = tx.merge_fragments([{"s": s * 1000, "t": t} for s, t in en])
        self.assertEqual([x["t"] for x in got], ["Okay, so, as Dennis said, I just interrupted a meditation retreat.",
                                                 "Recycling is all the rage.", "But not just to recycle it."])
        self.assertEqual([x["s"] for x in got], [0, 6000, 8000])
        # limits: 84 columns (a CJK character counts two), the next piece within 10 s of the line's start
        long = [{"s": i * 1000, "t": "word " * 6} for i in range(6)]
        self.assertTrue(all(tx.text_width(x["t"]) <= tx.MERGE_MAX_WIDTH for x in tx.merge_fragments(long)))
        self.assertEqual(len(tx.merge_fragments([{"s": 0, "t": "a"}, {"s": 11000, "t": "b"}])), 2)
        zh = tx.merge_fragments([{"s": 0, "t": "然后呢，"}, {"s": 2000, "t": "第一种要素"}, {"s": 3000, "t": "就是皈依。"}, {"s": 5000, "t": "其次"}])
        self.assertEqual([x["t"] for x in zh], ["然后呢，第一种要素 就是皈依。", "其次"])
        # Tibetan lines end with a shad: they stay as they are
        bo = [{"s": i * 2000, "t": "ཞུས་ཡིན།"} for i in range(4)]
        self.assertEqual(len(tx.merge_fragments(bo)), 4)
        # the whole transcript: stitch merges after de-duplicating the boundary
        st = tx.stitch([[{"s": 0, "t": "so"}, {"s": 1000, "t": "as"}, {"s": 2000, "t": "we said."}]], 10000)
        self.assertEqual([(x["s"], x["t"]) for x in st], [(0, "so as we said.")])

    def test_output_cap_and_guard(self):
        self.assertEqual(tx.transcript_max_out(1200), 10240)
        self.assertEqual(tx.transcript_max_out(1200, "bo"), 16384)          # Tibetan: 470–550 tokens a minute measured
        self.assertGreater(tx.transcript_max_out(1800, "bo"), 550 * 30)
        # the money guard's worst case still covers a measured 20-minute call on 3.5 Flash-Lite that ran to its limit
        p = tx.Prices(*tx.PRICES["gemini-3.5-flash-lite"])
        measured = p.cost({"promptTokenCount": 38377, "candidatesTokenCount": 10236,
                           "promptTokensDetails": [{"modality": "AUDIO", "tokenCount": 30001}]})[0]
        self.assertGreaterEqual(p.worst_transcript(1200, 10240), measured)
        self.assertEqual(tx.PRICES["gemini-3.5-flash-lite"], (0.30, 0.30, 2.50))
        self.assertTrue(tx.blocked("RECITATION") and tx.blocked("BLOCKED:SAFETY") and not tx.blocked("MAX_TOKENS"))


class Pick(Base):
    def test_pick_spread_and_cap(self):
        rc, out = self.tx("--pick", "--hours", "20", "--per-channel", "8")
        self.assertEqual(rc, 0, out)
        f = sorted((self.out / "picks").glob("pick-*.tsv"))[-1]
        ids = tx.read_pick(f)
        rows = [l.split("\t") for l in f.read_text().splitlines() if not l.startswith("#")]
        self.assertGreaterEqual(sum(float(r[1]) for r in rows), 20 * 60)
        self.assertFalse({"short0000001", "live00000001", "noembed00001", "private00001", "essence20001",
                          "commerce0001", "restrict0001", "long00000001"} & set(ids))
        self.assertFalse(any(v.startswith("e") for v in ids))                    # excluded channel
        per = {c: sum(1 for v in ids if v[0] == c) for c in "abcd"}
        self.assertTrue(all(n <= 8 for n in per.values()), per)
        schools = {r[2] for r in rows}
        self.assertEqual(schools, {"chan", "thai-forest", "vajrayana·general", "zen"})
        con = self.ro()                                                            # read-only: no new tables
        self.assertFalse(con.execute("SELECT 1 FROM sqlite_master WHERE name='transcribe_parts'").fetchone())

    def test_pick_proportional(self):
        rc, out = self.tx("--pick", "--hours", "30", "--per-channel", "99")
        f = sorted((self.out / "picks").glob("pick-*.tsv"))[-1]
        mins = {}
        for l in f.read_text().splitlines():
            if not l.startswith("#"):
                v, m, school = l.split("\t")[:3]
                mins[school] = mins.get(school, 0) + float(m)
        # qualifying: chan 40, thai-forest 20, vajrayana 30, zen 10 (of 100) → shares of 30 h within one talk
        for school, share in {"chan": .4, "thai-forest": .2, "vajrayana·general": .3, "zen": .1}.items():
            self.assertLess(abs(mins[school] / 60 - 30 * share), 1.7, (school, mins))


class Run(Base):
    def test_estimate_dry_run_run_register_export(self):
        ids = [vid_of(0, 1), vid_of(1, 0), vid_of(2, 2)]       # zh-Hant 60 min, en 95 min, en 60 min
        pf = self.pick_file(ids)
        rc, out = self.tx("--estimate", "--pick-file", str(pf))
        self.assertEqual(rc, 0, out)
        self.assertIn("expected ≈ $", out)
        self.assertIn("translations: ", out)
        rc, out = self.tx("--dry-run", "--pick-file", str(pf))
        self.assertEqual(rc, 0, out)
        bodies = list((self.out / "requests").rglob("orig-*.json"))
        self.assertEqual(len(bodies), 2 + 3 + 2)
        b = json.loads(bodies[0].read_text())
        p0 = b["contents"][0]["parts"][0]
        self.assertTrue(p0["fileData"]["fileUri"].startswith("https://www.youtube.com/watch?v="))
        self.assertEqual(p0["fileData"]["mimeType"], "video/mp4")
        self.assertEqual(set(p0["videoMetadata"]), {"startOffset", "endOffset", "fps"})
        self.assertFalse(self.ro().execute("SELECT 1 FROM sqlite_master WHERE name='transcribe_parts'").fetchone())

        fake = FakeVertex()
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 0, out)
        r2 = self.out / "r2"
        zh_hant = json.loads((r2 / "subs" / ids[0] / "zh-Hant.json").read_text())
        self.assertEqual((zh_hant["source"], zh_hant["is_auto"], zh_hant["kind"], zh_hant["model"]),
                         ("ai", True, "ai", "gemini-3.1-flash-lite"))
        self.assertTrue(zh_hant["ai_generated"])
        for vid, orig, targets in ((ids[0], "zh-Hant", ("zh", "en")), (ids[1], "en", ("zh",)), (ids[2], "en", ("zh",))):
            sub = json.loads((r2 / "subs" / vid / f"{orig}.json").read_text())
            ls = sub["lines"]
            self.assertTrue(all(set(x) == {"s", "d", "t"} for x in ls))
            self.assertEqual([x["s"] for x in ls], sorted(x["s"] for x in ls))
            dur = self.ro().execute("SELECT duration_sec FROM videos WHERE video_id=?", (vid,)).fetchone()[0]
            self.assertEqual(len(ls), dur // 15)                               # every segment stitched, nothing lost
            for t in targets:
                doc = json.loads((r2 / "tr" / vid / f"{t}.json").read_text())
                self.assertEqual({"video_id", "lang", "from", "source", "provider", "model", "glossary", "prompt",
                                  "created_at", "lines"} - set(doc), set())
                self.assertEqual((doc["source"], doc["from"], doc["lang"]), ("ai", orig, t))
                self.assertEqual([x["s"] for x in doc["lines"]], [x["s"] for x in ls])
            self.assertFalse((r2 / "tr" / vid / f"{orig}.json").exists())
        man = (self.out / "manifest.tsv").read_text().splitlines()[1:]
        self.assertEqual(len(man), 3 + 4)
        self.assertTrue(all(re.match(r"^\S+\t(subs|tr)/[A-Za-z0-9_-]{11}/[A-Za-z-]+\.json$", l) for l in man), man)
        rc, out = self.tx("--status")
        self.assertIn("measured  transcript $", out)
        rc, out = self.tx("--review")
        self.assertIn("review file", out)
        rc, out = self.tx("--register")
        self.assertIn("registered 3", out)
        con = self.ro()
        self.assertEqual(con.execute("SELECT kind, is_auto, status FROM subtitles WHERE video_id=?", (ids[1],)).fetchone()[:],
                         ("ai", 1, "ok"))
        self.assertEqual(con.execute("SELECT COUNT(*) FROM translations").fetchone()[0], 4)
        gz = Path(con.execute("SELECT path FROM subtitles WHERE video_id=?", (ids[1],)).fetchone()[0])
        with gzip.open(gz, "rt") as f:
            self.assertEqual(json.load(f)["source"], "ai")
        seed = self.tmp / "seed"
        buf = io.StringIO()
        with mock.patch.object(sys, "argv", ["export_d1.py", "--db", str(self.db), "--out", str(seed)]), \
                contextlib.redirect_stdout(buf):
            self.assertEqual(export_d1.main(), 0)
        r2m = (seed / "r2_manifest.txt").read_text()
        self.assertIn(f"subs/{ids[0]}/zh-Hant.json", r2m)
        self.assertIn(f"tr/{ids[0]}/en.json", r2m)
        vids_sql = "".join(p.read_text() for p in seed.glob("*_videos.sql"))
        self.assertIn("'zh-Hant'", vids_sql)

    def test_money_guard_refuses_up_front(self):
        pf = self.pick_file([vid_of(1, 0), vid_of(1, 1)])
        fake = FakeVertex()
        rc, out = self.tx("--run", "--max-usd", "0.01", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 2)
        self.assertIn("refused", out)
        self.assertEqual(fake.calls, [])
        rc, out = self.tx("--run", "--pick-file", str(pf), fake=fake)          # --max-usd is mandatory
        self.assertEqual(rc, 2)

    def test_money_guard_stops_at_measured_spend(self):
        ids = [vid_of(2, i) for i in (1, 2, 3, 4)]
        pf = self.pick_file(ids)
        fake = FakeVertex(worst=True)                                           # each call costs its worst case
        for v in ids:                                                           # every segment needs a retry:
            for a in (0, 1800):                                                 # twice the transcript worst case
                fake.script[(v, a)] = ["loop", "ok"]
        _, est = self.tx("--estimate", "--pick-file", str(pf))
        worst = float(re.search(r"worst case \$([\d.]+)", est).group(1))
        rc, out = self.tx("--run", "--max-usd", f"{worst + 0.005:.3f}", "--pick-file", str(pf), "--concurrency", "1", fake=fake)
        self.assertIn("max-usd", out)
        con = self.ro()
        spent = con.execute("SELECT spent_usd FROM transcribe_runs").fetchone()[0]
        self.assertLessEqual(spent, worst + 0.005)
        self.assertGreater(spent, worst * 0.5)
        self.assertIn("max-usd", con.execute("SELECT note FROM transcribe_runs").fetchone()[0])
        self.assertLess(con.execute("SELECT COUNT(*) FROM transcribe_videos WHERE status='done'").fetchone()[0], 4)

    # ---- which project pays (2026-11-28): never the trial-credit project by default
    def test_project_never_defaults_to_trial(self):
        pf = self.pick_file([vid_of(1, 1)])
        with mock.patch.dict(os.environ, {"DHARMATUBE_SUBS_GCP_PROJECT": ""}):
            fake = FakeVertex()
            rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
            self.assertEqual(rc, 2)
            self.assertIn("--use-trial-project", out)
            self.assertEqual((fake.calls, fake.billing_reads), ([], []))
            fake = FakeVertex()                                                 # naming it is not enough either
            rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--gcp-project", "trial-test", fake=fake)
            self.assertEqual(rc, 2)
            self.assertIn("trial-credit", out)
            self.assertEqual(fake.calls, [])
            fake = FakeVertex()                                                 # the explicit flag: allowed
            rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--use-trial-project", fake=fake)
            self.assertEqual(rc, 0, out)
            self.assertTrue(fake.calls)
        fake = FakeVertex()                                                     # the env var of the paid project
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--retry-failed", fake=fake)
        self.assertEqual(rc, 0, out)
        con = self.ro()
        self.assertEqual([r[0] for r in con.execute("SELECT project FROM transcribe_runs ORDER BY run_id")],
                         ["trial-test", "subs-test"])

    def test_billing_preflight(self):
        pf = self.pick_file([vid_of(1, 1)])
        fake = FakeVertex(billing={"subs-test": "TRIAL-0001", "trial-test": "TRIAL-0001"})
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 2)
        self.assertIn("same as the trial project", out)                       # the credit is per billing account
        self.assertEqual(fake.calls, [])
        self.assertFalse(self.ro().execute("SELECT 1 FROM sqlite_master WHERE name='transcribe_runs' AND "
                                           "EXISTS (SELECT 1 FROM transcribe_runs)").fetchone())
        fake = FakeVertex(billing={"subs-test": "", "trial-test": "TRIAL-0001"})
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertIn("no billing account linked", out)
        fake = FakeVertex()
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--billing-account", "OTHER-1", fake=fake)
        self.assertIn("not the expected OTHER-1", out)
        self.assertEqual(fake.calls, [])
        fake = FakeVertex(billing={"trial-test": "TRIAL-0001"})                # cannot read it: refuse, or skip on purpose
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertIn("could not read the billing account", out)
        self.assertEqual(fake.calls, [])
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--skip-billing-check", fake=fake)
        self.assertEqual(rc, 0, out)
        fake = FakeVertex()
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(self.pick_file([vid_of(1, 2)])),
                          "--billing-account", "billingAccounts/PAID-0001", fake=fake)
        self.assertEqual(rc, 0, out)
        self.assertEqual(fake.billing_reads, ["subs-test", "trial-test"])
        self.assertTrue(fake.calls)

    # ---- Flex PayGo
    def test_flex_headers_price_and_status(self):
        ids = [vid_of(1, 1), vid_of(2, 1)]
        pf = self.pick_file(ids)
        _, std = self.tx("--estimate", "--pick-file", str(pf))
        _, flex = self.tx("--estimate", "--pick-file", str(pf), "--flex")
        w = lambda s: float(re.search(r"worst case \$([\d.]+)", s).group(1))  # noqa: E731
        e = lambda s: float(re.search(r"expected ≈ \$([\d.]+)", s).group(1))  # noqa: E731
        self.assertAlmostEqual(w(flex), w(std) * tx.FLEX_X, delta=0.011)
        self.assertAlmostEqual(e(flex), e(std) * tx.FLEX_X, delta=0.011)
        self.assertIn("Flex PayGo", flex)
        rc, out = self.tx("--dry-run", "--pick-file", str(pf), "--flex")
        req = json.loads(next((self.out / "requests").rglob("request.json")).read_text())
        self.assertEqual(req["headers"]["X-Vertex-AI-LLM-Shared-Request-Type"], "flex")
        self.assertIn("/projects/subs-test/locations/global/", req["url"])

        fake = FakeVertex(traffic="ON_DEMAND_FLEX")
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--flex", fake=fake)
        self.assertEqual(rc, 0, out)
        self.assertTrue(fake.headers)
        for h in fake.headers:
            self.assertEqual(h.get("X-vertex-ai-llm-request-type"), "shared")
            self.assertEqual(h.get("X-vertex-ai-llm-shared-request-type"), "flex")
        self.assertEqual(set(fake.timeouts), {tx.FLEX_TIMEOUT_S})
        con = self.ro()
        usd, std_usd = con.execute("SELECT SUM(usd), SUM(std_usd) FROM transcribe_parts").fetchone()
        self.assertAlmostEqual(usd, std_usd * tx.FLEX_X)                        # billed at half, standard kept beside it
        run = con.execute("SELECT spent_usd, flex, flex_calls, std_calls FROM transcribe_runs").fetchone()
        self.assertAlmostEqual(run[0], usd)
        self.assertEqual((run[1], run[2], run[3]), (1, len(fake.calls), 0))
        rc, out = self.tx("--status")
        self.assertIn("part Flex", out)
        self.assertIn("billed Flex", out)
        m = re.search(r"transcript \$([\d.]+)/hour .*?\$([\d.]+)/hour at the standard price", out)
        self.assertAlmostEqual(float(m.group(1)), float(m.group(2)) * tx.FLEX_X, places=3)

        fake = FakeVertex()                                                     # no Flex headers without --flex
        self.tx("--run", "--max-usd", "5", "--pick-file", str(self.pick_file([vid_of(2, 2)])), fake=fake)
        self.assertTrue(fake.headers and not any("X-vertex-ai-llm-request-type" in h for h in fake.headers))
        self.assertEqual(set(fake.timeouts), {tx.STD_TIMEOUT_S})

    def test_flex_billed_standard_stops(self):
        ids = [vid_of(2, i) for i in (5, 6, 7)]
        pf = self.pick_file(ids)
        fake = FakeVertex(traffic="ON_DEMAND")                                  # Flex asked, standard billed
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--flex", "--concurrency", "1", fake=fake)
        self.assertEqual(rc, 1)
        self.assertIn("billed as ON_DEMAND", out)
        self.assertEqual(len(fake.calls), 1)                                    # the next call was not sent
        usd, std_usd = self.ro().execute("SELECT SUM(usd), SUM(std_usd) FROM transcribe_parts").fetchone()
        self.assertAlmostEqual(usd, std_usd)                                    # priced as it was billed

    def test_flex_refused_where_not_offered(self):
        pf = self.pick_file([vid_of(1, 1)])
        for extra, msg in ((["--location", "us-central1"], "global"), (["--model", "gemini-2.5-flash-lite"], "Flex PayGo model")):
            fake = FakeVertex()
            rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--flex", *extra, fake=fake)
            self.assertEqual(rc, 2)
            self.assertIn(msg, out)
            self.assertEqual(fake.calls, [])

    def test_resume_per_segment(self):
        vid = vid_of(1, 0)                                                      # 95 min: 0, 1800, 3600–5700 (tail joined)
        pf = self.pick_file([vid])
        fake = FakeVertex()
        fake.script[(vid, 3600)] = ["403"]
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 1)
        con = self.ro()
        st = dict(con.execute("SELECT start, status FROM transcribe_parts WHERE video_id=? AND part='orig'", (vid,)).fetchall())
        self.assertEqual(st, {0: "ok", 1800: "ok", 3600: "pending"})
        fake2 = FakeVertex()
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake2)
        self.assertEqual(rc, 0, out)
        self.assertEqual([c[2] for c in fake2.calls if c[0] == "orig"], [3600])
        sub = json.loads((self.out / "r2" / "subs" / vid / "en.json").read_text())
        self.assertEqual(len(sub["lines"]), 95 * 60 // 15)
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=(fake3 := FakeVertex()))
        self.assertEqual(fake3.calls, [])                                       # done talks are not redone

    def test_retry_once_then_recorded(self):
        v1, v2 = vid_of(2, 1), vid_of(2, 2)
        pf = self.pick_file([v1, v2])
        fake = FakeVertex()
        fake.script[(v1, 0)] = ["bad_ts", "ok"]
        fake.script[(v2, 1800)] = ["loop", "loop"]
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        con = self.ro()
        r = con.execute("SELECT status, attempts, error FROM transcribe_parts WHERE video_id=? AND part='orig' AND start=0",
                        (v1,)).fetchone()
        self.assertEqual((r[0], r[1], r[2]), ("ok", 2, None))
        r = con.execute("SELECT status, attempts, error FROM transcribe_parts WHERE video_id=? AND part='orig' AND start=1800",
                        (v2,)).fetchone()
        self.assertEqual((r[0], r[1]), ("failed", 2))
        self.assertIn("repeated", r[2])
        self.assertEqual(dict(con.execute("SELECT video_id, status FROM transcribe_videos").fetchall()),
                         {v1: "done", v2: "failed"})
        self.assertFalse((self.out / "r2" / "subs" / v2).exists())
        self.assertTrue(list((self.out / "raw" / v2).glob("orig-01800-03600-a2.txt")))

    def test_max_tokens_splits_segment(self):
        vid = vid_of(2, 1)                                                      # 60 min
        pf = self.pick_file([vid])
        fake = FakeVertex()
        fake.script[(vid, 1800)] = ["max_tokens"]
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 0, out)
        segs = [r[:] for r in self.ro().execute("SELECT start, end, status FROM transcribe_parts WHERE video_id=? "
                                                "AND part='orig' ORDER BY start", (vid,))]
        self.assertEqual(segs, [(0, 1800, "ok"), (1800, 2700, "ok"), (2700, 3600, "ok")])
        sub = json.loads((self.out / "r2" / "subs" / vid / "en.json").read_text())
        self.assertEqual(len(sub["lines"]), 3600 // 15)

    def test_recitation_not_retried(self):
        v1, v2 = vid_of(2, 1), vid_of(2, 2)
        pf = self.pick_file([v1, v2])
        fake = FakeVertex()
        fake.script[(v1, 1800)] = ["recitation", "ok"]
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual([c for c in fake.calls if c[:3] == ("orig", v1, 1800)], [("orig", v1, 1800, 3600)])   # one paid call
        con = self.ro()
        r = con.execute("SELECT status, attempts, error, usd FROM transcribe_parts WHERE video_id=? AND start=1800 AND part='orig'",
                        (v1,)).fetchone()
        self.assertEqual((r[0], r[1]), ("failed", 1))
        self.assertTrue(r[2].startswith("blocked: finishReason RECITATION"), r[2])
        self.assertGreater(r[3], 0)                                             # what it cost is on the books
        self.assertEqual(dict(con.execute("SELECT video_id, status FROM transcribe_videos").fetchall()), {v1: "failed", v2: "done"})
        fake2 = FakeVertex()                                                    # --retry-failed leaves it alone
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), "--retry-failed", fake=fake2)
        self.assertEqual(fake2.calls, [])
        self.assertIn("stay failed", out)

    def test_split_keeps_spend(self):
        vid = vid_of(2, 1)                                                      # 60 min
        pf = self.pick_file([vid])
        fake = FakeVertex()
        fake.script[(vid, 1800)] = ["loop", "max_tokens"]                     # a failed attempt, then cut off: split
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        self.assertEqual(rc, 0, out)
        con = self.ro()
        parts = con.execute("SELECT SUM(usd), SUM(in_tok), SUM(audio_tok), SUM(out_tok) FROM transcribe_parts WHERE video_id=?",
                            (vid,)).fetchone()
        spent = con.execute("SELECT spent_usd FROM transcribe_runs").fetchone()[0]
        self.assertAlmostEqual(parts[0], spent, places=9)                       # nothing lost from the books
        self.assertEqual(parts[2], sum(c[3] - c[2] for c in fake.calls if c[0] == "orig") * 32)   # every audio token
        halves = con.execute("SELECT start, usd FROM transcribe_parts WHERE video_id=? AND part='orig' AND start >= 1800 "
                             "ORDER BY start", (vid,)).fetchall()
        self.assertEqual([h[0] for h in halves], [1800, 2700])
        raw = sorted(p.name for p in (self.out / "raw" / vid).glob("orig-*"))   # every paid reply kept, none overwritten
        self.assertEqual(raw, ["orig-00000-01800-a1.txt", "orig-01800-02700-a1.txt", "orig-01800-03600-a1.txt",
                               "orig-01800-03600-a2.txt", "orig-02700-03600-a1.txt"])

    def test_relative_timestamps_in_later_segment(self):
        vid = vid_of(2, 1)
        pf = self.pick_file([vid])
        fake = FakeVertex()
        fake.script[(vid, 1800)] = ["relative"]
        rc, out = self.tx("--run", "--max-usd", "5", "--pick-file", str(pf), fake=fake)
        sub = json.loads((self.out / "r2" / "subs" / vid / "en.json").read_text())
        self.assertEqual(sub["lines"][120]["s"], 1800000)
        self.assertEqual(self.ro().execute("SELECT ts_mode FROM transcribe_parts WHERE video_id=? AND start=1800",
                                           (vid,)).fetchone()[0], "relative")


if __name__ == "__main__":
    unittest.main(verbosity=2)
