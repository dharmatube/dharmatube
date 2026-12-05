#!/usr/bin/env python3
"""Apply the `add` rows of a reviewed additions file to the channel list. No network.

An additions file (e.g. data/additions-2026-11-09.json) holds channels checked with the YouTube API and a
decision per row (add / needs_call / skip). For every row with decision "add" this script:
  1. appends a seed line to channels/seed-v1-<group>.txt (handle forced with `!`; flags `exempt` and `cap=<layer>`
     as the row says; see pipeline/verify_channels.py),
  2. writes the row into channels/channels-v1-<group>.jsonl (replacing a row with the same channel_id), scored by
     verify_channels.score from the API numbers; the numbers themselves are not stored (2026-11-27, compliance P0-1),
then re-runs pipeline/merge_channels.py to regenerate channels/channels-v1.{jsonl,md,html}.

Re-running is safe: a handle already in the seed is not added twice, and a channel_id already in the group file
is replaced, not duplicated. Turning a needs_call row into an add is a matter of editing its `decision`.

Usage:
  python3 -I pipeline/apply_additions.py data/additions-2026-11-09.json            # the repo itself
  python3 -I pipeline/apply_additions.py data/additions-2026-11-09.json --root DIR # a scratch copy with channels/ and data/
  add --dry-run to print what would change and write nothing.
"""
import datetime
import json
import pathlib
import subprocess
import sys

REPO = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "pipeline"))
from verify_channels import KIND_PTS, STATS, score  # noqa: E402  (offline: the STANDARD score, no network)

GROUPS = ("sea", "zh", "tib", "jkv", "west", "cross")
SEED_FIELDS = ("group", "name", "handle", "channel_id", "category", "language", "region", "tradition", "kind", "dharma", "why")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        sys.exit(__doc__)
    root = pathlib.Path(sys.argv[sys.argv.index("--root") + 1]).resolve() if "--root" in sys.argv else REPO
    if "--root" in sys.argv:
        args = [a for a in args if pathlib.Path(a).resolve() != root]
    dry = "--dry-run" in sys.argv
    adds = [r for r in json.loads(pathlib.Path(args[0]).read_text(encoding="utf-8"))["channels"] if r.get("decision") == "add"]
    today = datetime.date.today()
    title = pathlib.Path(args[0]).stem

    for r in adds:   # fail before writing anything
        missing = [f for f in SEED_FIELDS if not r.get(f)]
        assert not missing and r["group"] in GROUPS and r["kind"] in KIND_PTS, (r.get("handle"), missing)
        assert not r.get("gate_exempt") or r["kind"] == "official", r["handle"]

    by_group = {g: [r for r in adds if r["group"] == g] for g in GROUPS}
    added_lines = replaced = new_rows = 0
    for g, rows in by_group.items():
        if not rows:
            continue
        seed_p = root / "channels" / f"seed-v1-{g}.txt"
        jsonl_p = root / "channels" / f"channels-v1-{g}.jsonl"
        seed = seed_p.read_text(encoding="utf-8")
        seen = {h.lstrip("!@").lower() for ln in seed.splitlines() if "|" in ln and not ln.startswith("#")
                for h in ln.split("|")[2].split()}
        group_rows = [json.loads(ln) for ln in jsonl_p.read_text(encoding="utf-8").splitlines() if ln.strip()]
        new_seed = []
        for r in rows:
            h = r["handle"].lstrip("@")
            flags = (["exempt"] if r.get("gate_exempt") else []) + ([f"cap={r['layer_cap']}"] if r.get("layer_cap") else [])
            if h.lower() not in seen:
                new_seed.append(" | ".join(["-", r["name"], "!" + h, r["category"], r["language"], r["region"], r["tradition"],
                                            r["kind"], r["dharma"], r["why"], "", " ".join(flags)]).rstrip(" |"))
                seen.add(h.lower())
            last = r.get("last_upload")
            days = (today - datetime.date.fromisoformat(last[:10])).days if last else r.get("last_upload_days")
            row = {"handle": "@" + h, "channel_id": r["channel_id"], "name": r["name"], "tier": None, "category": r["category"],
                   "language": r["language"], "region": r["region"], "tradition": r["tradition"], "kind": r["kind"],
                   "dharma": r["dharma"], "subscribers": r.get("subscribers"), "videos": r.get("videos"),
                   "last_upload_days": days, "why": r["why"], "verified": True}
            if r.get("gate_exempt"):
                row["gate_exempt"] = True
            if r.get("layer_cap"):
                row["layer_cap"] = r["layer_cap"]
            row["score"], row["band"], row["gates"] = score(row)
            # the API statistics decide the score but are not stored in the repo (III.E.4.b: statistics are kept at
            # most 30 days; the pipeline DB refreshes its api_* columns), so the row carries score/band/gates only
            row = {k: row[k] for k in ("handle", "channel_id", "name", "tier", "category", "language", "region", "tradition", "kind",
                                       "dharma", "why", "verified", "score", "band", "gates") if k not in STATS
                   } | {k: row[k] for k in ("gate_exempt", "layer_cap") if k in row}
            i = next((i for i, x in enumerate(group_rows) if x.get("channel_id") == r["channel_id"]), None)
            if i is None:
                group_rows.append(row)
                new_rows += 1
            else:
                group_rows[i] = row
                replaced += 1
            print(f"  {g:5} {row['band']:2} {row['score']:3} {row.get('layer_cap') or ('listed' if r['kind'] == 'archive' else '-'):6} "
                  f"{'exempt ' if r.get('gate_exempt') else ''}{r['kind']:8} {row['handle']} {r['name']}")
        added_lines += len(new_seed)
        if dry:
            continue
        if new_seed:
            sep = "" if seed.endswith("\n") else "\n"
            seed_p.write_text(seed + sep + f"# ---------- {title}（2026-11-09 定：名师非官方整理号；官方号不看视频数、停更也收） ----------\n"
                              + "\n".join(new_seed) + "\n", encoding="utf-8")
        jsonl_p.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in group_rows), encoding="utf-8")

    print(f"{len(adds)} add rows: {added_lines} new seed lines, {new_rows} new group rows, {replaced} replaced"
          + (" (dry run, nothing written)" if dry else ""))
    if dry:
        return
    merge = [sys.executable, "-I", str(REPO / "pipeline" / "merge_channels.py")]
    if root != REPO:
        merge += ["--channels-dir", str(root / "channels")]
    subprocess.run(merge, check=True)
    print("README counts are not touched; update them by hand if the list is published.")


if __name__ == "__main__":
    main()
