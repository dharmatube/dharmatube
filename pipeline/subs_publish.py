#!/usr/bin/env python3
"""subs_publish.py — put finished transcripts and translations on the live site: upload to the R2 bucket, register each
file with the Worker, read it back. The checklist in docs/SUBTITLES.md ("Upload and registration"), as a resumable script.

  python3 pipeline/subs_publish.py --root DIR --dry-run            # free: the exact R2 keys, commands and register calls
  python3 pipeline/subs_publish.py --root DIR                      # LIVE writes: upload, register, verify
  python3 pipeline/subs_publish.py --root DIR --verify-only        # read back what is registered

--root is a directory laid out like the bucket: subs/<video>/<lang>.json (transcripts) and tr/<video>/<lang>.json
(translations), e.g. data/translate-launch/pilot/transcribe/r2. --ids-from FILE (first column) or --video ID limits it.

Per video, in order: (1) the gate: only a video whose licence in the database is Creative Commons, or whose channel is
on the permission list (--permissions, default data/translate-launch/permissions.tsv, first column channel_id; empty
for now), and whose channel is not excluded; (2) the files are checked as the register endpoint will check them
(lines, video id, language, a translation finished and aligned to its transcript, into one of the site's languages);
(3) the transcript is uploaded (`wrangler r2 object put dharmatube-subs/<key> --file … --content-type application/json
--remote`) and registered (POST /admin/subs/register, kind transcript), then each translation (kind translation: a
translation without its transcript is refused with 409); (4) verified on live: GET /api/subs/<id>/<lang> and
/api/tr/<id>/<lang> return the same number of lines, GET /api/sub-state/<id> lists them in ai_langs.

Idempotent and resumable: --state (default <root>/../publish-state.json) keeps, per R2 key, the SHA-256 of the file
uploaded and registered; an unchanged file is not uploaded or registered again (registering twice is harmless anyway),
a changed one is. Stop at any point and run again. The admin token is DHARMATUBE_ADMIN_TOKEN (your shell environment): sent to curl
on its standard input, never on a command line, never printed. HTTP goes through curl: the site answers Python's own
client with 403.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402

BUCKET = "dharmatube-subs"
SITE = "https://dharmatube.tv"  # site/wrangler.jsonc SITE_ORIGIN
# /admin/* and /api/* answer on the workers.dev address too (site/src/lib/origin.ts): used when SITE cannot be reached
# (DNS or certificate not there yet). DHARMATUBE_SITE or --site picks one and turns the fallback off.
SITE_FALLBACK = "https://dharmatube.example.workers.dev"
LAUNCH_DIR = db.DATA / "translate-launch"
TOKEN_ENV = "DHARMATUBE_ADMIN_TOKEN"
VIDEO_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
LANG_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z]{2,4})?$")
CC = "creativeCommon"


def site_langs() -> set[str]:
    """The site's interface languages (site/src/i18n/index.ts LANGS): the only languages a translation may be in."""
    try:
        text = (db.ROOT / "site" / "src" / "i18n" / "index.ts").read_text(encoding="utf-8")
        found = set(re.findall(r"\{ code: '([^']+)'", text))
        if found:
            return found
    except OSError:
        pass
    return {"zh", "zh-Hant", "en", "ja", "ko", "vi", "th", "es"}


def canon(code: str | None) -> str:
    c = (code or "").strip().replace("_", "-")
    if re.match(r"(?i)^zh(-.*)?-(hant|tw|hk|mo)(-.*)?$", c):
        return "zh-Hant"
    if re.match(r"(?i)^zh(-|$)", c):
        return "zh"
    return c.lower().split("-")[0]


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


# ---------------------------------------------------------------- the gate

PERMISSIONS_HEADER = (
    "# Channels that gave DharmaTube permission to publish AI transcripts and translations of their talks.\n"
    "# Read by pipeline/subs_publish.py (first column only). Empty: only Creative Commons videos are published.\n"
    "# One line per channel: channel_id <TAB> channel <TAB> granted_by <TAB> date (ET) <TAB> scope <TAB> note\n"
    "# channel_id\tchannel\tgranted_by\tdate\tscope\tnote\n")


def read_permissions(path: Path) -> set[str]:
    """Channel ids on the permission list. A missing list is created empty (header only)."""
    if not path.exists():
        if path.parent.exists():
            path.write_text(PERMISSIONS_HEADER, encoding="utf-8")
        return set()
    out = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        cid = line.split("\t")[0].strip()
        if cid and not cid.startswith("#") and cid.startswith("UC"):
            out.add(cid)
    return out


def gate(con, vid: str, permitted: set[str]) -> tuple[bool, str]:
    """(allowed, why). Creative Commons in the database, or the channel on the permission list; never an excluded
    channel or a video that is not public."""
    r = con.execute("""SELECT v.license, v.privacy, v.channel_id, COALESCE(c.excluded, 0) AS excluded
                       FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?""",
                    (vid,)).fetchone()
    if not r:
        return False, "not in the database"
    if r["excluded"]:
        return False, "channel excluded"
    if r["privacy"] not in (None, "public"):
        return False, f"privacy {r['privacy']}"
    if r["license"] == CC:
        return True, "Creative Commons"
    if r["channel_id"] in permitted:
        return True, "channel on the permission list"
    return False, f"licence {r['license'] or 'unknown'} and channel {r['channel_id']} not on the permission list"


# ---------------------------------------------------------------- the files of a video, checked as register checks them

def lines_of(doc) -> list[dict]:
    return [x for x in (doc.get("lines") or []) if isinstance(x, dict) and isinstance(x.get("s"), (int, float))]


def video_files(root: Path, vid: str, langs: set[str], dry: bool = False) -> tuple[dict | None, list[dict], list[str]]:
    """(transcript, translations, problems). Each file: {kind, key, path, lang, lines, starts}."""
    problems: list[str] = []
    subs = sorted((root / "subs" / vid).glob("*.json"))
    if not subs:
        return None, [], ["no transcript in subs/"]
    if len(subs) > 1:
        problems.append(f"{len(subs)} transcripts ({', '.join(p.stem for p in subs)}); the first is used")
    sp = subs[0]
    lang = sp.stem
    try:
        sd = json.loads(sp.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, [], [f"{sp.name}: not JSON"]
    sl = lines_of(sd)
    why = None
    if not LANG_RE.match(lang):
        why = f"language key {lang!r}"
    elif not sl:
        why = "no lines"
    elif sd.get("video_id") not in (None, vid):
        why = f"video_id is {sd.get('video_id')}"
    elif sd.get("lang") is not None and canon(sd["lang"]) != canon(lang):
        why = f"lang is {sd.get('lang')}"
    if why:
        return None, [], [f"subs/{vid}/{lang}.json: {why}"]
    if sd.get("model") == "dry-run-placeholder" or sd.get("placeholder"):
        if not dry:
            return None, [], [f"subs/{vid}/{lang}.json: a dry-run placeholder transcript is never published"]
        problems.append(f"NOTE subs/{vid}/{lang}.json: a placeholder transcript, listed for this dry run; a real run "
                        "refuses it")
    starts = [x["s"] for x in sl]
    transcript = {"kind": "transcript", "key": f"subs/{vid}/{lang}.json", "path": sp, "lang": lang, "lines": len(sl),
                  "partial": bool(sd.get("partial"))}
    trs = []
    for tp in sorted((root / "tr" / vid).glob("*.json")):
        t = tp.stem
        key = f"tr/{vid}/{t}.json"
        try:
            td = json.loads(tp.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            problems.append(f"{key}: not JSON")
            continue
        tl = lines_of(td)
        why = None
        if td.get("model") in ("mock", "fixture") or td.get("provider") == "mock":
            if not dry:
                problems.append(f"{key}: a mock translation (offline test output) is never published")
                continue
            problems.append(f"NOTE {key}: a mock translation, listed for this dry run; a real run refuses it")
        if t not in langs:
            why = f"{t} is not one of the site's languages"
        elif canon(t) == canon(lang):
            why = "the transcript's own language"
        elif td.get("partial"):
            why = f"partial ({td.get('done')} of {len(tl)} lines): only a finished translation is registered"
        elif not tl:
            why = "no lines"
        elif td.get("video_id") not in (None, vid) or (td.get("lang") is not None and canon(td["lang"]) != canon(t)):
            why = "video_id or lang does not match the key"
        elif td.get("from") and canon(td["from"]) != canon(lang):
            why = f"translated from {td['from']}, the transcript is {lang}"
        elif [x["s"] for x in tl] != starts:
            why = "lines not aligned with the transcript (start times differ)"
        if why:
            problems.append(f"{key}: {why}")
            continue
        trs.append({"kind": "translation", "key": key, "path": tp, "lang": t, "lines": len(tl),
                    "empty": sum(1 for x in tl if not str(x.get("t") or "").strip())})
    return transcript, trs, problems


# ---------------------------------------------------------------- doing it: wrangler and curl

class Runner:
    """The three live operations. dry=True prints them instead (and never reads the token)."""

    def __init__(self, site: str, wrangler: list[str], cwd: Path, dry: bool):
        self.site, self.wrangler, self.cwd, self.dry = site.rstrip("/"), wrangler, cwd, dry
        self._tok: str | None = None

    def token(self) -> str:
        if self._tok is None:
            self._tok = os.environ.get(TOKEN_ENV, "").strip()
            if not self._tok:
                raise SystemExit(f"{TOKEN_ENV} is not set (set it in your shell environment): needed to register files")
        return self._tok

    def upload_cmd(self, key: str, path: Path) -> list[str]:
        return [*self.wrangler, "r2", "object", "put", f"{BUCKET}/{key}", "--file", str(path),
                "--content-type", "application/json", "--remote"]

    def upload(self, key: str, path: Path) -> tuple[bool, str]:
        cmd = self.upload_cmd(key, path)
        if self.dry:
            print("    $ (cd site && " + " ".join(shell_quote(x) for x in cmd) + ")")
            return True, "dry run"
        r = subprocess.run(cmd, cwd=self.cwd, capture_output=True, text=True, timeout=300)
        tail = (r.stdout + r.stderr).strip().splitlines()[-1:] or [""]
        return r.returncode == 0, tail[0][:200]

    def register(self, vid: str, lang: str, kind: str) -> tuple[int, dict]:
        body = json.dumps({"video_id": vid, "lang": lang, "kind": kind})
        url = f"{self.site}/admin/subs/register"
        if self.dry:
            print(f"    $ curl -sS -X POST '{url}' -H \"Authorization: Bearer ${TOKEN_ENV}\" "
                  f"-H 'content-type: application/json' -d '{body}'")
            return 200, {"ok": True, "dry_run": True}
        tok = self.token().replace("\\", "\\\\").replace('"', '\\"')
        cfg = (f'url = "{url}"\nrequest = "POST"\nheader = "Authorization: Bearer {tok}"\n'
               f'header = "content-type: application/json"\n')
        return self._curl(cfg, body)

    def get(self, path: str) -> tuple[int, dict]:
        if self.dry:
            return 0, {}
        return self._curl(f'url = "{self.site}{path}"\nheader = "cache-control: no-cache"\n', None)

    def _curl(self, config: str, body: str | None) -> tuple[int, dict]:
        """curl reads its options (the token among them) from standard input (-K -); the body comes from a temp
        file. Returns (HTTP status, JSON body or {}). The default site unreachable (no HTTP status at all): once more on
        SITE_FALLBACK, which then serves the rest of the run."""
        status, data = self._curl_once(config, body)
        if status == 0 and self.site == SITE.rstrip("/") and SITE_FALLBACK:
            print(f"    {SITE} unreachable ({data.get('stderr') or data.get('error')}): using {SITE_FALLBACK}")
            self.site = SITE_FALLBACK.rstrip("/")
            status, data = self._curl_once(config.replace(f'"{SITE.rstrip("/")}', f'"{self.site}', 1), body)
        return status, data

    def _curl_once(self, config: str, body: str | None) -> tuple[int, dict]:
        import tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write(body or "")
            bpath = f.name
        try:
            extra = f'data-binary = "@{bpath}"\n' if body is not None else ""
            r = subprocess.run(["curl", "-sS", "--max-time", "60", "-w", "\n%{http_code}", "-K", "-"],
                               input=config + extra, capture_output=True, text=True, timeout=90)
        finally:
            os.unlink(bpath)
        out = r.stdout.rsplit("\n", 1)
        status = int(out[1]) if len(out) == 2 and out[1].strip().isdigit() else 0
        try:
            data = json.loads(out[0]) if out[0].strip() else {}
        except ValueError:
            data = {"raw": out[0][:200]}
        if r.returncode and not status:
            data = {"error": f"curl exit {r.returncode}", "stderr": r.stderr.strip()[:200]}
        return status, data if isinstance(data, dict) else {"value": data}


def shell_quote(s: str) -> str:
    return s if re.match(r"^[A-Za-z0-9_./:=@+-]+$", s) else "'" + s.replace("'", "'\\''") + "'"


def find_wrangler(arg: str | None) -> list[str]:
    if arg:
        return [arg]
    local = db.ROOT / "site" / "node_modules" / ".bin" / "wrangler"
    if local.exists():
        return [str(local)]
    return ["npx", "--no-install", "wrangler"]


# ---------------------------------------------------------------- state

class State:
    def __init__(self, path: Path, dry: bool):
        self.path, self.dry = path, dry
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}

    def get(self, key: str) -> dict:
        return self.data.setdefault(key, {})

    def save(self) -> None:
        if self.dry:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=1, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.path)


# ---------------------------------------------------------------- one video

def publish_video(vid: str, transcript: dict, trs: list[dict], run: Runner, st: State, args) -> dict:
    """Upload + register the transcript, then each translation; then verify. Returns a summary for the run's report."""
    res = {"video_id": vid, "uploaded": 0, "registered": 0, "skipped": 0, "errors": [], "verified": None}
    for f in [transcript, *trs]:
        s = st.get(f["key"])
        digest = sha256(f["path"])
        print(f"  {f['key']}  ({f['lines']} lines{', ' + str(f['empty']) + ' empty' if f.get('empty') else ''})")
        if s.get("uploaded_sha") == digest and not args.force:
            res["skipped"] += 1
            print("    (uploaded before, unchanged: not uploaded again)")
        else:
            ok, msg = run.upload(f["key"], f["path"])
            if not ok:
                res["errors"].append(f"upload {f['key']}: {msg}")
                if f["kind"] == "transcript":
                    return res          # translations are refused (409) without their transcript
                continue
            if not run.dry:
                s.update(uploaded_sha=digest, uploaded_at=now_iso(), registered_sha=None)
                st.save()
            res["uploaded"] += 1
        if s.get("registered_sha") == digest and not args.force:
            print("    (registered before, unchanged: not registered again)")
            continue
        status, body = run.register(vid, f["lang"], f["kind"])
        if status == 200 and body.get("ok"):
            if not run.dry:
                s.update(registered_sha=digest, registered_at=now_iso(), lines=body.get("lines"),
                         ai_langs=body.get("ai_langs"))
                st.save()
                if body.get("lines") != f["lines"]:
                    res["errors"].append(f"register {f['key']}: the site counts {body.get('lines')} lines, the file "
                                         f"{f['lines']}")
            res["registered"] += 1
        else:
            res["errors"].append(f"register {f['key']}: HTTP {status} {json.dumps(body, ensure_ascii=False)[:200]}")
            if status == 401:
                raise SystemExit("register: 401 — the admin token was refused; stopped")
            if f["kind"] == "transcript":
                return res
    res["verified"] = verify_video(vid, transcript, trs, run, st)
    return res


def verify_plan(vid: str, transcript: dict, trs: list[dict], site: str) -> list[str]:
    want = [f"subs:{transcript['lang']}", *(f"tr:{t['lang']}" for t in trs)]
    out = [f"    GET {site}/api/subs/{vid}/{transcript['lang']}  → {transcript['lines']} lines, lang {transcript['lang']}"]
    out += [f"    GET {site}/api/tr/{vid}/{t['lang']}  → {t['lines']} lines, from {transcript['lang']}" for t in trs]
    out.append(f"    GET {site}/api/sub-state/{vid}  → ai_langs has {', '.join(want)}")
    out.append(f"    open {site}/v/{vid}  → the transcript band shows (AI); the reader's language from the list")
    return out


def verify_video(vid: str, transcript: dict, trs: list[dict], run: Runner, st: State) -> bool | None:
    if run.dry:
        for line in verify_plan(vid, transcript, trs, run.site):
            print(line)
        return None
    ok = True
    for f, prefix in [(transcript, "subs"), *((t, "tr") for t in trs)]:
        status, body = run.get(f"/api/{prefix}/{vid}/{f['lang']}")
        n = len(lines_of(body)) if status == 200 else 0
        good = status == 200 and n == f["lines"] and not body.get("partial")
        print(f"    verify /api/{prefix}/{vid}/{f['lang']}: HTTP {status}, {n} lines {'ok' if good else 'MISMATCH'}")
        ok &= good
    status, body = run.get(f"/api/sub-state/{vid}")
    have = set(str(body.get("ai_langs") or "").split(","))
    want = {f"subs:{transcript['lang']}", *(f"tr:{t['lang']}" for t in trs)}
    good = status == 200 and want <= have
    print(f"    verify /api/sub-state/{vid}: HTTP {status}, ai_langs {body.get('ai_langs')!r} "
          f"{'ok' if good else 'missing ' + ', '.join(sorted(want - have))}")
    ok &= good
    if ok:
        for f in [transcript, *trs]:
            st.get(f["key"])["verified_at"] = now_iso()
        st.save()
    return ok


# ---------------------------------------------------------------- main

def ids_in(args) -> list[str]:
    if args.video:
        return list(dict.fromkeys(args.video))
    if args.ids_from:
        out = []
        for line in Path(args.ids_from).read_text(encoding="utf-8").splitlines():
            v = line.split("\t")[0].strip()
            if VIDEO_RE.match(v) and v not in out:
                out.append(v)
        return out
    return sorted(p.name for p in (args.root / "subs").iterdir() if p.is_dir() and VIDEO_RE.match(p.name)) \
        if (args.root / "subs").exists() else []


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", type=Path, required=True, help="directory laid out like the bucket (subs/, tr/)")
    ap.add_argument("--ids-from", type=Path, help="only the video ids in the first column of this file")
    ap.add_argument("--video", action="append", help="only this video (repeatable)")
    ap.add_argument("--db", type=Path, default=db.DB_PATH, help="read only: licence, channel, privacy")
    ap.add_argument("--permissions", type=Path, default=LAUNCH_DIR / "permissions.tsv",
                    help="channels that gave permission (first column channel_id)")
    ap.add_argument("--state", type=Path, help="default <root>/../publish-state.json")
    ap.add_argument("--site", default=os.environ.get("DHARMATUBE_SITE", SITE))
    ap.add_argument("--wrangler", help="the wrangler binary (default site/node_modules/.bin/wrangler, else npx)")
    ap.add_argument("--dry-run", action="store_true", help="print the R2 keys, commands, register calls and the "
                                                           "verification plan; nothing is uploaded or sent")
    ap.add_argument("--verify-only", action="store_true", help="only read back what is registered")
    ap.add_argument("--force", action="store_true", help="upload and register again even if unchanged")
    ap.add_argument("--limit", type=int, help="at most N videos")
    args = ap.parse_args(argv)
    import transcribe as tx
    con = tx.connect_ro(args.db)
    permitted = read_permissions(args.permissions)
    langs = site_langs()
    st = State(args.state or args.root.parent / "publish-state.json", args.dry_run)
    run = Runner(args.site, find_wrangler(args.wrangler), db.ROOT / "site", args.dry_run)
    ids = ids_in(args)
    if args.limit:
        ids = ids[:args.limit]
    print(f"publish{' (dry run: nothing is uploaded or sent)' if args.dry_run else ''}: {len(ids)} videos from "
          f"{args.root} → R2 {BUCKET}, {args.site}; permission list {args.permissions} ({len(permitted)} channels)")
    totals = {"videos": 0, "refused": 0, "no_files": 0, "uploaded": 0, "registered": 0, "skipped": 0, "errors": 0,
              "verified": 0, "unverified": 0}
    fails_in_a_row = 0
    for vid in ids:
        ok, why = gate(con, vid, permitted)
        if not ok:
            print(f"{vid}: refused ({why})")
            totals["refused"] += 1
            continue
        transcript, trs, problems = video_files(args.root, vid, langs, args.dry_run)
        for p in problems:
            print(f"{vid}: {p[5:]}" if p.startswith("NOTE ") else f"{vid}: skipped {p}")
        if not transcript:
            totals["no_files"] += 1
            continue
        if transcript["partial"]:
            print(f"{vid}: the transcript is partial; published as it is (the site does not cache it)")
        totals["videos"] += 1
        print(f"{vid}: {why}; transcript {transcript['lang']}, translations "
              f"{', '.join(t['lang'] for t in trs) or 'none'}")
        if args.verify_only:
            v = verify_video(vid, transcript, trs, run, st)
            totals["verified" if v else "unverified"] += 1
            continue
        res = publish_video(vid, transcript, trs, run, st, args)
        for k in ("uploaded", "registered", "skipped"):
            totals[k] += res[k]
        for e in res["errors"]:
            print(f"  ERROR {e}")
        totals["errors"] += len(res["errors"])
        if res["verified"] is True:
            totals["verified"] += 1
        elif res["verified"] is False:
            totals["unverified"] += 1
        fails_in_a_row = fails_in_a_row + 1 if res["errors"] else 0
        if fails_in_a_row >= 3:
            print("3 videos in a row failed: stopped (check wrangler login and the token); run again to continue")
            break
        if not args.dry_run:
            time.sleep(0.2)
    print("publish " + ", ".join(f"{k} {v}" for k, v in totals.items()) +
          ("" if args.dry_run else f"; state → {st.path}"))
    con.close()
    return 1 if totals["errors"] or totals["unverified"] else 0


if __name__ == "__main__":
    sys.exit(main())
