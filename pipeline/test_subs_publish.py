#!/usr/bin/env python3
"""Tests for subs_publish.py with a fake wrangler, a fake site and a fake R2 bucket (subprocess.run is replaced:
nothing is uploaded, nothing is sent).

  python3 pipeline/test_subs_publish.py
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import subs_publish as pub  # noqa: E402
import test_subs_pilot as tp  # noqa: E402

TOKEN = "admin-secret-token-123"


class FakeLive:
    """R2 + the Worker's register and read endpoints, behind `wrangler r2 object put` and `curl -K -`."""

    def __init__(self):
        self.bucket: dict[str, bytes] = {}
        self.ai_langs: dict[str, list[str]] = {}
        self.calls: list[list[str]] = []
        self.log: list[str] = []
        self.fail_upload: set[str] = set()

    def __call__(self, cmd, cwd=None, capture_output=None, text=None, timeout=None, input=None):
        self.calls.append(list(cmd))
        if "r2" in cmd:
            key = cmd[cmd.index("put") + 1].split("/", 1)[1]
            if key in self.fail_upload:
                return mock.Mock(returncode=1, stdout="", stderr="✘ [ERROR] not authenticated")
            self.bucket[key] = Path(cmd[cmd.index("--file") + 1]).read_bytes()
            self.log.append(f"put {key}")
            return mock.Mock(returncode=0, stdout=f"Upload complete: {key}", stderr="")
        assert cmd[0] == "curl" and "-K" in cmd
        cfg = input
        url = re.search(r'^url = "([^"]+)"', cfg, re.M).group(1)
        path = re.sub(r"^https?://[^/]+", "", url)
        post = 'request = "POST"' in cfg
        auth = re.search(r'^header = "Authorization: Bearer ([^"]*)"', cfg, re.M)
        status, body = 404, {"error": "not_found"}
        if post and path == "/admin/subs/register":
            data = json.loads(Path(re.search(r'^data-binary = "@([^"]+)"', cfg, re.M).group(1)).read_text())
            if not auth or auth.group(1) != TOKEN:
                status, body = 401, {"error": "unauthorized"}
            else:
                vid, lang, kind = data["video_id"], data["lang"], data["kind"]
                key = f"{'subs' if kind == 'transcript' else 'tr'}/{vid}/{lang}.json"
                have = self.ai_langs.setdefault(vid, [])
                if key not in self.bucket:
                    status, body = 404, {"error": "no_object", "key": key}
                elif kind == "translation" and not any(x.startswith("subs:") for x in have):
                    status, body = 409, {"error": "no_transcript"}
                else:
                    entry = f"{'subs' if kind == 'transcript' else 'tr'}:{lang}"
                    if entry not in have:
                        have.append(entry)
                    doc = json.loads(self.bucket[key])
                    status, body = 200, {"ok": True, "key": key, "lines": len(doc["lines"]), "ai_langs": ",".join(have)}
                    self.log.append(f"register {key}")
        elif not post:
            m = re.match(r"^/api/(subs|tr)/([^/]+)/([^/]+)$", path)
            if m and f"{m.group(1)}/{m.group(2)}/{m.group(3)}.json" in self.bucket:
                status, body = 200, json.loads(self.bucket[f"{m.group(1)}/{m.group(2)}/{m.group(3)}.json"])
            m2 = re.match(r"^/api/sub-state/([^/]+)$", path)
            if m2:
                status, body = 200, {"video_id": m2.group(1), "ai_langs": ",".join(self.ai_langs.get(m2.group(1), []))}
        return mock.Mock(returncode=0, stdout=json.dumps(body) + f"\n{status}", stderr="")


class Publish(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-pub-"))
        self.db, self.launch = tp.build(self.tmp)
        self.root = self.tmp / "r2"
        self.perm = self.tmp / "permissions.tsv"
        self.perm.write_text("# channel_id\tchannel\tgranted_by\tdate\tscope\n")
        self.cc = tp.vid(1)               # Creative Commons, English Sangha One
        self.yt = tp.vid(20)              # standard YouTube licence, same channel
        self.ex = tp.vid(21)              # channel excluded
        for v in (self.cc, self.yt, self.ex):
            self.write(v, "subs", "en", self.lines(v))
            self.write(v, "tr", "zh", self.lines(v, "zh"), from_="en")
        self.env = mock.patch.dict(os.environ, {"DHARMATUBE_ADMIN_TOKEN": TOKEN})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def lines(vid, tag="en", n=30):
        return [{"s": i * 4000, "d": 3500, "t": f"{tag} line {i} of {vid}"} for i in range(n)]

    def write(self, vid, kind, lang, lines, from_=None, **extra):
        p = self.root / kind / vid / f"{lang}.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        doc = {"video_id": vid, "lang": lang, "source": "ai", "lines": lines, **({"from": from_} if from_ else {}), **extra}
        p.write_text(json.dumps(doc))
        return p

    def pub(self, *argv, live=None):
        live = live or FakeLive()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf), \
                mock.patch.object(pub.subprocess, "run", live):
            rc = pub.main(["--root", str(self.root), "--db", str(self.db), "--permissions", str(self.perm),
                           "--wrangler", "wrangler", *argv])
        out = buf.getvalue()
        self.assertNotIn(TOKEN, out)
        for c in live.calls:
            self.assertNotIn(TOKEN, " ".join(c))              # never on a command line
        return rc, out, live

    def test_dry_run_prints_everything_and_touches_nothing(self):
        rc, out, live = self.pub("--dry-run")
        self.assertEqual(live.calls, [])
        self.assertIn(f"wrangler r2 object put dharmatube-subs/subs/{self.cc}/en.json --file", out)
        self.assertIn(f"dharmatube-subs/tr/{self.cc}/zh.json", out)
        self.assertIn('"Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN"', out)
        self.assertIn(f'{{"video_id": "{self.cc}", "lang": "en", "kind": "transcript"}}', out)
        self.assertLess(out.index(f"subs/{self.cc}/en.json"), out.index(f"tr/{self.cc}/zh.json"))
        self.assertIn(f"/api/sub-state/{self.cc}  → ai_langs has subs:en, tr:zh", out)
        self.assertIn(f"{self.yt}: refused (licence youtube", out)
        self.assertIn(f"{self.ex}: refused (channel excluded)", out)
        self.assertFalse((self.tmp / "publish-state.json").exists())

    def test_publish_register_verify_then_idempotent(self):
        rc, out, live = self.pub()
        self.assertEqual(rc, 0, out)
        self.assertEqual(live.log, [f"put subs/{self.cc}/en.json", f"register subs/{self.cc}/en.json",
                                    f"put tr/{self.cc}/zh.json", f"register tr/{self.cc}/zh.json"])
        self.assertIn("ok", out)
        self.assertIn("verified 1", out)
        state = json.loads((self.tmp / "publish-state.json").read_text())
        self.assertTrue(state[f"tr/{self.cc}/zh.json"]["verified_at"])
        rc, out, live2 = self.pub(live=live)                  # again: nothing uploaded or registered
        self.assertEqual(rc, 0, out)
        self.assertEqual(live2.log, live.log)
        self.assertIn("uploaded 0, registered 0, skipped 2", out)
        p = self.write(self.cc, "tr", "zh", [dict(x, t=x["t"] + " (fixed)") for x in self.lines(self.cc, "zh")], from_="en")
        rc, out, live3 = self.pub(live=live)                  # one file changed: only that one goes again
        self.assertEqual(live3.log[-2:], [f"put tr/{self.cc}/zh.json", f"register tr/{self.cc}/zh.json"])
        self.assertIn("uploaded 1, registered 1, skipped 1", out)
        self.assertIn(b"(fixed)", live.bucket[f"tr/{self.cc}/zh.json"])
        self.assertTrue(p.exists())

    def test_permission_list_opens_a_channel(self):
        self.perm.write_text("# channel_id\nUCen1aaaaaaaaaaaaaaaaaaa\tEnglish Sangha One\towner\t2026-12-01\tall\n")
        rc, out, live = self.pub("--video", self.yt, "--video", self.ex)
        self.assertIn(f"{self.yt}: channel on the permission list", out)
        self.assertIn(f"{self.ex}: refused (channel excluded)", out)    # the list never overrides an exclusion
        self.assertEqual([x.split()[1] for x in live.log if x.startswith("put")],
                         [f"subs/{self.yt}/en.json", f"tr/{self.yt}/zh.json"])

    def test_files_checked_like_the_endpoint(self):
        self.write(self.cc, "tr", "en", self.lines(self.cc), from_="en")                     # same language: not a site
        self.write(self.cc, "tr", "de", self.lines(self.cc, "de"), from_="en")                # not a site language
        self.write(self.cc, "tr", "ja", self.lines(self.cc, "ja"), from_="en", partial=True, done=10)
        self.write(self.cc, "tr", "ko", self.lines(self.cc, "ko", n=29), from_="en")          # misaligned
        self.write(self.cc, "tr", "es", self.lines(self.cc, "es"), from_="th")                # wrong source
        self.write(self.cc, "tr", "vi", self.lines(self.cc, "vi"), from_="en", provider="mock", model="mock")
        rc, out, _ = self.pub("--video", self.cc, "--dry-run")
        self.assertIn("vi.json: a mock translation, listed for this dry run", out)
        self.assertIn(f"dharmatube-subs/tr/{self.cc}/vi.json", out)
        rc, out, live = self.pub("--video", self.cc)
        self.assertIn("vi.json: a mock translation (offline test output) is never published", out)
        self.assertIn("tr/" + self.cc + "/de.json: de is not one of the site's languages", out)
        self.assertIn("ja.json: partial", out)
        self.assertIn("ko.json: lines not aligned", out)
        self.assertIn("es.json: translated from th", out)
        self.assertIn("en.json: the transcript's own language", out)
        puts = [x.split()[1] for x in live.log if x.startswith("put")]
        self.assertEqual(puts, [f"subs/{self.cc}/en.json", f"tr/{self.cc}/zh.json"])

    def test_placeholder_transcript_never_published(self):
        self.write(self.cc, "subs", "en", self.lines(self.cc), model="dry-run-placeholder", placeholder="dry run")
        rc, out, live = self.pub("--video", self.cc, "--dry-run")
        self.assertIn("a placeholder transcript, listed for this dry run", out)
        rc, out, live = self.pub("--video", self.cc)
        self.assertIn("a dry-run placeholder transcript is never published", out)
        self.assertEqual(live.calls, [])

    def test_failed_transcript_upload_stops_that_video(self):
        live = FakeLive()
        live.fail_upload.add(f"subs/{self.cc}/en.json")
        rc, out, live = self.pub("--video", self.cc, live=live)
        self.assertEqual(rc, 1)
        self.assertIn("ERROR upload", out)
        self.assertEqual(live.log, [])                      # no translation upload, no register
        self.assertFalse(any(c[0] == "curl" for c in live.calls))

    def test_token_refused_stops(self):
        with mock.patch.dict(os.environ, {"DHARMATUBE_ADMIN_TOKEN": "wrong"}):
            with self.assertRaises(SystemExit) as cm:
                self.pub("--video", self.cc)
        self.assertIn("401", str(cm.exception))


@unittest.skipUnless(shutil.which("curl"), "curl is needed")
class RealCurl(unittest.TestCase):
    """The curl config (-K -) really carries the token header and the JSON body: against a server on localhost."""

    def test_register_and_get_through_curl(self):
        import http.server
        import threading
        seen = []

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, status, obj):
                out = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                seen.append((self.path, self.headers.get("authorization"), self.headers.get("content-type"), body))
                self.reply(200, {"ok": True, "lines": 3, "ai_langs": "subs:en"})

            def do_GET(self):
                seen.append((self.path, self.headers.get("authorization"), None, b""))
                self.reply(404, {"error": "not_found"})

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        run = pub.Runner(f"http://127.0.0.1:{srv.server_address[1]}", ["wrangler"], Path("."), dry=False)
        with mock.patch.dict(os.environ, {"DHARMATUBE_ADMIN_TOKEN": TOKEN}):
            status, body = run.register("abcdefghijk", "en", "transcript")
            self.assertEqual((status, body["ok"]), (200, True))
            status, body = run.get("/api/subs/abcdefghijk/en")
        self.assertEqual((status, body), (404, {"error": "not_found"}))
        path, auth, ctype, raw = seen[0]
        self.assertEqual((path, auth, ctype), ("/admin/subs/register", f"Bearer {TOKEN}", "application/json"))
        self.assertEqual(json.loads(raw), {"video_id": "abcdefghijk", "lang": "en", "kind": "transcript"})
        self.assertIsNone(seen[1][1])                        # reads carry no token


if __name__ == "__main__":
    unittest.main(verbosity=2)
