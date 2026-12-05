#!/usr/bin/env python3
"""translate_launch.py — what the translated-subtitle launch needs before any paid call (data/translate-launch/).

The compliance reading (data/audit-1126/translation-plan-review.md §1, §5, §7) allows AI transcripts and translations only
for videos under YouTube's Creative Commons licence (status.license = creativeCommon, from
`pull_videos.py --refresh-licence`) and for channels that give written permission. This script reads the pipeline DB
and writes the three inputs for that gate. No model calls; `outreach --fetch` is the only step that uses the YouTube
API (channels.list, 1 unit per 50 channels, shared quota_log and cap). youtube.com pages are never fetched.

  python3 pipeline/translate_launch.py cc                  # cc-essence.tsv + cc-essence.md (totals per language, top channels)
  python3 pipeline/translate_launch.py outreach [--fetch]  # outreach-channels.tsv + outreach-channels.md
  python3 pipeline/translate_launch.py eval                # eval-set.tsv (eval-set.md is written by hand)

Site rules applied everywhere: channel not excluded, talk not by an excluded teacher (channels/excluded-teachers.jsonl,
the same test as export_d1.py), essence capped as export_d1.capped_essence does, spoken language as
export_d1.spoken_lang. Stdlib only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sqlite3
import sys
import urllib.parse
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import excluded_teachers  # noqa: E402
import export_d1  # noqa: E402
import glossary  # noqa: E402

OUT = db.DATA / "translate-launch"
CC = "creativeCommon"
CC_TYPES = ("teaching", "commentary", "qa", "lecture", "guided-meditation", "retreat")          # item 2
TALK_TYPES = CC_TYPES + ("story", "interview")             # the review's "talk types" (§5 rule 1, appendix B)
EVAL_LANGS = ("zh", "en", "th", "vi", "ko", "ja", "km", "si", "my", "bo")


# ───────────────────────── loading ─────────────────────────

def clean(s) -> str:
    return re.sub(r"[\t\r\n]+", " ", str(s or "")).strip()


def load_channels(con) -> dict[str, dict]:
    return {r["channel_id"]: dict(r) for r in con.execute("SELECT * FROM channels")}


class SiteRules:
    """What export_d1.py drops or rewrites for the site: excluded channels, excluded teachers' talks, capped essence."""

    def __init__(self):
        self.teachers = excluded_teachers.load()
        self.keys = excluded_teachers.entity_keys(self.teachers)
        self.gl = glossary.load() if self.teachers else None

    def excluded_talk(self, v: dict, lab: dict, ch: dict) -> str | None:
        if not self.teachers:
            return None
        names = lab.get("teachers") or []
        names = [names] if isinstance(names, str) else names
        slugs = (self.gl.resolve("teachers", x.strip()[:120]) or export_d1.slugify(x.strip()[:120])
                 for x in names if isinstance(x, str) and x.strip())
        linked = {self.keys[("teacher", s)] for s in slugs if ("teacher", s) in self.keys}
        hit = excluded_teachers.talk_of(self.teachers, v.get("title"), (v.get("description") or "")[:1500], linked,
                                        ch.get("api_title") or ch.get("name"))
        return hit[0] if hit else None


def essence3_videos(con, channels: dict[str, dict], rules: SiteRules) -> list[dict]:
    """Every detailed, still-present video labelled essence 3 (prompt v2), with the fields all three outputs need.
    One pass over the labels (about a minute on the full DB)."""
    rows = con.execute(
        """SELECT v.video_id, v.channel_id, v.title, v.description, v.duration_sec, v.view_count, v.published_at,
                  v.privacy, v.embeddable, v.made_for_kids, v.license, v.is_short, v.is_live, v.live_broadcast,
                  v.list_source, v.default_audio_language, v.default_language, l.json AS label
           FROM labels l JOIN videos v ON v.video_id = l.video_id
           WHERE l.prompt_version = 'v2' AND json_valid(l.json) AND CAST(json_extract(l.json, '$.essence') AS INTEGER) = 3
             AND v.detail_fetched = 1 AND COALESCE(v.privacy, '') != 'missing'""").fetchall()
    out = []
    for r in rows:
        v = dict(r)
        ch = channels.get(v["channel_id"]) or {}
        lab = json.loads(v.pop("label"))
        v["lab"] = lab
        v["ch"] = ch
        v["essence"] = export_d1.capped_essence(lab, v["duration_sec"])
        v["lang"] = export_d1.spoken_lang(lab, v, ch) or "?"
        v["minutes"] = (v["duration_sec"] or 0) / 60
        v["ctype"] = lab.get("content_type")
        v["ex_teacher"] = rules.excluded_talk(v, lab, ch)
        v["ch_excluded"] = export_d1.as_int(ch.get("excluded")) == 1
        v["channel_name"] = clean(ch.get("api_title") or ch.get("name") or v["channel_id"])
        out.append(v)
    return out


def playable(v: dict) -> bool:
    """On the site and playable in the embed: public, embeddable, not a Short or a live/upcoming stream."""
    return (v["privacy"] == "public" and v["embeddable"] == 1 and not v["is_short"] and not v["is_live"]
            and (v["live_broadcast"] or "none") == "none")


def on_site(v: dict) -> bool:
    return playable(v) and not v["ch_excluded"] and not v["ex_teacher"] and v["essence"] == 3


def rel(lab: dict) -> int:
    return export_d1.as_int(lab.get("dharma_relevance")) or 0


# ───────────────────────── item 2: Creative Commons essence set ─────────────────────────

def cc_eligible(v: dict) -> bool:
    lab = v["lab"]
    return (on_site(v) and v["license"] == CC and rel(lab) >= 2 and lab.get("restricted") is not True
            and v["made_for_kids"] == 0 and 10 <= v["minutes"] <= 120 and v["ctype"] in CC_TYPES)


def cmd_cc(con, args) -> int:
    channels = load_channels(con)
    vids = essence3_videos(con, channels, SiteRules())
    e3 = [v for v in vids if v["essence"] == 3]
    known = sum(v["license"] is not None for v in e3)
    if known < len(e3) * 0.99 and not args.force:
        print(f"only {known:,} of {len(e3):,} essence-3 videos have a licence yet; run pull_videos.py "
              "--refresh-licence 0 --licence-essence 3 first (or --force)", file=sys.stderr)
        return 2
    sel = [v for v in vids if cc_eligible(v)]
    # the same rule without the licence: how much of the eligible essence the CC part is
    base = [v for v in vids if cc_eligible({**v, "license": CC})]
    OUT.mkdir(parents=True, exist_ok=True)
    lang_h = Counter()
    for v in sel:
        lang_h[v["lang"]] += v["minutes"] / 60
    sel.sort(key=lambda v: (-lang_h[v["lang"]], v["lang"], -(v["view_count"] or 0)))
    with (OUT / "cc-essence.tsv").open("w", encoding="utf-8") as f:
        f.write("video_id\tchannel\ttitle\tspoken_lang\tminutes\tviews\n")
        for v in sel:
            f.write(f"{v['video_id']}\t{v['channel_name']}\t{clean(v['title'])}\t{v['lang']}\t{v['minutes']:.0f}\t"
                    f"{v['view_count'] or 0}\n")
    by_lang: dict[str, list] = defaultdict(lambda: [0, 0.0, 0, 0.0])
    for v in sel:
        by_lang[v["lang"]][0] += 1
        by_lang[v["lang"]][1] += v["minutes"] / 60
    for v in base:
        by_lang[v["lang"]][2] += 1
        by_lang[v["lang"]][3] += v["minutes"] / 60
    chan: dict[str, list] = defaultdict(lambda: [0, 0.0, Counter(), ""])
    for v in sel:
        c = chan[v["channel_id"]]
        c[0] += 1
        c[1] += v["minutes"] / 60
        c[2][v["lang"]] += 1
        c[3] = v["channel_name"]
    tot_n, tot_h = len(sel), sum(v["minutes"] for v in sel) / 60
    base_n, base_h = len(base), sum(v["minutes"] for v in base) / 60
    lic = Counter(v["license"] for v in e3)
    lines = [f"# Creative Commons essence set — {db.now_iso()[:10]}", "",
             "`cc-essence.tsv`: essence 3 (capped as on the site), dharma relevance ≥ 2, not restricted, not made for kids, "
             "public, embeddable, 10–120 minutes, content type " + " / ".join(CC_TYPES) + ", `status.license = "
             "creativeCommon`; channel not excluded, not an excluded teacher's talk. Written by "
             "`python3 pipeline/translate_launch.py cc`.", "",
             f"Licences known for {known:,} of {len(e3):,} essence-3 videos: creativeCommon {lic.get(CC, 0):,}, "
             f"youtube {lic.get('youtube', 0):,}, unknown {lic.get(None, 0):,}.", "",
             f"**{tot_n:,} videos, {tot_h:,.0f} hours** are Creative Commons, out of {base_n:,} videos / {base_h:,.0f} h "
             f"that pass the same rule regardless of licence ({100 * tot_h / max(base_h, 1):.1f}% of the hours).", "",
             "## Per spoken language", "", "| lang | CC videos | CC hours | all eligible videos | all eligible hours | CC share of hours |",
             "|---|---:|---:|---:|---:|---:|"]
    for lang, (n, h, bn, bh) in sorted(by_lang.items(), key=lambda kv: (-kv[1][1], -kv[1][3])):
        if n or bh >= 50:
            lines.append(f"| {lang} | {n:,} | {h:,.1f} | {bn:,} | {bh:,.0f} | {100 * h / max(bh, 1e-9):.1f}% |")
    lines += ["", "## Top 20 channels by CC hours", "", "| # | channel | channel id | languages | videos | hours | share of CC hours |",
              "|---:|---|---|---|---:|---:|---:|"]
    for i, (cid, (n, h, langs, name)) in enumerate(sorted(chan.items(), key=lambda kv: -kv[1][1])[:20], 1):
        lg = ", ".join(k for k, _ in langs.most_common(3))
        lines.append(f"| {i} | {name} | {cid} | {lg} | {n:,} | {h:,.1f} | {100 * h / max(tot_h, 1e-9):.1f}% |")
    top = sorted(chan.values(), key=lambda c: -c[1])
    cum, k50 = 0.0, 0
    for i, c in enumerate(top, 1):
        cum += c[1]
        if not k50 and cum >= tot_h / 2:
            k50 = i
    lines += ["", f"{len(chan):,} channels hold CC essence talks; {k50} of them hold half the hours."]
    (OUT / "cc-essence.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))
    return 0


# ───────────────────────── item 3: outreach list ─────────────────────────

EMAIL = re.compile(r"(?<![\w.+-])[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}(?![\w-])")
OBF_AT = re.compile(r"\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\}|\s+at\s+(?=[A-Za-z0-9-]+\s*(?:\[|\(|\{)?\s*dot\b))\s*", re.I)
OBF_DOT = re.compile(r"\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\}|\s+dot\s+(?=[A-Za-z]{2,24}\b))\s*", re.I)
URL = re.compile(r"(?i)\b(?:https?://|www\.)[^\s<>\"'()\[\]{}，。、]+|\b(?:facebook|fb|instagram|line|lin|t|wa|tiktok)\."
                 r"(?:com|me|ee)/[^\s<>\"'()\[\]{}，。、]+")
PHONE = re.compile(r"(?i)(?:tel|phone|mobile|mob|call|hotline|contact|whats\s*app|viber|zalo|kakao|電話|电话|手機|手机|"
                   r"โทร(?:ศัพท์)?|điện thoại|đt|sđt|hotline|전화|연락처|電話番号|ទូរស័ព្ទ|දුරකථන|ဖုန်း)\s*(?:no\.?|number|"
                   r"/\s*whatsapp)?\s*[:：.\-]?\s*(\+?\(?[0-9]{1,5}\)?(?:[ .\-]?\(?[0-9]{1,5}\)?){1,6})")
MSG_ID = re.compile(r"(?i)\b(line|line id|wechat|weixin|微信|kakao(?:talk)?|telegram|zalo)\s*(?:id|号|號)?\s*[:：]\s*"
                    r"(?!https?\b|www\.|t\.me\b|line\.me\b|zalo\.me\b)(@?[A-Za-z0-9_.\-]{3,40})")
NOT_CONTACT = re.compile(r"(?i)(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|google\.com|goo\.gl|maps\.app\.goo\.gl|"
                         r"spotify\.com|apple\.com|soundcloud\.com|paypal\.(?:com|me)|buymeacoffee\.com|ko-fi\.com|"
                         r"bit\.ly|tinyurl\.com|reurl\.cc|is\.gd|ow\.ly|shorturl\.at|rb\.gy|cutt\.ly|tiny\.cc|"
                         r"amzn\.|amazon\.|apps\.apple|creativecommons\.org|ytimg\.com|ggpht\.com|gstatic\.com|"
                         r"googleusercontent\.com|wikipedia\.org|bandcamp\.com|forms\.gle|zoom\.us|zoom\.com|"
                         r"dropbox\.com|mega\.nz|1drv\.ms|onedrive\.live\.com|wetransfer\.com|archive\.org|"
                         r"vimeo\.com|dailymotion\.com|youku\.com|bilibili\.com|iqiyi\.com|rumble\.com|podbean\.com|"
                         r"anchor\.fm|list-manage\.com|mailchi\.mp|eventbrite\.|shopping\.naver\.com|book\.naver\.com|"
                         r"smartstore\.naver\.com|shopee\.|lazada\.|taobao\.com|tmall\.com|jd\.com|aliexpress\.|"
                         r"popsww\.com|dhammadownload\.com|gofundme\.com|patreon\.com/posts|discord\.gg|"
                         # third-party references, not the channel's own door: texts, subtitles, books, podcasts, files
                         r"suttacentral\.net|accesstoinsight\.org|amara\.org|84000\.co|kyobobook\.co\.kr|yes24\.com|"
                         r"aladin\.co\.kr|books\.com\.tw|podbbang\.com|podty\.me|ximalaya\.com|castbox\.fm|"
                         r"pocketcasts\.com|apple\.co|spoti\.fi|pse\.is|onelink\.to|sli\.do|pan\.baidu\.com|box\.com|"
                         r"canva\.com|notion\.site|wa\.link|qrco\.de|linkin\.bio|beacons\.ai|sharepoint\.com|"
                         r"mediafire\.com|e2ma\.net|drive\.proton\.me|icloud\.com|terabox\.com|flickr\.com|issuu\.com)")
FILE_TAIL = re.compile(r"(?i)\.(?:pdf|mp3|mp4|m4a|wav|zip|rar|docx?|pptx?|jpe?g|png|gif)$")
PATH_IDENTITY = ("facebook.com", "fb.me", "instagram.com", "twitter.com", "x.com", "tiktok.com", "weibo.com", "threads.net",
                 "vk.com", "linkedin.com", "line.me", "t.me", "telegram.me", "wa.me", "zalo.me", "m.me", "linktr.ee",
                 "medium.com", "cafe.daum.net", "cafe.naver.com", "blog.naver.com", "band.us", "patreon.com",
                 "open.kakao.com", "pf.kakao.com", "sites.google.com", "lin.ee", "douyin.com", "xiaohongshu.com")
FB_NOT_PAGE = re.compile(r"(?i)^(?:watch|share|sharer|sharer\.php|photo|photos|photo\.php|story\.php|events|hashtag|video|"
                         r"videos|reel|reels|permalink\.php|plugins|dialog|login|help|policies|media|tr)$")
SOCIAL = {"facebook": ("facebook.com", "fb.com", "fb.me", "fb.watch", "m.facebook.com"),
          "messaging": ("line.me", "lin.ee", "t.me", "telegram.me", "wa.me", "whatsapp.com", "chat.whatsapp.com",
                        "zalo.me", "open.kakao.com", "pf.kakao.com", "m.me", "messenger.com", "u.wechat.com", "viber"),
          "social": ("instagram.com", "twitter.com", "x.com", "tiktok.com", "weibo.com", "bilibili.com", "threads.net",
                     "vk.com", "linkedin.com", "pinterest.", "douyin.com", "xiaohongshu.com", "band.us", "blog.naver.com",
                     "cafe.naver.com", "pf.kakao.com", "patreon.com", "linktr.ee")}
IMAGE_TAIL = re.compile(r"(?i)\.(?:png|jpe?g|gif|webp|svg)$")
PLACEHOLDER = re.compile(r"(?i)@(?:example|domain|company|email|yourdomain|yoursite|test)\.|^(?:name|your|yourname|user|xxx)@")
TWO_SEG = {"zalo.me": ("g",), "open.kakao.com": ("o", "me"), "t.me": ("joinchat",), "line.me": ("ti",), "band.us": ("band", "n"),
           "cafe.naver.com": (), "medium.com": ()}


def norm_url(u: str) -> str | None:
    u = u.strip().rstrip(".,;:!?)]}>|*\"'”’»…").strip()
    if not u.lower().startswith("http"):
        u = "https://" + u
    m = re.match(r"(?i)https?://([^/?#]+)(.*)", u)
    if not m:
        return None
    host = m.group(1).lower().split("@")[-1]
    if "." not in host or host.endswith(".") or len(host) < 4:
        return None
    host = re.sub(r"^(?:www|m|mobile|web|business)\.", "", host).split(":")[0]
    if host == "fb.com":
        host = "facebook.com"
    path = urllib.parse.unquote(re.split(r"[?#]", m.group(2), maxsplit=1)[0])
    if (NOT_CONTACT.search(host) and host != "sites.google.com") or FILE_TAIL.search(path):
        return None
    segs = [x for x in path.split("/") if x]
    if host == "line.me" and segs and segs[0] == "R":     # line.me/R/ti/p/@id: the account is the last segment
        return f"line.me/R/ti/p/{segs[-1]}" if len(segs) > 1 else None
    if host == "sites.google.com" and len(segs) > 1:
        return f"sites.google.com/{segs[0]}/{segs[1]}"
    pid = next((h for h in PATH_IDENTITY if host == h or host.endswith("." + h)), None)
    if not pid:
        return host                                   # a website: its host is the route, not one page of it
    if not segs:
        return None
    if host == "line.me" and segs[0] == "ti":          # line.me/ti/p/@id
        return f"line.me/ti/p/{segs[-1]}" if len(segs) > 2 else None
    if segs[0] in TWO_SEG.get(host, ()):              # zalo.me/g/<id>, open.kakao.com/o/<id>, t.me/joinchat/<id>
        return f"{host}/{segs[0]}/{segs[1]}" if len(segs) > 1 else None
    if host == "facebook.com":
        if FB_NOT_PAGE.match(segs[0]):
            return None
        if segs[0] == "profile.php":
            q = re.search(r"[?&]id=(\d+)", m.group(2))
            return f"facebook.com/profile.php?id={q.group(1)}" if q else None
        if segs[0] in ("groups", "pages", "people", "pg") and len(segs) > 1:
            return f"facebook.com/{segs[0]}/{segs[1]}"
    return f"{host}/{segs[0]}"


def kind_of(url: str) -> str:
    host = url.split("/", 1)[0]
    for kind, hosts in SOCIAL.items():
        for h in hosts:
            if host == h or host.endswith("." + h) or (h.endswith(".") and host.startswith(h)) or (h == "viber" and "viber" in host):
                return kind
    return "websites"


def contacts_in(text: str) -> dict[str, set[str]]:
    """Emails, websites, Facebook, messaging, other social and phone numbers named in one text."""
    out: dict[str, set[str]] = defaultdict(set)
    if not text:
        return out
    t = OBF_DOT.sub(".", OBF_AT.sub("@", text))
    for m in EMAIL.finditer(t):
        e = m.group(0).lower().rstrip(".")
        if not IMAGE_TAIL.search(e) and not PLACEHOLDER.search(e):
            out["emails"].add(e)
    for m in URL.finditer(text):
        u = norm_url(m.group(0))
        if not u or "@" in u.split("/", 1)[0]:
            continue
        out[kind_of(u)].add(u)
    for m in PHONE.finditer(text):
        digits = re.sub(r"\D", "", m.group(1))
        if 8 <= len(digits) <= 15 and not re.fullmatch(r"(19|20)\d{6}", digits):   # not a date
            out["phones"].add(re.sub(r"\s+", " ", m.group(1)).strip())
    for m in MSG_ID.finditer(text):
        app = m.group(1).lower().replace(" id", "")
        app = {"weixin": "wechat", "微信": "wechat", "kakaotalk": "kakao"}.get(app, app)
        out["messaging"].add(f"{app}:{m.group(2)}")
    return out


CONTACT_KINDS = ("emails", "websites", "facebook", "messaging", "social", "phones")


def video_contacts(con, cid: str) -> tuple[dict[str, Counter], int]:
    """Contacts in the channel's stored video descriptions, counted by how many videos carry each one."""
    counts: dict[str, Counter] = defaultdict(Counter)
    n = 0
    for (d,) in con.execute("SELECT description FROM videos WHERE channel_id=? AND description IS NOT NULL AND description != ''",
                            (cid,)):
        n += 1
        for kind, vals in contacts_in(d).items():
            counts[kind].update(vals)
    return counts, n


def fetch_descriptions(con, ids: list[str], cap: int) -> int:
    import pull_videos as pv   # the same quota-aware client, quota_log and 30-day write path as the puller
    pv._KEY = os.environ.get("DHARMATUBE_YOUTUBE_API_KEY", "").strip()
    if not pv._KEY:
        raise SystemExit("DHARMATUBE_YOUTUBE_API_KEY is not set")
    pv.migrate(con)
    yt = pv.YouTube(con, pv._KEY, cap)
    pv.refresh_channels(yt, con, ids)
    return yt.run_units


def cmd_outreach(con, args) -> int:
    channels = load_channels(con)
    if "api_description" not in next(iter(channels.values()), {}):
        import pull_videos as pv
        pv.migrate(con)
        channels = load_channels(con)
    vids = essence3_videos(con, channels, SiteRules())
    talks = [v for v in vids if playable(v) and v["essence"] == 3 and v["ctype"] in TALK_TYPES
             and v["lab"].get("restricted") is not True and v["lab"].get("is_commercial") is not True
             and 10 <= v["minutes"] <= 90]
    per: dict[str, dict] = {}
    for v in talks:
        c = per.setdefault(v["channel_id"], {"hours": 0.0, "videos": 0, "langs": Counter(), "ex": Counter(),
                                             "cc_hours": 0.0, "site_hours": 0.0})
        h = v["minutes"] / 60
        c["hours"] += h
        c["videos"] += 1
        c["langs"][v["lang"]] += h
        if v["ex_teacher"]:
            c["ex"][v["ex_teacher"]] += h
        elif not v["ch_excluded"]:
            c["site_hours"] += h
            if v["license"] == CC:
                c["cc_hours"] += h
    total = sum(c["hours"] for c in per.values())
    ranked = sorted(per.items(), key=lambda kv: -kv[1]["hours"])
    cum, k50, k80, keep = 0.0, 0, 0, []
    for i, (cid, c) in enumerate(ranked, 1):
        cum += c["hours"]
        c["cum"] = cum / total
        if not k50 and cum >= total * 0.5:
            k50 = i
        keep.append((cid, c))
        if cum >= total * 0.8:
            k80 = i
            break
    ids = [cid for cid, _ in keep]
    need = [cid for cid in ids if channels.get(cid, {}).get("api_description") is None]
    units = 0
    if need and args.fetch:
        units = fetch_descriptions(con, need, args.daily_cap)
        channels = load_channels(con)
        print(f"channels.list: {len(need)} channels without a stored description, {units} units")
    elif need:
        print(f"{len(need)} channels have no stored description; rerun with --fetch (≈ {math.ceil(len(need) / 50)} units)")
    q = ",".join("?" * len(ids))
    lic = {r[0]: (r[1] or 0, r[2] or 0, r[3]) for r in con.execute(
        f"""SELECT channel_id, SUM(license='{CC}'), SUM(license IS NOT NULL), COUNT(*) FROM videos
            WHERE channel_id IN ({q}) AND detail_fetched=1 AND COALESCE(privacy,'') != 'missing' GROUP BY channel_id""", ids)}
    OUT.mkdir(parents=True, exist_ok=True)
    cols = ["rank", "channel", "handle", "channel_id", "spoken_langs", "essence_hours", "essence_videos", "cum_share",
            "cc_share", "licence_known", "cc_essence_hours", "emails", "websites", "facebook", "messaging", "social",
            "phones", "contact_from", "usable_contact", "skip", "notes"]
    usable = skipped = 0
    rows_out = []
    for rank, (cid, c) in enumerate(keep, 1):
        ch = channels.get(cid, {})
        desc = ch.get("api_description") or ""
        from_ch = contacts_in(desc)
        vc, nd = video_contacts(con, cid)
        floor = max(3, math.ceil(0.02 * nd))
        found: dict[str, list[str]] = {}
        src = set()
        for kind in CONTACT_KINDS:
            vals = list(sorted(from_ch.get(kind, ())))
            if vals:
                src.add("channel")
            extra = [x for x, k in vc.get(kind, Counter()).most_common() if k >= floor and x not in vals]
            if extra:
                src.add("videos")
            found[kind] = (vals + extra)[:6]
        skip, notes = "", []
        if export_d1.as_int(ch.get("excluded")) == 1:
            skip = "excluded channel"
        elif ch.get("pull_error") == "channelNotFound":
            skip = "channel gone"
        ex_h = sum(c["ex"].values())
        if c["ex"]:
            who = ", ".join(f"{k} {h:.0f} h" for k, h in c["ex"].most_common())
            if ex_h >= 0.5 * c["hours"] and not skip:
                skip = f"excluded teacher ({who})"
            else:
                notes.append(f"site drops talks of excluded teachers: {who}")
        if ch.get("api_description") is None:
            notes.append("channel description not fetched")
        ok = any(found[k] for k in ("emails", "websites", "facebook", "messaging", "phones"))
        usable += bool(ok and not skip)
        skipped += bool(skip)
        langs = ", ".join(f"{k} {100 * h / c['hours']:.0f}%" for k, h in c["langs"].most_common() if h >= 0.05 * c["hours"])
        cc_n, known, _ = lic.get(cid, (0, 0, 0))
        rows_out.append([rank, clean(ch.get("api_title") or ch.get("name")), ch.get("handle") or "", cid, langs,
                         f"{c['hours']:.1f}", c["videos"], f"{100 * c['cum']:.1f}%",
                         f"{100 * cc_n / known:.1f}%" if known else "", known, f"{c['cc_hours']:.1f}",
                         *(" ; ".join(found[k]) for k in CONTACT_KINDS), "+".join(sorted(src)),
                         "yes" if ok else "no", skip, "; ".join(notes)])
    with (OUT / "outreach-channels.tsv").open("w", encoding="utf-8") as f:
        f.write("\t".join(cols) + "\n")
        for r in rows_out:
            f.write("\t".join(clean(x) for x in r) + "\n")
    kinds = Counter()
    for r in rows_out:
        if not r[cols.index("skip")]:
            for k in CONTACT_KINDS:
                kinds[k] += bool(r[cols.index(k)])
    summary = [f"# Outreach channels — {db.now_iso()[:10]}", "",
               "Essence talk hours = essence 3 (capped as on the site), talk types " + " / ".join(TALK_TYPES) +
               ", 10–90 minutes, not restricted, not commercial, public, embeddable (the review's §5 rule without the "
               "permission and language gates). Written by `python3 pipeline/translate_launch.py outreach`.", "",
               f"{len(talks):,} talks, {total:,.0f} hours in {len(per):,} channels; {k50} channels hold 50% of the hours, "
               f"{k80} hold 80% (this list).", "",
               f"- skipped (excluded on the site): {skipped}",
               f"- with a usable contact route (email, website, Facebook, messaging or phone): {usable} of {k80 - skipped}",
               "- non-skipped channels with each route: " + ", ".join(f"{k} {kinds[k]}" for k in CONTACT_KINDS),
               f"- channels.list calls this run: {units} units", "",
               "Columns: `cc_share` = Creative Commons share of the channel's videos whose licence is known "
               "(`licence_known` of them; the full library's licences arrive with `pull_videos.py --refresh-licence`, "
               "rerun this to update); `cc_essence_hours` = the essence talk hours already usable without asking. "
               "Contacts come from the channel description (`channel`) and from links or addresses repeated in at least "
               "2% (min. 3) of the channel's stored video descriptions (`videos`). Channel names and descriptions are "
               "YouTube API data: refresh or delete within 30 days (pull_videos.py --refresh-stale keeps the DB copy fresh)."]
    (OUT / "outreach-channels.md").write_text("\n".join(summary) + "\n", encoding="utf-8")
    print("\n".join(summary))
    return 0


# ───────────────────────── item 4: translation test set ─────────────────────────

CLIP = 600                      # seconds per clip
EXCERPT_AT, EXCERPT = 240, 120  # the 2-minute excerpt a reviewer scores: minutes 4–6 of the clip
EVAL_TYPES = {"teaching": 10, "commentary": 5, "qa": 4, "lecture": 3, "guided-meditation": 3, "retreat": 3, "story": 1,
              "interview": 1}
TS = re.compile(r"(?m)^\s*[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*[-–—:|.]?\s*(.{0,80})$|^\s*(.{1,80}?)\s*[-–—:|]?\s*[\[(]?"
                r"((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*$")
INTRO = re.compile(r"(?i)intro|opening|chant|homage|refuge|namo|namaskar|prayer|welcome|announce|preliminar|vandana|"
                   r"前言|开场|開場|开经|開經|诵经|誦經|唱诵|唱誦|皈依|祈请|祈請|序|"
                   r"บทสวด|สวดมนต์|ไหว้พระ|นะโม|กราบ|เกริ่น|tụng|khai kinh|kính lễ|chào|giới thiệu|lễ|"
                   r"예불|삼귀의|인사|소개|시작|はじめに|開会|読経|勤行|"
                   r"ဘုရားရှိခိုး|ဩကာသ|វន្ទា|ពិធី|ថ្វាយបង្គំ|ආරම්භ|වන්දනා|ගාථා|སྐྱབས|སྨོན|ཚིགས")
INTERP = re.compile(r"(?i)interpret|translat(?:ed|ion|or)\s+(?:by|into|in)\b|with (?:english|thai|chinese|vietnamese|korean|"
                    r"tibetan|french|german|spanish|russian|japanese|mandarin|cantonese) translation|"
                    r"口译|口譯|翻译[:：]|翻譯[:：]|通译|通譯|传译|傳譯|แปลโดย|ผู้แปล|thông dịch|phiên dịch|통역|通訳")


def secs(ts: str) -> int:
    p = [int(x) for x in ts.split(":")]
    return p[0] * 3600 + p[1] * 60 + p[2] if len(p) == 3 else p[0] * 60 + p[1]


def mmss(s: int) -> str:
    return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


def clip_start(desc: str | None, dur: int) -> tuple[int, str]:
    """Start of the 10-minute clip: after an intro/chanting chapter the description names at 0:00, else 15% in (at
    least 3 minutes); always ending at least a minute before the end. Seconds and the reason."""
    latest = dur - CLIP - 60
    chapters = []
    for m in TS.finditer(desc or ""):
        ts, title = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(3))
        chapters.append((secs(ts), (title or "").strip()))
    chapters.sort()
    if len(chapters) >= 3 and chapters[0][0] == 0:
        i = 0
        while i + 1 < len(chapters) and INTRO.search(chapters[i][1]) and chapters[i + 1][0] <= 0.4 * dur:
            i += 1
        if i and 30 <= chapters[i][0] <= latest:
            return chapters[i][0], f"chapter after '{clean(chapters[i - 1][1])[:40]}'"
    s = int(max(180, 0.15 * dur) // 30 * 30)
    return min(s, latest), "15% in (min 3:00)"


def stable(vid: str) -> str:
    return hashlib.blake2b(vid.encode(), digest_size=6).hexdigest()


def eval_pool(vids: list[dict], lang: str) -> list[dict]:
    return [v for v in vids if v["lang"] == lang and on_site(v) and rel(v["lab"]) >= 2 and v["made_for_kids"] == 0
            and v["lab"].get("restricted") is not True and v["lab"].get("is_commercial") is not True
            and v["ctype"] in EVAL_TYPES and 15 <= v["minutes"] <= 180]


def pick_eval(pool: list[dict], n: int = 30, per_channel: int = 2) -> list[dict]:
    """n clips: content types by EVAL_TYPES quotas (unfilled ones go to teaching, then commentary), at most per_channel
    per channel (raised only if the language has too few channels), Creative Commons first, and inside that the
    recording stratum (before/after 2016, live-stream archive or upload) picked least so far; otherwise a stable
    pseudo-random order by video id. Up to 2 slots go to talks that say they are interpreted."""
    for v in pool:
        v["stratum"] = ((v["published_at"] or "0000")[:4] < "2016", v["list_source"] == "UULV")
        v["interp"] = bool(INTERP.search(f"{v['title'] or ''}\n{(v['description'] or '')[:1500]}"))
    order = sorted(pool, key=lambda v: (v["license"] != CC, stable(v["video_id"])))
    have = Counter(v["ctype"] for v in pool)
    quota = {t: min(q, have[t]) for t, q in EVAL_TYPES.items()}
    spare = n - sum(quota.values())
    for t in ("teaching", "commentary", "qa", "lecture", "retreat", "guided-meditation", "story", "interview"):
        add = min(spare, have[t] - quota[t])
        quota[t] += add
        spare -= add
    picks: list[dict] = []
    taken: set[str] = set()
    per_ch: Counter = Counter()
    strata: Counter = Counter()

    def take(cands: list[dict], cap: int) -> bool:
        ok = [v for v in cands if v["video_id"] not in taken and per_ch[v["channel_id"]] < cap]
        if not ok:
            return False
        cc = [v for v in ok if v["license"] == CC]
        group = cc or ok
        best = min(group[:60], key=lambda v: strata[v["stratum"]])
        picks.append(best)
        taken.add(best["video_id"])
        per_ch[best["channel_id"]] += 1
        strata[best["stratum"]] += 1
        return True

    cap = per_channel
    while True:
        interp = [v for v in order if v["interp"]]
        while sum(v["interp"] for v in picks) < 2 and take(interp, cap):
            pass
        progress = True
        while progress and len(picks) < n:
            progress = False
            for t in EVAL_TYPES:
                if sum(1 for v in picks if v["ctype"] == t) < quota[t] and len(picks) < n:
                    progress |= take([v for v in order if v["ctype"] == t], cap)
        if len(picks) >= n or cap >= 6:
            break
        if not any(v["video_id"] not in taken for v in order):
            break
        # the quotas or the channel cap left the set short: relax the quotas first, then the cap
        rest = [v for v in order if v["video_id"] not in taken]
        while len(picks) < n and take(rest, cap):
            rest = [v for v in order if v["video_id"] not in taken]
        if len(picks) >= n:
            break
        cap += 1
    return picks[:n]


def cmd_eval(con, args) -> int:
    channels = load_channels(con)
    vids = essence3_videos(con, channels, SiteRules())
    OUT.mkdir(parents=True, exist_ok=True)
    cols = ["lang", "n", "video_id", "channel", "channel_id", "title", "content_type", "licence", "video_minutes", "start",
            "end", "start_sec", "excerpt_start", "excerpt_end", "start_basis", "year", "live_archive", "interpreted",
            "url"]
    report = []
    with (OUT / "eval-set.tsv").open("w", encoding="utf-8") as f:
        f.write("\t".join(cols) + "\n")
        for lang in EVAL_LANGS:
            pool = eval_pool(vids, lang)
            chans = len({v["channel_id"] for v in pool})
            if len(pool) < 30 or chans < 10:
                report.append((lang, len(pool), chans, 0, 0, Counter(), Counter(), 0))
                continue
            picks = pick_eval(pool)
            for i, v in enumerate(picks, 1):
                dur = v["duration_sec"]
                s, why = clip_start(v["description"], dur)
                f.write("\t".join(clean(x) for x in [
                    lang, i, v["video_id"], v["channel_name"], v["channel_id"], v["title"], v["ctype"],
                    "cc" if v["license"] == CC else (v["license"] or "unknown"), f"{v['minutes']:.0f}", mmss(s),
                    mmss(s + CLIP), s, mmss(s + EXCERPT_AT), mmss(s + EXCERPT_AT + EXCERPT), why,
                    (v["published_at"] or "")[:4], "yes" if v["list_source"] == "UULV" else "no",
                    "yes" if v["interp"] else "", f"https://www.youtube.com/watch?v={v['video_id']}&t={s}s"]) + "\n")
            report.append((lang, len(pool), chans, len(picks), sum(v["license"] == CC for v in picks),
                           Counter(v["ctype"] for v in picks), Counter(v["stratum"] for v in picks),
                           len({v["channel_id"] for v in picks})))
    for lang, pool, chans, n, cc, types, strata, nch in report:
        if not n:
            print(f"{lang}: not enough ({pool} eligible videos in {chans} channels)")
            continue
        print(f"{lang}: {n} clips from {nch} channels ({pool:,} eligible in {chans} channels), CC {cc}; "
              + ", ".join(f"{t} {k}" for t, k in types.most_common())
              + f"; pre-2016 {sum(k for s, k in strata.items() if s[0])}, live archive {sum(k for s, k in strata.items() if s[1])}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("cc", help="Creative Commons essence set")
    p.add_argument("--force", action="store_true", help="write even if essence-3 licences are not all in yet")
    p = sub.add_parser("outreach", help="channels to ask for permission")
    p.add_argument("--fetch", action="store_true", help="channels.list for listed channels without a stored description")
    p.add_argument("--daily-cap", type=int, default=9800, help="units per PT day shared with pull_videos.py (quota_log)")
    sub.add_parser("eval", help="translation test set")
    args = ap.parse_args(argv)
    con = db.connect()
    return {"cc": cmd_cc, "outreach": cmd_outreach, "eval": cmd_eval}[args.cmd](con, args)


if __name__ == "__main__":
    sys.exit(main())
