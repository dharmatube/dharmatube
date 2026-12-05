#!/usr/bin/env python3
"""B. fetch_subtitles.py — subtitle tracks only (never video/audio) via yt-dlp, as json3 → data/subs/<id>/<lang>.json.gz

RETIRED 2026-11-27: it refuses to fetch (exit 2); only --status still runs. yt-dlp reads YouTube's watch pages and
timedtext endpoints outside the YouTube API Services, which the Developer Policies forbid (III.E.6 no scraping,
III.I.14 no technology other than YouTube API Services to retrieve API Data; compliance audit 2026-11-26 P0-1). Use
the other providers in pipeline/transcripts.py (authorized files, captions.download for owners who grant it).
The code below is kept only so the existing data/subs files stay readable and documented.

Normally run through pipeline/transcripts.py yt-dlp (same arguments). Needs the project venv, where yt-dlp lives:
  .venv/bin/python pipeline/fetch_subtitles.py --limit 100 [--band 主推] [--concurrency 2]
  .venv/bin/python pipeline/fetch_subtitles.py --video-id ID [--video-id ID ...] [--force]
  .venv/bin/python pipeline/fetch_subtitles.py --retry-errors --limit 500
  .venv/bin/python pipeline/fetch_subtitles.py --status [--concurrency 3]

Per video: one yt-dlp extraction (no cookies, no download) → pick tracks for <orig> and en
(manual > original auto/ASR > auto-translated) → GET each json3 track → convert in memory (subs_util)
→ write gz → subtitles rows. No raw subtitle files are ever written.

Politeness: random 2–5 s between videos per worker, retries with exponential backoff on transient
errors, global exponential backoff on failures. The run stops (exit 3) at the first bot check, and after
--max-blocks (default 5) rate-limit responses in a row. There is no workaround for either: nothing here
imitates a browser or changes route to get past YouTube. Blocked videos get no DB row, so a later run
retries them. Ctrl-C safe: files are written atomically and rows only after files exist.

Schema addition (migrate): subtitles.kind TEXT = manual | asr | translated.
Log: data/subs.log, TSV: ts, video_id, status, langs (lang:kind,...), secs, note.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import statistics
import sys
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
from subs_util import base_lang, json3_to_lines, write_subs_gz  # noqa: E402

try:
    import yt_dlp
    from yt_dlp.networking import Request
    from yt_dlp.networking.exceptions import HTTPError as YtHTTPError
except ImportError:  # --status works without yt-dlp
    yt_dlp = None

LOG_PATH = db.DATA / "subs.log"
SLEEP_MIN, SLEEP_MAX = 2.0, 5.0
AVG_SLEEP = (SLEEP_MIN + SLEEP_MAX) / 2
MAX_CONCURRENCY = 3
REFUSAL = ("fetch_subtitles.py refuses to run: yt-dlp fetches YouTube pages outside the YouTube API Services, which the "
           "YouTube API Developer Policies forbid (III.E.6, III.I.14; compliance audit 2026-11-26 P0-1). Use "
           "pipeline/transcripts.py import (authorized subtitle files) instead. --status still works.")
TRANSIENT_TRIES = 3             # attempts per request on transient errors (5 s, 15 s backoff between)
BLOCK_BACKOFF_BASE = 30          # global backoff after a block: 30, 60, 120, 240 s ...
BLOCK_BACKOFF_CAP = 900
FAIL_BACKOFF_BASE = 5            # global backoff after consecutive errors: 5, 10, 20 ... s
FAIL_BACKOFF_CAP = 300
BATCH = 500

_SECRET_QS = re.compile(r"\b(key|pot|signature|sig|lsig|token)=[^&\s\"']+", re.I)


# ---------------------------------------------------------------- schema

def migrate(con) -> None:
    cols = {r[1] for r in con.execute("PRAGMA table_info(subtitles)")}
    if "kind" not in cols:
        con.execute("ALTER TABLE subtitles ADD COLUMN kind TEXT")   # manual | asr | translated
        con.commit()


# ---------------------------------------------------------------- error classification

def short_error(msg: str) -> str:
    msg = str(msg or "").strip().splitlines()[0] if msg else ""
    msg = re.sub(r"^ERROR:\s*", "", msg)
    msg = re.sub(r"\s+(See|Also see|Use --cookies)\b.*$", "", msg)
    msg = _SECRET_QS.sub(lambda m: m.group(1) + "=…", msg)
    return msg[:200]


def classify(msg: str, status: int | None = None) -> str:
    """-> 'bot' | 'ratelimit' (both = block), 'transient', or 'permanent'."""
    m = (msg or "").lower()
    if "not a bot" in m or "captcha" in m:
        return "bot"
    if status == 429 or "429" in m and "http error" in m or "too many requests" in m \
            or "rate-limited" in m or "rate limited" in m or "try again later" in m:
        return "ratelimit"
    if status is not None and status >= 500:
        return "transient"
    if any(s in m for s in ("timed out", "timeout", "connection reset", "connection refused", "remote end closed",
                            "temporary failure", "unable to download api page", "incompleteread",
                            "ssl", "http error 5", "network is unreachable", "eof occurred",
                            "connection aborted", "name resolution", "proxy")):
        return "transient"
    return "permanent"


def error_code(msg: str) -> str:
    m = (msg or "").lower()
    for needle, code in (("confirm your age", "age-restricted"), ("age-restricted", "age-restricted"),
                         ("inappropriate for some users", "age-restricted"), ("private video", "private"), ("is private", "private"),
                         ("members-only", "members-only"), ("join this channel", "members-only"),
                         ("premieres in", "upcoming"), ("live event will begin", "upcoming"),
                         ("not available in your country", "geo-blocked"), ("blocked it in your country", "geo-blocked"),
                         ("removed", "removed"), ("terminated", "removed"), ("video unavailable", "unavailable"),
                         ("is unavailable", "unavailable"), ("po token", "pot-required")):
        if needle in m:
            return code
    return "error"


# ---------------------------------------------------------------- yt-dlp plumbing

class _Log:
    """Silences yt-dlp and notes whether subtitles were skipped for lack of a PO token."""

    def __init__(self) -> None:
        self.pot_missing = False

    def debug(self, msg: str) -> None:
        if "po token" in msg.lower() and "subtitle" in msg.lower():
            self.pot_missing = True

    info = debug

    def warning(self, msg: str) -> None:
        self.debug(msg)

    def error(self, msg: str) -> None:
        pass


_tls = threading.local()


def _ydl():
    raise RuntimeError(REFUSAL)          # retired 2026-11-27: no code path may build a yt-dlp client
    if getattr(_tls, "ydl", None) is None:  # noqa: unreachable (kept for reference)
        log = _Log()
        opts = {
            "quiet": True, "no_warnings": True, "noprogress": True, "logger": log,
            "skip_download": True, "writesubtitles": True, "writeautomaticsub": True,
            "subtitlesformat": "json3", "noplaylist": True,
            "socket_timeout": 30, "retries": 1, "extractor_retries": 1,
            # fewer requests: no HLS/DASH manifests (we never download media)
            "extractor_args": {"youtube": {"skip": ["hls", "dash"]}},
            # no cookies of any kind; no cache of credentials
        }
        _tls.ydl, _tls.log = yt_dlp.YoutubeDL(opts), log
    return _tls.ydl, _tls.log


def _http_get(url: str) -> bytes:
    ydl, _ = _ydl()
    with ydl.urlopen(Request(url)) as r:
        return r.read()


class Blocked(Exception):
    def __init__(self, kind: str, msg: str):
        super().__init__(msg)
        self.kind = kind


class Permanent(Exception):
    pass


def _with_retries(fn, stop: threading.Event):
    """Run fn(); retry transient failures with exponential backoff; raise Blocked / Permanent otherwise."""
    for attempt in range(TRANSIENT_TRIES):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001 — yt-dlp raises many types
            status = getattr(e, "status", None) if yt_dlp and isinstance(e, YtHTTPError) else None
            msg = str(getattr(e, "msg", None) or e)
            kind = classify(msg, status)
            if kind in ("bot", "ratelimit"):
                raise Blocked(kind, short_error(msg)) from None
            if kind == "transient" and attempt + 1 < TRANSIENT_TRIES:
                if stop.wait(5 * 3 ** attempt + random.random()):
                    raise Permanent("interrupted") from None
                continue
            raise Permanent(short_error(msg) if status is None else f"HTTP {status}: {short_error(msg)}") from None


def _json3_url(fmts: list) -> str | None:
    for f in fmts or []:
        if f.get("ext") == "json3" and f.get("url"):
            return f["url"]
    return None


def select_tracks(manual: dict, auto: dict, orig_hint: str | None, ch_lang: str | None,
                  translated: bool = True) -> tuple[str | None, list[tuple[str, str, str, str]]]:
    """-> (orig_lang, [(lang, kind, yt_key, url)]) for <orig> and en; manual > asr > translated."""
    asr_key = asr_lang = None
    for k, fm in (auto or {}).items():
        u = _json3_url(fm) or ""
        if "kind=asr" in u and "tlang=" not in u:
            if asr_key is None or k.endswith("-orig"):
                asr_key, asr_lang = k, base_lang(k)
    orig = base_lang(orig_hint) or asr_lang or base_lang(ch_lang)
    if orig is None and manual:
        orig = base_lang(next(iter(manual)))
    out: list[tuple[str, str, str, str]] = []
    for want in dict.fromkeys(x for x in (orig, "en") if x):
        # 1) manual (exact code first, then regional / named variants)
        keys = sorted((k for k in (manual or {}) if base_lang(k) == want and _json3_url(manual[k])),
                      key=lambda k: (k.lower() != want, len(k)))
        if keys:
            out.append((want, "manual", keys[0], _json3_url(manual[keys[0]])))
            continue
        # 2) original auto captions (ASR) in this language
        if asr_key and asr_lang == want:
            out.append((want, "asr", asr_key, _json3_url(auto[asr_key])))
            continue
        # 3) YouTube machine translation into English (prefer translation of a manual track)
        if want == "en" and translated and auto:
            cands = [k for k in auto if base_lang(k) == "en" and "tlang=" in (_json3_url(auto[k]) or "")]
            cands.sort(key=lambda k: (k == "en", len(k)))      # 'en-ja' (from manual) before 'en' (from ASR)
            if cands:
                out.append(("en", "translated", cands[0], _json3_url(auto[cands[0]])))
    if not out and manual:   # captions exist only in some other language: keep the first manual track
        k = next((k for k in manual if _json3_url(manual[k])), None)
        if k:
            out.append((base_lang(k) or k, "manual", k, _json3_url(manual[k])))
    return orig, out


@dataclass
class Result:
    video_id: str
    status: str                    # ok | none | error | blocked | skipped
    tracks: list = field(default_factory=list)   # (lang, kind, yt_key, n_lines, chars, relpath)
    error: str | None = None
    block: str | None = None
    secs: float = 0.0


def fetch_one(video_id: str, orig_hint: str | None, chan_lang: dict, translated: bool,
              stop: threading.Event) -> Result:
    t0 = time.monotonic()
    ydl, log = _ydl()
    log.pot_missing = False
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        info = _with_retries(lambda: ydl.extract_info(url, download=False, process=False), stop)
        manual, auto = info.get("subtitles") or {}, info.get("automatic_captions") or {}
        ch = chan_lang.get(info.get("channel_id") or "")
        orig, picks = select_tracks(manual, auto, orig_hint, ch, translated)
        tracks = []
        for lang, kind, key, turl in picks:
            try:
                raw = _with_retries(lambda u=turl: _http_get(u), stop)
            except Permanent:
                if kind == "translated":      # a missing machine translation never sinks the video
                    continue
                raise
            lines = json3_to_lines(json.loads(raw.decode("utf-8", "replace") or "{}"))
            if not lines:
                continue
            rel = f"data/subs/{video_id}/{lang}.json.gz"
            write_subs_gz(db.ROOT / rel, {"video_id": video_id, "lang": lang, "is_auto": kind != "manual",
                                      "kind": kind, "track": key, "orig_lang": orig,
                                      "source": "yt-dlp/json3", "lines": lines})
            tracks.append((lang, kind, key, len(lines), sum(len(x["t"]) for x in lines), rel))
        if tracks:
            return Result(video_id, "ok", tracks, secs=time.monotonic() - t0)
        if not picks and log.pot_missing:
            return Result(video_id, "error", error="pot-required: subtitles need a PO token", secs=time.monotonic() - t0)
        return Result(video_id, "none", secs=time.monotonic() - t0)
    except Blocked as b:
        return Result(video_id, "blocked", error=str(b), block=b.kind, secs=time.monotonic() - t0)
    except Permanent as p:
        if str(p) == "interrupted":
            return Result(video_id, "skipped", secs=time.monotonic() - t0)
        return Result(video_id, "error", error=f"{error_code(str(p))}: {p}"[:200], secs=time.monotonic() - t0)
    except Exception as e:  # noqa: BLE001 — conversion/IO bugs: record one line, keep going
        return Result(video_id, "error", error=f"{type(e).__name__}: {short_error(str(e))}"[:200],
                      secs=time.monotonic() - t0)


# ---------------------------------------------------------------- DB + log

def record(con, r: Result) -> None:
    now = db.now_iso()
    if r.status in ("ok", "none"):
        con.execute("DELETE FROM subtitles WHERE video_id=?", (r.video_id,))
        if r.status == "ok":
            con.executemany(
                "INSERT INTO subtitles (video_id, lang, is_auto, path, n_lines, chars, status, error, fetched_at, kind) "
                "VALUES (?,?,?,?,?,?, 'ok', NULL, ?, ?)",
                [(r.video_id, lang, int(kind != "manual"), rel, n, c, now, kind)
                 for lang, kind, _k, n, c, rel in r.tracks])
        else:
            con.execute("INSERT INTO subtitles (video_id, lang, status, fetched_at) VALUES (?, '-', 'none', ?)",
                        (r.video_id, now))
        con.commit()
    elif r.status == "error":
        has_good = con.execute("SELECT 1 FROM subtitles WHERE video_id=? AND status IN ('ok','none') LIMIT 1",
                               (r.video_id,)).fetchone()
        if not has_good:   # never clobber earlier good rows on a forced refetch
            con.execute("DELETE FROM subtitles WHERE video_id=?", (r.video_id,))
            con.execute("INSERT INTO subtitles (video_id, lang, status, error, fetched_at) VALUES (?, '-', 'error', ?, ?)",
                        (r.video_id, r.error, now))
            con.commit()
    langs = ",".join(f"{lang}:{kind}" for lang, kind, *_ in r.tracks) or "-"
    note = (r.error or "").replace("\t", " ").replace("\n", " ")
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(f"{db.now_iso()}\t{r.video_id}\t{r.status}\t{langs}\t{r.secs:.2f}\t{note}\n")


def _candidate_sql(band: bool, retry_errors: bool) -> str:
    skip = "('ok','none')" if retry_errors else "('ok','none','error')"
    return f"""
      SELECT v.video_id, v.default_audio_language AS hint
      FROM videos v JOIN channels c ON c.channel_id = v.channel_id
      WHERE v.is_short = 0 AND v.is_live = 0 AND v.detail_fetched = 1 AND v.channel_id NOT IN (SELECT channel_id FROM channels WHERE excluded=1)
        {"AND c.band = ?" if band else ""}
        AND NOT EXISTS (SELECT 1 FROM subtitles s WHERE s.video_id = v.video_id AND s.status IN {skip})
      ORDER BY {db.channel_priority_sql()}, c.channel_id, v.published_at DESC, v.video_id
      LIMIT ?"""


# ---------------------------------------------------------------- run

def run(args) -> int:
    print(REFUSAL, file=sys.stderr)
    return 2
    if yt_dlp is None:  # noqa: unreachable (kept for reference)
        print("yt-dlp not importable — run with the venv: .venv/bin/python pipeline/fetch_subtitles.py", file=sys.stderr)
        return 2
    con = db.connect()
    migrate(con)
    chan_lang = {r[0]: r[1] for r in con.execute("SELECT channel_id, language FROM channels")}
    K = max(1, min(MAX_CONCURRENCY, args.concurrency))
    stop = threading.Event()
    gate = {"until": 0.0}
    gate_lock = threading.Lock()

    def task(vid: str, hint: str | None) -> Result:
        if getattr(_tls, "started", False):
            if stop.wait(random.uniform(SLEEP_MIN, SLEEP_MAX)):
                return Result(vid, "skipped")
        _tls.started = True
        while True:
            with gate_lock:
                left = gate["until"] - time.time()
            if left <= 0:
                break
            if stop.wait(min(left, 5)):
                return Result(vid, "skipped")
        if stop.is_set():
            return Result(vid, "skipped")
        return fetch_one(vid, hint, chan_lang, not args.no_translated, stop)

    # candidate source
    sticky: set[str] = set()          # attempted this run but still selectable (blocked / errored with --retry-errors)
    inflight: dict = {}
    if args.video_id:
        ids = list(dict.fromkeys(args.video_id))
        if not args.force:
            done = {r[0] for r in con.execute(
                f"SELECT DISTINCT video_id FROM subtitles WHERE status IN ({'?,' * 2}?) AND video_id IN ({','.join('?' * len(ids))})",
                ("ok", "none", "ok" if args.retry_errors else "error", *ids))}
            ids = [i for i in ids if i not in done]
        hints = {r[0]: r[1] for r in con.execute(
            f"SELECT video_id, default_audio_language FROM videos WHERE video_id IN ({','.join('?' * len(ids))})", ids)} if ids else {}
        queue = iter([(i, hints.get(i)) for i in ids])

        def next_candidate():
            return next(queue, None)
    else:
        sql = _candidate_sql(bool(args.band), args.retry_errors)
        buf: list = []

        def next_candidate():
            nonlocal buf
            if not buf:
                exclude = sticky | set(inflight.values())
                params = ([args.band] if args.band else []) + [BATCH + len(exclude)]
                buf = [(r[0], r[1]) for r in con.execute(sql, params) if r[0] not in exclude][:BATCH]
                buf.reverse()
            return buf.pop() if buf else None

    pool = ThreadPoolExecutor(max_workers=K, thread_name_prefix="subs")
    submitted = 0
    n = {"ok": 0, "none": 0, "error": 0, "blocked": 0}
    blocks_in_row = fails_in_row = 0
    t_start = time.time()
    print(f"fetch_subtitles: concurrency={K} limit={args.limit or '-'} band={args.band or 'all'} "
          f"log={LOG_PATH.relative_to(db.ROOT)}", flush=True)

    def bail(code: int, msg: str) -> int:
        stop.set()
        pool.shutdown(wait=False, cancel_futures=True)
        print(msg, file=sys.stderr, flush=True)
        sys.stdout.flush()
        os._exit(code)

    try:
        while True:
            while len(inflight) < K and not stop.is_set() and (not args.limit or submitted < args.limit):
                cand = next_candidate()
                if cand is None:
                    break
                inflight[pool.submit(task, *cand)] = cand[0]
                submitted += 1
            if not inflight:
                break
            done, _ = wait(list(inflight), return_when=FIRST_COMPLETED)
            for fut in done:
                vid = inflight.pop(fut)
                r = fut.result()
                if r.status == "skipped":
                    sticky.add(vid)
                    continue
                record(con, r)
                n[r.status] = n.get(r.status, 0) + 1
                langs = ",".join(f"{lang}:{kind}" for lang, kind, *_ in r.tracks) or "-"
                print(f"  {vid}  {r.status:<7} {langs:<22} {r.secs:5.1f}s  {r.error or ''}", flush=True)
                if r.status == "blocked":
                    sticky.add(vid)
                    if r.block == "bot":
                        return bail(3, f"STOPPED: YouTube asked for a bot check (\"{r.error[:80]}\"). Nothing more was "
                                       f"requested and no workaround is attempted. Progress is saved. Use another "
                                       f"transcript source (pipeline/transcripts.py import) or try again another day.")
                    blocks_in_row += 1
                    if blocks_in_row >= args.max_blocks:
                        return bail(3, f"STOPPED: YouTube rate limit {blocks_in_row} times in a row "
                                       f"(\"{r.error[:80]}\"). Nothing more was requested. "
                                       f"Progress is saved; blocked videos will be retried on a later run.")
                    wait_s = min(BLOCK_BACKOFF_CAP, BLOCK_BACKOFF_BASE * 2 ** (blocks_in_row - 1)) + random.uniform(0, 5)
                    with gate_lock:
                        gate["until"] = max(gate["until"], time.time() + wait_s)
                    print(f"  backoff {wait_s:.0f}s after {r.block} ({blocks_in_row}/{args.max_blocks})", flush=True)
                    continue
                blocks_in_row = 0
                if r.status == "error":
                    if args.retry_errors:
                        sticky.add(vid)
                    fails_in_row += 1
                    wait_s = min(FAIL_BACKOFF_CAP, FAIL_BACKOFF_BASE * 2 ** (fails_in_row - 1))
                    with gate_lock:
                        gate["until"] = max(gate["until"], time.time() + wait_s)
                else:
                    fails_in_row = 0
    except KeyboardInterrupt:
        bail(130, f"\ninterrupted — {sum(n.values())} videos recorded this run; re-run the same command to resume.")
    pool.shutdown(wait=True)
    el = time.time() - t_start
    total = sum(n.values())
    print(f"done: {total} videos in {el:.0f}s ({el / total if total else 0:.1f} s/video wall)  "
          f"ok={n['ok']} none={n['none']} error={n['error']} blocked={n['blocked']}", flush=True)
    return 0


# ---------------------------------------------------------------- status

def status(args) -> int:
    con = db.connect()
    migrate(con)
    by = {r[0]: (r[1], r[2], r[3]) for r in con.execute(
        "SELECT status, COUNT(DISTINCT video_id), COUNT(*), COALESCE(SUM(chars),0) FROM subtitles GROUP BY status")}
    kinds = con.execute("SELECT COALESCE(kind,'?'), COUNT(*) FROM subtitles WHERE status='ok' GROUP BY 1 ORDER BY 2 DESC").fetchall()
    langs = con.execute("SELECT lang, COUNT(*) FROM subtitles WHERE status='ok' GROUP BY 1 ORDER BY 2 DESC LIMIT 12").fetchall()
    base = ("FROM videos v JOIN channels c ON c.channel_id=v.channel_id "
            "WHERE v.is_short=0 AND v.is_live=0 AND v.detail_fetched=1 AND v.channel_id NOT IN (SELECT channel_id FROM channels WHERE excluded=1)")
    eligible = con.execute(f"SELECT COUNT(*) {base}").fetchone()[0]
    remaining = con.execute(f"SELECT COUNT(*) {base} AND NOT EXISTS (SELECT 1 FROM subtitles s "
                            f"WHERE s.video_id=v.video_id AND s.status IN ('ok','none'))").fetchone()[0]
    secs, blocked = [], 0
    if LOG_PATH.exists():
        for line in LOG_PATH.read_text(encoding="utf-8").splitlines():
            p = line.split("\t")
            if len(p) >= 5:
                if p[2] in ("ok", "none", "error"):
                    try:
                        secs.append(float(p[4]))
                    except ValueError:
                        pass
                elif p[2] == "blocked":
                    blocked += 1
    ok_v, ok_rows, chars = by.get("ok", (0, 0, 0))
    print(f"videos:   ok={ok_v} ({ok_rows} tracks)  none={by.get('none', (0,))[0]}  error={by.get('error', (0,))[0]}"
          f"   blocked attempts in log={blocked}")
    print(f"chars:    {chars:,}   kinds: {', '.join(f'{k}={c}' for k, c in kinds) or '-'}")
    print(f"langs:    {', '.join(f'{k}={c}' for k, c in langs) or '-'}")
    print(f"eligible: {eligible:,} long-form videos with details; remaining (no ok/none row): {remaining:,}")
    if secs:
        med = statistics.median(secs)
        per = med + AVG_SLEEP
        print(f"rate:     median {med:.1f}s fetch + {AVG_SLEEP:.1f}s polite sleep = {per:.1f}s/video/worker "
              f"(from {len(secs)} logged videos)")
        for k in sorted({1, max(1, min(MAX_CONCURRENCY, args.concurrency)), MAX_CONCURRENCY}):
            print(f"  concurrency {k}: remaining ≈ {remaining * per / k / 3600:,.1f} h"
                  f"   | 1,000,000 videos ≈ {1e6 * per / k / 86400:,.1f} days")
    else:
        print("rate:     no timings in data/subs.log yet")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Fetch YouTube subtitle tracks (json3) for DharmaTube videos.")
    ap.add_argument("--limit", type=int, default=0, help="max videos this run (0 = all eligible)")
    ap.add_argument("--video-id", action="append", default=[], help="fetch these IDs (repeatable); ignores the videos table filter")
    ap.add_argument("--band", choices=list(db.BAND_ORDER), help="only channels in this band (主推/收录/候补)")
    ap.add_argument("--concurrency", type=int, default=1, help=f"parallel workers (1–{MAX_CONCURRENCY})")
    ap.add_argument("--retry-errors", action="store_true", help="also retry videos whose last status is error")
    ap.add_argument("--force", action="store_true", help="with --video-id: refetch even if already ok/none")
    ap.add_argument("--no-translated", action="store_true", help="skip YouTube machine-translated English tracks")
    ap.add_argument("--max-blocks", type=int, default=5, help="stop after this many rate-limit responses in a row (a bot check stops at once)")
    ap.add_argument("--status", action="store_true", help="print progress and time projection, then exit")
    args = ap.parse_args()
    if args.status:
        return status(args)
    print(REFUSAL, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
