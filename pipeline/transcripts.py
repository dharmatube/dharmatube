#!/usr/bin/env python3
"""transcripts.py — original-language transcripts from pluggable sources, one output format. Stdlib only.

Every provider ends in the same place: data/subs/<video_id>/<lang>.json.gz (lines {s, d, t}) plus a `subtitles`
row, which is what label_videos.py reads and export_d1.py uploads to R2.

Providers
  import    SRT/VTT supplied by monasteries, teachers and volunteers:
            data/authorized/<video_id>.<lang>.{srt,vtt}, e.g. dQw4w9WgXcQ.zh-Hant.srt
  http-api  a generic paid transcript API. Refuses to start without --live, --max-usd, --price-per-1000, an endpoint
            and env TRANSCRIPT_API_KEY, and stops before the next request could pass --max-usd.
  yt-dlp    retired 2026-11-27: pipeline/fetch_subtitles.py refuses (exit 2) because yt-dlp reads YouTube outside the
            YouTube API Services (Developer Policies III.E.6, III.I.14). Kept as a name so old commands fail loudly.

To add a provider: a class with `name` and fetch(video) -> list[Track] (empty = no transcript), and a subcommand.

Examples
  python3 pipeline/transcripts.py status
  python3 pipeline/transcripts.py import [--dir data/authorized] [--video-id ID] [--force]
  python3 pipeline/transcripts.py http-api --estimate --price-per-1000 3 --band 主推 --limit 500
  TRANSCRIPT_API_KEY=… python3 pipeline/transcripts.py http-api --live --max-usd 5 --price-per-1000 3 \\
      --endpoint 'https://api.example.com/v1/transcript?video={video_id}&lang={lang}' --band 主推 --limit 500
  .venv/bin/python pipeline/transcripts.py yt-dlp --limit 100 --band 主推
  python3 pipeline/transcripts.py --selftest      # local files and a fake server only; no paid call
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import re
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
from llm import scrub  # noqa: E402
from subs_util import base_lang, cues_to_lines, decode_text, timed_text_to_lines, write_subs_gz  # noqa: E402

FETCH_SCRIPT = Path(__file__).resolve().parent / "fetch_subtitles.py"
FILE_RE = re.compile(r"^([A-Za-z0-9_-]{11})\.([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\.(srt|vtt)$", re.I)
ELIGIBLE = ("v.is_short=0 AND v.is_live=0 AND v.detail_fetched=1 "
            "AND v.channel_id NOT IN (SELECT channel_id FROM channels WHERE excluded=1)")
HTTP_RETRIES = 2                # per video, on 429 / 5xx; every attempt counts against the budget
MAX_FAILS_IN_ROW = 5


@dataclass
class Track:
    lang: str
    kind: str                   # manual | asr | translated
    lines: list[dict]
    source: str                 # authorized-import | http-api:<host>
    extra: dict = field(default_factory=dict)


class Store:
    """Writes tracks in the format fetch_subtitles.py uses, so every consumer sees one shape."""

    def __init__(self, con, subs_dir: Path):
        self.con, self.subs_dir = con, Path(subs_dir)

    def _rel(self, path: Path) -> str:
        try:
            return str(path.resolve().relative_to(db.ROOT))
        except ValueError:
            return str(path.resolve())

    def path(self, video_id: str, lang: str) -> Path:
        return self.subs_dir / video_id / f"{lang}.json.gz"

    def save(self, video_id: str, t: Track, orig_lang: str | None = None) -> None:
        path = self.path(video_id, t.lang)
        is_auto = t.kind != "manual"
        write_subs_gz(path, {"video_id": video_id, "lang": t.lang, "is_auto": is_auto, "kind": t.kind,
                             "orig_lang": orig_lang, "source": t.source, **t.extra, "lines": t.lines})
        self.con.execute("DELETE FROM subtitles WHERE video_id=? AND status<>'ok'", (video_id,))
        self.con.execute(
            "INSERT OR REPLACE INTO subtitles (video_id, lang, is_auto, path, n_lines, chars, status, error, fetched_at, kind) "
            "VALUES (?,?,?,?,?,?, 'ok', NULL, ?, ?)",
            (video_id, t.lang, int(is_auto), self._rel(path), len(t.lines), sum(len(x["t"]) for x in t.lines),
             db.now_iso(), t.kind))
        self.con.commit()

    def mark(self, video_id: str, status: str, error: str | None = None) -> None:
        """status none | error, unless the video already has a good track."""
        if self.con.execute("SELECT 1 FROM subtitles WHERE video_id=? AND status='ok' LIMIT 1", (video_id,)).fetchone():
            return
        self.con.execute("DELETE FROM subtitles WHERE video_id=?", (video_id,))
        self.con.execute("INSERT INTO subtitles (video_id, lang, status, error, fetched_at) VALUES (?, '-', ?, ?, ?)",
                         (video_id, status, error, db.now_iso()))
        self.con.commit()


def orig_lang_of(con, video_id: str) -> str | None:
    r = con.execute("""SELECT v.default_audio_language a, v.default_language d, c.language c FROM videos v
                       LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE v.video_id=?""", (video_id,)).fetchone()
    if not r:
        return None
    return base_lang(r["a"]) or base_lang(r["d"]) or base_lang(r["c"])


class RunLog:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.f = path.open("a", encoding="utf-8")
        self.path = path

    def write(self, provider: str, video_id: str, status: str, note: str = "") -> None:
        self.f.write(f"{db.now_iso()}\t{provider}\t{video_id}\t{status}\t{scrub(note)[:300]}\n")
        self.f.flush()

    def close(self) -> None:
        self.f.close()


# ---------------------------------------------------------------- provider: import

def discover(dirpath: Path) -> tuple[list[tuple[str, str, Path]], list[str]]:
    """-> ([(video_id, lang, path)], names that do not fit <video_id>.<lang>.{srt,vtt}). One file per video+lang."""
    found: dict[tuple[str, str], Path] = {}
    bad: list[str] = []
    if not dirpath.is_dir():
        return [], []
    for p in sorted(dirpath.iterdir()):
        if not p.is_file() or p.name.startswith("."):
            continue
        m = FILE_RE.match(p.name)
        if not m:
            bad.append(p.name)
            continue
        key = (m.group(1), m.group(2))
        if key in found:
            bad.append(f"{p.name} (duplicate of {found[key].name})")
            continue
        found[key] = p
    return [(v, lang, p) for (v, lang), p in found.items()], bad


def imported_sha(store: Store, video_id: str, lang: str) -> str | None:
    try:
        with gzip.open(store.path(video_id, lang), "rt", encoding="utf-8") as f:
            return json.load(f).get("source_sha256")
    except (OSError, ValueError, EOFError):
        return None


def cmd_import(args, con, base: Path, subs_dir: Path) -> int:
    dirpath = Path(args.dir).expanduser() if args.dir else base / "authorized"
    files, bad = discover(dirpath)
    if args.video_id:
        files = [x for x in files if x[0] in set(args.video_id)]
    store, log = Store(con, subs_dir), RunLog(base / "transcripts.log")
    n = {"ok": 0, "unchanged": 0, "error": 0}
    for name in bad:
        print(f"  skip {name}: expected <video_id>.<lang>.srt or .vtt", file=sys.stderr)
    for vid, lang, path in files:
        data = path.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        if not args.force and imported_sha(store, vid, lang) == sha:
            n["unchanged"] += 1
            continue
        try:
            lines = timed_text_to_lines(decode_text(data, args.encoding))
        except (UnicodeDecodeError, LookupError, ValueError) as e:
            n["error"] += 1
            print(f"  error {path.name}: {e}", file=sys.stderr)
            log.write("import", vid, "error", f"{path.name}: {e}")
            continue
        if not lines:
            n["error"] += 1
            print(f"  error {path.name}: no timed cues found", file=sys.stderr)
            log.write("import", vid, "error", f"{path.name}: no timed cues")
            continue
        store.save(vid, Track(lang, "manual", lines, "authorized-import",
                              {"source_file": path.name, "source_sha256": sha}), orig_lang_of(con, vid))
        known = con.execute("SELECT 1 FROM videos WHERE video_id=?", (vid,)).fetchone()
        print(f"  ok {vid} {lang}: {len(lines)} lines{'' if known else ' (video not in the videos table yet; it exports once pulled)'}")
        log.write("import", vid, "ok", f"{lang} {len(lines)} lines from {path.name}")
        n["ok"] += 1
    log.close()
    print(f"import from {dirpath}: ok {n['ok']} · unchanged {n['unchanged']} · errors {n['error']} · bad names {len(bad)}")
    return 1 if n["error"] else 0


# ---------------------------------------------------------------- provider: http-api

class Fatal(Exception):
    """Auth or billing refused: the whole run stops."""


class BudgetOut(Exception):
    pass


class ApiFail(Exception):
    pass


class CallBudget:
    """Every request that reaches the server counts as billable, including retries and 404s, so the real bill can only
    be lower. One call at a time, so the cap cannot be crossed."""

    def __init__(self, max_usd: float, price_per_1000: float):
        self.max_usd, self.unit = max_usd, price_per_1000 / 1000
        self.calls = 0

    @property
    def spent(self) -> float:
        return self.calls * self.unit

    @property
    def max_calls(self) -> int:
        return math.floor(self.max_usd / self.unit + 1e-9)

    def reserve(self) -> None:
        if self.calls + 1 > self.max_calls:
            raise BudgetOut()
        self.calls += 1


LIST_KEYS = ("lines", "segments", "transcript", "transcripts", "captions", "subtitles", "cues", "events", "content",
             "data", "result", "results", "items", "tracks")
TEXT_KEYS = ("t", "text", "caption", "utf8", "content", "snippet")


def _find_cues(obj, depth: int = 0):
    if depth > 4:
        return None
    if isinstance(obj, list):
        if obj and all(isinstance(x, dict) for x in obj):
            if any(k in obj[0] for k in TEXT_KEYS) or "segs" in obj[0]:
                return obj
            for x in obj:
                found = _find_cues(x, depth + 1)
                if found:
                    return found
        return None
    if isinstance(obj, dict):
        for k in LIST_KEYS:
            if isinstance(obj.get(k), (list, dict)):
                found = _find_cues(obj[k], depth + 1)
                if found:
                    return found
    return None


def _find_timed_string(obj, depth: int = 0) -> str | None:
    if isinstance(obj, str):
        return obj if "-->" in obj else None
    if isinstance(obj, dict) and depth < 4:
        for k in LIST_KEYS + ("srt", "vtt", "webvtt"):
            if k in obj:
                found = _find_timed_string(obj[k], depth + 1)
                if found:
                    return found
    return None


def _num(v) -> float | None:
    if isinstance(v, bool) or v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _first(x: dict, keys: tuple) -> float | None:
    for k in keys:
        n = _num(x.get(k))
        if n is not None:
            return n
    return None


def cues_from_items(items: list[dict], unit: str = "auto") -> list[tuple[int, int, str]]:
    """API items in any common shape -> [(start_ms, duration_ms, text)]. Keys named *ms and our own {s,d,t} are
    milliseconds; for bare start/offset/duration the unit is read from the values unless --time-unit says."""
    ms_start, ms_dur, ms_end = ("s", "start_ms", "startMs", "tStartMs", "offset_ms", "offsetMs"), \
        ("d", "duration_ms", "durationMs", "dDurationMs", "dur_ms"), ("end_ms", "endMs")
    sec_start, sec_dur, sec_end = ("start", "start_time", "startTime", "begin", "from", "offset", "ts"), \
        ("dur", "duration"), ("end", "end_time", "endTime", "to")
    starts = [_first(x, sec_start) for x in items if _first(x, ms_start) is None]
    starts = [s for s in starts if s is not None]
    factor = 1000.0
    if unit == "ms":
        factor = 1.0
    elif unit == "auto" and starts and all(float(s).is_integer() for s in starts):
        gaps = [b - a for a, b in zip(starts, starts[1:]) if b > a]
        if max(starts) > 86400 or (gaps and statistics.median(gaps) >= 100):
            factor = 1.0
    out = []
    for x in items:
        text = None
        if isinstance(x.get("segs"), list):
            text = "".join(str(sg.get("utf8") or "") for sg in x["segs"] if isinstance(sg, dict))
        else:
            for k in TEXT_KEYS:
                if isinstance(x.get(k), str):
                    text = x[k]
                    break
        if not text or not text.strip():
            continue
        start = _first(x, ms_start)
        if start is not None:
            dur = _first(x, ms_dur)
            end = _first(x, ms_end)
            d = dur if dur is not None else ((end - start) if end is not None else 0)
            out.append((int(start), int(max(d, 0)), text))
            continue
        start = _first(x, sec_start)
        if start is None:
            continue
        dur = _first(x, sec_dur)
        end = _first(x, sec_end)
        d = dur if dur is not None else ((end - start) if end is not None else 0)
        out.append((int(round(start * factor)), int(round(max(d, 0) * factor)), text))
    return out


def parse_api_body(body: bytes, content_type: str = "", unit: str = "auto") -> tuple[list[dict], dict]:
    """-> (lines, top-level JSON object or {}). Accepts JSON in common shapes, or plain SRT/VTT text."""
    text = decode_text(body)
    stripped = text.lstrip("﻿ \n\r\t")
    if "json" in content_type.lower() or stripped[:1] in "{[":
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError as e:
            raise ApiFail(f"response is not valid JSON: {e.msg}") from None
        items = _find_cues(obj)
        if items:
            return cues_to_lines(cues_from_items(items, unit)), obj if isinstance(obj, dict) else {}
        timed = _find_timed_string(obj)
        if timed:
            return timed_text_to_lines(timed), obj if isinstance(obj, dict) else {}
        return [], obj if isinstance(obj, dict) else {}
    if "-->" in text:
        return timed_text_to_lines(text), {}
    return [], {}


def track_kind(meta: dict) -> str:
    """Manual only when the API says so; a transcript of unknown origin counts as machine-made."""
    if str(meta.get("kind") or "").lower() in ("manual", "human"):
        return "manual"
    for k in ("is_generated", "isGenerated", "is_auto", "auto", "auto_generated", "autoGenerated", "generated"):
        if k in meta:
            return "asr" if meta[k] else "manual"
    return "asr"


class HttpApiProvider:
    name = "http-api"

    def __init__(self, endpoint: str, key: str, budget: CallBudget, auth_header: str = "Authorization",
                 auth_scheme: str = "Bearer", timeout: float = 60.0, unit: str = "auto", backoff: float = 2.0):
        self.endpoint, self._key, self.budget = endpoint, key, budget
        self.auth_header, self.auth_scheme = auth_header, auth_scheme
        self.timeout, self.unit, self.backoff = timeout, unit, backoff
        self.host = urllib.parse.urlsplit(endpoint).netloc or "?"

    def __repr__(self) -> str:   # never show the key
        return f"<HttpApiProvider {self.host}>"

    def _request(self, url: str) -> tuple[int, bytes, str, dict]:
        token = f"{self.auth_scheme} {self._key}".strip()
        req = urllib.request.Request(url, headers={self.auth_header: token, "Accept": "application/json, text/vtt, */*",
                                                   "User-Agent": "dharmatube-transcripts/1.0"})
        self.budget.reserve()
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return r.status, r.read(), r.headers.get("Content-Type") or "", dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers.get("Content-Type") or "", dict(e.headers)

    def fetch(self, video: dict) -> list[Track]:
        lang = video.get("lang") or ""
        url = self.endpoint.replace("{video_id}", urllib.parse.quote(video["video_id"], safe="")) \
            .replace("{lang}", urllib.parse.quote(lang, safe=""))
        attempt = 0
        while True:
            try:
                status, body, ctype, headers = self._request(url)
            except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError, OSError) as e:
                raise ApiFail(f"network: {e}") from None
            if status in (401, 402, 403):
                raise Fatal(f"HTTP {status}: {body[:200].decode('utf-8', 'replace')}")
            if status == 404:
                return []
            if status == 429 or status >= 500:
                if attempt >= HTTP_RETRIES:
                    raise ApiFail(f"HTTP {status} after {attempt + 1} attempts")
                retry_after = _num({k.lower(): v for k, v in headers.items()}.get("retry-after"))
                time.sleep(min(120.0, retry_after) if retry_after else self.backoff * 2 ** attempt)
                attempt += 1
                continue
            if status >= 400:
                raise ApiFail(f"HTTP {status}: {body[:200].decode('utf-8', 'replace')}")
            lines, meta = parse_api_body(body, ctype, self.unit)
            if not lines:
                return []
            got = next((meta[k] for k in ("lang", "language", "language_code", "lang_code", "languageCode")
                        if isinstance(meta.get(k), str) and re.fullmatch(r"[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*", meta[k])), None)
            return [Track(got or lang or "und", track_kind(meta), lines, f"http-api:{self.host}")]


def http_preflight(args) -> None:
    need = []
    if not args.live:
        need.append("--live")
    if args.max_usd is None or args.max_usd <= 0:
        need.append("--max-usd X (> 0)")
    if args.price_per_1000 is None or args.price_per_1000 <= 0:
        need.append("--price-per-1000 USD (> 0), so the running cost can be enforced")
    if not os.environ.get("TRANSCRIPT_API_KEY", "").strip():
        need.append("env TRANSCRIPT_API_KEY")
    endpoint = args.endpoint or os.environ.get("TRANSCRIPT_API_URL", "")
    if "{video_id}" not in endpoint:
        need.append("--endpoint URL (or env TRANSCRIPT_API_URL) containing {video_id}")
    if need:
        print("refusing http-api. Needed:\n  - " + "\n  - ".join(need), file=sys.stderr)
        sys.exit(2)


def candidates(con, args) -> list[dict]:
    if args.video_id:
        ids = list(dict.fromkeys(args.video_id))
        rows = [{"video_id": i, "lang": args.lang or orig_lang_of(con, i)} for i in ids]
        if not args.force:
            done = {r[0] for r in con.execute(
                f"SELECT DISTINCT video_id FROM subtitles WHERE status IN ('ok','none') AND video_id IN ({','.join('?' * len(ids))})", ids)}
            rows = [r for r in rows if r["video_id"] not in done]
        return rows[:args.limit] if args.limit else rows
    sql = f"""SELECT v.video_id, v.default_audio_language a, v.default_language d, c.language c FROM videos v
              JOIN channels c ON c.channel_id=v.channel_id
              WHERE {ELIGIBLE} {'AND c.band=?' if args.band else ''}
                AND NOT EXISTS (SELECT 1 FROM subtitles s WHERE s.video_id=v.video_id
                                AND s.status IN {"('ok','none')" if args.retry_errors else "('ok','none','error')"})
              ORDER BY {db.channel_priority_sql()}, v.published_at DESC"""
    if args.limit:
        sql += f" LIMIT {int(args.limit)}"
    rows = con.execute(sql, [args.band] if args.band else []).fetchall()
    return [{"video_id": r["video_id"], "lang": args.lang or base_lang(r["a"]) or base_lang(r["d"]) or base_lang(r["c"])} for r in rows]


def cmd_http_api(args, con, base: Path, subs_dir: Path) -> int:
    if args.estimate:
        if args.price_per_1000 is None:
            print("--estimate needs --price-per-1000", file=sys.stderr)
            return 2
        n = len(candidates(con, args))
        print(f"estimate: {n:,} videos need a transcript → ${n * args.price_per_1000 / 1000:,.2f} at ${args.price_per_1000}/1000"
              " (one call per video; retries and rejected calls can add a little). No request was sent.")
        return 0
    http_preflight(args)
    endpoint = args.endpoint or os.environ["TRANSCRIPT_API_URL"]
    budget = CallBudget(args.max_usd, args.price_per_1000)
    provider = HttpApiProvider(endpoint, os.environ["TRANSCRIPT_API_KEY"].strip(), budget, args.auth_header, args.auth_scheme,
                               args.timeout, args.time_unit, backoff=args.retry_backoff)
    todo = candidates(con, args)
    print(f"pre-flight: {len(todo):,} videos · {provider.host} · at most {budget.max_calls:,} calls under the cap "
          f"(${args.max_usd} at ${args.price_per_1000}/1000)")
    store, log = Store(con, subs_dir), RunLog(base / "transcripts.log")
    n = {"ok": 0, "none": 0, "error": 0}
    fails = 0
    stop_reason = None
    try:
        for v in todo:
            try:
                tracks = provider.fetch(v)
            except BudgetOut:
                stop_reason = f"budget: the next request could pass --max-usd {args.max_usd}"
                break
            except Fatal as e:
                log.write(provider.name, v["video_id"], "fatal", str(e))
                stop_reason = f"refused by the API: {scrub(str(e))[:200]}"
                break
            except ApiFail as e:
                n["error"] += 1
                fails += 1
                store.mark(v["video_id"], "error", scrub(str(e))[:200])
                log.write(provider.name, v["video_id"], "error", str(e))
                print(f"  error {v['video_id']}: {scrub(str(e))[:160]}", flush=True)
                if fails >= MAX_FAILS_IN_ROW:
                    stop_reason = f"{MAX_FAILS_IN_ROW} failures in a row"
                    break
                continue
            fails = 0
            if tracks:
                for t in tracks:
                    store.save(v["video_id"], t, base_lang(t.lang))
                n["ok"] += 1
                log.write(provider.name, v["video_id"], "ok", ",".join(f"{t.lang}:{t.kind}:{len(t.lines)}" for t in tracks))
            else:
                n["none"] += 1
                store.mark(v["video_id"], "none")
                log.write(provider.name, v["video_id"], "none")
            if args.sleep:
                time.sleep(args.sleep)
    except KeyboardInterrupt:
        stop_reason = "interrupted (Ctrl-C)"
    log.close()
    print(f"done{(' — stopped: ' + stop_reason) if stop_reason else ''}. ok {n['ok']} · none {n['none']} · errors {n['error']}"
          f" · {budget.calls} calls · at most ${budget.spent:.4f} of ${args.max_usd} · log {log.path}")
    return 1 if stop_reason and stop_reason.startswith("refused") else 0


# ---------------------------------------------------------------- provider: yt-dlp

def run_ytdlp(rest: list[str]) -> int:
    """fetch_subtitles.py does the work. A bot check ends it with exit 3, and this returns that as it is."""
    venv = db.ROOT / ".venv" / "bin" / "python"
    cmd = [str(venv) if venv.exists() else sys.executable, str(FETCH_SCRIPT), *rest]
    rc = subprocess.call(cmd)
    if rc == 2:
        print("yt-dlp is retired (YouTube API policy); use `transcripts.py import` with authorized files.", file=sys.stderr)
    if rc == 3:
        print("yt-dlp stopped: YouTube refused the request. Use another provider or try again another day.", file=sys.stderr)
    return rc


# ---------------------------------------------------------------- status

def cmd_status(con, base: Path) -> int:
    by = con.execute("SELECT status, COUNT(DISTINCT video_id) v, COUNT(*) n FROM subtitles GROUP BY status").fetchall()
    print("subtitles: " + (" · ".join(f"{r['status']} {r['v']:,} videos ({r['n']:,} rows)" for r in by) or "none yet"))
    kinds = con.execute("SELECT COALESCE(kind,'?') k, COUNT(*) n FROM subtitles WHERE status='ok' GROUP BY k ORDER BY n DESC").fetchall()
    langs = con.execute("SELECT lang, COUNT(*) n FROM subtitles WHERE status='ok' GROUP BY lang ORDER BY n DESC LIMIT 20").fetchall()
    if kinds:
        print("kinds:     " + " · ".join(f"{r['k']} {r['n']:,}" for r in kinds))
        print("languages: " + " · ".join(f"{r['lang']} {r['n']:,}" for r in langs))
    files, bad = discover(base / "authorized")
    print(f"authorized files waiting in {base / 'authorized'}: {len(files)} usable, {len(bad)} with a bad name")
    left = con.execute(f"""SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE} AND NOT EXISTS
        (SELECT 1 FROM subtitles s WHERE s.video_id=v.video_id AND s.status IN ('ok','none'))""").fetchone()[0]
    print(f"eligible videos with no transcript yet: {left:,}")
    return 0


# ---------------------------------------------------------------- self-test

def _selftest() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="transcripts-selftest-"))
    env_before = {k: os.environ.get(k) for k in ("TRANSCRIPT_API_KEY", "TRANSCRIPT_API_URL")}
    try:
        _test_import(tmp / "imp")
        _test_http(tmp / "http")
        _test_ytdlp(tmp / "ytdlp")
    finally:
        for k, v in env_before.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        shutil.rmtree(tmp, ignore_errors=True)
    print("selftest ok")
    return 0


def _read_track(subs: Path, vid: str, lang: str) -> dict:
    with gzip.open(subs / vid / f"{lang}.json.gz", "rt", encoding="utf-8") as f:
        return json.load(f)


def _test_import(root: Path) -> None:
    auth = root / "authorized"
    auth.mkdir(parents=True)
    srt = "1\n00:00:01,000 --> 00:00:03,000\nForm is emptiness.\n\n2\n00:00:04,000 --> 00:00:06,000\nEmptiness is form.\n"
    vtt = "WEBVTT\n\nNOTE volunteer file\n\n00:01.000 --> 00:03.000\n色不异空，\n空不异色。\n"
    (auth / "AAAAAAAAAAA.en.srt").write_text(srt, encoding="utf-8")
    (auth / "AAAAAAAAAAA.zh-Hant.vtt").write_bytes(vtt.encode("utf-8"))
    (auth / "BBBBBBBBBBB.zh.srt").write_bytes(srt.replace("Form is emptiness.", "色即是空。").encode("gb18030"))
    (auth / "CCCCCCCCCCC.en.srt").write_text("no cues in here\n", encoding="utf-8")
    (auth / "notes.txt").write_text("not a subtitle", encoding="utf-8")
    dbp = root / "t.db"
    args = ["--db", str(dbp), "import"]
    assert main(args) == 1, "a file with no cues must make the exit code non-zero"
    con = db.connect(dbp)
    row = con.execute("SELECT * FROM subtitles WHERE video_id='AAAAAAAAAAA' AND lang='en'").fetchone()
    assert row["status"] == "ok" and row["kind"] == "manual" and row["is_auto"] == 0 and row["n_lines"] == 2, dict(row)
    doc = _read_track(root / "subs", "AAAAAAAAAAA", "en")
    assert doc["lines"][0] == {"s": 1000, "d": 2000, "t": "Form is emptiness."} and doc["is_auto"] is False, doc
    assert doc["source"] == "authorized-import" and doc["source_sha256"], doc
    assert _read_track(root / "subs", "AAAAAAAAAAA", "zh-Hant")["lines"][0]["t"] == "色不异空，空不异色。"
    assert _read_track(root / "subs", "BBBBBBBBBBB", "zh")["lines"][0]["t"] == "色即是空。", "GB18030 file"
    assert con.execute("SELECT COUNT(*) FROM subtitles WHERE video_id='CCCCCCCCCCC'").fetchone()[0] == 0
    (auth / "CCCCCCCCCCC.en.srt").unlink()
    # a second run changes nothing; a changed file is re-imported
    t0 = (root / "subs/AAAAAAAAAAA/en.json.gz").stat().st_mtime_ns
    assert main(args) == 0
    assert (root / "subs/AAAAAAAAAAA/en.json.gz").stat().st_mtime_ns == t0, "unchanged file must be skipped"
    (auth / "AAAAAAAAAAA.en.srt").write_text(srt + "\n3\n00:00:07,000 --> 00:00:09,000\nThird line.\n", encoding="utf-8")
    assert main(args) == 0
    assert _read_track(root / "subs", "AAAAAAAAAAA", "en")["lines"][-1]["t"] == "Third line."
    # an earlier 'none' row is replaced by a good track
    con.execute("INSERT INTO subtitles (video_id, lang, status) VALUES ('DDDDDDDDDDD', '-', 'none')")
    con.commit()
    (auth / "DDDDDDDDDDD.ja.srt").write_text(srt, encoding="utf-8")
    assert main(args) == 0
    rows = [tuple(r) for r in con.execute("SELECT lang, status FROM subtitles WHERE video_id='DDDDDDDDDDD'")]
    assert rows == [("ja", "ok")], rows
    con.close()
    print("  import: SRT, VTT, GB18030, skip unchanged, re-import changed, reject empty — ok")


class _FakeApi(BaseHTTPRequestHandler):
    """Local stand-in for a transcript API. Serves every response shape the adapter claims to read."""
    calls: list[dict] = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        vid = (q.get("video") or [""])[0]
        cls = type(self)
        cls.calls.append({"video": vid, "lang": (q.get("lang") or [""])[0], "auth": self.headers.get("Authorization"),
                          "key": self.headers.get("X-API-Key")})
        status, ctype, body = 200, "application/json", b"{}"
        if vid == "secondsJSON":
            body = json.dumps({"language": "ja", "is_generated": True, "segments": [
                {"start": 1.5, "duration": 3.5, "text": "空即是色。"}, {"start": 6.0, "end": 8.5, "text": "受想行識。"}]}).encode()
        elif vid == "ownFormat00":
            body = json.dumps({"lines": [{"s": 1000, "d": 2000, "t": "Own format."}], "kind": "manual"}).encode()
        elif vid == "bareListMs0":
            body = json.dumps([{"offset": 1000, "duration": 2000, "text": "Bare list."},
                               {"offset": 5000, "duration": 1500, "text": "In milliseconds."}]).encode()
        elif vid == "json3Events":
            body = json.dumps({"events": [{"tStartMs": 500, "dDurationMs": 1000, "segs": [{"utf8": "Json3 shape."}]}]}).encode()
        elif vid == "plainVtt000":
            ctype, body = "text/vtt", b"WEBVTT\n\n00:01.000 --> 00:02.500\nVtt body.\n"
        elif vid == "noTranscrip":
            status, body = 404, b'{"error":"none"}'
        elif vid == "flaky000000":
            status = 500 if sum(c["video"] == vid for c in cls.calls) == 1 else 200
            body = b"oops" if status == 500 else json.dumps({"lines": [{"s": 0, "d": 900, "t": "Second try."}]}).encode()
        elif vid == "denied00000":
            status, body = 401, b'{"error":"bad key test-key-selftest-1234"}'
        elif vid == "garbage0000":
            body = b"{not json"
        elif vid.startswith("cap"):
            body = json.dumps({"lines": [{"s": 0, "d": 900, "t": vid}]}).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _test_http(root: Path) -> None:
    root.mkdir(parents=True)
    dbp = root / "t.db"
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _FakeApi)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    endpoint = f"http://127.0.0.1:{srv.server_address[1]}/v1?video={{video_id}}&lang={{lang}}"
    key = "test-key-selftest-1234"
    base = ["--db", str(dbp), "http-api", "--endpoint", endpoint, "--retry-backoff", "0", "--sleep", "0"]
    full = ["--live", "--max-usd", "1", "--price-per-1000", "5"]
    _FakeApi.calls = []

    def refused(argv: list[str], want: str) -> None:
        err = _capture_stderr(lambda: _expect_exit2(argv))
        assert want in err, (want, err)

    # every gate on its own: refuse, exit 2, no request
    os.environ["TRANSCRIPT_API_KEY"] = key
    refused(base + ["--max-usd", "1", "--price-per-1000", "5", "--video-id", "ownFormat00"], "--live")
    refused(base + ["--live", "--price-per-1000", "5", "--video-id", "ownFormat00"], "--max-usd")
    refused(base + ["--live", "--max-usd", "1", "--video-id", "ownFormat00"], "--price-per-1000")
    refused(["--db", str(dbp), "http-api", *full, "--video-id", "ownFormat00"], "--endpoint")
    del os.environ["TRANSCRIPT_API_KEY"]
    refused(base + full + ["--video-id", "ownFormat00"], "TRANSCRIPT_API_KEY")
    assert _FakeApi.calls == [], "a refused run must not send anything"
    os.environ["TRANSCRIPT_API_KEY"] = key

    # --estimate needs no key and sends nothing
    del os.environ["TRANSCRIPT_API_KEY"]
    assert main(["--db", str(dbp), "http-api", "--estimate", "--price-per-1000", "3", "--video-id", "ownFormat00"]) == 0
    assert _FakeApi.calls == []
    os.environ["TRANSCRIPT_API_KEY"] = key

    # all response shapes, 404 -> none, 500 -> retried, bad JSON -> error row
    ids = ["secondsJSON", "ownFormat00", "bareListMs0", "json3Events", "plainVtt000", "noTranscrip", "flaky000000", "garbage0000"]
    argv = base + full + ["--lang", "en"] + [x for i in ids for x in ("--video-id", i)]
    assert main(argv) == 0
    con = db.connect(dbp)
    subs = root / "subs"
    doc = _read_track(subs, "secondsJSON", "ja")
    assert doc["lines"][0]["s"] == 1500 and doc["lines"][0]["d"] == 3500 and doc["kind"] == "asr" and doc["is_auto"] is True, doc
    assert doc["source"].startswith("http-api:127.0.0.1"), doc
    assert doc["lines"][-1]["s"] == 6000 and doc["lines"][-1]["d"] == 2500, doc
    own = _read_track(subs, "ownFormat00", "en")
    assert own["lines"] == [{"s": 1000, "d": 2000, "t": "Own format."}] and own["kind"] == "manual", own
    assert _read_track(subs, "bareListMs0", "en")["lines"][0]["s"] == 1000
    assert _read_track(subs, "json3Events", "en")["lines"][0]["t"] == "Json3 shape."
    assert _read_track(subs, "plainVtt000", "en")["lines"][0]["t"] == "Vtt body."
    assert _read_track(subs, "flaky000000", "en")["lines"][0]["t"] == "Second try."
    st = lambda v: [tuple(r) for r in con.execute("SELECT lang, status FROM subtitles WHERE video_id=?", (v,))]  # noqa: E731
    assert st("noTranscrip") == [("-", "none")] and st("garbage0000") == [("-", "error")], (st("noTranscrip"), st("garbage0000"))
    assert st("ownFormat00") == [("en", "ok")]
    assert all(c["auth"] == f"Bearer {key}" for c in _FakeApi.calls), "key sent in the Authorization header"
    assert all(key not in c["video"] for c in _FakeApi.calls)

    # the cap: $0.015 at $5/1000 is exactly 3 calls, and the fourth video is never requested
    _FakeApi.calls = []
    argv = base + ["--live", "--max-usd", "0.015", "--price-per-1000", "5", "--lang", "en"] + \
        [x for i in ("cap00000001", "cap00000002", "cap00000003", "cap00000004") for x in ("--video-id", i)]
    out = _capture_stdout(lambda: main(argv))
    assert len(_FakeApi.calls) == 3 and "budget" in out and "3 calls" in out, (len(_FakeApi.calls), out)
    assert not (subs / "cap00000004").exists()

    # a cap too small for one call sends nothing
    _FakeApi.calls = []
    argv = base + ["--live", "--max-usd", "0.001", "--price-per-1000", "5", "--video-id", "cap00000005"]
    out = _capture_stdout(lambda: main(argv))
    assert _FakeApi.calls == [] and "budget" in out, out

    # 401 stops the run at once; the key is scrubbed from output and log; custom auth header
    _FakeApi.calls = []
    argv = base + full + ["--auth-header", "X-API-Key", "--auth-scheme", ""] + \
        [x for i in ("denied00000", "cap00000006") for x in ("--video-id", i)]
    box: list[int] = []
    out = _capture_stdout(lambda: box.append(main(argv)))
    assert box == [1] and len(_FakeApi.calls) == 1 and _FakeApi.calls[0]["key"] == key and _FakeApi.calls[0]["auth"] is None, (box, _FakeApi.calls)
    assert key not in out, out
    assert key not in (root / "transcripts.log").read_text("utf-8")
    assert not (subs / "cap00000006").exists()
    srv.shutdown()
    con.close()
    print("  http-api: all gates refuse, response shapes, retry, 404, budget cap, 401 stop, key scrubbed (local fake server) — ok")


def _expect_exit2(argv: list[str]) -> None:
    try:
        main(argv)
    except SystemExit as e:
        assert e.code == 2, f"exit code {e.code} for {argv}"
        return
    raise AssertionError(f"should have refused: {argv}")


def _capture_stderr(fn) -> str:
    import contextlib
    import io
    buf = io.StringIO()
    with contextlib.redirect_stderr(buf):
        fn()
    return buf.getvalue()


def _capture_stdout(fn) -> str:
    import contextlib
    import io
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        fn()
    return buf.getvalue()


_STUB_YT_DLP = '''
import json, os
class YoutubeDL:
    def __init__(self, opts):
        with open(os.environ["STUB_LOG"], "a") as f:
            f.write("opts " + json.dumps(sorted(opts)) + "\\n")
    def extract_info(self, url, download=False, process=False):
        with open(os.environ["STUB_LOG"], "a") as f:
            f.write("extract " + url + "\\n")
        raise Exception("ERROR: [youtube] x: Sign in to confirm you're not a bot. Use --cookies for the authentication.")
    def urlopen(self, req):
        raise AssertionError("no track request after a bot check")
'''


def _test_ytdlp(root: Path) -> None:
    """A stub yt_dlp answers every extraction with the bot check: the real scripts must stop after the first one."""
    src = FETCH_SCRIPT.read_text("utf-8")
    assert "impersonate" not in src and "curl_cffi" not in src, "browser impersonation must stay out of fetch_subtitles.py"
    pipe = root / "pipeline"
    pipe.mkdir(parents=True)
    here = Path(__file__).resolve().parent
    for f in ("db.py", "subs_util.py", "fetch_subtitles.py", "transcripts.py", "llm.py"):
        shutil.copy2(here / f, pipe / f)
    stub = root / "stub" / "yt_dlp"
    (stub / "networking").mkdir(parents=True)
    (stub / "__init__.py").write_text(_STUB_YT_DLP, encoding="utf-8")
    (stub / "networking" / "__init__.py").write_text("class Request:\n    def __init__(self, url, **kw):\n        self.url = url\n", encoding="utf-8")
    (stub / "networking" / "exceptions.py").write_text("class HTTPError(Exception):\n    pass\n", encoding="utf-8")
    log = root / "stub.log"
    env = dict(os.environ, PYTHONPATH=str(root / "stub"), STUB_LOG=str(log))
    p = subprocess.run([sys.executable, str(pipe / "transcripts.py"), "yt-dlp", "--video-id", "AAAAAAAAAAA", "--video-id", "BBBBBBBBBBB",
                        "--video-id", "CCCCCCCCCCC"], env=env, capture_output=True, text=True, timeout=60)
    calls = log.read_text().splitlines() if log.exists() else []
    assert p.returncode == 2, (p.returncode, p.stdout, p.stderr)
    assert "refuses to run" in p.stderr and "III.E.6" in p.stderr, p.stderr
    assert not any(c.startswith("extract") for c in calls), calls
    print("  yt-dlp: retired 2026-11-27 (YouTube API policy): refuses with exit 2, makes no request — ok")


# ---------------------------------------------------------------- main

def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "yt-dlp":
        return run_ytdlp(argv[1:])
    ap = argparse.ArgumentParser(description="DharmaTube transcripts: one output format, pluggable sources.",
                                 formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog=__doc__.split("Examples")[1] + "\nyt-dlp takes pipeline/fetch_subtitles.py's own arguments.")
    ap.add_argument("--selftest", action="store_true", help="run the built-in tests (no network beyond 127.0.0.1)")
    ap.add_argument("--db", metavar="PATH", help=f"SQLite file (default {db.DB_PATH})")
    ap.add_argument("--subs-dir", metavar="PATH", help="default data/subs, or <db dir>/subs with --db")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("status", help="what exists so far (no network)")

    im = sub.add_parser("import", help="SRT/VTT files in data/authorized/")
    im.add_argument("--dir", metavar="PATH", help="default data/authorized, or <db dir>/authorized with --db")
    im.add_argument("--video-id", action="append", default=[], help="only these videos (repeatable)")
    im.add_argument("--encoding", help="file encoding; default tries UTF-8, UTF-16 by BOM, then GB18030")
    im.add_argument("--force", action="store_true", help="re-import files that have not changed")

    ha = sub.add_parser("http-api", help="generic paid transcript API (see the gates at the top)")
    ha.add_argument("--live", action="store_true", help="required: actually call the API")
    ha.add_argument("--estimate", action="store_true", help="count videos and print the cost; sends nothing")
    ha.add_argument("--max-usd", type=float, metavar="X", help="required: hard spend cap for this run")
    ha.add_argument("--price-per-1000", type=float, metavar="USD", help="required: the API's price per 1000 calls")
    ha.add_argument("--endpoint", metavar="URL", help="URL with {video_id}, optional {lang}; or env TRANSCRIPT_API_URL")
    ha.add_argument("--auth-header", default="Authorization", help="header that carries TRANSCRIPT_API_KEY")
    ha.add_argument("--auth-scheme", default="Bearer", help='prefix before the key ("" for none)')
    ha.add_argument("--time-unit", choices=("auto", "s", "ms"), default="auto", help="unit of bare start/offset/duration values")
    ha.add_argument("--lang", help="request this language (default: each video's original language)")
    ha.add_argument("--band", choices=list(db.BAND_ORDER), help="only channels in this band")
    ha.add_argument("--limit", type=int, metavar="N", help="at most N videos")
    ha.add_argument("--video-id", action="append", default=[], help="these videos (repeatable)")
    ha.add_argument("--retry-errors", action="store_true", help="also retry videos whose last status is error")
    ha.add_argument("--force", action="store_true", help="with --video-id: fetch even if a track exists")
    ha.add_argument("--timeout", type=float, default=60.0)
    ha.add_argument("--sleep", type=float, default=0.2, help="seconds between videos")
    ha.add_argument("--retry-backoff", type=float, default=2.0, help=argparse.SUPPRESS)
    args = ap.parse_args(argv)

    if args.selftest:
        return _selftest()
    if not args.cmd:
        ap.print_help()
        return 2
    db_path = Path(args.db).expanduser().resolve() if args.db else db.DB_PATH
    base = db.DATA if not args.db else db_path.parent
    subs_dir = Path(args.subs_dir).expanduser() if args.subs_dir else (db.SUBS_DIR if not args.db else base / "subs")
    con = db.connect(db_path)
    try:
        if args.cmd == "status":
            return cmd_status(con, base)
        if args.cmd == "import":
            return cmd_import(args, con, base, subs_dir)
        return cmd_http_api(args, con, base, subs_dir)
    finally:
        con.close()


if __name__ == "__main__":
    sys.exit(main())
