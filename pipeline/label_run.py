#!/usr/bin/env python3
"""label_run.py — rolling driver for the full-library v2 labelling run (plan 2026-11-17 §1.2). Python 3.14 stdlib.

Loop until nothing is left to label and nothing is in flight:
  collect ended jobs                  label_batch.collect_once  (the --collect code path)
  stop checks on newly collected jobs (below)
  spent    = actual cost of every collected batch in label_batches (all prompt versions: measuring, A/B included)
  headroom = --max-usd - spent - worst case of every batch not yet collected
  while the next job fits: submit it  label_batch.submit_planned (the --submit code path and its one money guard)
  sleep --interval (300 s) in short naps, so a laptop that slept carries on when it wakes
One job = --requests-per-job (10,000) requests x --per-request (10) videos, in the real priority order (core, major,
listed, watch). When nothing is in flight and a full job no longer fits, the job shrinks to what fits; when even
--min-job-requests no longer fits, the fence is reached and the run ends: the rest is the tail of the order.

Stops on its own (reason in the log and on stdout; jobs already in flight keep running, restart to collect them):
  · the last --price-window (3) collected jobs cost more than --price-x (1.25) x --baseline-usd-per-video per video
    (default baseline: the measuring batch's measured $/video)
  · a job's invalid + failed share is above --max-bad-share (3%)
  · a job ended FAILED / CANCELLED / EXPIRED
  · a submit failed for any reason other than 429 / quota (those are retried next round), or its outcome is unknown
A job that stopped the run is marked checked=-1 and not re-checked after a restart (the restart is the human's OK).

  python3 -I pipeline/label_run.py --max-usd 280 --dry-run [--sim-every 10]          # free: the wave plan
  nohup caffeinate -i python3 -I pipeline/label_run.py --max-usd 280 \\
      --worst-in-x X --max-out-per-video N --baseline-usd-per-video U >> data/label_run.out 2>&1 &

All state is in the database (label_batches, label_batch_reqs, label_events); a restart resumes. A lock file
(data/label_run.lock, flock) refuses a second copy. Log: data/label_run.log. Exit: 0 done / fence reached,
2 refused to start, 3 auto-stop, 4 submit failed or unknown, 5 another copy running, 130 signal.

--dry-run runs this same loop against the real database opened read-only: the batch tables are shadowed by temp
copies, jobs go to an in-memory provider (SimProvider) that finishes each after --sim-job-rounds polls with valid
replies costing their estimate (x --sim-in-x in, --sim-out-per-video out). Nothing is sent, nothing is written.
"""
from __future__ import annotations

import argparse
import fcntl
import gzip
import json
import os
import re
import shutil
import signal
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as dtdb  # noqa: E402
import glossary as gloss  # noqa: E402
import label_batch as lb  # noqa: E402
import label_videos as lv  # noqa: E402

EXIT_OK, EXIT_REFUSED, EXIT_STOP, EXIT_SUBMIT, EXIT_LOCKED, EXIT_SIGNAL = 0, 2, 3, 4, 5, 130


class Log:
    """Timestamped lines to stdout and the log file; detail() goes to the file only (or stdout if verbose)."""

    def __init__(self, path: Path | None, verbose: bool = False):
        self.path, self.verbose = path, verbose
        if path:
            path.parent.mkdir(parents=True, exist_ok=True)

    def _write(self, line: str) -> None:
        if self.path:
            with self.path.open("a", encoding="utf-8") as f:
                f.write(line + "\n")

    def __call__(self, msg: str) -> None:
        for m in str(msg).split("\n"):
            line = f"{time.strftime('%Y-%m-%d %H:%M:%S %Z')} {m}"
            print(line, flush=True)
            self._write(line)

    def detail(self, msg: str) -> None:
        if self.verbose:
            self(msg)
            return
        for m in str(msg).split("\n"):
            self._write(f"{time.strftime('%Y-%m-%d %H:%M:%S %Z')}   {m}")


class Lock:
    """flock on a file: released by the OS if the process dies, so a crash never leaves a stale lock."""

    def __init__(self, path: Path):
        self.path, self.f = path, None

    def acquire(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        f = self.path.open("a+", encoding="utf-8")
        try:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            return False
        f.seek(0)
        f.truncate()
        f.write(f"pid {os.getpid()} since {dtdb.now_iso()}\n")
        f.flush()
        self.f = f
        return True

    def holder(self) -> str:
        try:
            return self.path.read_text("utf-8").strip()
        except OSError:
            return "?"

    def release(self) -> None:
        if self.f:
            fcntl.flock(self.f.fileno(), fcntl.LOCK_UN)
            self.f.close()
            self.f = None


def nap_sleep(seconds: float, nap: float = 30.0) -> None:
    """Sleep until a wall-clock deadline in short naps: after the laptop sleeps, the deadline has usually passed."""
    end = time.time() + seconds
    while (left := end - time.time()) > 0:
        time.sleep(min(nap, left))


# ---------------------------------------------------------------- dry run: read-only DB + temp shadows + sim provider

class SimProvider(lb.VertexBatches):
    """Dry-run provider: Vertex's request bodies and prices, jobs held in memory. Every job ends after `rounds` polls;
    every reply is valid; usage = the request's estimate x in_x, videos x out_per_video out. Never touches the network."""
    name = "sim"
    jobs: dict = {}
    rounds = 6
    in_x = 1.0
    out_per_video = 100

    def body(self, custom_id, system, user, max_tokens, model):
        m = re.match(r"\(dry run: not built, est (\d+) tok\)", user)
        n = re.search(r"^(\d+) videos:$", user, re.M)
        est = int(m.group(1)) if m else lv.est_tokens_script(system + user) + self.extra_in_tokens()
        return {"custom_id": custom_id, "n": int(n.group(1)) if n else 1, "est_in": est}

    def submit(self, bodies, model, tag):
        bid = f"sim/{tag}"
        SimProvider.jobs[bid] = {"bodies": bodies, "polls": 0}
        return bid, "JOB_STATE_PENDING"

    def poll(self, batch_id):
        j = SimProvider.jobs[batch_id]
        j["polls"] += 1
        if j["polls"] < self.rounds:
            return False, "JOB_STATE_RUNNING {}", {}
        return True, "JOB_STATE_SUCCEEDED {}", {"state": "JOB_STATE_SUCCEEDED"}

    def download(self, batch_id, info, dest):
        with dest.open("w", encoding="utf-8") as f:
            for b in SimProvider.jobs.pop(batch_id)["bodies"]:
                f.write(json.dumps(b) + "\n")
        return dest

    def parse(self, rec, pv):
        n = rec["n"]
        objs = [{"n": i, "ct": "teaching", "dr": 3, "ev": 3, "q": 2, "es": 2, "lv": 1, "ol": "en", "tz": "模拟标题",
                 "te": "Simulated title"} for i in range(1, n + 1)]
        return lb.Reply(rec["custom_id"], True, text=json.dumps(objs, ensure_ascii=False),
                        usage={"in": round(rec["est_in"] * self.in_x), "cache_w": 0, "cache_r": 0,
                               "out": n * self.out_per_video}, stop="STOP", model="sim")


def open_sim(db_path: Path):
    """The real database read-only, with labels / label_errors / label_batches / label_batch_reqs / label_events
    shadowed by TEMP copies (SQLite resolves unqualified names in temp first), so the driver's own code paths run
    unchanged and every write lands in memory/temp."""
    con = lb.connect_ro(db_path)
    for t in ("labels", "label_errors"):
        ddl = con.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone()
        if not ddl:
            sys.exit(f"--dry-run needs table {t} in {db_path} (run label_batch.py --status once, or any collect)")
        con.execute(re.sub(r"^\s*CREATE\s+TABLE\s+", "CREATE TEMP TABLE ", ddl[0], count=1, flags=re.I))
    for t, ddl in (("label_batches", lb.BATCHES_DDL), ("label_batch_reqs", lb.REQS_DDL), ("label_events", lb.EVENTS_DDL)):
        con.execute(ddl.format(temp="TEMP "))
    for t, cols in (("label_batches", lb.BATCH_COLS), ("label_batch_reqs", lb.REQ_COLS)):
        for c, typ in cols.items():
            con.execute(f"ALTER TABLE temp.{t} ADD COLUMN {c} {typ}")
    for t in ("labels", "label_errors", "label_batches", "label_batch_reqs", "label_events"):
        if con.execute("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?", (t,)).fetchone():
            main_cols = {r[1] for r in con.execute(f"PRAGMA main.table_info({t})")}
            cols = ",".join(c for c in (r[1] for r in con.execute(f"PRAGMA temp.table_info({t})")) if c in main_cols)
            con.execute(f"INSERT INTO temp.{t} ({cols}) SELECT {cols} FROM main.{t}")
    con.commit()
    return con


# ---------------------------------------------------------------- checks

def measured_baseline(con) -> float | None:
    """$/video of the collected measuring batch(es), or None."""
    if "kind" not in lb._cols(con, "label_batches"):
        return None
    c, n = con.execute("""SELECT COALESCE(SUM(cost),0), COALESCE(SUM(ok+invalid),0) FROM label_batches
                          WHERE kind='measure' AND collected_at IS NOT NULL""").fetchone()
    return c / n if n else None


def check_jobs(con, args, baseline: float | None) -> str | None:
    """Stop checks on run jobs collected but not yet checked; marks each checked (1 ok, -1 stopped the run).
    Returns the first reason to stop, or None."""
    rows = con.execute("""SELECT batch_id, status, n_videos, ok, invalid, failed FROM label_batches
                          WHERE kind='run' AND collected_at IS NOT NULL AND checked IS NULL
                          ORDER BY collected_at, batch_id""").fetchall()
    reason = None
    for r in rows:
        why = None
        state = (r["status"] or "").upper().replace("JOB_STATE_", "")
        n = r["n_videos"] or 0
        bad = ((r["invalid"] or 0) + (r["failed"] or 0)) / n if n else 0.0
        if state in lb.STOP_STATES:
            why = f"job {r['batch_id']} ended {r['status']}"
        elif bad > args.max_bad_share:
            why = (f"job {r['batch_id']}: invalid + failed = {bad:.2%} of {n:,} videos (invalid {r['invalid']}, "
                   f"failed {r['failed']}) > {args.max_bad_share:.0%}")
        con.execute("UPDATE label_batches SET checked=? WHERE batch_id=?", (-1 if why else 1, r["batch_id"]))
        reason = reason or why
    con.commit()
    if rows and not reason and baseline:
        last = con.execute("""SELECT cost, ok, invalid FROM label_batches WHERE kind='run' AND collected_at IS NOT NULL
                              ORDER BY collected_at DESC, batch_id DESC LIMIT ?""", (args.price_window,)).fetchall()
        answered = sum((x["ok"] or 0) + (x["invalid"] or 0) for x in last)
        if len(last) >= args.price_window and answered:
            usd = sum(x["cost"] or 0 for x in last) / answered
            if usd > args.price_x * baseline:
                reason = (f"price: the last {len(last)} jobs cost ${usd:.6f}/video, above {args.price_x} x the "
                          f"baseline ${baseline:.6f}")
    return reason


def mix(con, ids: list[str]) -> str:
    """'core 80% · major 20% | th 31%, zh-Hant 22%, ...' for a job's videos."""
    lay, lang = Counter(), Counter()
    for i in range(0, len(ids), 500):
        ch = ids[i:i + 500]
        for a, b in con.execute(f"""SELECT COALESCE(c.layer,'?'), COALESCE(c.language,'?') FROM videos v LEFT JOIN
                channels c ON c.channel_id=v.channel_id WHERE v.video_id IN ({','.join('?' * len(ch))})""", ch):
            lay[a] += 1
            lang[b] += 1
    n = max(1, len(ids))
    return (" · ".join(f"{k} {v / n:.0%}" for k, v in sorted(lay.items(), key=lambda kv: lb.LAYERS.index(kv[0])
                                                                if kv[0] in lb.LAYERS else 9))
            + " | " + ", ".join(f"{k} {v / n:.0%}" for k, v in lang.most_common(5)))


def remaining(con, pv: str) -> str:
    rows = con.execute(f"""SELECT COALESCE(c.layer,'?'), COUNT(*) FROM videos v LEFT JOIN channels c
        ON c.channel_id=v.channel_id WHERE {lv.ELIGIBLE} AND {lv.not_done_sql(con, False)} GROUP BY 1""",
                       {"pv": pv}).fetchall()
    order = {k: i for i, k in enumerate(lb.LAYERS)}
    return " · ".join(f"{k} {n:,}" for k, n in sorted(rows, key=lambda r: order.get(r[0], 9))) or "nothing"


def tidy(con, bid: str, sim: bool) -> None:
    """After a run job is collected: gzip its results file and delete its requests file once no batch still in flight
    uses it (the request -> videos mapping is in label_batch_reqs; the results echo every request). Dry run: delete."""
    row = con.execute("SELECT requests_file, results_file, kind FROM label_batches WHERE batch_id=?", (bid,)).fetchone()
    if not row or (row["kind"] != "run" and not sim):
        return
    res = Path(row["results_file"]) if row["results_file"] else None
    if res and res.exists() and res.suffix != ".gz":
        if sim:
            res.unlink()
        else:
            gz = res.with_name(res.name + ".gz")
            with res.open("rb") as src, gzip.open(gz, "wb", compresslevel=6) as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            res.unlink()
            con.execute("UPDATE label_batches SET results_file=? WHERE batch_id=?", (str(gz), bid))
            con.commit()
    req = Path(row["requests_file"]) if row["requests_file"] else None
    if req and req.exists() and not con.execute("SELECT 1 FROM label_batches WHERE requests_file=? AND collected_at "
                                                "IS NULL", (str(req),)).fetchone():
        req.unlink()


# ---------------------------------------------------------------- the loop

def drive(args, con, ctx, prompt, glossary, out_dir: Path, log: Log, sleep=nap_sleep, sim: bool = False) -> int:
    pv = lb.PROMPT_VERSION
    prov = lb.PROVIDERS[args.provider](args)
    model = args.model or prov.default_model
    lb.migrate(con)
    baseline = args.baseline_usd_per_video or measured_baseline(con)
    if baseline is None and not sim:
        log("refused to start: no --baseline-usd-per-video and no collected measuring batch to take it from")
        return EXIT_REFUSED
    lb.resolve_prices(args, prov, model, need=True)
    job_v = args.requests_per_job * args.per_request
    log(f"start{' (DRY RUN: read-only database, simulated provider)' if sim else ''}: {prov.name}:{model} -> {pv} · "
        f"fence ${args.max_usd:,.2f} (spent so far ${lb.spent_usd(con):,.4f}) · job {args.requests_per_job:,} requests x "
        f"{args.per_request} videos · worst case = in x{args.worst_in_x} + {args.max_out_per_video} out/video · "
        + (f"baseline ${baseline:.6f}/video (stop above x{args.price_x} over {args.price_window} jobs)" if baseline
           else "no baseline (price stop off)")
        + f" · stop above {args.max_bad_share:.0%} invalid+failed")
    if not sim and os.environ.get("GOOGLE_ACCESS_TOKEN", "").strip() and prov.name == "vertex":
        log("note: GOOGLE_ACCESS_TOKEN is set; such tokens expire after about an hour. Unset it so each call asks "
            "gcloud for a fresh one, or submits will fail with 401 later in the run.")
    est_pv = None                 # worst $ per video of the last job built
    last_todo = job_v
    rounds = jobs = retries = 0
    peak = (0, 0.0)
    while True:
        rounds += 1
        t = f"t+{(rounds - 1) * args.interval / 3600:.2f}h " if sim else ""
        col = lb.collect_once(con, args, out_dir, glossary, say=log.detail)
        for bid in col["collected"]:
            r = con.execute("SELECT status, n_videos, ok, invalid, failed, cost FROM label_batches WHERE batch_id=?",
                            (bid,)).fetchone()
            log(f"{t}collected {bid}: {r['status']} · ok {r['ok']:,} invalid {r['invalid']:,} failed {r['failed']:,} "
                f"of {r['n_videos']:,} · ${r['cost']:.4f} (${r['cost'] / max(1, r['ok'] + r['invalid']):.6f}/video)")
            if not args.keep_files:
                tidy(con, bid, sim)
        if col["unknown"]:
            log(f"STOP: submission outcome unknown for {', '.join(col['unknown'])}: check the provider console, then "
                f"label_batch.py --forget <id> if no such job exists (its worst case stays counted until then)")
            return EXIT_SUBMIT
        reason = check_jobs(con, args, baseline)
        if reason:
            n_open = lb.inflight_worst(con)[0]
            log(f"STOP: {reason}. {n_open} job(s) still in flight; they finish on their own: restart label_run.py "
                f"(after deciding) or run label_batch.py --collect to collect them.")
            lb.event(con, "label_run", None, "stop", reason)
            return EXIT_STOP
        spent = lb.spent_usd(con)
        n_open, open_worst = lb.inflight_worst(con)
        log.detail(f"round {rounds}: spent ${spent:.4f} · in flight {n_open} job(s), worst ${open_worst:.4f} · "
                   f"headroom ${args.max_usd - spent - open_worst:.4f}")
        shrinks = 0
        while True:
            headroom = args.max_usd - spent - open_worst
            if n_open and est_pv is not None and headroom < est_pv * min(job_v, last_todo):
                log.detail(f"waiting: headroom ${headroom:.4f} < next job ≈${est_pv * min(job_v, last_todo):.4f}")
                break
            todo = lb.todo_ids(ctx.con, pv, job_v, args.layers, False)
            last_todo = len(todo) or job_v
            if not todo:
                if n_open == 0:
                    log(f"{t}DONE: nothing left to label, nothing in flight · spent ${spent:.4f} of ${args.max_usd:,.2f} "
                        f"· {jobs} job(s) this run · peak in flight {peak[0]} job(s), worst ${peak[1]:.4f}")
                    return EXIT_OK
                break
            if n_open == 0 and est_pv is not None and headroom < est_pv * len(todo):
                k = int(headroom / est_pv * 0.97) // args.per_request * args.per_request
                if k < args.min_job_requests * args.per_request:
                    log(f"{t}FENCE REACHED: spent ${spent:.4f}, headroom ${headroom:.4f} no longer fits "
                        f"{args.min_job_requests} requests (≈${est_pv * args.min_job_requests * args.per_request:.4f}) · "
                        f"{jobs} job(s) this run · peak in flight {peak[0]} job(s), worst ${peak[1]:.4f}. "
                        f"Not labelled ({pv}): {remaining(con, pv)}")
                    return EXIT_OK
                log(f"{t}shrinking the job to {k:,} videos to fit headroom ${headroom:.4f}")
                todo = todo[:k]
            out_path = out_dir / f"{pv}-run-{time.strftime('%Y%m%d-%H%M%S')}-r{rounds}-{jobs}.requests.jsonl"
            prov = lb.PROVIDERS[args.provider](args)     # fresh each time: a cached access token expires in ~1 h
            r = lb.submit_planned(ctx, prompt, args, prov, model, pv, todo, out_path, spent=spent, n_open=n_open,
                                  open_worst=open_worst, kind="run", con_w=con, per_batch=args.requests_per_job,
                                  say=log if sim and args.verbose else log.detail)
            p = r["plan"]
            est_pv = p["worst_usd"] / max(1, p["videos"])
            if r["status"] == "refused":
                out_path.unlink(missing_ok=True)
                if n_open == 0:
                    shrinks += 1
                    if shrinks <= 5:
                        continue                  # nothing in flight: shrink with the new estimate
                    log(f"{t}FENCE REACHED: no job fits headroom ${headroom:.4f}. Not labelled ({pv}): {remaining(con, pv)}")
                    return EXIT_OK
                log.detail(f"waiting: next job worst ${p['worst_usd']:.4f} > headroom ${headroom:.4f}")
                break
            if r["status"] == "error":
                jobs += len(r["batches"])             # a plan split in several jobs may have sent some
                if not r["batches"]:
                    out_path.unlink(missing_ok=True)
                retries += 1
                if r["quota"] and r["definite"]:
                    log(f"{t}quota / 429 on submit, not a failure: trying again next round ({r['error'][:200]})")
                    break
                if r["definite"] and r["retryable"] and retries <= args.submit_retries:
                    log(f"{t}submit failed before any job existed ({r['error'][:200]}); try {retries} of "
                        f"{args.submit_retries}, again next round")
                    break
                log(f"STOP: submit failed{'' if r['definite'] else ' (outcome unknown)'}: {r['error']}")
                return EXIT_SUBMIT
            retries = 0
            jobs += len(r["batches"])
            n_open, open_worst = lb.inflight_worst(con)
            if open_worst > peak[1]:
                peak = (n_open, open_worst)
            log(f"{t}submitted job {jobs}: {', '.join(r['batches'])} · {p['requests']:,} requests / {p['videos']:,} videos "
                f"({mix(ctx.con, todo)}) · expected ${p['est_usd']:.4f} · worst ${p['worst_usd']:.4f} · now in flight "
                f"{n_open} job(s), worst ${open_worst:.4f} · spent ${spent:.4f} · headroom ${args.max_usd - spent - open_worst:.4f}")
            if sim:
                out_path.unlink(missing_ok=True)
        if args.max_rounds and rounds >= args.max_rounds:
            log(f"stopping after --max-rounds {args.max_rounds}; in flight {n_open} job(s); restart to resume")
            return EXIT_OK
        sleep(0 if sim else args.interval)


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog=__doc__.split("\n", 2)[2])
    lb.add_common_args(ap)
    ap.set_defaults(max_usd=None)
    ap.add_argument("--baseline-usd-per-video", type=float, metavar="USD",
                    help="price stop baseline (default: the collected measuring batch's $/video)")
    ap.add_argument("--requests-per-job", type=int, default=10_000, metavar="N", help="requests per job (default 10,000)")
    ap.add_argument("--min-job-requests", type=int, default=100, metavar="N",
                    help="nothing in flight and not even this many requests fit: fence reached (default 100)")
    ap.add_argument("--interval", type=float, default=300, metavar="SEC", help="between rounds (default 300)")
    ap.add_argument("--nap", type=float, default=30, metavar="SEC", help="sleep in naps this long (default 30)")
    ap.add_argument("--price-x", type=float, default=1.25)
    ap.add_argument("--price-window", type=int, default=3)
    ap.add_argument("--max-bad-share", type=float, default=0.03, help="invalid + failed share that stops (0.03)")
    ap.add_argument("--submit-retries", type=int, default=12, metavar="N", help="network errors before any job "
                    "existed (upload failed): retry next round up to N times in a row (default 12 = 1 h)")
    ap.add_argument("--keep-files", action="store_true", help="keep request files and uncompressed results")
    ap.add_argument("--log", metavar="PATH", help="default <data>/label_run.log")
    ap.add_argument("--lock", metavar="PATH", help="default <data>/label_run.lock")
    ap.add_argument("--max-rounds", type=int, default=0, help="stop after N rounds (tests)")
    ap.add_argument("--verbose", action="store_true", help="detail lines on stdout too")
    ap.add_argument("--dry-run", action="store_true", help="the whole loop, read-only DB, simulated provider")
    ap.add_argument("--sim-every", type=int, default=1, metavar="K",
                    help="dry run: build 1 request in K, extrapolate the rest (faster; default 1 = build all)")
    ap.add_argument("--sim-job-rounds", type=int, default=6, metavar="N", help="dry run: rounds a job takes (6)")
    ap.add_argument("--sim-in-x", type=float, default=1.0, help="dry run: actual input = estimate x this")
    ap.add_argument("--sim-out-per-video", type=int, metavar="TOK", help="dry run: output tokens per video "
                    "(default the schema-based assumption --estimate uses)")
    return ap


def main(argv=None, sleep=None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    if args.max_usd is None or args.max_usd <= 0:
        ap.error("--max-usd X (> 0) is required: the cumulative hard fence (plan: 280)")
    args.per_batch = args.requests_per_job
    db_path, base, out_dir, subs = lb.resolve_paths(args, ap)
    glossary = gloss.load(Path(args.glossary_dir).expanduser()) if args.glossary_dir else gloss.load()
    prompt = lv.Prompt(lb.PROMPT_VERSION)
    def on_term(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, on_term)
    if args.dry_run:
        SimProvider.rounds = max(1, args.sim_job_rounds)
        SimProvider.in_x = args.sim_in_x
        SimProvider.out_per_video = args.sim_out_per_video or args.assume_out or lb.assumed_out_tokens()
        SimProvider.jobs = {}
        lb.PROVIDERS["sim"] = SimProvider
        args.provider = "sim"
        con = open_sim(db_path)
        ctx = lv.Ctx(con=con, db_path=db_path, base=base, glossary=glossary, subs_dir=subs)
        log = Log(None, verbose=args.verbose)
        tmp = Path(tempfile.mkdtemp(prefix="label_run-dry-"))
        try:
            return drive(args, con, ctx, prompt, glossary, tmp, log, sleep=lambda s: None, sim=True)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            con.close()
    log = Log(Path(args.log).expanduser() if args.log else base / "label_run.log", verbose=args.verbose)
    lock = Lock(Path(args.lock).expanduser() if args.lock else base / "label_run.lock")
    if not lock.acquire():
        log(f"another label_run.py holds {lock.path} ({lock.holder()}); not starting")
        return EXIT_LOCKED
    try:
        free = shutil.disk_usage(base).free / 1e9
        log(f"pid {os.getpid()} · database {db_path} · disk free {free:,.0f} GB")
        con = dtdb.connect(db_path)
        ctx = lv.Ctx(con=lb.connect_ro(db_path), db_path=db_path, base=base, glossary=glossary, subs_dir=subs)
        return drive(args, con, ctx, prompt, glossary, out_dir, log,
                     sleep=sleep or (lambda s: nap_sleep(s, args.nap)))
    except KeyboardInterrupt:
        log("stopped by signal; jobs in flight keep running; start label_run.py again to resume")
        return EXIT_SIGNAL
    finally:
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
