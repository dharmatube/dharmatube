#!/usr/bin/env python3
"""Channel-list helpers that work offline: the seed line format, the checks of docs/STANDARD.md that numbers can
decide (G3-G5), and the pipeline's working score per channel (docs/STANDARD.md, "How talks are placed"). No network.

This file used to verify the seed list by fetching public YouTube pages (@handle/videos tabs and search results)
with a browser User-Agent and reading channel ids and subscriber counts out of the HTML. YouTube's Developer
Policies forbid that (III.E.6 "scrape YouTube Applications ... or obtain scraped YouTube data", III.I.14 "use any
technology other than YouTube API Services to access or retrieve API Data"; compliance audit 2026-11-26, P0-1), so
every network path was removed on 2026-11-27 and the scraped numbers (subscribers, videos, last_upload_days) were
taken out of channels/*.jsonl and the .md lists. Channel facts now come only from the YouTube Data API
(pull_videos.py fills channels.api_* from channels.list), and new channels are added with apply_additions.py from
API-checked additions files. The page caches data/verify_cache_*.json hold scraped data and should be deleted.

What is left, used by merge_channels.py, apply_additions.py and exclude_channels.py:
  score(row)      gates G3-G5 of docs/STANDARD.md, then the working score (never published per channel):
                  authority 40 + dharma 20 + activity 15 + reach 15 + depth 10.
                  Rows without the statistics keep the score and band they were given (merge_channels.py does not
                  recompute those).
  load_seed(path) parse a seed file (offline)

Seed line (v1, 10 fields + optional query and flags):
  tier | name | handles | category | language | region | tradition | kind | dharma | why | query | flags
  tier: the old A–Z letter, kept only as a fallback input for pipeline/taxonomy.py (school / content); `-` or blank
        for new lines. A `?` in front still marks a candidate you are unsure about.
  tradition: theravada / mahayana / vajrayana / secular / pan (blank = the old letter's default, else pan)
  kind: official / lineage / pro / creator-pro / creator / archive (blank = official for old letters S–X, creator-pro otherwise).
        archive = an unofficial archive of a teacher who has no official channel (shown as 「非官方整理」);
        its layer and band are capped at 收录 (decision of 2026-11-09).
  flags: optional, space-separated. `exempt` = an official channel that G3 (≥10 videos) and G4 (staleness) do not
        drop (decision of 2026-11-09: official channels are not judged by video count, stopped ones are kept);
        `cap=<layer>` = layer_cap (core / major / listed / watch).
  dharma: core / major / half (blank = core).
"""
from __future__ import annotations

import pathlib
import sys

TIERS = {  # legacy letters: still accepted in seed lines, never shown
    "A": "南传：泰国与老挝", "B": "南传：缅甸内观与阿毗达摩", "C": "南传：斯里兰卡与其他",
    "D": "汉传：禅", "E": "汉传：净土", "F": "汉传：教下与律", "G": "汉传：人间佛教与综合道场",
    "H": "藏传：宁玛", "I": "藏传：噶举", "J": "藏传：萨迦", "K": "藏传：格鲁", "L": "藏传：觉囊、利美与跨派",
    "M": "禅：日本及其西方传承", "N": "日本：净土、真言、天台、日莲", "O": "韩国佛教", "P": "越南佛教",
    "Q": "西方内观与世俗佛法", "R": "新乘与佛教复兴地区",
    "S": "学术与佛学院", "T": "经典、翻译与文献", "U": "佛教媒体与电视台", "V": "纪录片、访谈与播客",
    "W": "诵经、梵呗与佛教音声", "X": "佛教艺术、遗产与朝圣", "Y": "入门、故事与少儿", "Z": "禅修指引与身心科学",
}
OFFICIAL_TIERS = set("STUVWX")                     # default kind=official
TRADITIONS = ("theravada", "mahayana", "vajrayana", "secular", "pan")
TRADITION_DEFAULT = {**dict.fromkeys("ABC", "theravada"), **dict.fromkeys("DEFGMNOP", "mahayana"),
                     **dict.fromkeys("HIJKL", "vajrayana"), "Q": "secular"}   # everything else: pan
KIND_PTS = {"official": 40, "lineage": 36, "pro": 32, "archive": 32, "creator-pro": 24, "creator": 12}
DHARMA_PTS = {"core": 20, "major": 14, "half": 8}
STATS = ("subscribers", "videos", "last_upload_days")   # inputs of score(); only ever from the YouTube API now

REFUSAL = ("verify_channels.py no longer fetches anything: it read YouTube's web pages, which the YouTube API "
           "Developer Policies forbid (III.E.6, III.I.14). Channel facts come from the Data API (pull_videos.py), new "
           "channels from apply_additions.py; this module only keeps score() and load_seed().")


def has_stats(row: dict) -> bool:
    return any(row.get(k) is not None for k in STATS)


def score(row):
    """The gates of docs/STANDARD.md that numbers can check (G3-G5) first, then the pipeline's working score (docs/STANDARD.md,
    "How talks are placed"; never published per channel): authority 40 + relevance 20 + activity 15 + size 15 + depth 10.
    Inputs subscribers / videos / last_upload_days must be YouTube API values (or absent)."""
    kind, subs = row.get("kind", "creator"), row.get("subscribers") or 0
    vids, days = row.get("videos"), row.get("last_upload_days")
    gates = []
    # the Dharma does not go out of date: official, lineage archive, monastic or scholar with ≥ 20 videos counts as an
    # archive when it has stopped; a creator needs ≥ 100 videos and ≥ 10,000 subscribers
    archive_ok = ((vids or 0) >= 20 and kind in ("official", "lineage", "pro", "archive")) or ((vids or 0) >= 100 and subs >= 10000)
    exempt = bool(row.get("gate_exempt")) and kind == "official"   # an official channel: no video count, included when it has stopped (2026-11-09)
    archive_ok = archive_ok or exempt
    if vids is not None and vids < 10 and not exempt:
        gates.append("G3 视频不足10条")
    if days is not None and days > 730 and not archive_ok:
        gates.append("G4 停更超2年")
    if subs < 1000 and kind in ("creator", "creator-pro"):
        gates.append("G5 创作者订阅不足1000")
    act = 0 if days is None else (15 if days <= 30 else 12 if days <= 90 else 9 if days <= 365 else 5 if days <= 730 else (2 if archive_ok else 0))
    reach = 15 if subs >= 1e6 else 12 if subs >= 1e5 else 9 if subs >= 1e4 else 6 if subs >= 1e3 else 3
    depth = 0 if vids is None else (10 if vids >= 500 else 8 if vids >= 100 else 5 if vids >= 30 else 2 if vids >= 10 else 0)
    total = KIND_PTS[kind] + DHARMA_PTS[row.get("dharma", "core")] + act + reach + depth
    band = "不收" if gates else ("主推" if total >= 85 and subs >= 3000 else "收录" if total >= 60 else "候补" if total >= 45 else "不收")
    if band == "主推" and (row.get("layer_cap") or ("listed" if kind == "archive" else None)) in ("listed", "watch"):
        band = "收录"   # a layer cap of 收录 or lower also keeps the band out of 主推
    return total, band, gates


def load_seed(path: pathlib.Path) -> list[dict]:
    entries = []
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 10:
            print(f"BAD SEED LINE (need 10 fields): {line}", file=sys.stderr)
            continue
        tier, name, handles, cat, lang, region, tradition, kind, dharma, why = parts[:10]
        flags = parts[11].split() if len(parts) > 11 else []
        t = tier.lstrip("?").strip("-").strip() or None
        entries.append({
            "tier": t, "unsure": tier.startswith("?"), "name": name,
            "handles": handles.split(), "category": cat, "language": lang,
            "region": region or "global", "tradition": tradition or TRADITION_DEFAULT.get(t, "pan"),
            "kind": kind or ("official" if t in OFFICIAL_TIERS else "creator-pro"),
            "dharma": dharma or "core", "why": why,
            "query": parts[10] if len(parts) > 10 and parts[10] else name,
            "gate_exempt": "exempt" in flags,
            "layer_cap": next((f[4:] for f in flags if f.startswith("cap=")), None),
        })
        assert all(f == "exempt" or f[4:] in ("core", "major", "listed", "watch") and f.startswith("cap=") for f in flags), line
        assert not entries[-1]["gate_exempt"] or entries[-1]["kind"] == "official", "exempt is for official channels: " + line
        assert (t is None or t in TIERS) and entries[-1]["kind"] in KIND_PTS and entries[-1]["dharma"] in DHARMA_PTS and entries[-1]["tradition"] in TRADITIONS, line
    return entries


if __name__ == "__main__":
    print(REFUSAL, file=sys.stderr)
    sys.exit(2)
