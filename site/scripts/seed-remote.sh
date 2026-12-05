#!/bin/bash
# For the user to run, after scripts/provision.sh and `npx wrangler d1 migrations apply DB --remote`.
# Apply every seed file to the remote D1 in order (skips 0000_reset.sql unless RESET=1). Resumable: keeps a done-list.
cd "$(dirname "$0")/.." || exit 1
if grep -q '"database_id": "REPLACE_ME"' wrangler.jsonc; then
  echo "wrangler.jsonc still has database_id REPLACE_ME: run scripts/provision.sh and paste its output first." >&2
  exit 1
fi
if grep -q "'fixture','1'" seed/*_meta.sql 2>/dev/null; then
  echo "seed/ holds the fictional fixture data. Run pipeline/export_d1.py on real data first." >&2
  exit 1
fi
DONE=seed/.remote-done; touch "$DONE"
for f in seed/*.sql; do
  b=$(basename "$f")
  [[ "$b" == 0000_reset.sql && "${RESET:-0}" != 1 ]] && continue
  grep -qx "$b" "$DONE" && continue
  echo "$(date '+%H:%M:%S') $b"
  if npx wrangler d1 execute DB --remote --file "$f" --yes >/dev/null 2>seed/.remote-err; then echo "$b" >> "$DONE"; else echo "FAILED $b"; tail -3 seed/.remote-err; exit 1; fi
done
echo "$(date '+%H:%M:%S') seed complete. Subtitles: upload the files listed in seed/r2_manifest.txt to the dharmatube-subs bucket."
