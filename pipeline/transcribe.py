#!/usr/bin/env python3
"""transcribe.py — AI subtitles for a picked set of the best talks: the original-language transcript with timestamps,
plus Simplified Chinese and English translations, written in the JSON the site reads from R2.

Method: Vertex AI Gemini reads the public YouTube URL itself (generateContent, fileData + videoMetadata with
start/end offsets, fps 0.1, low media resolution). Long talks go in segments (default 30 minutes) so no reply hits
the output limit; segments are stitched on absolute timestamps. Translations are text-only calls over the stitched
lines, in chunks, with glossary hints. Every call is checked; a failed check is retried once, then recorded.

  python3 pipeline/transcribe.py --pick --hours 100            # read-only: choose talks, write a pick list to review
  python3 pipeline/transcribe.py --estimate [--pick-file F]    # free: expected and worst-case cost
  python3 pipeline/transcribe.py --dry-run [--pick-file F]     # free: write the request bodies only
  python3 pipeline/transcribe.py --run --max-usd 20 --gcp-project P [--flex] [--pick-file F] [--concurrency 4]  # PAID
  python3 pipeline/transcribe.py --status                      # progress, spend, measured $/hour
  python3 pipeline/transcribe.py --review                      # markdown excerpts of finished talks for a human
  python3 pipeline/transcribe.py --register [--video ID]       # after review: subtitles/translations rows for export_d1

Output (default data/transcribe/, laid out like the R2 bucket; uploading is not this script's job):
  r2/subs/<video_id>/<lang>.json   {video_id, lang, is_auto, kind:"ai", source:"ai", ai_generated, model, …, lines:[{s,d,t}]}
  r2/tr/<video_id>/<lang>.json     TrDoc as in site/src/ai/store.ts: {video_id, lang, from, source:"ai", provider, model,
                                   glossary, prompt, created_at, lines}
  manifest.tsv                     "<path from the repo root>\\t<R2 key>", the format of site/seed/r2_manifest.txt
  picks/pick-*.tsv, requests/ (dry run), raw/ (every model reply), review-*.md, transcribe.log
State lives in the database (tables transcribe_parts / transcribe_videos / transcribe_runs, created by migrate()),
so a run can be stopped and restarted at any point and continues per segment.

Vertex setup and the token rule are the same as label_batch.py (docs/LABELS.md): --location global, token from
GOOGLE_ACCESS_TOKEN or `gcloud auth print-access-token` (never printed or stored). The project that pays is
--gcp-project or DHARMATUBE_SUBS_GCP_PROJECT, never the trial-credit DHARMATUBE_GCP_PROJECT without --use-trial-project;
--run reads its billing account first (free) and refuses one shared with the trial project. --flex sends the Flex PayGo
headers (half price, for runs nobody is waiting on). See docs/SUBTITLES.md. Stdlib only.
"""
from __future__ import annotations

import argparse
import bisect
import hashlib
import json
import math
import os
import random
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import glossary as gloss  # noqa: E402
from subs_util import base_lang, write_subs_gz  # noqa: E402

OUT_DIR = db.DATA / "transcribe"
PROMPT_VERSION = "sub-1"
DEFAULT_MODEL = "gemini-3.1-flash-lite"
TARGETS = ("zh", "en")
SEGMENT_MIN = 30            # Gemini takes about 45 minutes of video with audio per request
MIN_TAIL_MIN = 8            # a shorter remainder joins the previous segment (at most 38 minutes)
FPS = 0.1                   # one frame every 10 s: the talk is in the audio
MEDIA_RES = "MEDIA_RESOLUTION_LOW"
TR_CHUNK_LINES = 200        # translation calls: lines per call
MAX_ATTEMPTS = 2            # a failed check is retried once
SPLIT_MIN_SEC = 240         # a segment cut off by the output limit is halved down to this length

# Expected cost, measured on the first real run (2026-11-15, gemini-3.5-flash-lite, 8 talks × 20 min, 17 paid calls;
# notes in the trtest worktree, data/translate-ab/transcribe-notes.md). Transcript: $0.075–0.111 per video-hour for an
# accepted call (output tokens are about 60% of it), $0.185/h delivered counting every failed attempt of that run. Replayed
# under the timestamp repairs and the RECITATION rule below, the same run needs 13 calls instead of 17, about $0.37 instead
# of $0.43: $0.16/h delivered (the Tibetan talk alone about $0.37/h). Translation: $0.045–0.076 per video-hour per target
# language (mean $0.059). 3.1 Flash-Lite comes out about the same per hour (dearer audio, cheaper output).
# `--status` prints a run's own measured numbers.
USD_PER_HOUR_TRANSCRIPT = 0.16
USD_PER_HOUR_TRANSLATION = 0.06

# USD per 1M tokens, standard online prices, region global: (text/image/video input, audio input, output incl. thinking).
# 3.1 and 3.5 Flash-Lite checked against the Vertex pricing page on 2026-11-15 (3.5 bills audio like text).
# --price-in / --price-audio / --price-out override.
PRICES = {
    "gemini-3.1-flash-lite": (0.25, 0.50, 1.50),
    "gemini-2.5-flash-lite": (0.10, 0.30, 0.40),
    "gemini-3.5-flash-lite": (0.30, 0.30, 2.50),
}
# Worst-case token model for the money guard. Measured on 3.5 Flash-Lite 2026-11-15: 30,001 audio tokens (25 a second) and
# 120 frames × 66 per 20 minutes, 414–546 text prompt tokens. The guard keeps the documented 32 a second and 70 a frame:
# 3.1 Flash-Lite, the default, has not been measured, and a guard that undercounts can let spend pass --max-usd.
AUDIO_TPS = 32              # tokens per second of audio (guard; measured 25 on 3.5 Flash-Lite)
FRAME_TOKENS = 70           # per sampled frame at MEDIA_RESOLUTION_LOW (guard; measured 66)
PROMPT_TOKENS = 1500        # system + user text + glossary, upper bound
WORST_IN_X = 1.25           # input estimates can be off
# Transcript output limit per minute of video. Measured: 270–375 tokens a minute for zh, ja, ko, en, th and my, but 470–550
# for Tibetan (its script costs far more tokens per syllable), which the old flat 500 cut off twice in one talk.
OUT_PER_MIN = 500
OUT_PER_MIN_LANG = {"bo": 800, "dz": 800}
EXPECT_LINES_PER_MIN = 12   # after merge_fragments (the model's own lines: 13–29 a minute)

# Flex PayGo (--flex): the same synchronous generateContent at half price, for runs nobody is waiting on. Two request
# headers, global endpoint only, a reply that may take minutes (data/audit-1126/translation-plan-review.md §2.2, §3.5;
# Vertex "Flex PayGo" page, fetched 2026-11-26). The reply's usageMetadata.trafficType says how it was billed:
# ON_DEMAND_FLEX is half price, anything else the standard price. A run asked for Flex stops when a reply says otherwise.
FLEX_HEADERS = {"X-Vertex-AI-LLM-Request-Type": "shared", "X-Vertex-AI-LLM-Shared-Request-Type": "flex"}
FLEX_X = 0.5                # Flex price = standard × this (input, audio and output alike)
FLEX_TRAFFIC = "ON_DEMAND_FLEX"
FLEX_MODELS = {"gemini-3.5-flash-lite", "gemini-3.1-flash-lite"}   # on the Flex page's supported list (2026-11-26)
FLEX_TIMEOUT_S = 1800       # a Flex reply can wait for capacity; a client timeout after the server finished is still billed
STD_TIMEOUT_S = 600

# Which Google Cloud project pays. DHARMATUBE_GCP_PROJECT is the labelling project on the trial credit (docs/LABELS.md);
# subtitles never default to it. The paid project comes from --gcp-project or DHARMATUBE_SUBS_GCP_PROJECT, and the trial
# project is used only with --use-trial-project. Before the first paid call the run reads both projects' billing accounts
# (Cloud Billing API, free) and refuses a project on the trial's billing account: Google applies the credit per billing
# account, to every project linked to it. --billing-account / DHARMATUBE_SUBS_BILLING_ACCOUNT pins the expected account.
TRIAL_PROJECT_ENV = "DHARMATUBE_GCP_PROJECT"
PROJECT_ENV = "DHARMATUBE_SUBS_GCP_PROJECT"
BILLING_ENV = "DHARMATUBE_SUBS_BILLING_ACCOUNT"
BILLING_URL = "https://cloudbilling.googleapis.com/v1/projects/{project}/billingInfo"

log_lock = threading.Lock()
_log_path: Path | None = None


def log(msg: str) -> None:
    line = f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    with log_lock:
        print(line, flush=True)
        if _log_path:
            with _log_path.open("a", encoding="utf-8") as f:
                f.write(line + "\n")


def now_iso() -> str:
    return db.now_iso()


# ---------------------------------------------------------------- text helpers

CJK = re.compile("[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
HAN = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
HANGUL = re.compile("[\uac00-\ud7af\u1100-\u11ff]")
LATIN = re.compile(r"[A-Za-z\u00c0-\u024f]")
LETTER = re.compile(r"[^\W\d_]")
# common characters that only exist in Traditional Chinese (their Simplified forms differ)
TRAD_ONLY = set("們這說時個來為會對學經過還與麼從後問無師見樣讓開關門長當應實點現發體裡頭邊聽講覺記")
NOISE = re.compile(r"^\s*(\[[^\]]{1,40}\]|［[^］]{1,40}］|\([^)]{1,30}\)|[♪♫♬\s]+)\s*$")
LANG_CODE = re.compile(r"^[a-z]{2,3}$")


def est_tokens(s: str) -> int:
    cjk = len(CJK.findall(s)) + len(HANGUL.findall(s))
    return math.ceil(cjk * 1.1 + (len(s) - cjk) / 4)


def norm_line(t: str) -> str:
    return re.sub(r"[\W_]+", "", t.lower())


def fmt_ts(sec: float) -> str:
    s = int(sec)
    h, m, ss = s // 3600, (s % 3600) // 60, s % 60
    return f"{h}:{m:02d}:{ss:02d}" if h else f"{m}:{ss:02d}"


def parse_ts(label: str) -> float | None:
    parts = label.split(":")
    try:
        nums = [float(p) for p in parts]
    except ValueError:
        return None
    if len(nums) == 2:
        m, s = nums
        h = 0.0
    elif len(nums) == 3:
        h, m, s = nums
        if m >= 60:
            return None
    else:
        return None
    if s >= 60:
        return None
    return h * 3600 + m * 60 + s


def lang_name(code: str) -> str:
    return {"zh": "Simplified Chinese", "zh-Hant": "Traditional Chinese", "en": "English", "ja": "Japanese",
            "ko": "Korean", "vi": "Vietnamese", "th": "Thai", "my": "Burmese", "si": "Sinhala", "bo": "Tibetan",
            "km": "Khmer", "lo": "Lao", "es": "Spanish", "pt": "Portuguese", "fr": "French", "de": "German",
            "it": "Italian", "ru": "Russian", "hi": "Hindi", "ne": "Nepali", "id": "Indonesian", "pi": "Pali"}.get(code, code)


def canon(code: str | None) -> str:
    c = (code or "").strip()
    if re.match(r"(?i)^zh(-.*)?-(hant|tw|hk|mo)", c) or c.lower() == "zh-hant":
        return "zh-Hant"
    return base_lang(c) or ""


def script_check(texts: list[str], lang: str, simplified: bool = True) -> str | None:
    """None if the lines look like `lang`, else a reason. Only scripts we can tell apart cheaply are checked.
    simplified=True also rejects zh text full of Traditional-only characters (translations into zh)."""
    lines = [t for t in texts if len(LETTER.findall(t)) >= 2]
    if len(lines) < 3:
        return None
    base = "zh" if lang in ("zh", "zh-Hant") else lang
    if base in ("zh", "ja"):
        ok = sum(1 for t in lines if CJK.search(t)) / len(lines)
        if ok < 0.85:
            return f"only {ok:.0%} of lines contain {lang_name(lang)} characters"
        if lang == "zh" and simplified:
            han = "".join(HAN.findall("".join(lines)))
            trad = sum(1 for ch in han if ch in TRAD_ONLY)
            if trad >= 5 and trad / max(len(han), 1) >= 0.03:
                return f"looks like Traditional Chinese ({trad} traditional-only characters)"
    elif base == "ko":
        ok = sum(1 for t in lines if HANGUL.search(t)) / len(lines)
        if ok < 0.85:
            return f"only {ok:.0%} of lines contain Hangul"
    elif base in ("en", "es", "pt", "fr", "de", "it", "vi", "id", "nl"):
        letters = "".join(lines)
        cjk = len(CJK.findall(letters)) + len(HANGUL.findall(letters))
        ok = sum(1 for t in lines if LATIN.search(t)) / len(lines)
        if ok < 0.85 or cjk / max(len(LETTER.findall(letters)), 1) > 0.1:
            return f"does not look like {lang_name(lang)} ({ok:.0%} of lines in Latin letters)"
    return None


def loop_check(texts: list[str], same_as_source: list[bool] | None = None, stamps: list[float] | None = None) -> str | None:
    """An obvious generation loop: the same line 6+ times in a row, or one phrase repeated 8+ times inside a line.
    With `stamps` (transcripts), lines without words count as the same line when their timestamps are the same: the model
    stuck on one moment writes "9:37" over and over. (Chanting can trip this too; such a segment ends up failed and is
    left for a human.)"""
    run, prev = 1, None
    for i, t in enumerate(texts):
        k = norm_line(t) or (f"@{stamps[i]}" if stamps else "")
        if k and k == prev and not (same_as_source and same_as_source[i]):
            run += 1
            if run >= 6:
                if not norm_line(t):
                    return f"line repeated {run} times in a row: {fmt_ts(stamps[i])} with no words (a generation loop)"
                return f"line repeated {run} times in a row: {t[:60]!r}"
        else:
            run = 1
        prev = k
    for t in texts:
        if re.search(r"(.{2,40}?)\1{7,}", norm_line(t)):
            return f"phrase repeated inside a line: {t[:60]!r}"
    return None


# Scripts written without spaces between words. The model sometimes puts a space after every word ("修行 者 たち に",
# "ญาติ โยม"); normalize_spacing takes those out again. Ranges as \u escapes (see subs_util.py).
NOSPACE_CJK = "぀-ヿ㐀-䶿一-鿿豈-﫿　-〿！-｠"
NOSPACE_SEA = "฀-๿຀-໿ក-៿"           # Thai, Lao, Khmer
CJK_GAP = re.compile(f"(?<=[{NOSPACE_CJK}])[ \t　]+(?=[{NOSPACE_CJK}])")
SEA_GAP = re.compile(f"(?<=[{NOSPACE_SEA}])[ \t]+(?=[{NOSPACE_SEA}])")
CJK_CHAR = re.compile(f"[{NOSPACE_CJK}]")
SEA_CHAR = re.compile(f"[{NOSPACE_SEA}]")
# Gaps per script character above which a reply is word-spaced. Spaced Japanese runs 0.3–0.5 and spaced Thai about 0.2;
# Chinese subtitles that use a space for a pause stay under 0.15, Thai with spaces between phrases under 0.05.
SPACED_CJK = 0.22
SPACED_SEA = 0.10


def normalize_spacing(texts: list[str]) -> tuple[list[str], int]:
    """Take out the spaces between CJK characters (and between Thai, Lao or Khmer ones) when a whole reply is spaced word by
    word. Decided per reply, not per line: a short line ("ญาติ โยม") says too little on its own, and a reply that is not
    word-spaced keeps the spaces it has (Chinese subtitles use a space for a pause, Thai one between phrases).
    Returns (texts, lines changed)."""
    out, changed = list(texts), 0
    for gap, char, limit in ((CJK_GAP, CJK_CHAR, SPACED_CJK), (SEA_GAP, SEA_CHAR, SPACED_SEA)):
        chars = sum(len(char.findall(t)) for t in out)
        gaps = sum(len(gap.findall(t)) for t in out)
        if chars < 20 or gaps / chars < limit:
            continue
        for i, t in enumerate(out):
            u = gap.sub("", t)
            if u != t:
                out[i] = u
                changed += 1
    return out, changed


# ---------------------------------------------------------------- segments, parsing, validation, stitching

def plan_segments(dur_s: int, seg_min: int = SEGMENT_MIN, tail_min: int = MIN_TAIL_MIN) -> list[tuple[int, int]]:
    seg, out, a = seg_min * 60, [], 0
    while a < dur_s:
        b = min(a + seg, dur_s)
        if b < dur_s and dur_s - b < tail_min * 60:
            b = dur_s
        out.append((a, b))
        a = b
    return out


TS_LINE = re.compile(r"^\s*[\[(]?((?:\d{1,2}:)?\d{1,3}:\d{2})(?:[.,]\d{1,3})?[\])]?\s*[-–—:|]?\s*(.*)$")


def parse_transcript(text: str) -> dict:
    """Model reply → {lang, no_speech, items:[(sec, text)], stray:int, empty:int}."""
    out = {"lang": None, "no_speech": False, "items": [], "stray": 0, "empty": 0}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("```"):
            continue
        m = re.match(r"(?i)^LANG\s*[:=]\s*([A-Za-z-]{2,10})", line)
        if m:
            out["lang"] = m.group(1)
            continue
        if re.match(r"(?i)^\W*no speech\W*$", line):
            out["no_speech"] = True
            continue
        m = TS_LINE.match(line)
        if m and parse_ts(m.group(1)) is not None:
            t = m.group(2).strip()
            if t and NOISE.match(t):
                continue                       # [music], (applause), ♪
            if not t:
                out["empty"] += 1
            out["items"].append((parse_ts(m.group(1)), t))
        elif out["items"]:
            out["stray"] += 1                  # a wrapped line: joined to the previous one
            sec, t = out["items"][-1]
            out["items"][-1] = (sec, (t + " " + line).strip())
        else:
            out["stray"] += 1
    return out


TS_SLACK = 3            # a timestamp this close outside the segment is rounding, not an error
TS_TOL = 1              # a line moved by at most this much does not count as repaired
TS_OVER_MAX = 60        # lines up to this far outside the segment are repaired (the model's clock ran ahead near the end);
                        # one further out fails the segment
TS_REPAIR_SHARE = 0.05  # more repaired lines than this share (and than TS_REPAIR_MIN) fail the segment: garbage, not slips
TS_REPAIR_MIN = 3
TS_SLIP_GAP = 30        # a run moved by a minute must land within this many seconds of both its neighbours


def lnds(vals: list[float]) -> list[int]:
    """Indexes of one longest non-decreasing subsequence (patience sorting, O(n log n))."""
    tails: list[float] = []
    tail_idx: list[int] = []
    back = [-1] * len(vals)
    for i, v in enumerate(vals):
        k = bisect.bisect_right(tails, v)
        if k == len(tails):
            tails.append(v)
            tail_idx.append(i)
        else:
            tails[k], tail_idx[k] = v, i
        back[i] = tail_idx[k - 1] if k else -1
    out, i = [], (tail_idx[-1] if tail_idx else -1)
    while i >= 0:
        out.append(i)
        i = back[i]
    return out[::-1]


def repair_times(secs: list[float], a: float, b: float) -> tuple[list[float], str | None, list[str]]:
    """Make the timestamps of one segment [a, b] non-decreasing and inside it, repairing what the model gets slightly wrong
    instead of failing a paid call: a line written a few seconds out of order, a run with the minute digit one off
    ("2:04 … 2:19" for 3:04–3:19), the last lines up to TS_OVER_MAX past the end. Lines that do not fit (outside a longest
    non-decreasing run of the in-segment times) are repaired: by ±60 s when that fits them in exactly, else spread evenly
    between their neighbours. Returns (times, error, notes); error when a line is further than TS_OVER_MAX outside, or when
    more lines need a guessed time than TS_REPAIR_SHARE of them (TS_REPAIR_MIN at least): that is garbage, not a slip."""
    n = len(secs)
    far = next((s for s in secs if s > b + TS_OVER_MAX or s < a - TS_OVER_MAX), None)
    if far is not None:
        return [], f"timestamp {fmt_ts(far)} outside the segment {fmt_ts(a)}–{fmt_ts(b)}", []
    inside = [i for i, s in enumerate(secs) if a - TS_SLACK <= s <= b + TS_SLACK]
    keep = {inside[k] for k in lnds([secs[i] for i in inside])}
    out = [min(max(s, a), b) for s in secs]
    slipped: set[int] = set()
    i = 0
    while i < n:
        if i in keep:
            i += 1
            continue
        j = i
        while j < n and j not in keep:
            j += 1
        lo = out[i - 1] if i else a                 # the neighbours that stay
        hi = out[j] if j < n else b
        run = secs[i:j]
        # a minute slip: lines inside the segment that fit in exactly, close to both neighbours, one minute on or back
        in_seg = all(a - TS_SLACK <= s <= b + TS_SLACK for s in run)
        for shift in ((60, -60) if in_seg else ()):
            moved = [s + shift for s in run]
            if all(lo - TS_TOL <= x <= hi + TS_TOL for x in moved) and moved[0] - lo <= TS_SLIP_GAP and \
                    hi - moved[-1] <= TS_SLIP_GAP and all(y >= x - TS_TOL for x, y in zip(moved, moved[1:])):
                out[i:j] = [min(max(x, lo), hi) for x in moved]
                slipped.update(range(i, j))
                break
        else:
            out[i:j] = [lo + (hi - lo) * (k + 1) / (j - i + 1) for k in range(j - i)]
        i = j
    for k in range(1, n):
        out[k] = max(out[k], out[k - 1])
    clamped = [min(max(s, a), b) for s in secs]           # inside the slack, clamping is not a repair
    fixed = [k for k in range(n) if abs(out[k] - clamped[k]) > TS_TOL or not a - TS_SLACK <= secs[k] <= b + TS_SLACK]
    guessed = [k for k in fixed if k not in slipped]       # a minute slip that fits exactly is not a guess
    if len(guessed) > max(TS_REPAIR_MIN, TS_REPAIR_SHARE * n):
        fixed = guessed
        past = [k for k in fixed if not a - TS_SLACK <= secs[k] <= b + TS_SLACK]
        if past:
            return [], (f"timestamp {fmt_ts(secs[past[0]])} outside the segment {fmt_ts(a)}–{fmt_ts(b)} "
                        f"({len(fixed)} of {n} lines need repair)"), []
        k = next((k for k in fixed if k not in keep), fixed[0])
        prev = max(secs[:k]) if k else a
        return [], (f"time goes back at line {k + 1} ({fmt_ts(secs[k])} after {fmt_ts(prev)}; "
                    f"{len(fixed)} of {n} lines need repair)"), []
    notes = []
    if fixed:
        slips = sum(1 for k in fixed if k in slipped)
        notes.append(f"repaired {len(fixed)} timestamps" + (f" ({slips} with the minute one off)" if slips else ""))
    return out, None, notes


def check_transcript(p: dict, a: int, b: int, last: bool) -> tuple[list[dict], str | None, str, list[str]]:
    """Validate one parsed segment [a, b) seconds. Returns (lines with absolute ms, error, ts_mode, warnings).
    Small timestamp errors are repaired (repair_times) and word-spaced CJK/Thai is closed up (normalize_spacing); both
    are noted in the warnings, which --review shows."""
    items, warns = p["items"], []
    if not items:
        return [], (None if p["no_speech"] else "no lines in the reply"), "absolute", warns
    err = loop_check([t for _, t in items], stamps=[s for s, _ in items])
    if err:
        return [], err, "absolute", warns
    if p["empty"]:
        return [], f"{p['empty']} empty lines", "absolute", warns
    if p["stray"] > max(3, len(items) // 10):
        return [], f"{p['stray']} lines without a timestamp", "absolute", warns
    lang = canon(p["lang"])
    if not lang or not (LANG_CODE.match(lang) or lang == "zh-Hant"):
        return [], f"no usable LANG line ({p['lang']!r})", "absolute", warns
    secs = [s for s, _ in items]
    mode = "absolute"
    if a > 0:       # the model may count from the clip start: take whichever reading puts more lines inside the segment
        fits = lambda off: sum(1 for s in secs if a - TS_SLACK <= s + off <= b + TS_SLACK)  # noqa: E731
        if fits(a) > fits(0):
            mode, secs = "relative", [s + a for s in secs]
    secs, err, notes = repair_times(secs, a, b)
    if err:
        return [], err, mode, warns
    warns += notes
    texts, spaced = normalize_spacing([t for _, t in items])
    if spaced:
        warns.append(f"closed up word spacing on {spaced} lines")
    lines = [{"s": int(round(s * 1000)), "t": t} for s, t in zip(secs, texts)]
    err = script_check(texts, lang, simplified=False) if lang in ("zh", "zh-Hant", "ja", "ko") else None
    if err:
        return [], err, mode, warns
    end_gap = b - lines[-1]["s"] / 1000
    if not last and end_gap > max(180, 0.3 * (b - a)):
        warns.append(f"last line {fmt_ts(lines[-1]['s'] / 1000)}, segment ends {fmt_ts(b)}")
    gaps = [(lines[i + 1]["s"] - lines[i]["s"]) / 1000 for i in range(len(lines) - 1)]
    if gaps and max(gaps) > 180:
        warns.append(f"a {max(gaps) / 60:.0f}-minute gap without lines")
    return lines, None, mode, warns


def with_durations(lines: list[dict], end_ms: int) -> list[dict]:
    out = []
    for i, x in enumerate(lines):
        nxt = lines[i + 1]["s"] if i + 1 < len(lines) else min(end_ms, x["s"] + 8000)
        out.append({"s": x["s"], "d": max(500, min(15000, nxt - x["s"])), "t": x["t"]})
    return out


# Merging the model's fragments into sentence-sized lines (merge_fragments)
SENT_END = re.compile("[.!?…。！？།༎။។؟]['\"’”」』)）\\]]*$")
JOIN_TIGHT = re.compile("[　-〿！-｠]$")    # after CJK punctuation no space is needed
MERGE_MAX_WIDTH = 84    # a merged line is at most two subtitle rows: 84 columns, a CJK character counting two …
MERGE_MAX_SPAN = 10000  # … and the next piece starts at most 10 s after the merged line does


def text_width(t: str) -> int:
    return sum(0 if unicodedata.combining(ch) or unicodedata.category(ch) == "Mn" else
               2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in t)


def merge_fragments(lines: list[dict]) -> list[dict]:
    """The model writes many lines that are a word or two ("0:01 so," "0:02 as"; English and Thai came back at 13–29
    lines a minute). A line that does not end a sentence takes the next one in, while the result stays within
    MERGE_MAX_WIDTH and MERGE_MAX_SPAN. A line ending with . ? ! 。 ？ ！ … ། ။ stays the end of its line. Thai has no
    sentence punctuation: its lines grow to the limits. Input and output: [{s, t}] in order, absolute ms."""
    out: list[dict] = []
    for x in lines:
        if out:
            cur = out[-1]
            sep = "" if JOIN_TIGHT.search(cur["t"]) else " "
            joined = f"{cur['t']}{sep}{x['t']}"
            if not SENT_END.search(cur["t"].rstrip()) and x["s"] - cur["s"] <= MERGE_MAX_SPAN \
                    and text_width(joined) <= MERGE_MAX_WIDTH:
                cur["t"] = joined
                continue
        out.append({"s": x["s"], "t": x["t"]})
    return out


def stitch(segments: list[list[dict]], end_ms: int, merge: bool = True) -> list[dict]:
    """Segments in order, absolute ms → one line list. At a boundary a line earlier than the last kept one, or one of
    the next segment's first three lines repeating one of the last three kept, is dropped (the speaker's sentence
    can show up on both sides of the cut). Then fragments are merged into sentence-sized lines (merge_fragments): after
    the de-duplication, which compares the model's own lines."""
    out: list[dict] = []
    for seg in segments:
        tail = {norm_line(x["t"]) for x in out[-3:]}
        for k, x in enumerate(seg):
            if out and x["s"] < out[-1]["s"]:
                continue
            if k < 3 and norm_line(x["t"]) in tail:
                continue
            out.append({"s": x["s"], "t": x["t"]})
    return with_durations(merge_fragments(out) if merge else out, end_ms)


TR_LINE = re.compile(r"^\s*\[(\d{1,4})\]\s?(.*)$")


def parse_translation(text: str, n: int, src: list[str], target: str, from_lang: str) -> tuple[list[str], str | None]:
    got: dict[int, str] = {}
    extra = 0
    for raw in text.splitlines():
        m = TR_LINE.match(raw)
        if not m:
            continue
        k = int(m.group(1))
        if not 1 <= k <= n:
            extra += 1
            continue
        got.setdefault(k, m.group(2).strip())
    missing = [k for k in range(1, n + 1) if k not in got]
    if missing:
        return [], f"{len(missing)} of {n} lines missing (first [{missing[0]}])"
    if extra:
        return [], f"{extra} line numbers beyond [{n}]"
    out = [got[k] for k in range(1, n + 1)]
    empty = [k for k, t in enumerate(out, 1) if not t]
    if empty:
        return [], f"{len(empty)} empty lines (first [{empty[0]}])"
    same = [norm_line(t) == norm_line(s) for t, s in zip(out, src)]
    if canon(from_lang) not in ("zh", "zh-Hant") or target != "zh":
        long_same = [x for x, s in zip(same, src) if len(norm_line(s)) >= 5]
        if long_same and sum(long_same) / len(long_same) >= 0.5:
            return [], "most lines are the source text, not a translation"
    err = script_check(out, target) or loop_check(out, same)
    return (out, None) if not err else ([], err)


# ---------------------------------------------------------------- prompts

def expected_lang(v: dict) -> str:
    """The language the metadata expects (label orig_lang, else the channel's); may be wrong, so only a hint."""
    return canon((v.get("lab") or {}).get("orig_lang") or v.get("ch_lang"))


def script_for(channel_lang: str | None) -> str:
    return "Traditional" if canon(channel_lang) == "zh-Hant" else "Simplified"


TRANSCRIBE_SYSTEM = """You transcribe recorded Buddhist talks for subtitles. Write down exactly what is said, word for word, in the language in which it is spoken.

Rules
- Verbatim: no summary, no paraphrase, no correcting the speaker, nothing left out, nothing added. Leave out only filler sounds (um, uh, 嗯) and false starts.
- Write every language as it is spoken. If an interpreter repeats the talk in another language, transcribe both, each in its own language.
- Chinese is written in {script} characters. Other languages in their usual script.
- Names and Buddhist terms: use the spellings in the list given with the clip when the speaker says them.
- Chanting or recitation: write the words if they can be made out. Music, silence and noise: write nothing.
- One line per sentence or short phrase, at most about 15 seconds or 120 characters.
- Every line starts with the time the line begins in the full video, as M:SS or H:MM:SS, then a space, then the words.
- Only the clip given is transcribed; every time you write is inside it.

Output plain text and nothing else. First line: LANG: <ISO 639-1 code of the main spoken language>. Then the lines, for example:
LANG: en
12:04 Good evening, everyone.
12:07 Tonight we continue with the second foundation of mindfulness.
If nobody speaks in the clip, output the line LANG: und and then the line NO SPEECH."""

TRANSLATE_SYSTEM = """You translate the subtitles of a recorded Buddhist talk from {src} into {dst}.

Rules
- Translate faithfully. Keep the speaker's meaning, tone and person: "I" and "we" stay the speaker's own words.
- Do not summarise, shorten, explain, soften or add anything. Add no teaching, comment or note of your own.
- Use the glossary renderings for names, texts and Buddhist terms.
- Mantras, chanted syllables and Pali or Sanskrit words the speaker leaves untranslated stay as said (transliterate if the script differs).
- Exactly one output line per input line, with the same number: "[n] translation". Never merge, split, reorder or skip lines; a fragment stays a fragment.
- {extra}

Output only the numbered lines."""

TR_EXTRA = {"zh": "Write Simplified Chinese (简体字), the way Chinese Buddhist teachers speak, not word-for-word English order.",
            "en": "Write natural, plain English."}


def glossary_lines(gl, text: str, teachers: list[str], src: str, dst: str, limit: int) -> list[str]:
    """Glossary renderings for a prompt: the label's teachers first (names or slugs the glossary knows), then the terms
    found in `text`. (Until 2026-11-28 the teachers were looked up under the wrong kind and never made it in.)"""
    if not gl:
        return []
    hits = []
    for t in teachers:
        slug = gl.resolve("teachers", t) or (t if gl.entry("teacher", t) else None)
        if slug:
            hits.append(("teacher", slug))
    hits += [(h["kind"], h["slug"]) for h in gl.hints(text, limit)]
    out, seen = [], set()
    for kind, slug in hits:
        if (kind, slug) in seen:
            continue
        seen.add((kind, slug))
        names = gl.names(kind, slug)
        a = names.get(src) or names.get(canon(src)) or names.get("en") or slug
        b = names.get(dst) or names.get("en") or a
        out.append(f"{a} → {b}" if a != b else a)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------- Vertex REST

class ApiError(Exception):
    def __init__(self, msg: str, status: int = 0, fatal: bool = False):
        super().__init__(msg)
        self.status, self.fatal = status, fatal


class Vertex:
    """generateContent over REST (urllib). Retries 429/5xx/network with backoff; 401 refreshes a gcloud token once.
    flex=True sends the Flex PayGo headers (FLEX_HEADERS) and waits up to FLEX_TIMEOUT_S for a reply."""

    def __init__(self, project: str, location: str, model: str, flex: bool = False):
        self.project, self.location, self.model, self.flex = project, location, model, flex
        self._tok: str | None = None
        self._from_gcloud = False
        self._lock = threading.Lock()

    def billing_info(self, project: str) -> dict:
        """GET the project's billing info (Cloud Billing API, no charge): {billingAccountName, billingEnabled, …}.
        Raises ApiError on any failure."""
        tok = self.token()
        req = urllib.request.Request(BILLING_URL.format(project=project), method="GET",
                                     headers={"Authorization": f"Bearer {tok}"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise ApiError(f"billing info for {project}: HTTP {e.code}", e.code) from None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            raise ApiError(f"billing info for {project}: {type(e).__name__}") from None

    @property
    def url(self) -> str:
        host = "https://aiplatform.googleapis.com" if self.location == "global" else \
            f"https://{self.location}-aiplatform.googleapis.com"
        return (f"{host}/v1/projects/{self.project}/locations/{self.location}/publishers/google/models/"
                f"{self.model}:generateContent")

    def token(self, refresh: bool = False) -> str:
        with self._lock:
            if self._tok and not refresh:
                return self._tok
            t = "" if refresh else os.environ.get("GOOGLE_ACCESS_TOKEN", "").strip()
            if not t:
                if not shutil.which("gcloud"):
                    raise ApiError("no Google access token: set GOOGLE_ACCESS_TOKEN or install gcloud and "
                                   "run `gcloud auth login` (docs/LABELS.md, Vertex setup)", fatal=True)
                r = subprocess.run(["gcloud", "auth", "print-access-token"], capture_output=True, text=True, timeout=60)
                t = r.stdout.strip()
                if r.returncode != 0 or not t:      # stderr is not echoed: it can contain account details
                    raise ApiError(f"`gcloud auth print-access-token` failed (exit {r.returncode})", fatal=True)
                self._from_gcloud = True
            self._tok = t
            return t

    def generate(self, body: dict, timeout: float | None = None) -> dict:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        timeout = timeout or (FLEX_TIMEOUT_S if self.flex else STD_TIMEOUT_S)
        tries, refreshed = 0, False
        while True:
            tok = self.token()
            headers = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                       **(FLEX_HEADERS if self.flex else {})}
            req = urllib.request.Request(self.url, data=data, method="POST", headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    return json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                try:
                    msg = e.read().decode("utf-8", "replace")[:600]
                except Exception:
                    msg = ""
                msg = msg.replace(tok, "***")
                if e.code == 401 and self._from_gcloud and not refreshed:
                    refreshed = True
                    self.token(refresh=True)
                    continue
                # Flex shares spare capacity and answers 429 more often: it gets more tries (nobody is waiting)
                if (e.code == 429 or e.code >= 500) and tries < (8 if self.flex else 5):
                    ra = e.headers.get("Retry-After") if e.headers else None
                    delay = float(ra) if ra and ra.isdigit() else min(120, 4 * 2 ** tries) * random.uniform(0.7, 1.3)
                    tries += 1
                    time.sleep(delay)
                    continue
                raise ApiError(f"HTTP {e.code}: {msg}", e.code, fatal=e.code in (401, 403)) from None
            except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
                if tries < 5:
                    tries += 1
                    time.sleep(min(120, 4 * 2 ** tries) * random.uniform(0.7, 1.3))
                    continue
                raise ApiError(f"network: {type(e).__name__}: {e}") from None


def gen_config(model: str, max_out: int, media: bool) -> dict:
    g: dict = {"maxOutputTokens": max_out}
    if media:
        g["mediaResolution"] = MEDIA_RES
    if model.startswith("gemini-2.5"):
        g["temperature"] = 0.2
        g["thinkingConfig"] = {"thinkingBudget": 0}
    elif model.startswith("gemini-3"):
        g["thinkingConfig"] = {"thinkingLevel": "MINIMAL"}    # temperature stays at the Gemini 3 default
    return g


# finishReasons that come back the same for the same request: a retry pays again for the same refusal. RECITATION (the
# reply quotes a known text; one talk was blocked on both attempts on the first run) and the content filters.
BLOCK_FINISH = {"RECITATION", "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"}
BLOCKED_ERR = "blocked: "   # error prefix of a part failed this way; --retry-failed leaves these alone


def blocked(finish: str | None) -> bool:
    return bool(finish) and (finish in BLOCK_FINISH or finish.startswith("BLOCKED:"))


def reply_text(resp: dict) -> tuple[str, str | None]:
    """(text, finishReason). Thought parts are skipped. No candidates (blocked prompt) → ('', reason)."""
    cands = resp.get("candidates") or []
    if not cands:
        return "", "BLOCKED:" + str((resp.get("promptFeedback") or {}).get("blockReason") or "no candidates")
    c = cands[0]
    parts = (c.get("content") or {}).get("parts") or []
    return "".join(p.get("text", "") for p in parts if not p.get("thought")), c.get("finishReason")


class Prices:
    """Standard prices per 1M tokens. flex=True: the run asks for Flex PayGo, so its expected and worst-case figures are
    FLEX_X of these (`x`). What a reply really cost is bill(), from its own trafficType. worst_*() are always the
    standard price: a call's reservation under --max-usd is its standard worst case, so spend stays under the ceiling even
    if a reply comes back billed at the standard price."""

    def __init__(self, pin: float, paud: float, pout: float, flex: bool = False):
        self.pin, self.paud, self.pout, self.flex = pin, paud, pout, flex
        self.x = FLEX_X if flex else 1.0

    def cost(self, usage: dict) -> tuple[float, int, int, int]:
        """(usd at the standard price, other input tokens, audio tokens, output tokens incl. thinking) from usageMetadata."""
        det = usage.get("promptTokensDetails") or []
        audio = sum(int(d.get("tokenCount") or 0) for d in det if d.get("modality") == "AUDIO")
        other = max(0, int(usage.get("promptTokenCount") or 0) - audio)
        out = int(usage.get("candidatesTokenCount") or 0) + int(usage.get("thoughtsTokenCount") or 0)
        return (other * self.pin + audio * self.paud + out * self.pout) / 1e6, other, audio, out

    def bill(self, usage: dict) -> dict:
        """What one reply cost: {usd (as billed), std_usd (at the standard price), in, audio, out, traffic}. Billed at
        FLEX_X only when the reply's trafficType says ON_DEMAND_FLEX; a missing trafficType counts as standard."""
        std, other, audio, out = self.cost(usage)
        traffic = usage.get("trafficType")
        usd = std * FLEX_X if traffic == FLEX_TRAFFIC else std
        return {"usd": usd, "std_usd": std, "in": other, "audio": audio, "out": out, "traffic": traffic}

    def worst_transcript(self, seconds: float, max_out: int) -> float:
        audio = seconds * AUDIO_TPS
        other = seconds * FPS * FRAME_TOKENS + PROMPT_TOKENS
        return (WORST_IN_X * (audio * self.paud + other * self.pin) + max_out * self.pout) / 1e6

    def worst_text(self, in_tokens: int, max_out: int) -> float:
        return (WORST_IN_X * in_tokens * self.pin + max_out * self.pout) / 1e6


def transcript_max_out(seconds: float, lang: str | None = None) -> int:
    """Output limit of one transcript call: OUT_PER_MIN (OUT_PER_MIN_LANG for the expected language) per minute."""
    per_min = OUT_PER_MIN_LANG.get(base_lang(lang or "") or "", OUT_PER_MIN)
    return int(min(65536, max(4096, math.ceil(seconds / 60 * per_min / 1024) * 1024)))


def translation_max_out(src_tokens: int, n_lines: int) -> int:
    return int(min(65536, max(2048, 1.6 * src_tokens + 5 * n_lines + 256)))


def resolve_prices(args) -> Prices | None:
    p = PRICES.get(args.model)
    pin = args.price_in if args.price_in is not None else (p[0] if p else None)
    paud = args.price_audio if args.price_audio is not None else (p[1] if p else pin)
    pout = args.price_out if args.price_out is not None else (p[2] if p else None)
    if pin is None or pout is None or paud is None:
        return None
    return Prices(pin, paud, pout, flex=bool(getattr(args, "flex", False)))


def flex_problem(args) -> str | None:
    """Why --flex cannot be used with these options, or None."""
    if not getattr(args, "flex", False):
        return None
    if args.location != "global":
        return f"--flex needs --location global (Flex PayGo is served on the global endpoint only), not {args.location!r}"
    if args.model not in FLEX_MODELS:
        return f"--flex: {args.model} is not on the Flex PayGo model list ({', '.join(sorted(FLEX_MODELS))})"
    return None


def resolve_project(args) -> tuple[str | None, str | None]:
    """(project, error). The project calls are sent to and billed to: --gcp-project, else DHARMATUBE_SUBS_GCP_PROJECT.
    DHARMATUBE_GCP_PROJECT (the trial-credit labelling project) is never a default: it is taken only with
    --use-trial-project, and any project equal to it is refused without that flag."""
    trial = os.environ.get(TRIAL_PROJECT_ENV, "").strip()
    project = (args.gcp_project or os.environ.get(PROJECT_ENV, "")).strip()
    if not project and getattr(args, "use_trial_project", False):
        project = trial
    if not project:
        return None, (f"needs --gcp-project or {PROJECT_ENV}: the paid project for subtitles. {TRIAL_PROJECT_ENV} "
                      f"(trial credit) is not used unless you pass --use-trial-project")
    if trial and project == trial and not getattr(args, "use_trial_project", False):
        return None, (f"project {project} is {TRIAL_PROJECT_ENV}, the trial-credit project: pass --use-trial-project if "
                      f"you mean to spend the credit, or point --gcp-project / {PROJECT_ENV} at the paid project")
    return project, None


def _account(info: dict) -> str:
    return str(info.get("billingAccountName") or "").removeprefix("billingAccounts/")


def check_billing(vx: Vertex, project: str, args) -> str | None:
    """Free preflight before the first paid call: the project has billing on, is on the expected account (--billing-account
    or DHARMATUBE_SUBS_BILLING_ACCOUNT, when given) and not on the trial project's account (unless --use-trial-project).
    Returns an error, or None. --skip-billing-check skips it (when the Cloud Billing API cannot be read)."""
    if getattr(args, "skip_billing_check", False):
        return None
    want = (getattr(args, "billing_account", None) or os.environ.get(BILLING_ENV, "")).strip().removeprefix("billingAccounts/")
    try:
        info = vx.billing_info(project)
    except ApiError as e:
        return (f"could not read the billing account of {project} ({e}); check the project id and that the Cloud Billing "
                f"API is enabled, or pass --skip-billing-check")
    acct = _account(info)
    if not info.get("billingEnabled") or not acct:
        return f"project {project} has no billing account linked (Billing → Account management → link one)"
    if want and acct != want:
        return f"project {project} is on billing account {acct}, not the expected {want}"
    trial = os.environ.get(TRIAL_PROJECT_ENV, "").strip()
    if trial and trial != project and not getattr(args, "use_trial_project", False):
        try:
            t_acct = _account(vx.billing_info(trial))
        except ApiError as e:
            return (f"could not read the billing account of the trial project {trial} ({e}), so cannot tell whether "
                    f"{project} would spend the trial credit; pass --billing-account to name the paid account, or "
                    f"--skip-billing-check")
        if t_acct and t_acct == acct:
            return (f"project {project} is on billing account {acct}, the same as the trial project {trial}: the trial "
                    f"credit is spent by every project on that account. Link {project} to the new paid billing account "
                    f"(or pass --use-trial-project if you mean to spend the credit)")
    return None


# ---------------------------------------------------------------- database

def connect_ro(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=30)
    con.row_factory = sqlite3.Row
    return con


def has_table(con, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def migrate(con) -> None:
    con.executescript("""
    CREATE TABLE IF NOT EXISTS transcribe_parts (
      video_id TEXT NOT NULL,
      part TEXT NOT NULL,              -- 'orig' (transcript) or a target language: 'zh', 'en'
      start INTEGER NOT NULL,          -- orig: segment start, seconds; translation: index of its first line
      end INTEGER NOT NULL,            -- orig: segment end, seconds (exclusive); translation: index after its last line
      status TEXT NOT NULL DEFAULT 'pending',   -- pending | ok | empty | failed
      attempts INTEGER NOT NULL DEFAULT 0,
      lang TEXT,                       -- orig: language the model reported
      lines TEXT,                      -- orig: JSON [{s,t}] absolute ms; translation: JSON [text, ...]
      ts_mode TEXT, warn TEXT, error TEXT, model TEXT,
      in_tok INTEGER, audio_tok INTEGER, out_tok INTEGER, usd REAL, updated_at TEXT,
      PRIMARY KEY (video_id, part, start)
    );
    CREATE TABLE IF NOT EXISTS transcribe_videos (
      video_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,            -- planned | transcribed | done | failed
      lang TEXT, targets TEXT, n_lines INTEGER, minutes REAL, model TEXT, pick_file TEXT,
      files TEXT,                      -- JSON list of R2 keys written
      error TEXT, created_at TEXT, updated_at TEXT, registered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS transcribe_runs (
      run_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, model TEXT, max_usd REAL, worst_usd REAL,
      spent_usd REAL, calls INTEGER, note TEXT
    );""")
    # added 2026-11-28 (Flex PayGo): what the same tokens cost at the standard price, and how the last reply was billed;
    # per run: Flex asked, the paying project, replies billed at Flex and at the standard price
    for table, col, typ in (("transcribe_parts", "std_usd", "REAL"), ("transcribe_parts", "traffic", "TEXT"),
                            ("transcribe_runs", "flex", "INTEGER"), ("transcribe_runs", "project", "TEXT"),
                            ("transcribe_runs", "flex_calls", "INTEGER"), ("transcribe_runs", "std_calls", "INTEGER")):
        if col not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {col} {typ}")
    con.commit()


# ---------------------------------------------------------------- picking

def label_obj(s: str | None) -> dict:
    try:
        v = json.loads(s or "{}")
        return v if isinstance(v, dict) else {}
    except json.JSONDecodeError:
        return {}


def as_int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


LAYER_ORDER = {"core": 0, "major": 1, "listed": 2, "watch": 3}


def candidates(con, args) -> list[dict]:
    rows = con.execute(
        """SELECT v.video_id, v.title, v.channel_id, v.duration_sec, v.published_at,
                  COALESCE(c.api_title, c.name) AS channel, c.school, c.tradition, c.layer, c.language AS ch_lang,
                  l.json AS label
           FROM labels l JOIN videos v ON v.video_id = l.video_id JOIN channels c ON c.channel_id = v.channel_id
           WHERE l.prompt_version = ? AND v.is_short = 0 AND v.is_live = 0 AND COALESCE(v.live_broadcast, 'none') = 'none'
             AND v.detail_fetched = 1 AND v.privacy = 'public' AND COALESCE(v.embeddable, 1) = 1
             AND COALESCE(c.excluded, 0) = 0 AND v.duration_sec BETWEEN ? AND ?""",
        (args.prompt_version, args.min_minutes * 60, args.max_minutes * 60)).fetchall()
    manual = set()
    if has_table(con, "subtitles"):
        manual = {r[0] for r in con.execute("SELECT video_id FROM subtitles WHERE status='ok' AND (kind='manual' OR is_auto=0)")}
    taken = set()
    if has_table(con, "transcribe_videos") and not args.include_done:
        taken = {r[0] for r in con.execute("SELECT video_id FROM transcribe_videos")}
    out = []
    for r in rows:
        lab = label_obj(r["label"])
        if as_int(lab.get("essence")) != 3 or lab.get("is_commercial") is True or (as_int(lab.get("dharma_relevance")) or 0) <= 1:
            continue
        if lab.get("restricted") is True and not args.include_restricted:
            continue
        if r["video_id"] in manual or r["video_id"] in taken:
            continue
        d = dict(r)
        d["lab"] = lab
        d["school_key"] = r["school"] or f"{r['tradition'] or 'pan'}·general"
        d["minutes"] = (r["duration_sec"] or 0) / 60
        out.append(d)
    return out


def pick(cands: list[dict], hours: float, per_channel: int) -> list[dict]:
    """Spread across schools in proportion to how many qualify; best first inside a school; per-channel cap."""
    by_school: dict[str, list[dict]] = defaultdict(list)
    for c in cands:
        by_school[c["school_key"]].append(c)
    for lst in by_school.values():
        lst.sort(key=lambda c: (-(as_int(c["lab"].get("quality")) or 0), -(as_int(c["lab"].get("evergreen")) or 0),
                                LAYER_ORDER.get(c["layer"], 4), -(int((c["published_at"] or "0")[:4] or 0)), c["video_id"]))
    total = sum(len(v) for v in by_school.values())
    share = {k: len(v) / total for k, v in by_school.items()} if total else {}
    got_min: Counter = Counter()
    per_ch: Counter = Counter()
    idx = {k: 0 for k in by_school}
    chosen, minutes = [], 0.0
    while minutes < hours * 60:
        best, best_ratio = None, None
        for k, lst in by_school.items():
            while idx[k] < len(lst) and per_ch[lst[idx[k]]["channel_id"]] >= per_channel:
                idx[k] += 1
            if idx[k] >= len(lst):
                continue
            ratio = got_min[k] / share[k]
            if best_ratio is None or ratio < best_ratio or (ratio == best_ratio and k < best):
                best, best_ratio = k, ratio
        if best is None:
            break
        c = by_school[best][idx[best]]
        idx[best] += 1
        per_ch[c["channel_id"]] += 1
        got_min[best] += c["minutes"]
        minutes += c["minutes"]
        chosen.append(c)
    return chosen


def cmd_pick(args) -> int:
    con = connect_ro(args.db)
    if not has_table(con, "labels"):
        print("no labels table in this database")
        return 1
    cands = candidates(con, args)
    chosen = pick(cands, args.hours, args.per_channel)
    if not chosen:
        n = con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version=?", (args.prompt_version,)).fetchone()[0]
        print(f"nothing qualifies: {n:,} labels with prompt_version {args.prompt_version!r}, {len(cands)} pass the filters "
              f"(essence 3, {args.min_minutes}–{args.max_minutes} min, not live, embeddable, channel not excluded)")
        return 1
    (args.out / "picks").mkdir(parents=True, exist_ok=True)
    path = args.out / "picks" / f"pick-{datetime.now().strftime('%Y%m%d-%H%M%S')}.tsv"
    hours = sum(c["minutes"] for c in chosen) / 60
    with path.open("w", encoding="utf-8") as f:
        f.write(f"# transcribe.py pick list {now_iso()}: {len(chosen)} talks, {hours:.1f} h, labels {args.prompt_version}, "
                f"cap {args.per_channel}/channel. Delete a line to drop that talk; only the first column is read.\n")
        f.write("# video_id\tminutes\tschool\tlang\tchannel\ttitle\n")
        for c in chosen:
            title = re.sub(r"\s+", " ", c["title"] or "")
            f.write(f"{c['video_id']}\t{c['minutes']:.0f}\t{c['school_key']}\t{c['lab'].get('orig_lang') or '?'}\t"
                    f"{c['channel']}\t{title}\n")
    sch: dict[str, list[float]] = defaultdict(lambda: [0, 0.0])
    for c in chosen:
        sch[c["school_key"]][0] += 1
        sch[c["school_key"]][1] += c["minutes"] / 60
    q = Counter(c["school_key"] for c in cands)
    print(f"{len(cands):,} talks qualify across {len(q)} schools; picked {len(chosen)} talks, {hours:.1f} hours")
    print(f"{'school':<26}{'qualify':>9}{'picked':>8}{'hours':>8}")
    for k, (n, h) in sorted(sch.items(), key=lambda kv: -kv[1][1]):
        print(f"{k:<26}{q[k]:>9}{n:>8}{h:>8.1f}")
    for c in chosen[:args.show]:
        print(f"  {c['video_id']}  {c['minutes']:>4.0f} min  {c['school_key'][:18]:<18} {(c['channel'] or '')[:24]:<24} "
              f"{(c['title'] or '')[:60]}")
    if len(chosen) > args.show:
        print(f"  … {len(chosen) - args.show} more in the file")
    print(f"pick list → {path}\nreview it, then: --estimate --pick-file {path}")
    return 0


def latest_pick(out: Path) -> Path | None:
    files = sorted((out / "picks").glob("pick-*.tsv"))
    return files[-1] if files else None


def read_pick(path: Path) -> list[str]:
    ids = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.startswith("#"):
            vid = line.split("\t")[0].strip()
            if re.match(r"^[A-Za-z0-9_-]{11}$", vid) and vid not in ids:
                ids.append(vid)
    return ids


# ---------------------------------------------------------------- the work

class Budget:
    """Reserve each call's worst case before sending it; settle with the measured cost. Spend never passes max_usd."""

    def __init__(self, max_usd: float):
        self.max, self.spent, self.reserved, self.calls = max_usd, 0.0, 0.0, 0
        self.lock = threading.Lock()

    def reserve(self, worst: float) -> bool:
        with self.lock:
            if self.spent + self.reserved + worst > self.max + 1e-12:
                return False
            self.reserved += worst
            return True

    def settle(self, worst: float, actual: float) -> None:
        with self.lock:
            self.reserved -= worst
            self.spent += actual
            self.calls += 1


class Stop(Exception):
    pass


class Job:
    def __init__(self, args, con, vx: Vertex | None, prices: Prices, budget: Budget | None, gl, dry_dir: Path | None = None):
        self.args, self.con, self.vx, self.prices, self.budget, self.gl = args, con, vx, prices, budget, gl
        self.db_lock = threading.Lock()
        self.stop = threading.Event()
        self.stop_reason = ""
        self.errors_in_a_row = 0
        self.dry_dir = dry_dir
        self.model = args.model
        self.out = args.out
        self.has_labels = has_table(con, "labels")
        self.flex = bool(getattr(args, "flex", False))
        self.flex_calls = self.std_calls = 0     # replies billed at Flex / at the standard price
        self.no_traffic_warned = False

    # -- db helpers (one connection shared by the worker threads, guarded by db_lock)
    def q(self, sql: str, p=()):
        with self.db_lock:
            return self.con.execute(sql, p).fetchall()

    def w(self, sql: str, p=()):
        with self.db_lock:
            self.con.execute(sql, p)
            self.con.commit()

    def video_info(self, vid: str) -> dict | None:
        r = self.q("""SELECT v.video_id, v.title, v.description, v.duration_sec, v.privacy, v.channel_id,
                             COALESCE(c.api_title, c.name) AS channel, c.language AS ch_lang, c.tradition
                      FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?""", (vid,))
        if not r:
            return None
        d = dict(r[0])
        lab = self.q("SELECT json FROM labels WHERE video_id=? AND prompt_version NOT LIKE '%-mock' "
                     "ORDER BY created_at DESC LIMIT 1", (vid,)) if self.has_labels else []
        d["lab"] = label_obj(lab[0][0]) if lab else {}
        return d

    # -- requests
    def transcript_body(self, v: dict, a: int, b: int) -> dict:
        teachers = [t for t in (v["lab"].get("teachers") or []) if isinstance(t, str)]
        hints = glossary_lines(self.gl, f"{v['title'] or ''} {(v['description'] or '')[:800]}", teachers,
                               canon(v["lab"].get("orig_lang") or v["ch_lang"]) or "en", "en", 20)
        user = (f"Video title: {v['title'] or ''}\nChannel: {v['channel'] or ''}\n"
                f"Language expected from the metadata (may be wrong): {v['lab'].get('orig_lang') or v['ch_lang'] or 'unknown'}\n"
                f"This clip: {fmt_ts(a)} to {fmt_ts(b)} of the full video.\n"
                f"Names and terms that may come up:\n" + ("\n".join(hints) if hints else "(none)"))
        return {"systemInstruction": {"parts": [{"text": TRANSCRIBE_SYSTEM.format(script=script_for(v["ch_lang"]))}]},
                "contents": [{"role": "user", "parts": [
                    {"fileData": {"fileUri": f"https://www.youtube.com/watch?v={v['video_id']}", "mimeType": "video/mp4"},
                     "videoMetadata": {"startOffset": f"{a}s", "endOffset": f"{b}s", "fps": FPS}},
                    {"text": user}]}],
                "generationConfig": gen_config(self.model, transcript_max_out(b - a, expected_lang(v)), media=True)}

    def translation_body(self, v: dict, src_lang: str, dst: str, texts: list[str]) -> tuple[dict, int]:
        teachers = [t for t in (v["lab"].get("teachers") or []) if isinstance(t, str)]
        hints = glossary_lines(self.gl, f"{v['title'] or ''} {(v['description'] or '')[:800]} " + " ".join(texts),
                               teachers, src_lang, dst, 25)
        numbered = "\n".join(f"[{i}] {t}" for i, t in enumerate(texts, 1))
        user = (f"Talk: {v['title'] or ''}\nChannel: {v['channel'] or ''}\nGlossary:\n"
                + ("\n".join(hints) if hints else "(none)") + f"\n\nLines ({len(texts)}):\n{numbered}")
        system = TRANSLATE_SYSTEM.format(src=lang_name(src_lang), dst=lang_name(dst), extra=TR_EXTRA.get(dst, ""))
        max_out = translation_max_out(est_tokens(" ".join(texts)), len(texts))
        body = {"systemInstruction": {"parts": [{"text": system}]},
                "contents": [{"role": "user", "parts": [{"text": user}]}],
                "generationConfig": gen_config(self.model, max_out, media=False)}
        return body, est_tokens(system + user)

    def call(self, body: dict, worst: float, tag: str) -> tuple[str, str | None, dict]:
        """One paid call under the budget. `worst` is its worst case at the standard price (Prices.worst_*), reserved
        even under --flex. Returns (text, finishReason, cost info as billed: usd, std_usd, in, audio, out, traffic)."""
        if self.stop.is_set():
            raise Stop()
        if not self.budget.reserve(worst):
            self.halt(f"--max-usd {self.budget.max} reached (spent ${self.budget.spent:.4f}, "
                      f"next call could cost up to ${worst:.4f})")
            raise Stop()
        try:
            resp = self.vx.generate(body)
        except ApiError as e:
            self.budget.settle(worst, 0.0)   # an HTTP error is not billed
            with self.db_lock:
                self.errors_in_a_row += 1
                many = self.errors_in_a_row >= 5
            if e.fatal or many:
                self.halt(f"{'fatal' if e.fatal else '5 API errors in a row'}: {e}")
            raise
        usage = resp.get("usageMetadata")
        if usage:
            c = self.prices.bill(usage)
        else:                                              # unknown usage: count the worst case
            c = {"usd": worst, "std_usd": worst, "in": 0, "audio": 0, "out": 0, "traffic": None}
        self.budget.settle(worst, c["usd"])
        with self.db_lock:
            self.errors_in_a_row = 0
            if c["traffic"] == FLEX_TRAFFIC:
                self.flex_calls += 1
            else:
                self.std_calls += 1
        if self.flex and c["traffic"] != FLEX_TRAFFIC:
            if c["traffic"]:
                self.halt(f"asked for Flex but the reply was billed as {c['traffic']} (standard price): stopped so the "
                          f"run does not cost twice the estimate. Run without --flex to accept the standard price")
            elif usage and not self.no_traffic_warned:
                self.no_traffic_warned = True
                log("warning: a Flex reply without usageMetadata.trafficType; priced at the standard price")
        text, finish = reply_text(resp)
        raw = self.out / "raw" / tag.split("/")[0]
        raw.mkdir(parents=True, exist_ok=True)
        (raw / (tag.split("/", 1)[1] + ".txt")).write_text(
            f"# finish={finish} usd={c['usd']:.6f} traffic={c['traffic'] or '-'}\n{text}", encoding="utf-8")
        return text, finish, c

    def halt(self, reason: str) -> None:
        if not self.stop.is_set():
            self.stop_reason = reason
            self.stop.set()
            log(f"STOP: {reason}")

    # -- per video
    def ensure_plan(self, v: dict) -> None:
        vid = v["video_id"]
        if not self.q("SELECT 1 FROM transcribe_parts WHERE video_id=? AND part='orig' LIMIT 1", (vid,)):
            with self.db_lock:
                for a, b in plan_segments(int(v["duration_sec"] or 0), self.args.segment_minutes):
                    self.con.execute("INSERT OR IGNORE INTO transcribe_parts (video_id, part, start, end, updated_at) "
                                     "VALUES (?,?,?,?,?)", (vid, "orig", a, b, now_iso()))
                self.con.execute("""INSERT INTO transcribe_videos (video_id, status, minutes, model, pick_file, created_at, updated_at)
                                    VALUES (?,?,?,?,?,?,?) ON CONFLICT(video_id) DO NOTHING""",
                                 (vid, "planned", (v["duration_sec"] or 0) / 60, self.model,
                                  str(self.args.pick_file or ""), now_iso(), now_iso()))
                self.con.commit()

    def do_transcript_segment(self, v: dict, a: int, b: int, attempts: int) -> None:
        vid, dur = v["video_id"], int(v["duration_sec"] or b)
        while attempts < MAX_ATTEMPTS:
            body = self.transcript_body(v, a, b)
            worst = self.prices.worst_transcript(b - a, body["generationConfig"]["maxOutputTokens"])
            attempts += 1
            try:      # the end is in the name too: the first half of a split starts at the same second
                text, finish, c = self.call(body, worst, f"{vid}/orig-{a:05d}-{b:05d}-a{attempts}")
            except ApiError as e:
                if self.stop.is_set():          # auth/quota/too many errors: not this segment's fault, stays pending
                    raise Stop() from None
                self.save_part(vid, "orig", a, status="failed", attempts=attempts, error=str(e)[:500])
                return
            if finish == "MAX_TOKENS" and b - a >= 2 * SPLIT_MIN_SEC:
                m = a + (b - a) // 2
                self.split_part(vid, "orig", a, m, b, c)
                log(f"{vid} {fmt_ts(a)}–{fmt_ts(b)} hit the output limit → split at {fmt_ts(m)}")
                self.do_transcript_segment(v, a, m, 0)
                self.do_transcript_segment(v, m, b, 0)
                return
            if blocked(finish):
                # Not retried: the same clip gets the same refusal, and the first run paid twice for nothing.
                err = f"{BLOCKED_ERR}finishReason {finish} (not retried)"
                log(f"{vid} {fmt_ts(a)}–{fmt_ts(b)} attempt {attempts}: {err}")
                self.save_part(vid, "orig", a, status="failed", attempts=attempts, error=err, cost=c)
                return
            if finish not in (None, "STOP", "MAX_TOKENS"):
                err, lines, mode, warns, lang = f"finishReason {finish}", [], "", [], None
            else:
                p = parse_transcript(text)
                lines, err, mode, warns = check_transcript(p, a, b, last=b >= dur)
                if finish == "MAX_TOKENS" and not err:
                    err = "output limit reached on a short segment"
                lang = canon(p["lang"])
            if not err:
                status = "ok" if lines else "empty"
                self.save_part(vid, "orig", a, status=status, attempts=attempts, lang=lang,
                               lines=json.dumps(lines, ensure_ascii=False), ts_mode=mode, warn="; ".join(warns) or None,
                               error=None, cost=c)
                return
            log(f"{vid} {fmt_ts(a)}–{fmt_ts(b)} attempt {attempts}: {err}")
            self.save_part(vid, "orig", a, status="failed" if attempts >= MAX_ATTEMPTS else "pending",
                           attempts=attempts, error=err[:500], cost=c)

    def split_part(self, vid: str, part: str, a: int, m: int, b: int, c: dict) -> None:
        """Cut part [a, b) at m after a reply hit the output limit. What the part has cost so far (earlier attempts saved
        on its row, plus this cut-off reply) goes onto the two halves, half each, so --status still adds up."""
        with self.db_lock:
            r = self.con.execute("SELECT usd, in_tok, audio_tok, out_tok, std_usd FROM transcribe_parts WHERE video_id=? "
                                 "AND part=? AND start=?", (vid, part, a)).fetchone()
            old = [(r[k] if r else None) or 0 for k in range(5)]
            tot = [old[0] + c.get("usd", 0.0), old[1] + c.get("in", 0), old[2] + c.get("audio", 0), old[3] + c.get("out", 0)]
            std = old[4] + c.get("std_usd", c.get("usd", 0.0))
            self.con.execute("DELETE FROM transcribe_parts WHERE video_id=? AND part=? AND start=?", (vid, part, a))
            for k, (s, e) in enumerate(((a, m), (m, b))):
                usd = tot[0] / 2
                toks = [t // 2 + (t % 2 if k == 0 else 0) for t in tot[1:]]
                self.con.execute("INSERT OR REPLACE INTO transcribe_parts (video_id, part, start, end, updated_at, usd, "
                                 "in_tok, audio_tok, out_tok, warn, std_usd, traffic) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                                 (vid, part, s, e, now_iso(), usd, *toks, "split after MAX_TOKENS", std / 2, c.get("traffic")))
            self.con.commit()

    def save_part(self, vid, part, start, *, status, attempts, error=None, lang=None, lines=None, ts_mode=None,
                  warn=None, cost=None):
        c = cost or {}
        with self.db_lock:
            self.con.execute(
                """UPDATE transcribe_parts SET status=?, attempts=?, error=?, lang=COALESCE(?, lang), lines=COALESCE(?, lines),
                     ts_mode=COALESCE(?, ts_mode), warn=COALESCE(?, warn), model=?,
                     in_tok=COALESCE(in_tok,0)+?, audio_tok=COALESCE(audio_tok,0)+?, out_tok=COALESCE(out_tok,0)+?,
                     usd=COALESCE(usd,0)+?, std_usd=COALESCE(std_usd,0)+?, traffic=COALESCE(?, traffic), updated_at=?
                   WHERE video_id=? AND part=? AND start=?""",
                (status, attempts, error, lang, lines, ts_mode, warn, self.model, c.get("in", 0), c.get("audio", 0),
                 c.get("out", 0), c.get("usd", 0.0), c.get("std_usd", c.get("usd", 0.0)), c.get("traffic"), now_iso(),
                 vid, part, start))
            self.con.commit()

    def transcript_lines(self, vid: str) -> tuple[list[dict] | None, str | None, list]:
        rows = self.q("SELECT start, end, status, lang, lines FROM transcribe_parts WHERE video_id=? AND part='orig' "
                      "ORDER BY start", (vid,))
        if not rows or any(r["status"] not in ("ok", "empty") for r in rows):
            return None, None, rows
        weight: Counter = Counter()
        segs = []
        for r in rows:
            ls = json.loads(r["lines"] or "[]")
            segs.append(ls)
            if r["lang"] and r["lang"] != "und":
                weight[r["lang"]] += len(ls)
        lang = weight.most_common(1)[0][0] if weight else None
        return stitch(segs, rows[-1]["end"] * 1000), lang, rows

    def process(self, vid: str) -> None:
        if self.stop.is_set():
            return
        v = self.video_info(vid)
        if not v or not v["duration_sec"]:
            log(f"{vid}: not in the database or no duration; skipped")
            return
        if v["privacy"] != "public":
            self.w("INSERT INTO transcribe_videos (video_id, status, error, created_at, updated_at) VALUES (?,?,?,?,?) "
                   "ON CONFLICT(video_id) DO UPDATE SET status='failed', error=excluded.error, updated_at=excluded.updated_at",
                   (vid, "failed", f"privacy {v['privacy']}", now_iso(), now_iso()))
            return
        self.ensure_plan(v)
        try:
            for r in self.q("SELECT start, end, attempts FROM transcribe_parts WHERE video_id=? AND part='orig' "
                            "AND status='pending' ORDER BY start", (vid,)):
                self.do_transcript_segment(v, r["start"], r["end"], r["attempts"])
            lines, lang, rows = self.transcript_lines(vid)
            if lines is None:
                if any(r["status"] == "failed" for r in rows):
                    self.w("UPDATE transcribe_videos SET status='failed', error=?, updated_at=? WHERE video_id=?",
                           ("transcript segment failed", now_iso(), vid))
                return
            if not lines or not lang:
                self.w("UPDATE transcribe_videos SET status='failed', error='no speech found', updated_at=? WHERE video_id=?",
                       (now_iso(), vid))
                return
            if lang == "zh" and script_for(v["ch_lang"]) == "Traditional":
                lang = "zh-Hant"
            targets = [t for t in self.args.targets if canon(t) != lang]
            self.w("UPDATE transcribe_videos SET status=CASE WHEN status='done' THEN status ELSE 'transcribed' END, lang=?, "
                   "targets=?, n_lines=?, updated_at=? WHERE video_id=?", (lang, ",".join(targets), len(lines), now_iso(), vid))
            for dst in targets:
                self.translate(v, lines, lang, dst)
            self.finish(v, lines, lang, targets)
        except Stop:
            return

    def translate(self, v: dict, lines: list[dict], src: str, dst: str) -> None:
        vid = v["video_id"]
        if not self.q("SELECT 1 FROM transcribe_parts WHERE video_id=? AND part=? LIMIT 1", (vid, dst)):
            with self.db_lock:
                for i in range(0, len(lines), TR_CHUNK_LINES):
                    self.con.execute("INSERT OR IGNORE INTO transcribe_parts (video_id, part, start, end, updated_at) "
                                     "VALUES (?,?,?,?,?)", (vid, dst, i, min(i + TR_CHUNK_LINES, len(lines)), now_iso()))
                self.con.commit()
        for r in self.q("SELECT start, end, attempts FROM transcribe_parts WHERE video_id=? AND part=? AND status='pending' "
                        "ORDER BY start", (vid, dst)):
            self.do_translation_chunk(v, lines, src, dst, r["start"], r["end"], r["attempts"])

    def do_translation_chunk(self, v, lines, src, dst, i, j, attempts) -> None:
        vid = v["video_id"]
        texts = [x["t"] for x in lines[i:j]]
        while attempts < MAX_ATTEMPTS:
            body, in_tok = self.translation_body(v, src, dst, texts)
            worst = self.prices.worst_text(in_tok, body["generationConfig"]["maxOutputTokens"])
            attempts += 1
            try:
                text, finish, c = self.call(body, worst, f"{vid}/{dst}-{i:05d}-{j:05d}-a{attempts}")
            except ApiError as e:
                if self.stop.is_set():
                    raise Stop() from None
                self.save_part(vid, dst, i, status="failed", attempts=attempts, error=str(e)[:500])
                return
            if finish == "MAX_TOKENS" and j - i >= 20:
                m = i + (j - i) // 2
                self.split_part(vid, dst, i, m, j, c)
                self.do_translation_chunk(v, lines, src, dst, i, m, 0)
                self.do_translation_chunk(v, lines, src, dst, m, j, 0)
                return
            if blocked(finish):
                err = f"{BLOCKED_ERR}finishReason {finish} (not retried)"
                log(f"{vid} {dst} lines {i + 1}–{j} attempt {attempts}: {err}")
                self.save_part(vid, dst, i, status="failed", attempts=attempts, error=err, cost=c)
                return
            if finish not in (None, "STOP"):
                out, err = [], f"finishReason {finish}"
            else:
                out, err = parse_translation(text, len(texts), texts, dst, src)
            if not err:
                self.save_part(vid, dst, i, status="ok", attempts=attempts, lines=json.dumps(out, ensure_ascii=False),
                               error=None, cost=c)
                return
            log(f"{vid} {dst} lines {i + 1}–{j} attempt {attempts}: {err}")
            self.save_part(vid, dst, i, status="failed" if attempts >= MAX_ATTEMPTS else "pending", attempts=attempts,
                           error=err[:500], cost=c)

    def finish(self, v: dict, lines: list[dict], lang: str, targets: list[str]) -> None:
        vid = v["video_id"]
        created = now_iso()
        files = []
        tr_docs = {}
        for dst in targets:
            rows = self.q("SELECT start, end, status, lines FROM transcribe_parts WHERE video_id=? AND part=? ORDER BY start",
                          (vid, dst))
            if not rows or any(r["status"] != "ok" for r in rows):
                if any(r["status"] == "failed" for r in rows):
                    self.w("UPDATE transcribe_videos SET status='failed', error=?, updated_at=? WHERE video_id=?",
                           (f"{dst} translation failed", now_iso(), vid))
                return
            texts = [t for r in rows for t in json.loads(r["lines"])]
            if len(texts) != len(lines):
                self.w("UPDATE transcribe_videos SET status='failed', error=?, updated_at=? WHERE video_id=?",
                       (f"{dst}: {len(texts)} lines for {len(lines)}", now_iso(), vid))
                return
            tr_docs[dst] = {"video_id": vid, "lang": dst, "from": lang, "source": "ai", "provider": "vertex",
                            "model": self.model, "glossary": glossary_version(), "prompt": PROMPT_VERSION,
                            "created_at": created, "ai_generated": True,
                            "lines": [{"s": x["s"], "d": x["d"], "t": t} for x, t in zip(lines, texts)]}
        sub = subs_doc(vid, lang, lines, self.model, created)
        write_json(self.out / "r2" / "subs" / vid / f"{lang}.json", sub)
        files.append(f"subs/{vid}/{lang}.json")
        for dst, doc in tr_docs.items():
            write_json(self.out / "r2" / "tr" / vid / f"{dst}.json", doc)
            files.append(f"tr/{vid}/{dst}.json")
        self.w("UPDATE transcribe_videos SET status='done', error=NULL, files=?, updated_at=? WHERE video_id=?",
               (json.dumps(files), now_iso(), vid))
        log(f"{vid} done: {lang} {len(lines)} lines + {', '.join(targets) or 'no translations'}")


def subs_doc(vid: str, lang: str, lines: list[dict], model: str, created: str) -> dict:
    """The transcript doc stored at subs/<video>/<lang>.json (docs/SUBTITLES.md, "Output"): lines [{s, d, t}] in ms."""
    return {"video_id": vid, "lang": lang, "is_auto": True, "kind": "ai", "source": "ai", "ai_generated": True,
            "provider": "vertex", "model": model, "prompt": PROMPT_VERSION, "orig_lang": lang,
            "created_at": created, "note": "AI transcript: machine-made from the audio, may contain errors",
            "lines": lines}


def write_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


_gv: str | None = None


def glossary_version() -> str:
    """The site's GLOSSARY_VERSION (site/src/ai/glossary-data.ts, read only) so cached docs say which glossary they used."""
    global _gv
    if _gv is None:
        try:
            m = re.search(r'GLOSSARY_VERSION = "([^"]+)"', (db.ROOT / "site/src/ai/glossary-data.ts").read_text(encoding="utf-8"))
            _gv = m.group(1) if m else None
        except OSError:
            _gv = None
        if not _gv:
            h = hashlib.sha256()
            for f in sorted((db.ROOT / "glossary").glob("*.jsonl")):
                h.update(f.read_bytes())
            _gv = "py-" + h.hexdigest()[:10]
    return _gv


def write_manifest(con, out: Path) -> int:
    rows = con.execute("SELECT files FROM transcribe_videos WHERE status='done' AND files IS NOT NULL ORDER BY video_id")
    lines = []
    for (files,) in rows:
        for key in json.loads(files):
            p = (out / "r2" / key).resolve()
            if not p.exists():
                continue
            try:
                rel = p.relative_to(db.ROOT)
            except ValueError:
                rel = p
            lines.append(f"{rel}\t{key}")
    (out / "manifest.tsv").write_text("# local file (relative to repo root)\tR2 key in the SUBS bucket (plain JSON). "
                                      "AI-made subtitles from pipeline/transcribe.py\n" + "".join(x + "\n" for x in lines),
                                      encoding="utf-8")
    return len(lines)


# ---------------------------------------------------------------- planning / estimate / dry run / run

def plan_videos(con, ids: list[str], args) -> list[dict]:
    out = []
    for vid in ids:
        r = con.execute("""SELECT v.video_id, v.duration_sec, c.language AS ch_lang,
                             (SELECT json FROM labels l WHERE l.video_id=v.video_id AND l.prompt_version NOT LIKE '%-mock'
                              ORDER BY l.created_at DESC LIMIT 1) AS label
                           FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE v.video_id=?""", (vid,)).fetchone()
        if not r or not r["duration_sec"]:
            continue
        lab = label_obj(r["label"]) if r["label"] else {}
        orig = canon(lab.get("orig_lang") or r["ch_lang"])
        if orig == "zh" and script_for(r["ch_lang"]) == "Traditional":
            orig = "zh-Hant"
        out.append({"video_id": vid, "sec": int(r["duration_sec"]), "segments": plan_segments(int(r["duration_sec"]), args.segment_minutes),
                    "targets": [t for t in args.targets if canon(t) != orig], "lang": orig})
    return out


def costs(plan: list[dict], prices: Prices | None, done: dict[str, set] | None = None) -> dict:
    """Expected (measured $/hour) and worst case (every call at its output limit) for the work still to do, at the run's
    price tier (Flex: FLEX_X of the standard price); worst_std is the worst case at the standard price."""
    hours = exp = worst = 0.0
    calls = 0
    for p in plan:
        left = (done or {}).get(p["video_id"], set())
        h = p["sec"] / 3600
        hours += h
        if "orig" not in left:
            exp += h * USD_PER_HOUR_TRANSCRIPT
            calls += len(p["segments"])
            if prices:
                worst += sum(prices.worst_transcript(b - a, transcript_max_out(b - a, p.get("lang"))) for a, b in p["segments"])
        for t in p["targets"]:
            if t in left:
                continue
            exp += h * USD_PER_HOUR_TRANSLATION
            n_lines = p["sec"] / 60 * EXPECT_LINES_PER_MIN
            calls += max(1, math.ceil(n_lines / TR_CHUNK_LINES))
            if prices:   # source text at the transcript's own output limit (its worst case)
                src = int(p["sec"] / 60 * OUT_PER_MIN_LANG.get(p.get("lang") or "", OUT_PER_MIN))
                worst += prices.worst_text(src + PROMPT_TOKENS, translation_max_out(src, int(n_lines)))
    x = prices.x if prices else 1.0     # Flex: half of both (the in-run reservations stay at the standard price)
    return {"hours": hours, "expected": exp * x, "worst": worst * x, "worst_std": worst, "calls": calls, "flex": x != 1.0}


def done_parts(con) -> dict[str, set]:
    out: dict[str, set] = defaultdict(set)
    if not has_table(con, "transcribe_parts"):
        return out
    for r in con.execute("SELECT video_id, part, SUM(status IN ('ok','empty')) = COUNT(*) AS full FROM transcribe_parts "
                         "GROUP BY video_id, part"):
        if r["full"]:
            out[r["video_id"]].add(r["part"])
    return out


def pick_ids(args) -> list[str]:
    if args.pick_file is None:
        args.pick_file = latest_pick(args.out)
    if args.pick_file is None or not Path(args.pick_file).exists():
        sys.exit("no pick list: run --pick --hours N first, or pass --pick-file")
    ids = read_pick(Path(args.pick_file))
    if args.limit:
        ids = ids[:args.limit]
    return ids


def cmd_estimate(args) -> int:
    con = connect_ro(args.db)
    prices = resolve_prices(args)
    if args.pick_file is None and latest_pick(args.out) is None and args.hours:
        sec = int(args.avg_minutes * 60)
        n = max(1, round(args.hours * 60 / args.avg_minutes))
        plan = [{"video_id": f"x{i}", "sec": sec, "segments": plan_segments(sec, args.segment_minutes),
                 "targets": list(args.targets)} for i in range(n)]
        src = f"{n} talks of {args.avg_minutes} min (no pick list yet)"
    else:
        ids = pick_ids(args)
        plan = plan_videos(con, ids, args)
        src = f"{len(plan)} talks from {args.pick_file}"
    err = flex_problem(args)
    if err:
        print(err, file=sys.stderr)
        return 2
    c = costs(plan, prices, done_parts(con))
    tr = Counter(t for p in plan for t in p["targets"])
    tier = f"Flex PayGo ({FLEX_X:.0%} of the standard price)" if c["flex"] else "standard price"
    print(f"estimate for {src}: {c['hours']:.1f} hours, about {c['calls']} calls, model {args.model}, {tier}")
    print("  translations: " + (", ".join(f"{k} {v} talks" for k, v in tr.items()) or "none"))
    print(f"  expected ≈ ${c['expected']:.2f}  (${USD_PER_HOUR_TRANSCRIPT}/h transcript + ${USD_PER_HOUR_TRANSLATION}/h per "
          f"translation at the standard price, measured on the first real run 2026-11-15"
          + (f", × {FLEX_X} for Flex" if c["flex"] else "") + "; `--status` has this run's own numbers)")
    if prices:
        std = f", × {FLEX_X} for Flex; ${c['worst_std']:.2f} at the standard price" if c["flex"] else ""
        print(f"  worst case ${c['worst']:.2f}  (every call at its output limit, audio ${prices.paud}/M, text "
              f"${prices.pin}/M, out ${prices.pout}/M{std}): --max-usd must be at least this")
    else:
        print(f"  worst case: no prices for {args.model}; pass --price-in --price-audio --price-out")
    return 0


def cmd_dry_run(args) -> int:
    con = connect_ro(args.db)
    ids = pick_ids(args)
    prices = resolve_prices(args) or Prices(0, 0, 0)
    job = Job(args, con, None, prices, None, gloss.load(args.glossary_dir) if args.glossary_dir else gloss.load())
    d = args.out / "requests" / datetime.now().strftime("%Y%m%d-%H%M%S")
    n = 0
    for vid in ids:
        v = job.video_info(vid)
        if not v or not v["duration_sec"]:
            continue
        for a, b in plan_segments(int(v["duration_sec"]), args.segment_minutes):
            write_json(d / vid / f"orig-{a:05d}.json", job.transcript_body(v, a, b))
            n += 1
        if n and not (d / "translation-example.json").exists():
            body, _ = job.translation_body(v, canon(v["lab"].get("orig_lang") or v["ch_lang"]) or "en", "zh",
                                           ["<transcript line 1>", "<transcript line 2>"])
            write_json(d / "translation-example.json", body)
    project, perr = resolve_project(args)
    vx = Vertex(project or "<project>", args.location, args.model, flex=bool(args.flex))
    write_json(d / "request.json", {"url": vx.url, "method": "POST",
                                    "headers": {"Authorization": "Bearer <token>", "Content-Type": "application/json",
                                                **(FLEX_HEADERS if args.flex else {})},
                                    "timeout_s": FLEX_TIMEOUT_S if args.flex else STD_TIMEOUT_S,
                                    "project_note": perr or f"billed to project {project}"})
    print(f"dry run: {n} transcript request bodies for {len(ids)} talks → {d} (nothing sent, database not written)")
    print(f"  endpoint and headers → {d / 'request.json'}" + ("  (Flex PayGo headers)" if args.flex else "")
          + (f"; note: {perr}" if perr else ""))
    return 0


def cmd_run(args) -> int:
    global _log_path
    if args.max_usd is None:
        print("--run needs --max-usd (the whole run's ceiling in USD)", file=sys.stderr)
        return 2
    prices = resolve_prices(args)
    if prices is None:
        print(f"no prices for {args.model}: pass --price-in --price-audio --price-out", file=sys.stderr)
        return 2
    project, err = resolve_project(args)
    err = err or flex_problem(args)
    if err:
        print(err, file=sys.stderr)
        return 2
    ids = pick_ids(args)
    con = sqlite3.connect(args.db, timeout=60, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    migrate(con)
    if args.retry_failed:
        ph = ",".join("?" * len(ids))
        con.execute(f"UPDATE transcribe_parts SET status='pending', attempts=0 WHERE status='failed' AND video_id IN ({ph}) "
                    f"AND COALESCE(error, '') NOT LIKE '{BLOCKED_ERR}%'", ids)
        nb = con.execute(f"SELECT COUNT(*) FROM transcribe_parts WHERE status='failed' AND video_id IN ({ph})", ids).fetchone()[0]
        if nb:
            print(f"--retry-failed: {nb} parts blocked by the model (RECITATION or a filter) stay failed: a retry gets the same")
        con.execute(f"UPDATE transcribe_videos SET status='planned', error=NULL WHERE status='failed' AND video_id IN ({ph})", ids)
        con.commit()
    skip = {r[0] for r in con.execute("SELECT video_id FROM transcribe_videos WHERE status IN ('done','failed')")}
    todo = [v for v in ids if v not in skip]
    c = costs(plan_videos(con, todo, args), prices, done_parts(con))
    tier = f", Flex PayGo (standard price: worst ${c['worst_std']:.2f})" if c["flex"] else ""
    print(f"run: {len(todo)} talks to do ({len(ids) - len(todo)} done or failed), {c['hours']:.1f} h; "
          f"expected ≈ ${c['expected']:.2f}, worst case ${c['worst']:.2f}, ceiling --max-usd {args.max_usd}{tier}; "
          f"project {project}")
    if c["worst"] > args.max_usd:
        print(f"refused: the worst case ${c['worst']:.2f} is above --max-usd {args.max_usd}. Raise it, or use --limit N "
              f"to run fewer talks. Nothing was sent.", file=sys.stderr)
        return 2
    vx = Vertex(project, args.location, args.model, flex=bool(args.flex))
    try:
        vx.token()
    except ApiError as e:
        print(str(e), file=sys.stderr)
        return 2
    err = check_billing(vx, project, args) if todo else None
    if err:
        print(f"refused: {err}. Nothing was sent.", file=sys.stderr)
        return 2
    args.out.mkdir(parents=True, exist_ok=True)
    _log_path = args.out / "transcribe.log"
    run_id = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    con.execute("INSERT INTO transcribe_runs (run_id, started_at, model, max_usd, worst_usd, spent_usd, calls, flex, "
                "project) VALUES (?,?,?,?,?,0,0,?,?)",
                (run_id, now_iso(), args.model, args.max_usd, c["worst"], int(bool(args.flex)), project))
    con.commit()
    budget = Budget(args.max_usd)
    job = Job(args, con, vx, prices, budget, gloss.load(args.glossary_dir) if args.glossary_dir else gloss.load())
    log(f"run {run_id}: {len(todo)} talks, model {args.model}, location {args.location}, concurrency {args.concurrency}"
        + (", Flex PayGo" if args.flex else ""))
    pool = ThreadPoolExecutor(max_workers=max(1, args.concurrency))
    try:
        futs = [pool.submit(job.process, vid) for vid in todo]
        for f in futs:
            while not f.done():
                time.sleep(0.2)
            exc = f.exception()
            if exc and not isinstance(exc, (Stop, ApiError)):
                job.halt(f"unexpected {type(exc).__name__}: {exc}")
                raise exc
    except KeyboardInterrupt:
        job.halt("interrupted (Ctrl-C); finishing calls in flight")
    finally:
        pool.shutdown(wait=True, cancel_futures=True)
        with job.db_lock:
            con.execute("UPDATE transcribe_runs SET finished_at=?, spent_usd=?, calls=?, note=?, flex_calls=?, std_calls=? "
                        "WHERE run_id=?", (now_iso(), budget.spent, budget.calls, job.stop_reason or "finished",
                                           job.flex_calls, job.std_calls, run_id))
            con.commit()
            n = write_manifest(con, args.out)
    log(f"run {run_id} {'stopped: ' + job.stop_reason if job.stop_reason else 'finished'}; spent ${budget.spent:.4f} in "
        f"{budget.calls} calls; manifest {n} files → {args.out / 'manifest.tsv'}")
    return 1 if job.stop_reason and "max-usd" not in job.stop_reason else 0


# ---------------------------------------------------------------- status / review / register

def cmd_status(args) -> int:
    con = connect_ro(args.db)
    if not has_table(con, "transcribe_parts"):
        print("no transcribe tables yet (nothing has run)")
        return 0
    v = {r["status"]: r["n"] for r in con.execute("SELECT status, COUNT(*) n FROM transcribe_videos GROUP BY status")}
    reg = con.execute("SELECT COUNT(*) FROM transcribe_videos WHERE registered_at IS NOT NULL").fetchone()[0]
    print("talks     " + " | ".join(f"{k} {n}" for k, n in sorted(v.items())) + f" | registered {reg}")
    for r in con.execute("""SELECT part, COUNT(*) n, SUM(status='ok') ok, SUM(status='empty') em, SUM(status='failed') f,
                              SUM(status='pending') p, SUM(usd) usd FROM transcribe_parts GROUP BY part"""):
        print(f"{r['part']:<9} parts {r['n']} | ok {r['ok']} | empty {r['em']} | failed {r['f']} | pending {r['p']} | ${r['usd'] or 0:.4f}")
    # usd is what was billed (Flex replies at FLEX_X); std_usd what the same tokens cost at the standard price (a database
    # from before 2026-11-28 has no std_usd: everything there was billed at the standard price)
    has_std = "std_usd" in {r[1] for r in con.execute("PRAGMA table_info(transcribe_parts)")}
    std_col = "COALESCE(std_usd, usd)" if has_std else "usd"
    o = con.execute(f"""SELECT SUM(usd) usd, SUM({std_col}) std, SUM(end - start) sec, SUM(audio_tok) au, SUM(in_tok) it,
                        SUM(out_tok) ot FROM transcribe_parts WHERE part='orig' AND status IN ('ok','empty')""").fetchone()
    if o["sec"]:
        h = o["sec"] / 3600
        flex = o["std"] and o["usd"] < o["std"] - 1e-9
        tier = (f"billed, part Flex; ${o['std'] / h:.4f}/hour at the standard price, constant {USD_PER_HOUR_TRANSCRIPT} "
                f"standard / {USD_PER_HOUR_TRANSCRIPT * FLEX_X:g} Flex") if flex else f"constant {USD_PER_HOUR_TRANSCRIPT}"
        print(f"measured  transcript ${o['usd'] / h:.4f}/hour over {h:.1f} h ({tier}); "
              f"per hour: audio {o['au'] / h:,.0f}, other in {o['it'] / h:,.0f}, out {o['ot'] / h:,.0f} tokens")
        for r in con.execute(f"""SELECT p.part, SUM(p.usd) usd, SUM(p.std) std, SUM(t.minutes) / 60.0 h FROM
                                  (SELECT video_id, part, SUM(usd) usd, SUM({std_col}) std FROM transcribe_parts
                                   WHERE part != 'orig' GROUP BY 1, 2) p
                                  JOIN transcribe_videos t ON t.video_id = p.video_id WHERE t.status='done' GROUP BY 1"""):
            if r["h"]:
                std = f", ${r['std'] / r['h']:.4f}/hour at the standard price" if r["usd"] < r["std"] - 1e-9 else ""
                print(f"measured  translation {r['part']} ${r['usd'] / r['h']:.4f}/hour over {r['h']:.1f} h "
                      f"(constant {USD_PER_HOUR_TRANSLATION}{std})")
    rcols = {r[1] for r in con.execute("PRAGMA table_info(transcribe_runs)")}
    extra = ", flex, project, flex_calls, std_calls" if "flex_calls" in rcols else ""
    runs = con.execute(f"SELECT run_id, spent_usd, calls, note{extra} FROM transcribe_runs ORDER BY run_id DESC LIMIT 5").fetchall()
    for r in runs:
        tier = ""
        if extra and r["flex"]:
            tier = f", Flex asked: {r['flex_calls'] or 0} billed Flex, {r['std_calls'] or 0} at the standard price"
        proj = f", project {r['project']}" if extra and r["project"] else ""
        print(f"run {r['run_id']}: ${r['spent_usd'] or 0:.4f}, {r['calls']} calls{tier}{proj}, {r['note'] or 'running?'}")
    for r in con.execute("SELECT video_id, part, start, error FROM transcribe_parts WHERE status='failed' LIMIT 10"):
        print(f"  failed {r['video_id']} {r['part']} @{r['start']}: {r['error']}")
    return 0


def cmd_review(args) -> int:
    con = connect_ro(args.db)
    if not has_table(con, "transcribe_videos"):
        print("nothing to review")
        return 0
    rows = con.execute("""SELECT t.*, v.title, COALESCE(c.api_title, c.name) channel FROM transcribe_videos t
                          LEFT JOIN videos v ON v.video_id=t.video_id LEFT JOIN channels c ON c.channel_id=v.channel_id
                          WHERE t.status='done' AND t.registered_at IS NULL ORDER BY t.video_id""").fetchall()
    out = [f"# 字幕审阅 {now_iso()}\n", f"{len(rows)} talks done, not registered yet. Excerpts: start, middle, end. "
           "AI-made; check that the transcript is what is said and the translations add nothing.\n"]
    for r in rows:
        sub = json.loads((args.out / "r2" / "subs" / r["video_id"] / f"{r['lang']}.json").read_text(encoding="utf-8"))
        trs = {}
        for t in (r["targets"] or "").split(","):
            p = args.out / "r2" / "tr" / r["video_id"] / f"{t}.json"
            if t and p.exists():
                trs[t] = json.loads(p.read_text(encoding="utf-8"))["lines"]
        warns = [w for (w,) in con.execute("SELECT warn FROM transcribe_parts WHERE video_id=? AND warn IS NOT NULL",
                                           (r["video_id"],))]
        usd = con.execute("SELECT SUM(usd) FROM transcribe_parts WHERE video_id=?", (r["video_id"],)).fetchone()[0] or 0
        out.append(f"\n## {r['title']}\n\n`{r['video_id']}` · {r['channel']} · {r['minutes']:.0f} min · {r['lang']} · "
                   f"{r['n_lines']} lines · ${usd:.4f} · https://www.youtube.com/watch?v={r['video_id']}\n")
        if warns:
            out.append("\n> " + " / ".join(warns) + "\n")
        lines = sub["lines"]
        heads = ["time", r["lang"], *trs]
        out.append("\n| " + " | ".join(heads) + " |\n|" + "---|" * len(heads) + "\n")
        n = len(lines)
        for start in sorted({0, max(0, n // 2 - 3), max(0, n - 6)}):
            for i in range(start, min(n, start + 6)):
                cells = [fmt_ts(lines[i]["s"] / 1000), lines[i]["t"], *(trs[t][i]["t"] for t in trs)]
                out.append("| " + " | ".join(c.replace("|", "/") for c in cells) + " |\n")
    path = args.out / f"review-{datetime.now().strftime('%Y%m%d-%H%M%S')}.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(out), encoding="utf-8")
    print(f"review file → {path} ({len(rows)} talks)")
    return 0


def cmd_register(args) -> int:
    """After review: write data/subs/<id>/<lang>.json.gz + a subtitles row (kind 'ai') and translations rows, which
    export_d1.py turns into videos.sub_langs and r2_manifest.txt. A manual track already in the DB is never replaced."""
    con = db.connect(args.db)
    migrate(con)
    q = "SELECT * FROM transcribe_videos WHERE status='done' AND registered_at IS NULL"
    p: list = []
    if args.video:
        q += f" AND video_id IN ({','.join('?' * len(args.video))})"
        p += args.video
    n = 0
    subs_dir = args.db.parent / "subs"
    for r in con.execute(q, p).fetchall():
        vid, lang = r["video_id"], r["lang"]
        doc = json.loads((args.out / "r2" / "subs" / vid / f"{lang}.json").read_text(encoding="utf-8"))
        ex = con.execute("SELECT kind, is_auto FROM subtitles WHERE video_id=? AND lang=? AND status='ok'", (vid, lang)).fetchone()
        if ex and (ex["kind"] == "manual" or ex["is_auto"] == 0):
            print(f"  {vid}: a manual {lang} track exists; transcript not registered (translations still are)")
        else:
            gz = subs_dir / vid / f"{lang}.json.gz"
            write_subs_gz(gz, doc)
            try:
                rel = str(gz.resolve().relative_to(db.ROOT))
            except ValueError:
                rel = str(gz.resolve())
            con.execute("INSERT OR REPLACE INTO subtitles (video_id, lang, is_auto, path, n_lines, chars, status, error, "
                        "fetched_at, kind) VALUES (?,?,1,?,?,?,'ok',NULL,?,'ai')",
                        (vid, lang, rel, len(doc["lines"]), sum(len(x["t"]) for x in doc["lines"]), now_iso()))
        for key in json.loads(r["files"] or "[]"):
            if key.startswith("tr/"):
                dst = key.rsplit("/", 1)[1][:-len(".json")]
                path = (args.out / "r2" / key).resolve()
                try:
                    rel = str(path.relative_to(db.ROOT))
                except ValueError:
                    rel = str(path)
                con.execute("INSERT OR REPLACE INTO translations (video_id, lang, model, path, created_at) VALUES (?,?,?,?,?)",
                            (vid, dst, f"vertex:{r['model']}", rel, now_iso()))
        con.execute("UPDATE transcribe_videos SET registered_at=? WHERE video_id=?", (now_iso(), vid))
        con.commit()
        n += 1
    print(f"registered {n} talks; next: python3 pipeline/export_d1.py, then upload site/seed/r2_manifest.txt "
          f"(or {args.out / 'manifest.tsv'})")
    return 0


# ---------------------------------------------------------------- main

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = ap.add_mutually_exclusive_group(required=True)
    for m in ("pick", "estimate", "dry-run", "run", "status", "review", "register"):
        mode.add_argument(f"--{m}", action="store_true")
    ap.add_argument("--db", type=Path, default=db.DB_PATH)
    ap.add_argument("--out", type=Path, default=OUT_DIR)
    ap.add_argument("--glossary-dir", type=Path)
    ap.add_argument("--hours", type=float, help="--pick: hours of talks to choose (--estimate without a pick list too)")
    ap.add_argument("--prompt-version", default="v2", help="labels to pick from (default v2)")
    ap.add_argument("--per-channel", type=int, default=15)
    ap.add_argument("--min-minutes", type=int, default=20)
    ap.add_argument("--max-minutes", type=int, default=120)
    ap.add_argument("--include-restricted", action="store_true", help="also pick talks labelled restricted (need empowerment)")
    ap.add_argument("--include-done", action="store_true", help="--pick: also talks already in transcribe_videos")
    ap.add_argument("--show", type=int, default=40, help="--pick: rows to print")
    ap.add_argument("--avg-minutes", type=float, default=60, help="--estimate --hours without a pick list")
    ap.add_argument("--pick-file", type=Path, help="default: the newest picks/pick-*.tsv")
    ap.add_argument("--limit", type=int, help="only the first N talks of the pick list")
    ap.add_argument("--targets", default=",".join(TARGETS), help="translation languages (default zh,en)")
    ap.add_argument("--segment-minutes", type=int, default=SEGMENT_MIN)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--gcp-project", help=f"the paid project the calls go to (default env {PROJECT_ENV}; never "
                                          f"{TRIAL_PROJECT_ENV} unless --use-trial-project)")
    ap.add_argument("--use-trial-project", action="store_true",
                    help=f"allow {TRIAL_PROJECT_ENV}, the trial-credit project (or a project on its billing account)")
    ap.add_argument("--billing-account", help=f"--run: refuse unless the project is on this billing account "
                                              f"(default env {BILLING_ENV})")
    ap.add_argument("--skip-billing-check", action="store_true",
                    help="--run: do not read the project's billing account first (Cloud Billing API)")
    ap.add_argument("--flex", action="store_true",
                    help="Flex PayGo: half price, replies may take minutes; global endpoint, Flash-Lite models only")
    ap.add_argument("--location", default="global")
    ap.add_argument("--price-in", type=float, help="USD per 1M text/video input tokens")
    ap.add_argument("--price-audio", type=float, help="USD per 1M audio input tokens")
    ap.add_argument("--price-out", type=float, help="USD per 1M output tokens (thinking included)")
    ap.add_argument("--max-usd", type=float, help="--run: required ceiling for this run")
    ap.add_argument("--concurrency", type=int, default=4, help="talks processed at the same time")
    ap.add_argument("--retry-failed", action="store_true", help="--run: give failed segments and talks another go")
    ap.add_argument("--video", action="append", help="--register: only these video ids")
    args = ap.parse_args(argv)
    args.targets = [t.strip() for t in args.targets.split(",") if t.strip()]
    if args.pick:
        if not args.hours:
            ap.error("--pick needs --hours N")
        return cmd_pick(args)
    if args.estimate:
        return cmd_estimate(args)
    if args.dry_run:
        return cmd_dry_run(args)
    if args.run:
        return cmd_run(args)
    if args.status:
        return cmd_status(args)
    if args.review:
        return cmd_review(args)
    return cmd_register(args)


if __name__ == "__main__":
    sys.exit(main())
