#!/usr/bin/env bash
# Creates DharmaTube's Cloudflare resources: D1, two KV namespaces, R2, Vectorize. For the user to run, once:
#   cd site && bash scripts/provision.sh
# It changes nothing in this repository. At the end it prints what to paste into wrangler.jsonc.
# Re-running after a partial failure is safe: names that already exist are looked up instead of created.
set -uo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false

D1_NAME=dharmatube
KV_TITLE=dharmatube-rl
KV_PAGES_TITLE=dharmatube-page-data # page data served stale-while-revalidate (src/lib/kv-swr.ts)
R2_NAME=dharmatube-subs
VEC_NAME=dharmatube-videos-q256
W="npx wrangler"

echo "Account:"
$W whoami 2>&1 | grep -E 'email|Account ID|│' | head -8
read -r -p "Create D1 '$D1_NAME', KV '$KV_TITLE' + '$KV_PAGES_TITLE', R2 '$R2_NAME' and Vectorize '$VEC_NAME' in this account? [y/N] " ok
[ "$ok" = "y" ] || [ "$ok" = "Y" ] || { echo "Nothing created."; exit 1; }

uuid_re='[0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}'

echo; echo "== D1: $D1_NAME"
out=$($W d1 create "$D1_NAME" 2>&1); echo "$out" | tail -n 3
D1_ID=$(echo "$out" | grep -o "$uuid_re" | head -n 1)
if [ -z "$D1_ID" ]; then
  D1_ID=$($W d1 list --json 2>/dev/null | python3 -c "import json,sys;print(next((d['uuid'] for d in json.load(sys.stdin) if d['name']=='$D1_NAME'),''))")
fi

echo; echo "== KV: $KV_TITLE"
out=$($W kv namespace create "$KV_TITLE" 2>&1); echo "$out" | tail -n 3
KV_ID=$(echo "$out" | grep -o '[0-9a-f]\{32\}' | head -n 1)
if [ -z "$KV_ID" ]; then
  KV_ID=$($W kv namespace list 2>/dev/null | python3 -c "import json,sys;print(next((d['id'] for d in json.load(sys.stdin) if d['title']=='$KV_TITLE'),''))")
fi

echo; echo "== KV: $KV_PAGES_TITLE"
out=$($W kv namespace create "$KV_PAGES_TITLE" 2>&1); echo "$out" | tail -n 3
KV_PAGES_ID=$(echo "$out" | grep -o '[0-9a-f]\{32\}' | head -n 1)
if [ -z "$KV_PAGES_ID" ]; then
  KV_PAGES_ID=$($W kv namespace list 2>/dev/null | python3 -c "import json,sys;print(next((d['id'] for d in json.load(sys.stdin) if d['title']=='$KV_PAGES_TITLE'),''))")
fi

echo; echo "== R2: $R2_NAME"
$W r2 bucket create "$R2_NAME" 2>&1 | tail -n 2

# 256 dims: @cf/qwen/qwen3-embedding-0.6b returns 1024, the site keeps the first 256 re-normalized (src/ai/embed-model.ts
# EMBED_DIMS must equal --dimensions).
echo; echo "== Vectorize: $VEC_NAME (qwen3-embedding-0.6b cut to 256 dims, cosine)"
$W vectorize create "$VEC_NAME" --dimensions=256 --metric=cosine 2>&1 | tail -n 2
# Metadata indexes must exist before the first vector is written. (--propertyName is the spelling wrangler 4 documents.)
for spec in school:string content:string channel_id:string published_at:number lang:string tradition:string orig_lang:string; do
  $W vectorize create-metadata-index "$VEC_NAME" --propertyName="${spec%%:*}" --type="${spec##*:}" 2>&1 | tail -n 1
done

cat <<PASTE

================ paste into site/wrangler.jsonc ================
  d1_databases[0].database_id : "${D1_ID:-<not found: see the output above>}"
  kv_namespaces[0].id         : "${KV_ID:-<not found: see the output above>}"         (RL)
  kv_namespaces[1].id         : "${KV_PAGES_ID:-<not found: see the output above>}"   (PAGE_DATA, replaces REPLACE_ME_PAGE_DATA)

Then uncomment these three blocks when you are ready to deploy:
  "ai": { "binding": "AI" },
  "vectorize": [{ "binding": "VEC", "index_name": "$VEC_NAME" }],
  "triggers": { "crons": ["*/5 * * * *"] },
(after that, wrangler dev also talks to your account for those bindings)

Then, from site/:
  npx wrangler d1 migrations apply DB --remote      # 0001-0009, before seeding (indexes on an empty table are instant)
  bash scripts/seed-remote.sh                       # after pipeline/export_d1.py on real data
  npx wrangler secret put ADMIN_TOKEN               # embedding admin route
  npx wrangler secret put TURNSTILE_SECRET          # plus TURNSTILE_SITE_KEY in wrangler.jsonc vars
  npx wrangler deploy
================================================================
PASTE
