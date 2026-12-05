#!/usr/bin/env python3
"""subs_eval.py — the per-language quality test of AI transcripts: the clips of eval-set.tsv (10-minute windows, 30 per
spoken language), transcribed exactly as transcribe.py does it, stored, measured, and laid out for a native reviewer.

  python3 pipeline/subs_eval.py estimate --langs zh,th                          # free: clips, hours, expected, worst case
  python3 pipeline/subs_eval.py dry-run  --langs zh,th                          # free: request bodies only, nothing sent
  python3 pipeline/subs_eval.py run --langs zh,en,th,vi,ko,ja --flex --max-usd 6 --gcp-project P   # PAID (Vertex)
  python3 pipeline/subs_eval.py sheets   --langs zh,th                          # free: review sheets from stored outputs
  python3 pipeline/subs_eval.py status

`run` refuses unless --max-usd covers the worst case of every clip still to do (each at its output limit), reserves each
call's worst case before sending it and settles it from usageMetadata (transcribe.py's Budget and Job, unchanged): the
same money gate, the same project rule (never the trial-credit project without --use-trial-project) and billing check,
--flex for half price. A stopped run continues where it stopped; finished clips are never paid for again. One model per
output directory (pilot/eval/<model>/), so models can be compared side by side (--model).

What it writes (data/translate-launch/pilot/eval/<model>/):
  state.db                     transcribe.py's tables for these clips + a snapshot of their videos/channels/labels rows
  raw/<video>/orig-…txt        every model reply, as transcribe.py keeps them
  clips/<lang>/<nn>-<video>.json   the clip's transcript (merged lines, absolute ms) and its automatic measures
  sheets/review-<lang>.html    per clip: links, automatic measures and flags, the 2-minute scoring excerpt, the whole
                               transcript, and the score fields (kept in the browser; "Download scores" saves a TSV)
  sheets/scores-<lang>.tsv     the same score columns, blank, for a spreadsheet
  sheets/summary.tsv           one row per language: clips, failures, medians

Automatic measures (no reference needed): lines per minute (merged, and the model's own), letters per minute, empty
replies (NO SPEECH), loops and other failed checks, refusals (RECITATION or a filter), timestamp sanity (repaired
timestamps, longest gap, first and last line against the window, relative/absolute clock), the language the model
reported, the script check, glossary terms heard and the label's teachers heard. The human scores (eval-set.md): error
rate on the excerpt, names and terms right of total, invented lines, timestamp drift. Stdlib only.
"""
from __future__ import annotations

import argparse
import csv
import html
import json
import re
import sqlite3
import statistics
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import glossary as gloss  # noqa: E402
import transcribe as tx  # noqa: E402

LAUNCH_DIR = db.DATA / "translate-launch"
MODEL = "gemini-3.5-flash-lite"
CER_LANGS = {"zh", "zh-Hant", "ja", "th", "km", "my", "si", "bo", "lo"}   # eval-set.md: character error rate; others WER
HUMAN_COLS = ["excerpt_errors", "excerpt_ref_len", "error_rate", "terms_right", "terms_total", "invented_lines",
              "invented_run3", "omissions", "drift_median_s", "drift_max_s", "drift_grows", "audio", "interpreter",
              "chanting", "notes"]
HUMAN_HELP = {
    "excerpt_errors": "substitutions + deletions + insertions in the 2-minute excerpt, against your corrected reference",
    "excerpt_ref_len": "characters (CER languages, no spaces or punctuation) or words (WER languages) in the reference",
    "error_rate": "errors ÷ reference length",
    "terms_right": "names, places, texts and Dharma terms spelled as the glossary spells them (whole clip)",
    "terms_total": "all such names and terms spoken",
    "invented_lines": "lines with no matching speech (whole clip)",
    "invented_run3": "y if 3 or more invented lines follow each other (the clip fails)",
    "omissions": "stretches of speech with no line (count)",
    "drift_median_s": "|AI start − real start| over 5 lines spread through the clip: median, seconds",
    "drift_max_s": "the largest of those 5",
    "drift_grows": "y if the drift grows towards the end",
    "audio": "clean / room / poor",
    "interpreter": "y if an interpreter or a second language is heard",
    "chanting": "y if there is chanting",
    "notes": "anything else (blocked, nothing returned, wrong language …)",
}


def now_iso() -> str:
    return db.now_iso()


# ---------------------------------------------------------------- the eval set

def read_set(path: Path, langs: list[str] | None, nums: set[int] | None = None, limit: int | None = None) -> list[dict]:
    with path.open(encoding="utf-8") as f:
        rows = [r for r in csv.DictReader(f, delimiter="\t") if r.get("video_id")]
    out, per = [], Counter()
    for r in rows:
        if langs and r["lang"] not in langs:
            continue
        n = int(r["n"])
        if nums and n not in nums:
            continue
        if limit and per[r["lang"]] >= limit:
            continue
        per[r["lang"]] += 1
        a = int(r["start_sec"])
        b = int(tx.parse_ts(r["end"]) or a + 600)
        out.append({**r, "n": n, "a": a, "b": b, "ex_a": int(tx.parse_ts(r["excerpt_start"]) or a + 240),
                    "ex_b": int(tx.parse_ts(r["excerpt_end"]) or a + 360)})
    return out


def clip_key(c: dict) -> str:
    return f"{c['n']:02d}-{c['video_id']}"


def clip_path(out: Path, c: dict) -> Path:
    return out / "clips" / c["lang"] / f"{clip_key(c)}.json"


# ---------------------------------------------------------------- state database: transcribe.py's tables + a snapshot

def open_state(out: Path, src_db: Path, ids: list[str]) -> sqlite3.Connection:
    """out/state.db: transcribe.py's tables, and copies of the clips' videos, channels and labels rows, so Job reads
    the same video info transcribe.py would and the main database is only read (it may be busy with other work)."""
    out.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(f"{(out / 'state.db').resolve().as_uri()}", uri=True, timeout=60, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    tx.migrate(con)
    con.execute("ATTACH DATABASE ? AS src", (f"{src_db.resolve().as_uri()}?mode=ro",))
    for table in ("videos", "channels", "labels"):
        if not tx.has_table(con, table):
            con.execute(f"CREATE TABLE main.{table} AS SELECT * FROM src.{table} WHERE 0")
    for i in range(0, len(ids), 400):
        part = ids[i:i + 400]
        ph = ",".join("?" * len(part))
        con.execute(f"INSERT INTO main.videos SELECT * FROM src.videos WHERE video_id IN ({ph}) "
                    f"AND video_id NOT IN (SELECT video_id FROM main.videos)", part)
        con.execute(f"INSERT INTO main.labels SELECT * FROM src.labels WHERE video_id IN ({ph}) "
                    f"AND video_id NOT IN (SELECT video_id FROM main.labels)", part)
    con.execute("INSERT INTO main.channels SELECT * FROM src.channels WHERE channel_id IN (SELECT channel_id FROM "
                "main.videos) AND channel_id NOT IN (SELECT channel_id FROM main.channels)")
    con.commit()
    con.execute("DETACH DATABASE src")
    return con


def job_args(args) -> argparse.Namespace:
    return argparse.Namespace(model=args.model, out=args.out, flex=args.flex, segment_minutes=tx.SEGMENT_MIN,
                              pick_file=None, targets=[])


def clip_worst(prices: tx.Prices, c: dict) -> float:
    sec = c["b"] - c["a"]
    return prices.worst_transcript(sec, tx.transcript_max_out(sec, c["lang"]))


def needs_call(con, c: dict) -> bool:
    """A part of the clip still to transcribe (or none started). A clip whose parts all ended, ok or failed, is not
    paid for again."""
    rows = con.execute("SELECT status FROM transcribe_parts WHERE video_id=? AND part='orig' AND start>=? AND end<=?",
                       (c["video_id"], c["a"], c["b"])).fetchall()
    return not rows or any(r["status"] == "pending" for r in rows)


def todo(con, clips: list[dict], out: Path) -> list[dict]:
    """Clips still to call, and clips transcribed but not written out yet (stopped in between: no call needed)."""
    return [c for c in clips if needs_call(con, c) or not clip_path(out, c).exists()]


# ---------------------------------------------------------------- one clip

def run_clip(job: tx.Job, c: dict) -> None:
    if job.stop.is_set():
        return
    vid = c["video_id"]
    v = job.video_info(vid)
    if not v or not v["duration_sec"]:
        tx.log(f"{vid}: not in the snapshot; skipped")
        return
    b = min(c["b"], int(v["duration_sec"]))
    job.w("INSERT OR IGNORE INTO transcribe_parts (video_id, part, start, end, updated_at) VALUES (?,?,?,?,?)",
          (vid, "orig", c["a"], b, now_iso()))
    try:
        for r in job.q("SELECT start, end, attempts FROM transcribe_parts WHERE video_id=? AND part='orig' AND "
                       "status='pending' AND start>=? AND end<=? ORDER BY start", (vid, c["a"], b)):
            job.do_transcript_segment(v, r["start"], r["end"], r["attempts"])
    except tx.Stop:
        return
    write_clip(job.con, job.out, c, v, job.gl, job.db_lock)


def write_clip(con, out: Path, c: dict, v: dict, gl, lock=None) -> dict | None:
    """Collect the clip's parts into its output file with the automatic measures. None while a part is pending."""
    def q(sql, p=()):
        if lock:
            with lock:
                return con.execute(sql, p).fetchall()
        return con.execute(sql, p).fetchall()
    rows = q("SELECT start, end, status, attempts, lang, lines, ts_mode, warn, error, usd, std_usd, traffic, model "
             "FROM transcribe_parts WHERE video_id=? AND part='orig' AND start>=? AND end<=? ORDER BY start",
             (c["video_id"], c["a"], c["b"]))
    if not rows or any(r["status"] == "pending" for r in rows):
        return None
    segs = [json.loads(r["lines"] or "[]") if r["status"] in ("ok", "empty") else [] for r in rows]
    end = rows[-1]["end"]
    lines = tx.stitch(segs, end * 1000) if any(segs) else []
    errors = [r["error"] for r in rows if r["status"] == "failed" and r["error"]]
    status = ("blocked" if any(e.startswith(tx.BLOCKED_ERR) for e in errors) else "failed") if errors else \
        ("empty" if not lines else "ok")
    doc = {"lang": c["lang"], "n": c["n"], "video_id": c["video_id"], "title": c.get("title"), "channel": c.get("channel"),
           "licence": c.get("licence"), "content_type": c.get("content_type"), "interpreted": c.get("interpreted"),
           "start": c["a"], "end": end, "excerpt": [c["ex_a"], c["ex_b"]], "url": f"https://www.youtube.com/watch?v="
           f"{c['video_id']}&t={c['a']}s", "model": rows[-1]["model"], "flex_billed": any(r["traffic"] == tx.FLEX_TRAFFIC
                                                                                       for r in rows),
           "status": status, "errors": errors, "warnings": [r["warn"] for r in rows if r["warn"]],
           "reported_lang": Counter(r["lang"] for r in rows if r["lang"]).most_common(1)[0][0] if any(r["lang"] for r in rows) else None,
           "ts_mode": sorted({r["ts_mode"] for r in rows if r["ts_mode"]}), "parts": len(rows),
           "attempts": sum(r["attempts"] or 0 for r in rows), "usd": sum(r["usd"] or 0 for r in rows),
           "model_lines": sum(len(s) for s in segs), "lines": lines, "created_at": now_iso()}
    doc["auto"] = measures(doc, v, gl)
    tx.write_json(clip_path(out, c), doc)
    return doc


# ---------------------------------------------------------------- automatic measures

LETTER = re.compile(r"[^\W\d_]")
REPAIRED = re.compile(r"repaired (\d+) timestamps")


def measures(doc: dict, v: dict | None, gl) -> dict:
    lines = doc["lines"]
    a, b = doc["start"], doc["end"]
    minutes = max((b - a) / 60, 1e-9)
    texts = [x["t"] for x in lines]
    text = " ".join(texts)
    m = {"minutes": round(minutes, 2), "lines": len(lines), "lines_per_min": round(len(lines) / minutes, 1),
         "model_lines_per_min": round(doc["model_lines"] / minutes, 1),
         "letters_per_min": round(len(LETTER.findall(text)) / minutes), "usd": round(doc["usd"], 5)}
    starts = [x["s"] / 1000 for x in lines]
    m["first_line_s"] = round(starts[0] - a, 1) if starts else None
    m["last_line_gap_s"] = round(b - starts[-1], 1) if starts else None
    gaps = [y - x for x, y in zip(starts, starts[1:])]
    m["max_gap_s"] = round(max(gaps), 1) if gaps else None
    m["monotonic"] = all(g >= 0 for g in gaps)
    m["inside_window"] = all(a - tx.TS_SLACK <= s <= b + tx.TS_SLACK for s in starts)
    m["repaired_ts"] = sum(int(x.group(1)) for w in doc["warnings"] for x in REPAIRED.finditer(w))
    m["script_problem"] = tx.script_check(texts, doc["lang"], simplified=False) if texts else None
    rep = tx.canon(doc.get("reported_lang"))
    m["lang_mismatch"] = bool(rep and rep not in ("und",) and tx.canon(rep) != tx.canon(doc["lang"])
                              and {tx.canon(rep), tx.canon(doc["lang"])} != {"zh", "zh-Hant"})
    hits = gl.hints(text, 60) if gl and text else []
    m["glossary_hits"] = len(hits)
    m["glossary_terms"] = [h.get("en") or h.get("zh") or h["slug"] for h in hits[:25]]
    teachers = [t for t in ((v or {}).get("lab") or {}).get("teachers") or [] if isinstance(t, str)]
    heard, missed = [], []
    hay = gloss.norm_key(text)
    for t in teachers[:6]:
        slug = gl.resolve("teachers", t) if gl else None
        names = {t, *((gl.names("teacher", slug).values()) if gl and slug else ()), *((gl.aliases("teacher", slug)) if gl and slug else ())}
        keys = {gloss.norm_key(x) for x in names if isinstance(x, str) and len(gloss.norm_key(x)) >= 3}
        (heard if any(k in hay for k in keys) else missed).append(t)
    m["teachers_heard"], m["teachers_not_heard"] = heard, missed
    flags = []
    if doc["status"] == "blocked":
        flags.append("refused by the model")
    elif doc["status"] == "failed":
        loops = [e for e in doc["errors"] if "repeated" in e]
        flags.append("loop" if loops else "failed: " + (doc["errors"][0][:80] if doc["errors"] else "?"))
    elif doc["status"] == "empty":
        flags.append("no speech returned")
    if lines and m["lines_per_min"] < 2:
        flags.append(f"few lines ({m['lines_per_min']}/min)")
    if m["repaired_ts"]:
        flags.append(f"{m['repaired_ts']} timestamps repaired")
    if m["max_gap_s"] and m["max_gap_s"] >= 60:
        flags.append(f"{m['max_gap_s']:.0f} s without a line")
    if m["last_line_gap_s"] and m["last_line_gap_s"] >= 90:
        flags.append(f"last line {m['last_line_gap_s']:.0f} s before the end")
    if not m["inside_window"]:
        flags.append("a line outside the window")
    if m["script_problem"]:
        flags.append(m["script_problem"])
    if m["lang_mismatch"]:
        flags.append(f"model says {doc['reported_lang']}")
    if "relative" in doc["ts_mode"]:
        flags.append("model counted from the clip start (shifted back)")
    m["flags"] = flags
    return m


def flag_outliers(docs: list[dict]) -> None:
    """Within a language: letters per minute far from the median (too few = omissions, too many = invention)."""
    vals = [d["auto"]["letters_per_min"] for d in docs if d["status"] == "ok"]
    if len(vals) < 4:
        return
    med = statistics.median(vals)
    for d in docs:
        x = d["auto"]["letters_per_min"]
        if d["status"] == "ok" and med and (x < 0.5 * med or x > 1.8 * med):
            d["auto"]["flags"].append(f"letters/min {x} vs language median {med:.0f}")


# ---------------------------------------------------------------- commands

def setup(args, clips: list[dict]) -> sqlite3.Connection:
    return open_state(args.out, args.db, sorted({c["video_id"] for c in clips}))


def cmd_estimate(args) -> int:
    clips = read_set(args.eval_set, args.langs, args.nums, args.limit)
    con = setup(args, clips)
    prices = tx.resolve_prices(args)
    err = tx.flex_problem(args)
    if err or prices is None:
        print(err or f"no prices for {args.model}", file=sys.stderr)
        return 2
    left = [c for c in clips if needs_call(con, c)]
    hours = sum(c["b"] - c["a"] for c in left) / 3600
    worst = sum(clip_worst(prices, c) for c in left) * prices.x
    exp = hours * tx.USD_PER_HOUR_TRANSCRIPT * prices.x
    per = Counter(c["lang"] for c in left)
    tier = "Flex PayGo" if args.flex else "standard price"
    print(f"quality test: {len(left)} of {len(clips)} clips to do ({', '.join(f'{k} {v}' for k, v in per.items())}), "
          f"{hours:.1f} h of audio, model {args.model}, {tier}")
    print(f"  expected ≈ ${exp:.2f} (${tx.USD_PER_HOUR_TRANSCRIPT}/h{' × ' + str(tx.FLEX_X) if args.flex else ''}, "
          f"retries included); worst case ${worst:.2f} (one attempt per clip at its output limit): --max-usd must be at "
          f"least this; suggested --max-usd {suggest_max(worst, exp)} so retries can finish")
    return 0


def suggest_max(worst: float, expected: float) -> float:
    """A ceiling with room for the retries the worst case (one attempt per call) leaves out."""
    return round(max(worst * 2, expected * 1.5) + 0.05, 1)


def cmd_dry_run(args) -> int:
    clips = read_set(args.eval_set, args.langs, args.nums, args.limit)
    con = setup(args, clips)
    job = tx.Job(job_args(args), con, None, tx.resolve_prices(args) or tx.Prices(0, 0, 0), None, load_gl(args))
    d = args.out / "requests" / datetime.now().strftime("%Y%m%d-%H%M%S")
    n = 0
    for c in clips:
        v = job.video_info(c["video_id"])
        if not v:
            continue
        tx.write_json(d / c["lang"] / f"{clip_key(c)}.json", job.transcript_body(v, c["a"], min(c["b"], v["duration_sec"])))
        n += 1
    print(f"dry run: {n} request bodies → {d} (nothing sent; the main database was only read)")
    return 0


def load_gl(args):
    return gloss.load(args.glossary_dir) if args.glossary_dir else gloss.load()


def cmd_run(args) -> int:
    if args.max_usd is None:
        print("run needs --max-usd (the ceiling for this run, USD)", file=sys.stderr)
        return 2
    prices = tx.resolve_prices(args)
    project, err = tx.resolve_project(args)
    err = err or tx.flex_problem(args) or (None if prices else f"no prices for {args.model}")
    if err:
        print(err, file=sys.stderr)
        return 2
    clips = read_set(args.eval_set, args.langs, args.nums, args.limit)
    con = setup(args, clips)
    left = todo(con, clips, args.out)
    calls = [c for c in left if needs_call(con, c)]
    worst = sum(clip_worst(prices, c) for c in calls) * prices.x
    print(f"quality test run: {len(calls)} of {len(clips)} clips to transcribe, worst case ${worst:.2f}, ceiling "
          f"--max-usd {args.max_usd}{', Flex PayGo' if args.flex else ''}; project {project}")
    if worst > args.max_usd:
        print(f"refused: the worst case ${worst:.2f} is above --max-usd {args.max_usd}. Nothing was sent.", file=sys.stderr)
        return 2
    vx = tx.Vertex(project, args.location, args.model, flex=bool(args.flex))
    try:
        vx.token()
    except tx.ApiError as e:
        print(str(e), file=sys.stderr)
        return 2
    err = tx.check_billing(vx, project, args) if calls else None
    if err:
        print(f"refused: {err}. Nothing was sent.", file=sys.stderr)
        return 2
    tx._log_path = args.out / "eval.log"
    run_id = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    con.execute("INSERT INTO transcribe_runs (run_id, started_at, model, max_usd, worst_usd, spent_usd, calls, flex, "
                "project, note) VALUES (?,?,?,?,?,0,0,?,?,?)",
                (run_id, now_iso(), args.model, args.max_usd, worst, int(bool(args.flex)), project, "eval running"))
    con.commit()
    budget = tx.Budget(args.max_usd)
    job = tx.Job(job_args(args), con, vx, prices, budget, load_gl(args))
    tx.log(f"eval run {run_id}: {len(left)} clips, model {args.model}{', Flex' if args.flex else ''}")
    pool = ThreadPoolExecutor(max_workers=max(1, args.concurrency))
    try:
        futs = [pool.submit(run_clip, job, c) for c in left]
        for f in futs:
            while not f.done():
                time.sleep(0.2)
            exc = f.exception()
            if exc and not isinstance(exc, (tx.Stop, tx.ApiError)):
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
    tx.log(f"eval run {run_id} {'stopped: ' + job.stop_reason if job.stop_reason else 'finished'}; spent "
           f"${budget.spent:.4f} in {budget.calls} calls")
    sheets(args, clips, con)
    return 1 if job.stop_reason and "max-usd" not in job.stop_reason else 0


def cmd_sheets(args) -> int:
    clips = read_set(args.eval_set, args.langs, args.nums, args.limit)
    con = setup(args, clips)
    sheets(args, clips, con)
    return 0


def cmd_status(args) -> int:
    clips = read_set(args.eval_set, args.langs, args.nums, args.limit)
    if not (args.out / "state.db").exists():
        print(f"nothing run yet in {args.out}")
        return 0
    con = setup(args, clips)
    by = defaultdict(Counter)
    spent = Counter()
    for c in clips:
        p = clip_path(args.out, c)
        if p.exists():
            d = json.loads(p.read_text(encoding="utf-8"))
            by[c["lang"]][d["status"]] += 1
            spent[c["lang"]] += d["usd"]
        else:
            by[c["lang"]]["to do"] += 1
    for lang, cnt in by.items():
        print(f"{lang:<4} " + " | ".join(f"{k} {v}" for k, v in sorted(cnt.items())) + f" | ${spent[lang]:.4f}")
    for r in con.execute("SELECT run_id, spent_usd, calls, note, flex, flex_calls, std_calls FROM transcribe_runs "
                         "ORDER BY run_id DESC LIMIT 5"):
        tier = f", Flex: {r['flex_calls'] or 0} billed Flex / {r['std_calls'] or 0} standard" if r["flex"] else ""
        print(f"run {r['run_id']}: ${r['spent_usd'] or 0:.4f}, {r['calls']} calls{tier}, {r['note']}")
    return 0


# ---------------------------------------------------------------- review sheets

def fmt(sec: float) -> str:
    return tx.fmt_ts(sec)


def sheets(args, clips: list[dict], con) -> None:
    """Rewrite each clip's output from the state (cheap; picks up the outlier flags) and write the sheets."""
    gl = load_gl(args)
    job = tx.Job(job_args(args), con, None, tx.Prices(0, 0, 0), None, gl)
    by_lang: dict[str, list[tuple[dict, dict | None]]] = defaultdict(list)
    for c in clips:
        doc = None
        v = job.video_info(c["video_id"])
        if v:
            doc = write_clip(con, args.out, c, v, gl)
        by_lang[c["lang"]].append((c, doc))
    d = args.out / "sheets"
    d.mkdir(parents=True, exist_ok=True)
    summary = []
    for lang, items in by_lang.items():
        docs = [x for _, x in items if x]
        flag_outliers(docs)
        for doc in docs:
            tx.write_json(args.out / "clips" / lang / f"{doc['n']:02d}-{doc['video_id']}.json", doc)
        write_tsv(d / f"scores-{lang}.tsv", lang, items)
        (d / f"review-{lang}.html").write_text(review_html(lang, items, args.model), encoding="utf-8")
        st = Counter(x["status"] for x in docs)
        ok = [x for x in docs if x["status"] == "ok"]
        med = lambda k: statistics.median(x["auto"][k] for x in ok) if ok else ""  # noqa: E731
        summary.append([lang, len(items), len(docs), st["ok"], st["empty"], st["failed"], st["blocked"],
                        med("lines_per_min"), med("letters_per_min"), sum(x["auto"]["repaired_ts"] for x in docs),
                        sum(1 for x in docs if x["auto"]["flags"]), f"{sum(x['usd'] for x in docs):.4f}"])
    with (d / "summary.tsv").open("w", encoding="utf-8") as f:
        f.write("lang\tclips\tdone\tok\tempty\tfailed\tblocked\tmedian_lines_per_min\tmedian_letters_per_min\t"
                "repaired_ts\tclips_flagged\tusd\n")
        for r in summary:
            f.write("\t".join(str(x) for x in r) + "\n")
    print(f"review sheets → {d} ({', '.join(f'{r[0]} {r[2]}/{r[1]}' for r in summary)} clips done)")


def excerpt(doc: dict) -> list[dict]:
    a, b = doc["excerpt"]
    return [x for x in doc["lines"] if a * 1000 <= x["s"] < b * 1000]


def write_tsv(path: Path, lang: str, items) -> None:
    unit = "CER" if lang in CER_LANGS else "WER"
    with path.open("w", encoding="utf-8") as f:
        f.write(f"# {lang}: score the 2-minute excerpt ({unit}) and the whole clip as eval-set.md says. One row per clip.\n")
        f.write("\t".join(["lang", "n", "video_id", "excerpt_url", "status", "auto_flags", "lines_per_min",
                           "letters_per_min", "glossary_hits", "usd", *HUMAN_COLS]) + "\n")
        for c, doc in items:
            url = f"https://www.youtube.com/watch?v={c['video_id']}&t={c['ex_a']}s"
            if doc:
                au = doc["auto"]
                auto = [doc["status"], "; ".join(au["flags"]), au["lines_per_min"], au["letters_per_min"],
                        au["glossary_hits"], f"{doc['usd']:.4f}"]
            else:
                auto = ["not run", "", "", "", "", ""]
            f.write("\t".join(str(x) for x in [lang, c["n"], c["video_id"], url, *auto, *[""] * len(HUMAN_COLS)]) + "\n")


CSS = """
:root{color-scheme:light dark;--fg:#1d1d1f;--mut:#6e6e73;--bg:#f5f5f7;--card:#fff;--line:#d2d2d7;--warn:#b25000;--bad:#c4001a;--ok:#1d7a3a}
@media(prefers-color-scheme:dark){:root{--fg:#f5f5f7;--mut:#a1a1a6;--bg:#000;--card:#1c1c1e;--line:#3a3a3c;--warn:#ff9f0a;--bad:#ff453a;--ok:#32d74b}}
body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans",sans-serif;color:var(--fg);background:var(--bg);margin:0;padding:24px}
main{max-width:980px;margin:0 auto}h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:0}
.mut{color:var(--mut)}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin:16px 0}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
.ts{font-variant-numeric:tabular-nums;color:var(--mut);white-space:nowrap;width:4.5em}
.flag{display:inline-block;border-radius:999px;padding:1px 9px;margin:2px 4px 2px 0;font-size:13px;background:color-mix(in srgb,var(--warn) 15%,transparent);color:var(--warn)}
.st-ok{color:var(--ok)}.st-failed,.st-blocked{color:var(--bad)}.st-empty{color:var(--warn)}
.score{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;margin-top:10px}
.score label{font-size:13px;color:var(--mut);display:flex;flex-direction:column;gap:2px}
.score input{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
details{margin-top:10px}summary{cursor:pointer;color:var(--mut)}a{color:inherit}
button{font:inherit;padding:7px 14px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
"""

JS = """
const KEY='dt-eval-'+document.body.dataset.sheet;
const saved=JSON.parse(localStorage.getItem(KEY)||'{}');
document.querySelectorAll('input[data-k]').forEach(i=>{const k=i.dataset.clip+'|'+i.dataset.k;if(saved[k])i.value=saved[k];
 i.addEventListener('input',()=>{saved[k]=i.value;localStorage.setItem(KEY,JSON.stringify(saved))})});
document.getElementById('dl').onclick=()=>{const cols=JSON.parse(document.body.dataset.cols);
 const rows=[['lang','n','video_id',...cols].join('\\t')];
 document.querySelectorAll('section[data-clip]').forEach(s=>{const c=s.dataset.clip;
  rows.push([document.body.dataset.lang,s.dataset.n,c,...cols.map(k=>(saved[c+'|'+k]||'').replace(/[\\t\\n]/g,' '))].join('\\t'))});
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([rows.join('\\n')+'\\n'],{type:'text/tab-separated-values'}));
 a.download='scores-'+document.body.dataset.lang+'.tsv';a.click()};
"""


def review_html(lang: str, items, model: str) -> str:
    e = html.escape
    unit = "character error rate (CER)" if lang in CER_LANGS else "word error rate (WER)"
    docs = [d for _, d in items if d]
    st = Counter(d["status"] for d in docs)
    parts = [f"<!doctype html><html lang='en'><meta charset='utf-8'><meta name='viewport' content='width=device-width,"
             f"initial-scale=1'><title>Transcript test · {e(lang)}</title><style>{CSS}</style>"
             f"<body data-sheet='{e(lang)}-{e(model)}' data-lang='{e(lang)}' data-cols='{e(json.dumps(HUMAN_COLS))}'><main>",
             f"<h1>AI transcript test · {e(lang)}</h1><p class='mut'>{len(items)} clips of 10 minutes · model {e(model)} · "
             f"{st['ok']} ok, {st['empty']} empty, {st['failed']} failed, {st['blocked']} refused, "
             f"{len(items) - len(docs)} not run · internal: these transcripts are not published.</p>",
             f"<div class='card'><b>How to score</b> (eval-set.md). Listen to each clip with its transcript open. "
             f"<b>1.</b> Correct the 2-minute excerpt into a reference and count substitutions, deletions and insertions: "
             f"{unit}. <b>2.</b> Names and terms over the whole clip: right ÷ total, spelled as the glossary spells them. "
             f"<b>3.</b> Invented lines (no matching speech); 3 in a row fails the clip. <b>4.</b> Timestamp drift on 5 "
             f"lines. Your entries stay in this browser; <button id='dl'>Download scores (TSV)</button></div>"]
    for c, d in items:
        cid = e(c["video_id"])
        head = (f"<h2>{c['n']}. {e(c.get('title') or '')}</h2><div class='mut'>{e(c.get('channel') or '')} · "
                f"{e(c.get('content_type') or '')} · licence {e(c.get('licence') or '')}"
                f"{' · interpreted' if c.get('interpreted') == 'yes' else ''} · clip "
                f"<a href='https://www.youtube.com/watch?v={cid}&t={c['a']}s' target='_blank'>{fmt(c['a'])}–{fmt(c['b'])}</a>"
                f" · excerpt <a href='https://www.youtube.com/watch?v={cid}&t={c['ex_a']}s' target='_blank'>"
                f"{fmt(c['ex_a'])}–{fmt(c['ex_b'])}</a></div>")
        if not d:
            parts.append(f"<section class='card' data-clip='{cid}' data-n='{c['n']}'>{head}<p class='mut'>Not run yet.</p>"
                         + score_fields(cid) + "</section>")
            continue
        au = d["auto"]
        flags = "".join(f"<span class='flag'>{e(f)}</span>" for f in au["flags"]) or "<span class='mut'>no flags</span>"
        auto = (f"<p><b class='st-{e(d['status'])}'>{e(d['status'])}</b> · {au['lines']} lines "
                f"({au['lines_per_min']}/min; model {au['model_lines_per_min']}/min) · {au['letters_per_min']} letters/min"
                f" · glossary terms {au['glossary_hits']} · teachers heard {len(au['teachers_heard'])}/"
                f"{len(au['teachers_heard']) + len(au['teachers_not_heard'])} · ${d['usd']:.4f}</p><div>{flags}</div>")
        if au["glossary_terms"]:
            auto += f"<p class='mut'>Terms heard: {e(', '.join(au['glossary_terms']))}</p>"
        if d["errors"]:
            auto += f"<p class='mut'>Errors: {e(' / '.join(d['errors']))}</p>"
        ex = excerpt(d)
        ex_rows = "".join(f"<tr><td class='ts'>{fmt(x['s'] / 1000)}</td><td>{e(x['t'])}</td></tr>" for x in ex) or \
            "<tr><td colspan=2 class='mut'>no lines in the excerpt</td></tr>"
        full = "".join(f"<tr><td class='ts'>{fmt(x['s'] / 1000)}</td><td>{e(x['t'])}</td></tr>" for x in d["lines"])
        parts.append(f"<section class='card' data-clip='{cid}' data-n='{c['n']}'>{head}{auto}"
                     f"<h3>Scoring excerpt {fmt(c['ex_a'])}–{fmt(c['ex_b'])}</h3><table>{ex_rows}</table>"
                     f"{score_fields(cid)}<details><summary>Whole clip transcript ({len(d['lines'])} lines)</summary>"
                     f"<table>{full}</table></details></section>")
    parts.append(f"</main><script>{JS}</script></body></html>")
    return "".join(parts)


def score_fields(cid: str) -> str:
    return "<div class='score'>" + "".join(
        f"<label title='{html.escape(HUMAN_HELP[k])}'>{html.escape(k.replace('_', ' '))}"
        f"<input data-clip='{cid}' data-k='{k}' placeholder='{html.escape(HUMAN_HELP[k][:38])}'></label>"
        for k in HUMAN_COLS) + "</div>"


# ---------------------------------------------------------------- main

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["estimate", "dry-run", "run", "sheets", "status"])
    ap.add_argument("--langs", help="spoken languages of the eval set (default: all ten)")
    ap.add_argument("--n", help="only these clip numbers, e.g. 1,2,3")
    ap.add_argument("--limit", type=int, help="at most N clips per language")
    ap.add_argument("--eval-set", type=Path, default=LAUNCH_DIR / "eval-set.tsv")
    ap.add_argument("--out", type=Path, help="default data/translate-launch/pilot/eval/<model>")
    ap.add_argument("--db", type=Path, default=db.DB_PATH, help="read only (a snapshot of the clips' rows is taken)")
    ap.add_argument("--glossary-dir", type=Path)
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--flex", action="store_true", help="Flex PayGo: half price (transcribe.py --flex)")
    ap.add_argument("--max-usd", type=float, help="run: required ceiling")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--gcp-project")
    ap.add_argument("--use-trial-project", action="store_true")
    ap.add_argument("--billing-account")
    ap.add_argument("--skip-billing-check", action="store_true")
    ap.add_argument("--location", default="global")
    ap.add_argument("--price-in", type=float)
    ap.add_argument("--price-audio", type=float)
    ap.add_argument("--price-out", type=float)
    args = ap.parse_args(argv)
    args.langs = [x.strip() for x in args.langs.split(",")] if args.langs else None
    args.nums = {int(x) for x in args.n.split(",")} if args.n else None
    args.out = args.out or (args.eval_set.parent / "pilot" / "eval" / args.model)
    return {"estimate": cmd_estimate, "dry-run": cmd_dry_run, "run": cmd_run, "sheets": cmd_sheets,
            "status": cmd_status}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
