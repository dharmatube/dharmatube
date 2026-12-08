#!/usr/bin/env bash
# A snapshot of how the live site is doing, for the operator to read on demand. Read-only.
#   bash scripts/stats.sh            today (ET)
#   bash scripts/stats.sh 2026-12-08 that ET day's AI counters
#   STATS_DAYS=30 bash scripts/stats.sh   the usage statistics of the last 30 ET days (default 7, at most 90)
# Needs DHARMATUBE_ADMIN_TOKEN in the environment and a logged-in wrangler. It prints: the health checks, the minutes D1
# was overloaded today by hour, AI calls and tokens, agent access calls, accounts and passes, and the usage statistics
# (POST /admin/stats: visitors, page views, countries, referring sites, devices, top videos, clicks, the AI's entrances;
# counted by the site's own beacon in real browsers, lib/behavior.ts). Cloudflare's zone analytics (the dashboard) count
# every request, crawlers included, so their numbers are higher.
set -euo pipefail
cd "$(dirname "$0")/.."
BASE="${BASE:-https://dharmatube.tv}"
DAY="${1:-$(TZ=America/New_York date +%F)}"
: "${DHARMATUBE_ADMIN_TOKEN:?set DHARMATUBE_ADMIN_TOKEN}"
RL_ID=$(python3 -I - <<'EOF'
import re
s = open('wrangler.jsonc').read()
m = re.search(r'"binding":\s*"RL",\s*"id":\s*"([a-f0-9]{32})"', s) or re.search(r'"id":\s*"([a-f0-9]{32})"[^}]*"binding":\s*"RL"', s)
print(m.group(1) if m else '')
EOF
)

echo "== health ($(date -u +%H:%M) UTC)"
curl -s -m 60 -X POST -H "Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN" "$BASE/admin/health" | python3 -I -c "
import json, sys
d = json.load(sys.stdin)
for c in d['checks']:
    print('  %-11s %-4s %s' % (c['key'], 'ok' if c['ok'] else 'FAIL', c['detail'][:100]))
print('  open alerts:', [a['title'] for a in d.get('open_alerts', [])] or 'none')"

echo "== D1 overload minutes today (UTC hour:minutes)"
UTC_DAY=$(date -u +%Y%m%d)
for kind in d1 guard; do
  npx wrangler kv key list --namespace-id "$RL_ID" --prefix "ops:busy:$kind:$UTC_DAY" --remote 2>/dev/null | python3 -I -c "
import json, sys, collections
ks = [x['name'][-12:] for x in json.load(sys.stdin)]
c = collections.Counter(s[8:10] for s in ks)
print('  %-5s total %d |' % ('$kind', len(ks)), ' '.join('%s:%d' % (h, n) for h, n in sorted(c.items())))"
done

echo "== AI on $DAY (ET): calls that reached a model, tokens, visitors by IP"
npx wrangler kv key list --namespace-id "$RL_ID" --prefix "ai:$DAY:" --remote 2>/dev/null | python3 -I -c "
import json, sys, collections
names = [x['name'] for x in json.load(sys.stdin)]
ips = collections.defaultdict(set)
for n in names:
    p = n.split(':')
    if len(p) >= 5 and p[3] == 'ip': ips[p[2]].add(p[4])
print('  people (distinct IPs) per feature:', {k: len(v) for k, v in ips.items()} or 'none')
print('\n'.join(n for n in names if ':ip:' not in n))" | while read -r line; do
  case "$line" in
    ai:*) printf '  %-34s %s\n' "$line" "$(npx wrangler kv key get --namespace-id "$RL_ID" "$line" --remote 2>/dev/null | head -c 40)" ;;
    *) echo "  $line" ;;
  esac
done

echo "== agent access (MCP and /api/v1)"
curl -s -m 40 -X POST -H "Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN" "$BASE/admin/agent-usage" | python3 -I -c "
import json, sys
d = json.load(sys.stdin)
print('  on:', d.get('on'))
for day, v in sorted(d.get('days', {}).items()):
    print('  %s total %d errors %d via %s tools %s' % (day, v['total'], v['errors'], v.get('via'), v.get('tools')))"

echo "== accounts and passes"
npx wrangler d1 execute dharmatube-users --remote --json --command "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM users WHERE created_at >= (CAST(strftime('%s','now') AS INTEGER) - 86400) * (CASE WHEN (SELECT MAX(created_at) FROM users) > 20000000000 THEN 1000 ELSE 1 END)) AS users_24h, (SELECT COUNT(*) FROM passes) AS passes, (SELECT COUNT(*) FROM pass_codes) AS codes, (SELECT COUNT(*) FROM invites) AS invites" 2>/dev/null | python3 -I -c "
import json, sys
d = json.load(sys.stdin)
print(' ', d[0]['results'][0])"

echo "== usage statistics, last ${STATS_DAYS:-7} ET days (POST /admin/stats; real browsers only)"
curl -s -m 60 -X POST -H "Authorization: Bearer $DHARMATUBE_ADMIN_TOKEN" "$BASE/admin/stats?days=${STATS_DAYS:-7}" | BASE="$BASE" python3 -I -c "
import json, os, sys
d = json.load(sys.stdin)
if 'error' in d:
    print('  not available:', d.get('error'), d.get('detail', ''))
    sys.exit(0)
t = d['totals']
print('  on: %s   %s .. %s' % (d['on'], d['since'], d['until']))
print('  %-10s %9s %6s %7s' % ('day', 'visitors', 'new', 'views'))
for x in d['per_day']:
    print('  %-10s %9d %6d %7d' % (x['day'], x['visitors'], x['new_visitors'], x['views']))
print('  total: %d visitors (%d new), %d page views; %d plays of %d videos, %.1f h watched, %d to the end' % (
    t['visitors'], t['new_visitors'], t['views'], t['plays'], t['videos'], t['watch_s'] / 3600, t['ends']))
line = lambda rows, k, v, n=10: ' · '.join('%s %s' % (r[k], r[v]) for r in rows[:n]) or '-'
print('  pages (views):      ', line(d['page'], 'kind', 'views', 14))
print('  languages (views):  ', line(d['lang'], 'lang', 'views'))
print('  countries (visitors):', ' · '.join('%s %d/%d' % (r['country'], r['visitors'], r['views']) for r in d['country'][:20]) or '-', '(visitors/views)')
print('  devices (views):    ', line(d['device'], 'device', 'views'))
print('  arrived from (visitors/arrivals):', ' · '.join('%s %d/%d' % (r['host'], r['visitors'], r['arrivals']) for r in d['ref'][:20]) or '-')
print('  tags (arrivals):    ', line(d['utm'], 'tag', 'arrivals'))
print('  clicks:             ', line(d['clicks'], 'src', 'n'))
print('  AI entrances:       ', line(d['ai'], 'entrance', 'n', 30))
base = os.environ.get('BASE', '')
print('  top videos (plays, minutes, finished):')
for v in d['videos'][:20]:
    done = '-' if v['completion'] is None else '%d%%' % round(v['completion'] * 100)
    print('    %5d %7.0f %5s  %s/v/%s' % (v['plays'], v['watch_s'] / 60, done, base, v['video_id']))
print('  search words -> opened video (clicks, average place):')
for r in d['search'][:20]:
    print('    %4d  %5s  %-40s -> %s' % (r['n'], r['avg_pos'], r['words'][:40], r['video_id']))
print('  page -> opened video (clicks, average place):')
for r in d['entity'][:20]:
    print('    %4d  %5s  %-40s -> %s' % (r['n'], r['avg_pos'], r['page'][:40], r['video_id']))"
