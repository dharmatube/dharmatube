#!/usr/bin/env bash
# Apply migrations + seed/*.sql to the LOCAL D1 and upload seed/r2_manifest.txt to the LOCAL R2.
# Never touches Cloudflare: every wrangler call is --local (state lives in site/.wrangler/state).
#   bash scripts/seed-local.sh            # reset local tables, then load everything
#   bash scripts/seed-local.sh --no-reset # keep existing rows (INSERT OR REPLACE)
#   bash scripts/seed-local.sh --no-r2    # skip the R2 upload
set -euo pipefail
SITE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SITE"
export CI=1 # no interactive prompts
export WRANGLER_SEND_METRICS=false

RESET=1
R2=1
for a in "$@"; do
  case "$a" in
    --no-reset) RESET=0 ;;
    --no-r2) R2=0 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done

shopt -s nullglob
files=(seed/*.sql)
if [ ${#files[@]} -eq 0 ]; then
  echo "no seed files; run: python3 pipeline/export_d1.py --fixture" >&2
  exit 1
fi

echo "== migrations (local)"
npx wrangler d1 migrations apply DB --local 2>&1 | grep -Ev '^\s*$' | tail -n 3

if [ "$RESET" = 1 ]; then
  echo "== reset local tables"
  npx wrangler d1 execute DB --local --file scripts/reset-local.sql >/dev/null
fi

echo "== seed ${#files[@]} files"
for f in "${files[@]}"; do
  case "$(basename "$f")" in 0000_reset.sql) continue ;; esac
  printf '  %s … ' "$(basename "$f")"
  npx wrangler d1 execute DB --local --file "$f" >/dev/null
  echo ok
done

npx wrangler d1 execute DB --local --command \
  "SELECT (SELECT COUNT(*) FROM channels) AS channels, (SELECT COUNT(*) FROM videos) AS videos, (SELECT COUNT(*) FROM entities) AS entities, (SELECT COUNT(*) FROM series) AS series, (SELECT COUNT(*) FROM video_i18n) AS video_i18n" \
  2>/dev/null | grep -E '"(channels|videos|entities|series|video_i18n)"' | tr -d ' ,' | paste -sd ' ' -

if [ "$R2" = 1 ] && [ -f seed/r2_manifest.txt ]; then
  echo "== R2 (local) from seed/r2_manifest.txt"
  node scripts/r2-put-local.mjs seed/r2_manifest.txt
fi
echo "done. run: npx wrangler dev"
