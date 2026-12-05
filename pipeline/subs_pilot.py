#!/usr/bin/env python3
"""subs_pilot.py — DharmaTube's first translated subtitles as one command: a pilot of about 150 hours of Creative Commons
talks, from transcription to the live watch page.

  python3 pipeline/subs_pilot.py select                                 # free: pilot-list.tsv + its cost, standard and Flex
  python3 pipeline/subs_pilot.py run --dry-run [--check-site http://localhost:8799]   # free: every step, the cost
  python3 pipeline/subs_pilot.py run --paid --gcp-project P --eval-max-usd 6 --max-usd 20 --tr-max-usd 15 [--publish]
                                                                        # PAID, resumable
  python3 pipeline/subs_pilot.py translate --tr-max-usd 15 [--provider workers-ai|mock]       # step 2 alone
  python3 pipeline/subs_pilot.py status
  python3 pipeline/subs_pilot.py replay-dry-run                         # free: 3 saved 11-15 replies through every step

Steps of `run`, each resumable (Ctrl-C and run again; nothing done is redone or paid twice). Without --paid, the
paying project on the command line (--gcp-project; an environment default is not enough, the trial-credit project
DHARMATUBE_GCP_PROJECT is refused unless --allow-trial-credit) and a ceiling per paid step, it refuses before anything
is sent. --allow-trial-credit (for when a cloud trial credit is meant for this work) lets the
trial-credit project, or a project on its billing account, pay; every other guard (--paid, the project named on the
command line, the ceilings, the billing preflight) stays, and the run says so before it starts.
  0. quality test subs_eval.py run on the eval-set clips of the pilot's languages (--eval-max-usd; --skip-eval).
  1. transcribe   transcribe.py --run --flex on pilot-list.tsv (Vertex, Gemini 3.5 Flash-Lite, transcript only);
                  --max-usd is its ceiling (Vertex). Output pilot/transcribe/r2/subs/<id>/<lang>.json.
  2. translate    the site's own translator (site/src/ai/translate.ts via pipeline/subs_translate.mjs: the same prompt,
                  glossary, chunking, checks and TrDoc as POST /api/translate) into zh and en (--targets), Workers AI
                  DeepSeek as on the live site; --tr-max-usd is its ceiling (Cloudflare). Output pilot/transcribe/r2/tr/.
  3. publish      only with --publish: subs_publish.py uploads to R2 dharmatube-subs, registers each file on the live site
                  and reads it back. Only Creative Commons videos or channels on the permission list.

Selection (`select`): cc-essence.tsv (Creative Commons essence talks, data/translate-launch/), re-checked against the
database (still creativeCommon, public, embeddable, channel not excluded, at most 120 minutes). Per spoken language the
hours of --mix, most viewed first; a channel gives at most --cap-share of a language's hours, relaxed only when the
language has no other channels left (ja and zh are one channel each). Costs use the per-hour figures measured on the
11-15 run as re-derived in data/audit-1126/translation-plan-review.md §3.2–3.3.

Outputs go to data/translate-launch/pilot/ (gitignored). Stdlib only (and node for step 2).
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import transcribe as tx  # noqa: E402

LAUNCH_DIR = db.DATA / "translate-launch"
MODEL = "gemini-3.5-flash-lite"       # measured on 11-15; 3.1 Flash-Lite (transcribe.py's default) never was
DEFAULT_MIX = "en=40,vi=30,th=25,ko=20,ja=15,zh=20"
CAP_SHARE = 0.25
MAX_MINUTES = 120
TARGETS = ("zh", "en")
# 10-minute segments, as the quality test measured them. On 2026-11-29 the first 77 calls at transcribe.py's 30-minute
# default lost the clock in about half the replies (last line minutes to hours past the segment's end, or the same speech
# 3 minutes early and late in two attempts); the 10- and 15-minute ones kept it.
SEGMENT_MIN = 10

# USD per video-hour (translation-plan-review.md §3.2, §3.3; prices of 2026-11-26):
#   transcript, Gemini 3.5 Flash-Lite: an accepted call $0.083/h standard; ×1.4 for retries and failures = $0.117
#   delivered (the 11-15 run all-in was $0.16, kept as the pessimistic figure); Flex PayGo is half: $0.042 / $0.058.
#   translation, the site's translator on Workers AI DeepSeek V4.1 Flash: $0.041 per hour per target language (no Flex
#   tier on Workers AI; Gemini 3.5 Flash-Lite would be $0.067, Flex $0.033).
TRANSCRIPT_USD_H = {"standard": 0.117, "flex": 0.058}
TRANSCRIPT_USD_H_PESSIMISTIC = {"standard": 0.16, "flex": 0.08}
TRANSLATION_USD_H = 0.041


def now_tag() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def parse_mix(s: str) -> dict[str, float]:
    out = {}
    for part in s.split(","):
        if part.strip():
            k, _, v = part.partition("=")
            out[k.strip()] = float(v)
    return out


def targets_for(lang: str, targets=TARGETS) -> list[str]:
    """Translation languages of a transcript in `lang`: the targets except its own (zh-Hant still gets zh)."""
    return [t for t in targets if tx.canon(t) != tx.canon(lang)]


def transcript_lang(spoken: str, ch_lang: str | None) -> str:
    """The key the transcript will be stored under: Chinese from a Traditional-script channel is zh-Hant."""
    lang = tx.canon(spoken) or spoken
    return "zh-Hant" if lang == "zh" and tx.script_for(ch_lang) == "Traditional" else lang


# ---------------------------------------------------------------- select

def read_cc(path: Path) -> list[dict]:
    with path.open(encoding="utf-8") as f:
        return [r for r in csv.DictReader(f, delimiter="\t") if r.get("video_id")]


def db_facts(con, ids: list[str]) -> dict[str, dict]:
    out = {}
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        for r in con.execute(f"""SELECT v.video_id, v.channel_id, v.license, v.privacy, v.embeddable, v.duration_sec,
                                        COALESCE(v.live_broadcast, 'none') AS live, v.is_live, COALESCE(c.excluded, 0) AS excluded,
                                        c.language AS ch_lang, COALESCE(c.api_title, c.name) AS channel
                                 FROM videos v JOIN channels c ON c.channel_id = v.channel_id
                                 WHERE v.video_id IN ({','.join('?' * len(part))})""", part):
            out[r["video_id"]] = dict(r)
    return out


def why_not(f: dict | None, max_minutes: int) -> str | None:
    if not f:
        return "not in the database"
    if f["license"] != "creativeCommon":
        return f"licence {f['license']}"
    if f["privacy"] != "public" or f["embeddable"] == 0:
        return "not public or not embeddable"
    if f["excluded"]:
        return "channel excluded"
    if f["live"] != "none" or f["is_live"]:
        return "live"
    if not f["duration_sec"] or f["duration_sec"] > max_minutes * 60:
        return f"over {max_minutes} minutes"
    return None


def choose(rows: list[dict], target_h: float, cap_share: float) -> tuple[list[dict], float]:
    """Most viewed first, until the language's hours are reached (within 3%). A channel stops at cap_share of the target
    (its first talk always fits); while the language is still short the cap is raised step by step (×1.5 each time, up
    to no cap), so a language with few channels spreads as far as they allow. Returns (chosen, the cap share used)."""
    rows = sorted(rows, key=lambda r: (-r["views"], r["video_id"]))
    chosen, taken, have, per_ch = [], set(), 0.0, Counter()
    hi, lo = target_h * 1.03, target_h * 0.97
    share = cap_share
    while True:
        cap = share * target_h
        for r in rows:
            if have >= lo:
                break
            if r["video_id"] in taken or have + r["hours"] > hi:
                continue
            if per_ch[r["channel_id"]] > 0 and per_ch[r["channel_id"]] + r["hours"] > cap:
                continue
            chosen.append(r)
            taken.add(r["video_id"])
            have += r["hours"]
            per_ch[r["channel_id"]] += r["hours"]
        if have >= lo or share >= 1:
            return chosen, share
        share = min(1.0, share * 1.5)


def cost_lines(chosen: list[dict], targets) -> dict:
    hours = sum(r["hours"] for r in chosen)
    tr_h = sum(r["hours"] * len(targets_for(r["tlang"], targets)) for r in chosen)
    out = {"hours": hours, "tr_hours": tr_h}
    for tier in ("standard", "flex"):
        out[tier] = hours * TRANSCRIPT_USD_H[tier] + tr_h * TRANSLATION_USD_H
        out[tier + "_pess"] = hours * TRANSCRIPT_USD_H_PESSIMISTIC[tier] + tr_h * TRANSLATION_USD_H
    return out


def cmd_select(args) -> int:
    cc_path = args.launch / "cc-essence.tsv"
    if not cc_path.exists():
        print(f"no {cc_path}: run `python3 pipeline/translate_launch.py cc` first", file=sys.stderr)
        return 1
    cc = read_cc(cc_path)
    con = tx.connect_ro(args.db)
    facts = db_facts(con, [r["video_id"] for r in cc])
    mix = parse_mix(args.mix)
    by_lang: dict[str, list[dict]] = defaultdict(list)
    dropped: Counter = Counter()
    for r in cc:
        if r["spoken_lang"] not in mix:
            continue
        f = facts.get(r["video_id"])
        why = why_not(f, args.max_minutes)
        if why:
            dropped[why] += 1
            continue
        by_lang[r["spoken_lang"]].append({
            "video_id": r["video_id"], "lang": r["spoken_lang"], "tlang": transcript_lang(r["spoken_lang"], f["ch_lang"]),
            "minutes": f["duration_sec"] / 60, "hours": f["duration_sec"] / 3600, "views": int(r["views"] or 0),
            "channel_id": f["channel_id"], "channel": f["channel"] or r["channel"], "title": r["title"]})
    chosen_all, report = [], []
    for lang, target in mix.items():
        chosen, share = choose(by_lang.get(lang, []), target, args.cap_share)
        relaxed = share if share > args.cap_share else None
        chosen_all += chosen
        ch: Counter = Counter()
        for r in chosen:
            ch[r["channel"]] += r["hours"]
        report.append((lang, target, chosen, relaxed, ch, len(by_lang.get(lang, []))))
    out = args.launch / "pilot"
    out.mkdir(parents=True, exist_ok=True)
    path = out / "pilot-list.tsv"
    c = cost_lines(chosen_all, args.targets)
    with path.open("w", encoding="utf-8") as f:
        f.write(f"# subs_pilot.py select {db.now_iso()}: {len(chosen_all)} Creative Commons talks, {c['hours']:.1f} h, mix "
                f"{args.mix}, cap {args.cap_share:.0%} of a language's hours per channel, ≤ {args.max_minutes} min. "
                "Delete a line to drop a talk; transcribe.py reads the first column only.\n")
        f.write("# video_id\tminutes\tlang\ttranscript_lang\tviews\tchannel_id\tchannel\tlicence\ttitle\n")
        for r in chosen_all:
            title = re.sub(r"\s+", " ", r["title"] or "")
            f.write(f"{r['video_id']}\t{r['minutes']:.0f}\t{r['lang']}\t{r['tlang']}\t{r['views']}\t{r['channel_id']}\t"
                    f"{r['channel']}\tcreativeCommon\t{title}\n")
    print(f"pilot: {len(chosen_all)} talks, {c['hours']:.1f} hours → {path}")
    print(f"{'lang':<6}{'target':>7}{'hours':>8}{'talks':>7}{'pool':>6}  channels (hours)")
    for lang, target, chosen, relaxed, ch, pool in report:
        hrs = sum(r["hours"] for r in chosen)
        top = ", ".join(f"{n[:28]} {h:.1f}" for n, h in ch.most_common(4))
        more = f" +{len(ch) - 4} more" if len(ch) > 4 else ""
        note = f"  [cap relaxed to {relaxed:.0%}: too few channels]" if relaxed else ""
        print(f"{lang:<6}{target:>7.0f}{hrs:>8.1f}{len(chosen):>7}{pool:>6}  {top}{more}{note}")
    if dropped:
        print("left out after the database check: " + ", ".join(f"{k} {v}" for k, v in dropped.most_common()))
    print(f"translations: {', '.join(args.targets)} (not the talk's own language): {c['tr_hours']:.1f} language-hours")
    print("cost (per hour: transcript $0.117 standard / $0.058 Flex, pessimistic $0.16 / $0.08; translation "
          f"${TRANSLATION_USD_H}/h per language on Workers AI, the site's translator):")
    for tier, label in (("standard", "standard"), ("flex", "Flex PayGo")):
        tr = c["tr_hours"] * TRANSLATION_USD_H
        print(f"  {label:<11} transcript ${c['hours'] * TRANSCRIPT_USD_H[tier]:6.2f}  + translation ${tr:5.2f}  "
              f"= ${c[tier]:6.2f}   (pessimistic ${c[tier + '_pess']:.2f})")
    # transcribe.py's own worst case for this list (every call at its output limit), at Flex: what --max-usd must cover
    plan = tx.plan_videos(con, [r["video_id"] for r in chosen_all], argparse.Namespace(segment_minutes=tx.SEGMENT_MIN,
                                                                                       targets=[]))
    p = tx.PRICES[MODEL]
    w = tx.costs(plan, tx.Prices(*p, flex=True))
    suggest = math.ceil(max(w["worst"] * 1.5, c["hours"] * TRANSCRIPT_USD_H_PESSIMISTIC["flex"] * 1.5))
    print(f"money gate: transcribe.py worst case at Flex ${w['worst']:.2f} ({w['calls']} calls; standard ${w['worst_std']:.2f})."
          f" Suggested --max-usd {suggest} (room for retries); `run --dry-run` prints every step's worst case and the "
          f"exact ceilings to pass")
    return 0


# ---------------------------------------------------------------- translate (the site's translator, subs_translate.mjs)

TRANSLATE_MJS = Path(__file__).resolve().parent / "subs_translate.mjs"


def pilot_dir(args) -> Path:
    return args.launch / "pilot"


def r2_root(args) -> Path:
    """The pilot's files laid out like the R2 bucket: subs/ from transcribe.py (its --out is pilot/transcribe), tr/ from
    the translation step."""
    return pilot_dir(args) / "transcribe" / "r2"


def pilot_ids(args) -> list[str]:
    path = getattr(args, "pick_file", None) or (pilot_dir(args) / "pilot-list.tsv")
    if not Path(path).exists():
        sys.exit(f"no {path}: run `python3 pipeline/subs_pilot.py select` first")
    return tx.read_pick(Path(path))


def teachers_of(label: dict, gl) -> list[dict]:
    """The label's teachers as the site's entities name them: {slug, name}; bare titles (data_rules) dropped."""
    import data_rules
    out, seen = [], set()
    for name in label.get("teachers") or []:
        if not isinstance(name, str) or not name.strip():
            continue
        slug = gl.resolve("teachers", name) if gl else None
        if slug:
            slug = data_rules.teacher_slug(slug)
            if not slug:
                continue
        key = slug or name.strip().lower()
        if key not in seen:
            seen.add(key)
            out.append({"slug": slug, "name": name.strip()})
    return out


def video_meta(con, vid: str) -> dict | None:
    r = con.execute("""SELECT v.video_id, v.title, v.channel_id, v.license, COALESCE(c.api_title, c.name) AS channel,
                              c.tradition, c.language AS ch_lang, COALESCE(c.excluded, 0) AS excluded,
                              (SELECT json FROM labels l WHERE l.video_id = v.video_id AND l.prompt_version NOT LIKE '%-mock'
                               ORDER BY l.created_at DESC LIMIT 1) AS label
                       FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?""",
                    (vid,)).fetchone()
    if not r:
        return None
    d = dict(r)
    d["label"] = tx.label_obj(d["label"])
    return d


def make_job(meta: dict, src: Path, lang: str, targets, gl) -> dict:
    return {"video_id": meta["video_id"], "src": str(src), "from": lang, "targets": targets_for(lang, targets),
            "title": meta["title"] or "", "channel": meta["channel"] or "", "tradition": meta["tradition"],
            "teachers": teachers_of(meta["label"], gl)}


def transcribed(con, ids: list[str], root: Path) -> list[tuple[str, str, Path]]:
    """(video_id, transcript lang, subs doc) of the listed talks transcribe.py has finished."""
    if not tx.has_table(con, "transcribe_videos"):
        return []
    done = {r["video_id"]: r["lang"] for r in con.execute("SELECT video_id, lang FROM transcribe_videos WHERE status='done'")}
    out = []
    for vid in ids:
        lang = done.get(vid)
        p = root / "subs" / vid / f"{lang}.json"
        if lang and p.exists():
            out.append((vid, lang, p))
    return out


def run_translate(jobs: list[dict], out_root: Path, work: Path, provider: str, max_usd: float | None,
                  estimate: bool = False, parallel: int = 2, max_inflight: int = 0, min_gap_ms: int = 0) -> int:
    """Write the jobs file and run subs_translate.mjs on it (its output streamed through). Returns its exit code."""
    import shutil
    if not shutil.which("node"):
        print("the translation step needs node (22.15+, for site/src/ai/test-setup.mjs)", file=sys.stderr)
        return 2
    work.mkdir(parents=True, exist_ok=True)
    jobs_path = work / "jobs.jsonl"
    jobs_path.write_text("".join(json.dumps(j, ensure_ascii=False) + "\n" for j in jobs), encoding="utf-8")
    cmd = ["node", str(TRANSLATE_MJS), "--jobs", str(jobs_path), "--out", str(out_root), "--provider", provider,
           "--ledger", str(work / "ledger.jsonl"), "--parallel", str(parallel),
           "--max-inflight", str(max_inflight), "--min-gap-ms", str(min_gap_ms)]
    if max_usd is not None:
        cmd += ["--max-usd", str(max_usd)]
    if estimate:
        cmd.append("--estimate")
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=str(db.ROOT)) as p:
        for line in p.stdout:
            print(line, end="", flush=True)
        return p.wait()


def cmd_translate(args) -> int:
    con = tx.connect_ro(args.db)
    import glossary as gloss
    gl = gloss.load()
    ids = pilot_ids(args)
    done = transcribed(con, ids, r2_root(args))
    jobs = []
    for vid, lang, src in done:
        meta = video_meta(con, vid)
        if meta:
            jobs.append(make_job(meta, src, lang, args.targets, gl))
    con.close()
    print(f"translate: {len(done)} of {len(ids)} pilot talks have a finished transcript")
    if not jobs:
        return 0
    if args.provider != "mock" and args.tr_max_usd is None and not getattr(args, "estimate", False):
        print("translate with a paid provider needs --tr-max-usd (its ceiling, USD)", file=sys.stderr)
        return 2
    return run_translate(jobs, r2_root(args), pilot_dir(args) / "translate", args.provider, args.tr_max_usd,
                         estimate=getattr(args, "estimate", False), parallel=args.parallel,
                         max_inflight=getattr(args, "max_inflight", 0), min_gap_ms=getattr(args, "min_gap_ms", 0))


# ---------------------------------------------------------------- publish, run, status

def publish_argv(args, dry: bool) -> list[str]:
    return ["--root", str(r2_root(args)), "--ids-from", str(getattr(args, "pick_file", None) or
                                                            pilot_dir(args) / "pilot-list.tsv"),
            "--db", str(args.db), "--permissions", str(args.launch / "permissions.tsv"),
            "--state", str(pilot_dir(args) / "publish-state.json"), *(["--dry-run"] if dry else [])]


def cmd_publish(args) -> int:
    import subs_publish
    return subs_publish.main(publish_argv(args, args.dry_run))


def transcribe_argv(args, mode: str) -> list[str]:
    a = [mode, "--model", MODEL, "--pick-file", str(getattr(args, "pick_file", None) or pilot_dir(args) / "pilot-list.tsv"),
         "--targets", "", "--out", str(pilot_dir(args) / "transcribe"), "--db", str(args.db)]
    if not args.standard:
        a.append("--flex")
    a += ["--segment-minutes", str(getattr(args, "segment_minutes", None) or SEGMENT_MIN)]
    if mode == "--run":
        a += ["--max-usd", str(args.max_usd), "--concurrency", str(args.concurrency)]
    for flag in ("gcp_project", "billing_account"):
        if getattr(args, flag, None):
            a += [f"--{flag.replace('_', '-')}", getattr(args, flag)]
    if getattr(args, "allow_trial_credit", False):
        a.append("--use-trial-project")
    return a


def eval_argv(args, cmd: str) -> list[str]:
    """subs_eval.py for the eval-set clips of the pilot's spoken languages (pilot/eval/<model>/, its own state)."""
    a = [cmd, "--langs", ",".join(pilot_langs(args)), "--eval-set", str(args.launch / "eval-set.tsv"),
         "--db", str(args.db), "--model", MODEL]
    if not args.standard:
        a.append("--flex")
    if cmd == "run":
        a += ["--max-usd", str(args.eval_max_usd), "--concurrency", str(args.concurrency)]
    for flag in ("gcp_project", "billing_account"):
        if getattr(args, flag, None):
            a += [f"--{flag.replace('_', '-')}", getattr(args, flag)]
    if getattr(args, "allow_trial_credit", False):
        a.append("--use-trial-project")
    return a


def pilot_langs(args) -> list[str]:
    """The spoken languages of the pilot list (third column), in list order."""
    path = Path(getattr(args, "pick_file", None) or pilot_dir(args) / "pilot-list.tsv")
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        cols = line.split("\t")
        if line.startswith("#") or len(cols) < 3:
            continue
        if cols[2] not in out:
            out.append(cols[2])
    return out


def paid_problem(args) -> str | None:
    """Why `run` may not spend money with these options, or None. Every paid step needs the explicit --paid, the paying
    Google project named on the command line (never an environment default, never the trial-credit project) and a
    ceiling of its own."""
    if not args.paid:
        return ("run spends money (Vertex for transcripts, Workers AI for translations): pass --paid to mean it, "
                "or --dry-run to see everything it would do for free")
    if not args.gcp_project:
        return ("run --paid needs --gcp-project: the Google Cloud project that pays for transcription, on its own "
                "billing account (docs/SUBTITLES.md, Pilot). The trial-credit project is never used")
    trial = os.environ.get(tx.TRIAL_PROJECT_ENV, "").strip()
    if trial and args.gcp_project.strip() == trial and not getattr(args, "allow_trial_credit", False):
        return (f"--gcp-project {args.gcp_project} is {tx.TRIAL_PROJECT_ENV}, the $300 trial-credit project: the pilot "
                "spends it only with --allow-trial-credit. Pass that flag, or create a paying project and pass its id")
    missing = [f for f, v in (("--max-usd (transcription)", args.max_usd), ("--tr-max-usd (translation)", args.tr_max_usd),
                              ("--eval-max-usd (quality test; or --skip-eval)", None if not args.skip_eval and
                               args.eval_max_usd is None else 0)) if v is None]
    if missing:
        return "run --paid needs a ceiling per paid step: " + ", ".join(missing)
    return None


def cmd_run(args) -> int:
    """The pilot end to end: quality test → transcribe (Flex) → translate (the site's translator) → publish."""
    if args.dry_run:
        return dry_run(args)
    err = paid_problem(args)
    if err:
        print(f"refused: {err}. Nothing was sent.", file=sys.stderr)
        return 2
    caps = args.max_usd + args.tr_max_usd + (0 if args.skip_eval else args.eval_max_usd)
    if args.allow_trial_credit:
        print(f"--allow-trial-credit: Google spend (quality test and transcription) may come out of the $300 trial "
              f"credit (project {args.gcp_project}, {tx.TRIAL_PROJECT_ENV}={os.environ.get(tx.TRIAL_PROJECT_ENV, '') or '-'})"
              f"; translation is Cloudflare Workers AI, not the credit", flush=True)
    print(f"pilot run: project {args.gcp_project}, ceilings: quality test "
          f"{'skipped' if args.skip_eval else '$' + str(args.eval_max_usd)}, transcription ${args.max_usd}, translation "
          f"${args.tr_max_usd}: at most ${caps:.2f} in all. Stop with Ctrl-C at any time; run again to continue.")
    rc_ev = 0
    if not args.skip_eval:
        step("0. quality test (subs_eval.py run: eval-set clips of " + ",".join(pilot_langs(args)) + ")")
        import subs_eval
        rc_ev = subs_eval.main(eval_argv(args, "run"))
        if rc_ev == 2:
            return rc_ev                              # refused before anything was sent
        print(f"   review sheets: {args.launch / 'pilot' / 'eval' / MODEL / 'sheets'} (a native reader scores them)")
    step("1. transcribe (Vertex, Gemini 3.5 Flash-Lite" + (", standard price)" if args.standard else ", Flex PayGo)"))
    rc = tx.main(transcribe_argv(args, "--run"))
    if rc == 2:
        return rc                                     # refused before anything was sent: nothing to go on with
    step("2. translate (the site's translator, Workers AI)")
    rc_tr = cmd_translate(args)
    if rc_tr == 2:
        return rc_tr
    if not args.publish:
        step("3. publish: not asked (--publish). To put the finished files on the live site:")
        print("   python3 pipeline/subs_pilot.py publish --dry-run   # every key and call; then without --dry-run")
        return rc_ev or rc or rc_tr
    step("3. publish (R2 dharmatube-subs, register, read back)")
    rc_pub = cmd_publish(argparse.Namespace(**{**vars(args), "dry_run": False}))
    return rc_ev or rc or rc_tr or rc_pub


def step(s: str) -> None:
    print(f"\n== {s} " + "=" * max(0, 70 - len(s)), flush=True)


# ---------------------------------------------------------------- the full dry run (nothing paid, nothing live)

PLACEHOLDER_MODEL = "dry-run-placeholder"      # subs_publish.py never publishes a transcript with this model
LINE_EVERY_MS = 4000                           # ≈ 15 merged lines a minute, as on the 11-15 replies (10–18)
LINE_CHARS = {"zh": 20, "zh-Hant": 20, "ja": 25, "ko": 35, "th": 85}   # letters per line on those replies; others 45


def placeholder_doc(vid: str, lang: str, seconds: int) -> dict:
    n = max(1, seconds * 1000 // LINE_EVERY_MS)
    width = LINE_CHARS.get(lang, 45)
    filler = ("佛法僧戒定慧" if lang.startswith("zh") or lang == "ja" else "dhamma talk placeholder words ")
    lines = []
    for i in range(n):
        t = f"[{i}] " + (filler * (width // len(filler) + 1))[:width]
        lines.append({"s": i * LINE_EVERY_MS, "d": LINE_EVERY_MS - 300, "t": t.strip()})
    doc = tx.subs_doc(vid, lang, lines, PLACEHOLDER_MODEL, db.now_iso())
    doc["placeholder"] = "subs_pilot.py run --dry-run: stand-in lines, never published"
    return doc


def dry_run(args) -> int:
    """Every step for free: request bodies and estimates for the quality test and the transcription; then, in a sandbox
    (pilot/dryrun-run/), stand-in transcripts of every pilot talk (its length, the line density measured on 11-15) go
    through the site's translator: its worst case and expected cost on Workers AI (nothing sent), then the offline mock
    translation; then publish --dry-run on the sandbox (every R2 key and register call, the licence gate, the file
    checks); and, with --check-site, a read-only GET /api/sub-state/<id> of every talk there (e.g. the local dev server).
    The pilot's real files and state are not touched."""
    import shutil
    rc = 0
    ids = pilot_ids(args)
    if not args.skip_eval:
        step("0. quality test: estimate and request bodies (subs_eval.py; nothing sent)")
        import subs_eval
        rc |= subs_eval.main(eval_argv(args, "estimate"))
        rc |= subs_eval.main(eval_argv(args, "dry-run"))
    step("1. transcribe: request bodies, endpoint and headers (transcribe.py --dry-run; nothing sent)")
    rc |= tx.main(transcribe_argv(args, "--dry-run"))
    step("   transcribe: estimate")
    with tee() as t_est:
        rc |= tx.main(transcribe_argv(args, "--estimate"))

    sandbox = pilot_dir(args) / "dryrun-run"
    shutil.rmtree(sandbox, ignore_errors=True)
    root = sandbox / "r2"
    con = tx.connect_ro(args.db)
    import glossary as gloss
    gl = gloss.load()
    jobs, kept = [], []
    langs = {r[0]: r[3] for r in (l.split("\t") for l in Path(getattr(args, "pick_file", None) or
                                                              pilot_dir(args) / "pilot-list.tsv").read_text(
        encoding="utf-8").splitlines() if l and not l.startswith("#")) if len(r) > 3}
    for vid in ids:
        meta = video_meta(con, vid)
        row = con.execute("SELECT duration_sec FROM videos WHERE video_id = ?", (vid,)).fetchone()
        if not meta or not row or not row[0]:
            print(f"  {vid}: not in the database or no duration; left out")
            continue
        lang = langs.get(vid) or transcript_lang(tx.canon(meta["label"].get("orig_lang") or meta["ch_lang"]) or "en",
                                                 meta["ch_lang"])
        p = root / "subs" / vid / f"{lang}.json"
        tx.write_json(p, placeholder_doc(vid, lang, int(row[0])))
        jobs.append(make_job(meta, p, lang, args.targets, gl))
        kept.append(vid)
    con.close()
    (sandbox / "ids.txt").write_text("".join(v + "\n" for v in kept), encoding="utf-8")
    n_lines = sum(len(json.loads(Path(j["src"]).read_text(encoding="utf-8"))["lines"]) for j in jobs)
    step(f"2. translate: {len(jobs)} stand-in transcripts ({n_lines:,} lines) through the site's translator")
    print("   cost on Workers AI (the site's provider; nothing sent):")
    with tee() as tr_est:
        rc_e = run_translate(jobs, root, sandbox / "translate", "workers-ai", None, estimate=True, parallel=args.parallel)
    rc |= 0 if rc_e in (0, 1) else rc_e
    print("   the mock provider (offline: the site's translateLines, chunking, checks and TrDoc):")
    rc_m = run_translate(jobs, root, sandbox / "translate", "mock", None, parallel=max(4, args.parallel))
    rc |= 0 if rc_m in (0, 1) else rc_m

    step("3. publish --dry-run on the sandbox (every R2 key and register call; nothing uploaded or sent)")
    import contextlib
    import io
    import subs_publish
    cap = io.StringIO()
    with contextlib.redirect_stdout(cap):
        subs_publish.main(["--root", str(root), "--ids-from", str(sandbox / "ids.txt"), "--db", str(args.db),
                           "--permissions", str(args.launch / "permissions.tsv"),
                           "--state", str(sandbox / "publish-state.json"), "--dry-run"])
    plan = sandbox / "publish-dry-run.txt"
    plan.write_text(cap.getvalue(), encoding="utf-8")
    text = cap.getvalue()
    keys = re.findall(r"dharmatube-subs/((?:subs|tr)/[^ ]+\.json)", text)
    regs = re.findall(r'"kind": "(transcript|translation)"', text)
    print(f"   {len(set(keys))} R2 keys ({sum(1 for k in set(keys) if k.startswith('subs/'))} transcripts, "
          f"{sum(1 for k in set(keys) if k.startswith('tr/'))} translations), {len(regs)} register calls "
          f"({regs.count('transcript')} transcript, {regs.count('translation')} translation; each transcript before its "
          f"translations)")
    print("   " + (text.strip().splitlines() or ["(no output)"])[-1])
    print(f"   the whole plan → {plan}")

    if args.check_site:
        step(f"4. read back, read only: GET {args.check_site}/api/sub-state/<id> for {len(kept)} talks")
        run = subs_publish.Runner(args.check_site, [], db.ROOT / "site", dry=False)
        answered, has_ai, errors = 0, 0, []
        import time
        for vid in kept:
            for wait in (0, 5, 15, 30, 60):           # the site rate-limits: back off on 429
                time.sleep(wait or args.check_pause)
                status, body = run.get(f"/api/sub-state/{vid}")
                if status != 429:
                    break
            if status == 200:
                answered += 1
                has_ai += bool(body.get("ai_langs"))
            else:
                errors.append(f"{vid} HTTP {status}")
        print(f"   {answered} of {len(kept)} answered 200; {has_ai} already have AI subtitles registered there"
              + (f"; errors: {', '.join(errors[:5])}" + (" …" if len(errors) > 5 else "") if errors else ""))
        if errors:
            rc |= 1

    step("cost of the paid run (USD)")
    c = cost_lines([{"hours": h, "tlang": lg} for h, lg in pilot_hours(args)], args.targets)
    ev = eval_cost(args) if not args.skip_eval else (0.0, 0.0)
    tier = "standard" if args.standard else "flex"
    print(f"   quality test        ≈ ${ev[0]:6.2f}   (worst case ${ev[1]:.2f})" if not args.skip_eval else
          "   quality test          skipped")
    print(f"   transcription       ≈ ${c['hours'] * TRANSCRIPT_USD_H[tier]:6.2f}   ({c['hours']:.1f} h at "
          f"${TRANSCRIPT_USD_H[tier]}/h {'Flex PayGo' if tier == 'flex' else 'standard'}; pessimistic "
          f"${c['hours'] * TRANSCRIPT_USD_H_PESSIMISTIC[tier]:.2f})")
    print(f"   translation         ≈ ${c['tr_hours'] * TRANSLATION_USD_H:6.2f}   ({c['tr_hours']:.1f} language-hours "
          f"into {','.join(args.targets)} at ${TRANSLATION_USD_H}/h, Workers AI)")
    total = ev[0] + c[tier]
    print(f"   total               ≈ ${total:6.2f}   (pessimistic ${ev[0] + c[tier + '_pess']:.2f}); publishing is free")
    tx_worst = worst_in(t_est.getvalue())
    tr_worst = worst_in(tr_est.getvalue())
    cap_ev = math.ceil(max(ev[1] * 2, ev[0] * 1.5)) if not args.skip_eval else 0
    cap_tx = math.ceil(max(tx_worst * 1.5, c["hours"] * TRANSCRIPT_USD_H_PESSIMISTIC[tier] * 1.5))
    cap_tr = math.ceil(max(tr_worst * 1.15, c["tr_hours"] * TRANSLATION_USD_H * 2))
    print(f"   ceilings (each step refuses before sending anything when its worst case is above its ceiling, and stops "
          f"when its spend reaches it): quality test {cap_ev}, transcription {cap_tx} (worst case ${tx_worst:.2f}), "
          f"translation {cap_tr} (worst case ${tr_worst:.2f}): at most ${cap_ev + cap_tx + cap_tr} in all")
    print("   the paid run, once a paying Google Cloud project exists (docs/SUBTITLES.md, Pilot):")
    print(f"   python3 pipeline/subs_pilot.py run --paid --gcp-project <PAYING_PROJECT> --billing-account <ACCOUNT> "
          + ("--skip-eval " if args.skip_eval else f"--eval-max-usd {cap_ev} ")
          + f"--max-usd {cap_tx} --tr-max-usd {cap_tr}" + (" --standard" if args.standard else ""))
    print("\ndry run done: nothing was sent, nothing paid, nothing written to the live site. Sandbox: " + str(sandbox))
    return rc


class _Tee:
    def __init__(self, out):
        self.out, self.buf = out, []

    def write(self, s):
        self.buf.append(s)
        return self.out.write(s)

    def flush(self):
        self.out.flush()

    def getvalue(self) -> str:
        return "".join(self.buf)


def tee():
    """with tee() as t: … prints as usual and keeps a copy in t.getvalue()."""
    import contextlib

    @contextlib.contextmanager
    def cm():
        t = _Tee(sys.stdout)
        with contextlib.redirect_stdout(t):
            yield t
    return cm()


def worst_in(text: str) -> float:
    m = re.search(r"worst case \$([\d.]+)", text)
    return float(m.group(1)) if m else 0.0


def pilot_hours(args) -> list[tuple[float, str]]:
    path = Path(getattr(args, "pick_file", None) or pilot_dir(args) / "pilot-list.tsv")
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        r = line.split("\t")
        if line.startswith("#") or len(r) < 4:
            continue
        out.append((float(r[1]) / 60, r[3]))
    return out


def eval_cost(args) -> tuple[float, float]:
    """(expected, worst) of the quality test still to do, from subs_eval.py estimate's own lines."""
    import contextlib
    import io
    import subs_eval
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        subs_eval.main(eval_argv(args, "estimate"))
    m = re.search(r"expected ≈ \$([\d.]+).*?worst case \$([\d.]+)", buf.getvalue(), re.S)
    return (float(m.group(1)), float(m.group(2))) if m else (0.0, 0.0)


def cmd_status(args) -> int:
    print("== transcription (transcribe.py --status; the whole database)")
    tx.main(["--status", "--db", str(args.db), "--out", str(pilot_dir(args) / "transcribe")])
    ids = pilot_ids(args)
    con = tx.connect_ro(args.db)
    done = transcribed(con, ids, r2_root(args))
    con.close()
    print(f"pilot: {len(done)} of {len(ids)} talks transcribed")
    ledger = pilot_dir(args) / "translate" / "ledger.jsonl"
    if ledger.exists():
        rows = [json.loads(l) for l in ledger.read_text(encoding="utf-8").splitlines() if l.strip()]
        real = [r for r in rows if r.get("provider") != "mock"]
        print(f"== translation: {len(real)} runs of a (talk, language), ${sum(r.get('usd') or 0 for r in real):.4f}, "
              f"{sum(1 for r in real if r.get('error'))} stopped with an error")
    tr = sorted((r2_root(args) / "tr").glob("*/*.json")) if (r2_root(args) / "tr").exists() else []
    full = sum(1 for p in tr if not json.loads(p.read_text(encoding="utf-8")).get("partial"))
    print(f"   translation files: {len(tr)} ({full} finished)")
    st = pilot_dir(args) / "publish-state.json"
    if st.exists():
        s = json.loads(st.read_text(encoding="utf-8"))
        print(f"== publish: {len(s)} keys, {sum(1 for v in s.values() if v.get('registered_sha'))} registered, "
              f"{sum(1 for v in s.values() if v.get('verified_at'))} verified on live")
    return 0


# ---------------------------------------------------------------- replay dry run (11-15 replies, nothing paid, nothing live)

REPLAY_RAW = Path.home() / "projects" / "_wt-dharmatube-trtest" / "data" / "translate-ab" / "raw"
# three accepted replies of the 11-15 run (20-minute segments from 0:00): Mandarin, English, Thai
REPLAY = [("72gmNalWezM", "orig-00000-a1.txt"), ("USC5MJVZLy8", "orig-00000-a2.txt"), ("q0FPww0lUsE", "orig-00000-a2.txt")]
REPLAY_SEG = (0, 1200)
REPLAY_MODEL = "gemini-3.5-flash-lite"    # the model of the 11-15 run


def cmd_replay(args) -> int:
    """Item 6 of the 11-28 brief: saved replies → transcript docs (transcribe.py's parse, checks, repairs, stitching)
    → translation with the mock provider (the site's translateLines) → publish --dry-run (exact R2 keys and register
    calls) → the verification plan. The raw replies are only read; nothing is uploaded or sent."""
    import glossary as gloss
    import subs_publish
    out = pilot_dir(args) / "dryrun"
    root = out / "r2"
    con = tx.connect_ro(args.db)
    gl = gloss.load()
    jobs, ids = [], []
    print(f"replay dry run: {len(REPLAY)} saved replies from {args.raw} → {out}")
    for vid, name in REPLAY:
        path = args.raw / vid / name
        text = path.read_text(encoding="utf-8")
        head, _, body = text.partition("\n") if text.startswith("#") else ("", "", text)
        p = tx.parse_transcript(body)
        a, b = REPLAY_SEG
        lines, err, mode, warns = tx.check_transcript(p, a, b, last=False)
        meta = video_meta(con, vid)
        if err or not meta:
            print(f"  {vid}: {'not in the database' if not meta else err}; skipped")
            continue
        lang = tx.canon(p["lang"])
        if lang == "zh" and tx.script_for(meta["ch_lang"]) == "Traditional":
            lang = "zh-Hant"
        merged = tx.stitch([lines], b * 1000)
        doc = tx.subs_doc(vid, lang, merged, REPLAY_MODEL, db.now_iso())
        doc["replay"] = f"11-15 test run reply {vid}/{name} ({head.strip('# ')}); dry run, never uploaded"
        sp = root / "subs" / vid / f"{lang}.json"
        tx.write_json(sp, doc)
        ids.append(vid)
        jobs.append(make_job(meta, sp, lang, args.targets, gl))
        print(f"  {vid}: {lang}, model lines {len(lines)} → {len(merged)} merged lines, ts {mode}"
              + (f"; {'; '.join(warns)}" if warns else "") + f"; licence {meta['license']} → {sp.relative_to(out)}")
    con.close()
    if not jobs:
        return 1
    (out / "ids.txt").write_text("".join(v + "\n" for v in ids), encoding="utf-8")
    print("\n== translation: what the paid run would cost (Workers AI, nothing sent)")
    run_translate(jobs, root, out / "translate", "workers-ai", None, estimate=True)
    print("\n== translation with the mock provider (the site's translateLines, offline)")
    rc = run_translate(jobs, root, out / "translate", "mock", None)
    if rc not in (0, 1):
        return rc
    report = out / "publish-dry-run.txt"
    buf = []
    for label, perm in (("with the real permission list (empty): the Creative Commons gate", args.launch / "permissions.tsv"),
                        ("as if their channels had given permission (a list written for this dry run only)",
                         write_replay_permissions(out, ids, args.db))):
        print(f"\n== publish --dry-run {label}")
        import contextlib
        import io
        cap = io.StringIO()
        with contextlib.redirect_stdout(cap):
            subs_publish.main(["--root", str(root), "--ids-from", str(out / "ids.txt"), "--db", str(args.db),
                               "--permissions", str(perm), "--state", str(out / "publish-state.json"), "--dry-run"])
        print(cap.getvalue(), end="")
        buf.append(f"## publish --dry-run {label}\n\n{cap.getvalue()}\n")
    report.write_text("".join(buf), encoding="utf-8")
    print(f"\nreplay dry run done: transcripts {root / 'subs'}, mock translations {root / 'tr'}, publish plan {report}")
    return 0


def write_replay_permissions(out: Path, ids: list[str], dbp: Path) -> Path:
    con = tx.connect_ro(dbp)
    p = out / "permissions-dryrun.tsv"
    rows = [con.execute("SELECT v.channel_id, COALESCE(c.api_title, c.name) FROM videos v LEFT JOIN channels c ON "
                        "c.channel_id = v.channel_id WHERE v.video_id = ?", (v,)).fetchone() for v in ids]
    con.close()
    p.write_text("# dry run only: these channels have NOT given permission\n" +
                 "".join(f"{r[0]}\t{r[1]}\tnobody (dry run)\t-\t-\tnot a real permission\n" for r in rows if r),
                 encoding="utf-8")
    return p


# ---------------------------------------------------------------- main

def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--db", type=Path, default=db.DB_PATH)
        p.add_argument("--launch", type=Path, default=LAUNCH_DIR, help="data/translate-launch (cc-essence.tsv, pilot/)")
        p.add_argument("--targets", default=",".join(TARGETS), help="translation languages (default zh,en)")

    s = sub.add_parser("select", help="free: write pilot/pilot-list.tsv and print its cost")
    common(s)
    s.add_argument("--mix", default=DEFAULT_MIX, help=f"hours per spoken language (default {DEFAULT_MIX})")
    s.add_argument("--cap-share", type=float, default=CAP_SHARE, help="most of a language's hours one channel may give")
    s.add_argument("--max-minutes", type=int, default=MAX_MINUTES)

    def tr_opts(p):
        p.add_argument("--provider", default="workers-ai", choices=["workers-ai", "mock"],
                       help="the site's translator on Workers AI (as live), or the offline mock")
        p.add_argument("--tr-max-usd", type=float, help="ceiling for the translation step (Cloudflare Workers AI)")
        p.add_argument("--parallel", type=int, default=2, help="talks translated at once (each 4 chunks at once)")
        p.add_argument("--max-inflight", type=int, default=0,
                       help="model calls in flight across all talks (0: 4 per talk). Workers AI's per-minute limit is "
                            "the account's, shared with the live site")
        p.add_argument("--min-gap-ms", type=int, default=0, help="at least this long between two model calls' starts")
        p.add_argument("--pick-file", type=Path, help="default pilot/pilot-list.tsv")

    s = sub.add_parser("translate", help="translate the finished transcripts with the site's translator")
    common(s)
    tr_opts(s)
    s.add_argument("--estimate", action="store_true", help="free: what is left and its worst case, nothing sent")

    s = sub.add_parser("run", help="PAID with --paid: quality test → transcribe → translate → (with --publish) publish; "
                                   "--dry-run is free")
    common(s)
    tr_opts(s)
    s.add_argument("--dry-run", action="store_true", help="free: request bodies, estimates, the whole chain in a sandbox")
    s.add_argument("--check-site", help="dry run: read-only GET /api/sub-state/<id> of every talk on this site, "
                                        "e.g. http://localhost:8799")
    s.add_argument("--check-pause", type=float, default=0.5, help="seconds between --check-site reads")
    s.add_argument("--paid", action="store_true", help="required to spend money (with --gcp-project and the ceilings)")
    s.add_argument("--gcp-project", help="REQUIRED with --paid: the paying Google Cloud project (never the trial credit)")
    s.add_argument("--billing-account", help="refuse unless the project is on this billing account")
    s.add_argument("--allow-trial-credit", action="store_true",
                   help="let the $300 trial-credit project (DHARMATUBE_GCP_PROJECT, or a project on its billing account) "
                        "pay for the quality test and transcription; every other guard stays")
    s.add_argument("--max-usd", type=float, help="ceiling for transcription (Vertex)")
    s.add_argument("--eval-max-usd", type=float, help="ceiling for the quality test (Vertex)")
    s.add_argument("--skip-eval", action="store_true", help="leave out the quality test (subs_eval.py)")
    s.add_argument("--standard", action="store_true", help="standard price instead of Flex PayGo")
    s.add_argument("--concurrency", type=int, default=4, help="talks transcribed at once")
    s.add_argument("--segment-minutes", type=int, default=SEGMENT_MIN,
                   help=f"minutes of video per transcription call (default {SEGMENT_MIN}: longer ones lose the clock)")
    s.add_argument("--publish", action="store_true", help="also upload, register and verify on the live site")

    s = sub.add_parser("publish", help="LIVE: upload, register and verify the finished pilot files")
    common(s)
    s.add_argument("--dry-run", action="store_true")
    s.add_argument("--pick-file", type=Path)

    s = sub.add_parser("status", help="progress and spend of every step")
    common(s)
    s.add_argument("--pick-file", type=Path)

    s = sub.add_parser("replay-dry-run", help="free: 3 saved 11-15 replies through every step, nothing live")
    common(s)
    s.add_argument("--raw", type=Path, default=REPLAY_RAW, help="the 11-15 run's raw replies (read only)")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    args.targets = [t.strip() for t in args.targets.split(",") if t.strip()]
    return {"select": cmd_select, "translate": cmd_translate, "run": cmd_run, "publish": cmd_publish,
            "status": cmd_status, "replay-dry-run": cmd_replay}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
