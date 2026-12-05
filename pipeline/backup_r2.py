"""Off-site copy of what exists only on this Mac and cost money or judgement to make, in the site's R2 bucket.

What it copies (audit 2026-11-26, finding B13):
  labels            the LLM labels table, every row and column (1.88M rows, ~$258 of model calls)
  channels          the pipeline's channel table: tiers, bands, schools, exclusions and why, plus each channel's pull state
  channel-verdicts  data/scan-verdict-reviewed.json, the reviewed channel decisions
  refresh-*         the 30-day refresh state: per video fetched_at, made_for_kids, privacy, detail_fetched, updated_at; per
                    playlist fetched_at and items_status; quota_log; the pipeline's meta table
Everything is read in one read-only transaction (the database is opened ?mode=ro: never written), written as gzipped
JSON lines, one object per row, cut into files of at most --chunk-mb (default 200 MiB; `wrangler r2 object put` takes
at most 300 MiB per file, "315 MB" in the R2 docs), uploaded with wrangler to
    <bucket>/backup/<ET date>/<part>-0001.jsonl.gz ... and manifest.json (rows, bytes, sha256, md5, table schemas)
The manifest goes up last: a date without one is an unfinished backup. Then the upload is verified by listing the
date's objects through the site (POST /admin/backups, bearer DHARMATUBE_ADMIN_TOKEN or ADMIN_TOKEN: wrangler has no
object listing): every file present with its size and MD5 (R2's ETag of a single-part upload). Only then are older
backups deleted, keeping the newest --keep (default 4) complete ones.

  python3 pipeline/backup_r2.py --dry-run                   # export + compress into a temp dir, print what would go up
  python3 pipeline/backup_r2.py                             # the backup (needs wrangler login and the admin token)
  python3 pipeline/backup_r2.py --list                      # the backups in R2
  python3 pipeline/backup_r2.py --restore 2026-11-27 --out ~/dt-restore    # download one, check it, rebuild restore.db

Disk: needs about 0.5 GB free in the temp dir (it stops under 5 GB). Cost: ~0.4 GB stored x 4 = ~1.6 GB of R2,
inside the 10 GB free tier; uploads are class A operations (a dozen per backup).
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
SITE_DIR = ROOT / "site"
DEFAULT_DB = ROOT / "data" / "dharmatube.db"
DEFAULT_VERDICTS = ROOT / "data" / "scan-verdict-reviewed.json"
BUCKET = "dharmatube-subs"  # site/wrangler.jsonc r2_buckets SUBS
PREFIX = "backup/"
SITE = os.environ.get("DHARMATUBE_SITE", "https://dharmatube.tv")  # site/wrangler.jsonc SITE_ORIGIN
# /admin/* answers on the workers.dev address too (site/src/lib/origin.ts): tried when SITE cannot be reached
SITE_FALLBACK = "https://dharmatube.example.workers.dev"
WRANGLER_MAX = 300 * 1024 * 1024  # wrangler 4.x MAX_UPLOAD_SIZE_BYTES
MIB = 1024 * 1024

# part -> (SQL, source table whose schema is kept for the restore, or None for a new table built from the columns)
PARTS: dict[str, tuple[str, str | None]] = {
    "labels": ("SELECT * FROM labels ORDER BY rowid", "labels"),
    "channels": ("SELECT * FROM channels ORDER BY rowid", "channels"),
    "refresh-videos": ("SELECT video_id, fetched_at, made_for_kids, privacy, detail_fetched, updated_at FROM videos ORDER BY rowid", None),
    "refresh-playlists": ("SELECT playlist_id, fetched_at, items_status, items_fetched_at FROM playlists ORDER BY rowid", None),
    "quota-log": ("SELECT * FROM quota_log ORDER BY day", "quota_log"),
    "meta": ("SELECT * FROM meta", "meta"),
}
# the table each part becomes in restore.db
RESTORE_TABLE = {"labels": "labels", "channels": "channels", "refresh-videos": "refresh_videos",
                 "refresh-playlists": "refresh_playlists", "quota-log": "quota_log", "meta": "meta"}


def et_date() -> str:
    return dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d")


def human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"


def digests(path: Path) -> tuple[str, str]:
    sha, md5 = hashlib.sha256(), hashlib.md5()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(4 * MIB), b""):
            sha.update(block)
            md5.update(block)
    return sha.hexdigest(), md5.hexdigest()


class ChunkWriter:
    """Gzipped JSON lines, cut into files of at most `limit` compressed bytes (checked every 2,000 rows)."""

    def __init__(self, out: Path, part: str, limit: int):
        self.out, self.part, self.limit = out, part, limit
        self.files: list[dict] = []
        self.raw = self.gz = None
        self.rows = 0

    def _open(self) -> None:
        name = f"{self.part}-{len(self.files) + 1:04d}.jsonl.gz"
        self.raw = (self.out / name).open("wb")
        self.gz = gzip.GzipFile(filename="", mode="wb", fileobj=self.raw, compresslevel=6, mtime=0)
        self.files.append({"name": name, "rows": 0})
        self.rows = 0

    def _close(self) -> None:
        if self.gz:
            self.gz.close()
            self.raw.close()
            f = self.files[-1]
            f["rows"] = self.rows
            p = self.out / f["name"]
            f["bytes"] = p.stat().st_size
            f["sha256"], f["md5"] = digests(p)
            self.gz = self.raw = None

    def write(self, obj: dict) -> None:
        if self.gz is None:
            self._open()
        self.gz.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")
        self.rows += 1
        # deflate keeps well under a megabyte in its buffers: 16 MiB of room keeps every file under the limit
        if self.rows % 2000 == 0 and self.raw.tell() >= self.limit - 16 * MIB:
            self._close()

    def finish(self) -> list[dict]:
        if self.gz is None and not self.files:
            self._open()  # an empty table still gets its (empty) file, so the restore knows it was there
        self._close()
        return self.files


def export(db: Path, verdicts: Path, out: Path, chunk: int) -> dict:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("BEGIN")  # one read transaction: every part from the same moment
    tables = {r["name"]: r["sql"] for r in con.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table'")}
    manifest = {"created_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "source": str(db.name),
                "format": "gzip JSON lines, one object per row", "parts": {}}
    for part, (sql, table) in PARTS.items():
        if table and table not in tables:
            print(f"  {part}: table {table} missing, skipped")
            continue
        cur = con.execute(sql)
        cols = [d[0] for d in cur.description]
        w = ChunkWriter(out, part, chunk)
        n = 0
        for row in cur:
            w.write(dict(zip(cols, row)))
            n += 1
        files = w.finish()
        manifest["parts"][part] = {"rows": n, "columns": cols, "schema": tables.get(table) if table else None,
                                   "table": RESTORE_TABLE[part], "files": files}
        print(f"  {part}: {n:,} rows -> {len(files)} file(s), {human(sum(f['bytes'] for f in files))}")
    con.rollback()
    con.close()
    if verdicts.exists():
        name = "channel-verdicts.json.gz"
        with verdicts.open("rb") as src, (out / name).open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, compresslevel=9, mtime=0) as gz:
            shutil.copyfileobj(src, gz)
        p = out / name
        sha, md5 = digests(p)
        manifest["parts"]["channel-verdicts"] = {"rows": None, "file_of": verdicts.name,
                                                 "files": [{"name": name, "bytes": p.stat().st_size, "sha256": sha, "md5": md5}]}
        print(f"  channel-verdicts: {verdicts.name} -> {human(p.stat().st_size)}")
    else:
        print(f"  channel-verdicts: {verdicts} not found, skipped")
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1))
    return manifest


def all_files(manifest: dict) -> list[dict]:
    return [f for p in manifest["parts"].values() for f in p["files"]]


def wrangler(*args: str) -> None:
    cmd = ["npx", "wrangler", *args]
    print("  $", " ".join(cmd))
    subprocess.run(cmd, cwd=SITE_DIR, check=True)


def admin_list(site: str, prefix: str) -> dict:
    token = os.environ.get("DHARMATUBE_ADMIN_TOKEN") or os.environ.get("ADMIN_TOKEN") or ""
    if not token:
        sys.exit("DHARMATUBE_ADMIN_TOKEN (or ADMIN_TOKEN) is not set: the backup cannot be listed or verified")
    def call(base: str) -> dict:
        req = urllib.request.Request(f"{base.rstrip('/')}/admin/backups?prefix={urllib.parse.quote(prefix)}", method="POST",
                                     headers={"authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())
    try:
        return call(site)
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError as e:  # no answer at all (DNS, certificate): the old address still serves /admin/*
        if site.rstrip("/") == SITE_FALLBACK:
            raise
        print(f"{site} unreachable ({e.reason}): using {SITE_FALLBACK}")
        return call(SITE_FALLBACK)


def backup(args: argparse.Namespace) -> None:
    date = args.date or et_date()
    work = Path(tempfile.mkdtemp(prefix="dt-backup-", dir=args.workdir))
    free = shutil.disk_usage(work).free
    print(f"free space in {work.parent}: {human(free)}")
    if free < 5 * 1024**3:
        shutil.rmtree(work)
        sys.exit("less than 5 GB free: stopped")
    if not args.dry_run:
        admin_list(args.site, PREFIX)  # the token and the route answer before anything goes up
    try:
        print(f"exporting {args.db} (read-only) -> {work}")
        manifest = export(args.db, args.verdicts, work, args.chunk_mb * MIB)
        files = all_files(manifest)
        total = sum(f["bytes"] for f in files)
        big = max(f["bytes"] for f in files)
        print(f"total {human(total)} in {len(files)} files + manifest; largest {human(big)} (wrangler limit {human(WRANGLER_MAX)})")
        if big > WRANGLER_MAX:
            sys.exit(f"a file is over wrangler's limit: lower --chunk-mb (now {args.chunk_mb})")
        dest = f"{BUCKET}/{PREFIX}{date}"
        if args.dry_run:
            print(f"dry run: nothing uploaded. A real run puts these under {dest}/ with")
            print(f"  npx wrangler r2 object put {dest}/<file> --file <file> --remote --content-type application/gzip   (from site/)")
            print(f"then verifies with POST {args.site}/admin/backups and keeps the newest {args.keep} backups")
            return
        for f in files:
            wrangler("r2", "object", "put", f"{dest}/{f['name']}", "--file", str(work / f["name"]), "--remote", "--content-type", "application/gzip")
        wrangler("r2", "object", "put", f"{dest}/manifest.json", "--file", str(work / "manifest.json"), "--remote", "--content-type", "application/json")
        # verify: every file there, with its size and MD5
        got = {o["key"]: o for o in admin_list(args.site, f"{PREFIX}{date}/").get("objects", [])}
        bad = [f["name"] for f in files if got.get(f"{PREFIX}{date}/{f['name']}", {}).get("size") != f["bytes"]
               or got[f"{PREFIX}{date}/{f['name']}"].get("etag", f["md5"]) != f["md5"]]
        if f"{PREFIX}{date}/manifest.json" not in got:
            bad.append("manifest.json")
        if bad:
            sys.exit(f"verification FAILED for {', '.join(bad)}: older backups kept, nothing deleted")
        print(f"verified: {len(files) + 1} objects under {dest}/ match sizes and MD5")
        # keep the newest `keep` complete backups; unfinished dates older than the newest complete one go too
        listing = admin_list(args.site, PREFIX)
        dates = sorted(listing.get("dates", []), key=lambda d: d["date"])
        complete = [d["date"] for d in dates if d.get("complete")]
        keep = set(complete[-args.keep:])
        newest = complete[-1] if complete else date
        old = [d["date"] for d in dates if d["date"] not in keep and (d.get("complete") or d["date"] < newest)]
        for d in old:
            for o in admin_list(args.site, f"{PREFIX}{d}/").get("objects", []):
                wrangler("r2", "object", "delete", f"{BUCKET}/{o['key']}", "--remote")
            print(f"  deleted backup {d}")
        print(f"done: backups kept {sorted(keep)}")
    finally:
        if args.keep_files:
            print(f"files kept in {work}")
        else:
            shutil.rmtree(work, ignore_errors=True)


def list_backups(args: argparse.Namespace) -> None:
    for d in admin_list(args.site, PREFIX).get("dates", []):
        print(f"{d['date']}  {'complete' if d.get('complete') else 'UNFINISHED'}  {d.get('objects')} objects  {human(d.get('bytes', 0))}")


def restore(args: argparse.Namespace) -> None:
    out = Path(args.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    src = f"{BUCKET}/{PREFIX}{args.restore}"
    wrangler("r2", "object", "get", f"{src}/manifest.json", "--file", str(out / "manifest.json"), "--remote")
    manifest = json.loads((out / "manifest.json").read_text())
    for f in all_files(manifest):
        p = out / f["name"]
        if not (p.exists() and digests(p)[0] == f["sha256"]):
            wrangler("r2", "object", "get", f"{src}/{f['name']}", "--file", str(p), "--remote")
        if digests(p)[0] != f["sha256"]:
            sys.exit(f"{f['name']}: sha256 does not match the manifest")
    print(f"downloaded and checked {len(all_files(manifest))} files in {out}")
    db = rebuild(out, manifest)
    print(f"restore.db ready: {db} (merging into a pipeline database: docs/RUNBOOK.md, 'Restore from the R2 backup')")


def rebuild(out: Path, manifest: dict) -> Path:
    """The downloaded files -> out/restore.db (labels, channels, refresh_videos, refresh_playlists, quota_log, meta) and
    the channel decisions JSON. Row counts are checked against the manifest."""
    db = out / "restore.db"
    if db.exists():
        sys.exit(f"{db} exists: move it away first")
    con = sqlite3.connect(db)
    for part, p in manifest["parts"].items():
        if part == "channel-verdicts":
            for f in p["files"]:
                with gzip.open(out / f["name"]) as gz, (out / p["file_of"]).open("wb") as dst:
                    shutil.copyfileobj(gz, dst)
            print(f"  {p['file_of']} restored")
            continue
        table, cols = p["table"], p["columns"]
        con.execute(p["schema"] if p.get("schema") else f"CREATE TABLE {table} ({', '.join(cols)})")
        sql = f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})"
        n = 0
        for f in p["files"]:
            with gzip.open(out / f["name"], "rt", encoding="utf-8") as lines:
                batch = []
                for line in lines:
                    o = json.loads(line)
                    batch.append([o.get(c) for c in cols])
                    if len(batch) >= 10_000:
                        con.executemany(sql, batch)
                        n += len(batch)
                        batch = []
                con.executemany(sql, batch)
                n += len(batch)
        con.commit()
        if n != p["rows"]:
            sys.exit(f"{part}: {n} rows read, the manifest says {p['rows']}")
        print(f"  {table}: {n:,} rows")
    con.close()
    return db


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--dry-run", action="store_true", help="export and compress, print the sizes, upload nothing")
    ap.add_argument("--list", action="store_true", help="list the backups in R2")
    ap.add_argument("--restore", metavar="DATE", help="download backup DATE (YYYY-MM-DD) into --out and rebuild restore.db")
    ap.add_argument("--out", default="dt-restore", help="--restore: where to put the files (default ./dt-restore)")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB, help=f"pipeline database (default {DEFAULT_DB})")
    ap.add_argument("--verdicts", type=Path, default=DEFAULT_VERDICTS, help="reviewed channel decisions JSON")
    ap.add_argument("--site", default=SITE, help="the site, for POST /admin/backups (listing and verification)")
    ap.add_argument("--date", help="backup folder name (default: today in New York)")
    ap.add_argument("--keep", type=int, default=4, help="complete backups to keep (default 4)")
    ap.add_argument("--chunk-mb", type=int, default=200, help="largest file in MiB (default 200; wrangler's limit is 300)")
    ap.add_argument("--workdir", default=None, help="where the temp dir goes (default the system temp dir)")
    ap.add_argument("--keep-files", action="store_true", help="keep the exported files after the run")
    args = ap.parse_args()
    if args.list:
        return list_backups(args)
    if args.restore:
        return restore(args)
    if not args.db.exists():
        sys.exit(f"{args.db} not found")
    backup(args)


if __name__ == "__main__":
    main()
