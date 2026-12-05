#!/usr/bin/env python3
"""Test helper for ingest.test.mjs: the pipeline itself, on a fixture, so the Worker's rows can be compared with what the
pipeline would put online for the same videos.

    python3 -I site/src/ingest/parity_export.py SPEC.json OUTDIR

SPEC = {"channels": [pipeline channels rows], "videos": [pipeline videos rows],
        "replies": [{"ids": [video ids in request order], "text": model reply}],     # stored by label_batch.store_reply
        "requests": [[video ids], ...],                                            # label_batch.build_request user text
        "exports": {"name": [video ids], ...}}                                     # export_d1.py --made-for-kids each
Writes OUTDIR/pipe.db (a throwaway pipeline database), OUTDIR/seed-<name>/*.sql and prints
{"requests": [{"user", "max_tokens", "video_ids"}], "labels": {video_id: label json}, "errors": {video_id: error}}.
Nothing outside OUTDIR is written. Stdlib only.
"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "pipeline"))
import db as dtdb  # noqa: E402
import glossary as gloss  # noqa: E402
import label_batch  # noqa: E402
import label_videos as lv  # noqa: E402

VIDEO_COLS = ("video_id", "channel_id", "title", "description", "published_at", "duration_sec", "is_short", "is_live", "view_count",
              "default_language", "default_audio_language", "has_caption", "privacy", "detail_fetched", "list_source", "embeddable",
              "made_for_kids", "live_broadcast", "scheduled_start", "actual_start")


def main() -> int:
    spec = json.loads(Path(sys.argv[1]).read_text("utf-8"))
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    path = out / "pipe.db"
    for p in (path, path.with_name("pipe.db-wal"), path.with_name("pipe.db-shm")):
        p.unlink(missing_ok=True)
    con = dtdb.connect(path)
    for c in spec["channels"]:
        cols = list(c)
        con.execute(f"INSERT INTO channels ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [c[k] for k in cols])
    for v in spec["videos"]:
        row = {"is_short": 0, "is_live": 0, "detail_fetched": 1, "list_source": "UU", **v}
        cols = [k for k in VIDEO_COLS if k in row]
        con.execute(f"INSERT INTO videos ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [row[k] for k in cols])
    con.commit()
    g = gloss.load()
    for r in spec.get("replies", []):
        label_batch.store_reply(con, "v2", "workers-ai:test", r["ids"], r["text"], {}, None, g, ref="parity")
    con.commit()
    ctx = lv.Ctx(con=con, db_path=path, subs_dir=out / "subs", base=out, glossary=g)
    prompt = lv.Prompt("v2")
    requests = []
    for ids in spec.get("requests", []):
        r = label_batch.build_request(ctx, prompt, ids, label_batch.MAX_OUT_PER_VIDEO)
        requests.append({"user": r["user"], "max_tokens": r["max_tokens"], "video_ids": r["video_ids"], "system": prompt.system})
    labels = {r["video_id"]: r["json"] for r in con.execute("SELECT video_id, json FROM labels")}
    errors = {r["video_id"]: r["error"] for r in con.execute("SELECT video_id, error FROM label_errors")}
    for name, keep in spec.get("exports", {}).items():
        copy = out / f"pipe-{name}.db"
        copy.unlink(missing_ok=True)
        dst = sqlite3.connect(copy)
        con.backup(dst)
        dst.execute(f"DELETE FROM videos WHERE video_id NOT IN ({','.join('?' * len(keep))})", keep)
        dst.commit()
        dst.close()
        r = subprocess.run([sys.executable, "-I", str(ROOT / "pipeline" / "export_d1.py"), "--db", str(copy), "--out", str(out / f"seed-{name}"),
                            "--made-for-kids"], capture_output=True, text=True)
        if r.returncode:
            sys.stderr.write(r.stdout + r.stderr)
            return r.returncode
    con.close()
    print(json.dumps({"requests": requests, "labels": labels, "errors": errors}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
