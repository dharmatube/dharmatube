#!/usr/bin/env python3
"""Audit the channel list for wrong or off-topic channels, using only what is already in data/dharmatube.db.
No network, no paid calls; the DB is opened read-only (exclusions go through exclude_channels.py).

Per channel:
  1. handle-only name (name starts with "@") and name vs api_title (normalized: NFKC, case, spaces and
     punctuation dropped; flagged when neither contains the other's first 6 characters).
  2. api_country vs the seed region (region "global" never flags).
  3. channels with >= 10 pulled videos: multilingual keyword screen over the video titles →
     dharma_ratio / offtopic_ratio = share of titles with at least one Buddhist / off-topic term.
  4. very large channels (api or seed video count > 5000) whose content type is not canon / media / talk.
  → a suspicion score; data/channel_audit.md (sorted, 5 sample titles each) + data/channel_audit.json.

Auto-exclude (only the clear cases; everything else flagged is "borderline" for a human):
  A1  >= 20 pulled videos, offtopic_ratio >= 0.4 and dharma_ratio <= 0.1
  A2  handle-only name whose api_title or api_country disagrees with the seed (seed name / region),
      unless the titles look like dharma (dharma_ratio >= 0.3)

Usage:
  python3 pipeline/channel_audit.py            # report only (prints what A1/A2 would exclude)
  python3 pipeline/channel_audit.py --apply    # also exclude A1/A2 via exclude_channels.exclude() + re-merge
  options: --borderline-min 10 (suspicion threshold for the borderline list) · --top N (md borderline rows)
Re-run it as the puller fills more channels: only channels with pulled videos get the keyword screen.
"""
from __future__ import annotations

import argparse
import collections
import json
import re
import sqlite3
import sys
import unicodedata
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import exclude_channels as exc  # noqa: E402

OUT_MD = db.DATA / "channel_audit.md"
OUT_JSON = db.DATA / "channel_audit.json"
MEDIA_CONTENT = {"canon", "media", "talk"}
LARGE = 5000

# ───────────────────────── vocab ─────────────────────────
# Latin/Cyrillic fragments match as whole words (a CJK neighbour still counts as a boundary);
# CJK / kana / hangul / Thai / Burmese / Devanagari / Tibetan terms match as substrings. "_" inside a term = a space.
DHARMA_W = r"""
buddh(?:a|as|ist|ists|ism|adharma) budhist bodhisattva(?:s)? bodhicitta bodhi dharma dhamma sangha
sutra(?:s)? sutta(?:s)? tripitaka tipitaka abhidharma abhidhamma vinaya nikaya(?:s)? agama(?:s)? jataka(?:s)?
dhammapada mahayana hinayana theravada vajrayana tantra(?:s)? tantric lamrim dzogchen mahamudra madhyamaka yogacara
zen chan seon thien soto rinzai vipassana samatha satipatthana anapanasati metta tonglen jhana(?:s)? samadhi
nirvana nibbana samsara karma kamma emptiness sunyata shunyata anatta anatman impermanence dependent_origination
four_noble_truths noble_eightfold_path eightfold_path mindfulness meditat(?:e|es|ion|ions|ing) retreat(?:s)?
monk(?:s)? monastic(?:s)? monastery nun(?:s)? bhikkhu(?:s)? bhikkhuni(?:s)? bhante ajahn ajaan sayadaw rinpoche lama(?:s)?
geshe tulku khenpo karmapa dalai_lama thich roshi sensei venerable teisho sesshin zazen koan(?:s)? gatha(?:s)? puja
empowerment dharma_talk dhamma_talk chant(?:s|ing)? mantra(?:s)? pure_land amitabha amida nembutsu nianfo avalokiteshvara
guanyin kannon medicine_buddha pali sanskrit stupa(?:s)? pilgrimage lumbini bodh_gaya
budis(?:mo|ta|tas|t|m) bouddh(?:isme|iste|istes|a) buddhism(?:us)? buddhist(?:isch|ische|ischen)? meditaci[oó]n medita[cç][aã]o m[ée]ditation
th[ií]ch kinh_ph[aá]p ph[aá]p_tho[aạ]i ph[aậ]t ph[aá]p_m[oô]n thi[eề]n ni[eệ]m_ph[aậ]t b[oồ]_t[aá]t ch[uù]a
буддизм будд[аы] буддийск(?:ий|ая|ое|ие) дхарм[аы] медитаци[яи] лам[аы] дацан
Буддын номын хурал бурхан
buddhis biksu vihara wihara
"""
DHARMA_S = """
佛 法师 法師 禅师 禪師 禅修 禪修 开示 開示 讲经 講經 经论 經論 心经 心經 金刚经 金剛經 法华 法華 华严 華嚴 楞严 楞嚴 阿弥陀 阿彌陀 念佛 净土 淨土
菩萨 菩薩 菩提 般若 涅槃 轮回 輪迴 因果 业力 業力 三宝 三寶 僧团 僧團 比丘 寺 道场 道場 禅 禪 唯识 唯識 中观 中觀 天台 律宗 密宗 藏传 藏傳 南传 南傳
上师 上師 仁波切 喇嘛 活佛 灌顶 灌頂 皈依 持戒 正念 内观 內觀 止观 止觀 诵经 誦經 梵呗 梵唄 法会 法會 共修 观音 觀音 地藏 药师 藥師 释迦 釋迦
お経 仏 禅 坐禅 坐禅 座禅 住職 和尚 僧侶 寺 法話 説法 念仏 真言 空海 親鸞 道元 般若心経 法華経 浄土 菩薩 瞑想 写経 ブッダ
불교 부처 스님 법문 법륜 선원 참선 명상 경전 금강경 반야심경 법화경 사찰 불자 보살 염불 조계종 달마 마음공부
พระ ธรรม ธรรมะ พุทธ พระพุทธ ภิกษุ สงฆ์ วัด สมาธิ วิปัสสนา กรรมฐาน เทศน์ เทศนา นิพพาน สวดมนต์ พระไตรปิฎก หลวงพ่อ หลวงปู่ อาจารย์
ဘုရား တရား ဆရာတော် သံဃာ ဝိပဿနာ ဓမ္မ ပရိတ် ဗုဒ္ဓ မင်္ဂလာ ကျောင်း
බුදු ධර්ම බණ භාවනා හාමුදුරුවෝ ස්වාමීන් පිරිත් සූත්‍ර
ព្រះ ធម៌ ពុទ្ធ សមាធិ វិបស្សនា ភិក្ខុ
ພຣະ ທຳມະ ພຸດ ວັດ ສະມາທິ
སངས་རྒྱས ཆོས རིན་པོ་ཆེ བླ་མ དགེ་བཤེས སྒོམ
बुद्ध धम्म बौद्ध भिक्षु ध्यान विपश्यना त्रिपिटक बोधिसत्व सूत्र निर्वाण
বুদ্ধ ধম্ম ভিক্ষু বৌদ্ধ
"""
OFFTOPIC_W = r"""
football f[uú]tbol soccer la_?liga premier_league champions_league bundesliga serie_a ligue_1 uefa fifa
full_match match(?:es)? match_?day goal(?:s)? golazo gol(?:es)? nba nfl mlb nhl ufc wwe mma boxing
basketball baseball cricket ipl f1 formula_1 rugby partido(?:s)? partita jornada
recipe(?:s)? cooking cook(?:s|ed)? mukbang receta(?:s)? ricett[ae] recette(?:s)? rezept(?:e)?
restaurant(?:s)? street_food baking
gaming gameplay gamer(?:s)? minecraft fortnite roblox gta let'?s_play playthrough walkthrough speedrun pubg valorant
league_of_legends e-?sports?
crypto(?:currency|currencies)? bitcoin btc ethereum nft(?:s)? forex stock_market
election(?:s)? senate parliament trump biden
prank(?:s)? comedy funny drama_episode(?:s)? k-?drama c-?drama full_episode(?:s)? karaoke nursery_rhymes? kids_songs?
talk_show game_show reality_show variety_show tv_show
iphone smartphone(?:s)? android laptop(?:s)? gpu pc_build tech_review car_review test_drive supercar(?:s)?
fashion_show(?:s)? runway makeup skincare outfit(?:s)? haul(?:s)?
horoscope(?:s)? astrology tarot fortune_telling feng_?shui numerology lottery
paranormal ghost(?:s)? haunted horror occult exorcis(?:m|t)
футбол матч рецепт
"""
OFFTOPIC_S = """
综艺 綜藝 完整版 美食 料理 食谱 食譜 做菜 好吃 吃播 电视剧 電視劇 连续剧 連續劇 剧集 劇集 搞笑 恶搞 惡搞 游戏 遊戲 足球 篮球 籃球
比赛 比賽 进球 進球 选举 選舉 股票 比特币 比特幣 加密货币 算命 风水 風水 改运 改運 星座 占卜 塔罗 塔羅 彩票 灵异 靈異 鬼故事
ゲーム実況 実況 ゲーム レシピ ドラマ バラエティ サッカー 野球 選挙 爆笑 ドッキリ 歌ってみた 弾いてみた 競馬 占い 心霊 怪談 都市伝説 霊視 呪い オカルト
예능 먹방 요리 레시피 드라마 축구 야구 게임 몰카 웃긴 운세 사주 풍수 공포 괴담
ฟุตบอล ไฮไลท์ ทำอาหาร ละคร ดูดวง หวย
क्रिकेट रेसिपी खाना
"""
# YouTube categoryId (already in videos.category_id): Autos, Pets, Sports, Gaming, Comedy, Shows.
# Music (chanting) and News (Buddhist media) are normal here, so they do not count as off-topic.
OFF_CATEGORIES = {2: "Autos", 15: "Pets", 17: "Sports", 20: "Gaming", 23: "Comedy", 43: "Shows"}
B = r"A-Za-z0-9À-ɏЀ-ӿ"     # Latin + Cyrillic letters: a match must not touch these


def _rx(words: str, subs: str) -> re.Pattern:
    w = sorted({x.replace("_", r"\s") for x in words.split()}, key=len, reverse=True)
    s = sorted({x.replace("_", " ") for x in subs.split()}, key=len, reverse=True)
    pat = rf"(?<![{B}])(?:{'|'.join(w)})(?![{B}])|(?:{'|'.join(map(re.escape, s))})"
    return re.compile(pat, re.I)


DHARMA_RX = _rx(DHARMA_W, DHARMA_S)
OFFTOPIC_RX = _rx(OFFTOPIC_W, OFFTOPIC_S)


# ───────────────────────── helpers ─────────────────────────

def norm(s: str | None) -> str:
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", s or "").casefold())


def name_mismatch(a: str | None, b: str | None) -> bool | None:
    """True when neither normalized string contains the other's first 6 characters; None if one is empty."""
    x, y = norm(a), norm(b)
    if not x or not y:
        return None
    return x[:6] not in y and y[:6] not in x


def seed_labels() -> dict[str, str]:
    """handle (normalized) → seed name, from the group .md tables written by verify_channels.py."""
    out = {}
    for g in exc.groups():
        p = exc.CH / f"channels-v1-{g}.md"
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8").splitlines():
            if not line.startswith("|"):
                continue
            c = [x.strip() for x in line.strip().strip("|").split("|")]
            if len(c) >= 2 and c[1].startswith("@"):
                out.setdefault(exc.hnorm(c[1]), c[0].replace(" ⚠️未核实", ""))
    return out


def samples(titles: list[str], k: int = 5) -> list[str]:
    if len(titles) <= k:
        return titles
    return [titles[round(i * (len(titles) - 1) / (k - 1))] for i in range(k)]


def screen(titles: list[str], cats: list) -> dict:
    fh = oh = both = none = 0
    fterms, oterms = collections.Counter(), collections.Counter()
    for t in titles:
        f = [m.group(0).lower() for m in DHARMA_RX.finditer(t)]
        o = [m.group(0).lower() for m in OFFTOPIC_RX.finditer(t)]
        fterms.update(set(f))
        oterms.update(set(o))
        fh += bool(f)
        oh += bool(o)
        both += bool(f and o)
        none += not (f or o)
    n = len(titles)
    cc = collections.Counter(OFF_CATEGORIES[c] for c in cats if c in OFF_CATEGORIES)
    return {"n": n, "dharma_ratio": round(fh / n, 3), "offtopic_ratio": round(oh / n, 3),
            "category_offtopic_ratio": round(sum(cc.values()) / n, 3), "offtopic_categories": cc.most_common(3),
            "both_ratio": round(both / n, 3), "no_hit_ratio": round(none / n, 3),
            "dharma_terms": fterms.most_common(5), "offtopic_terms": oterms.most_common(5)}


# ───────────────────────── audit ─────────────────────────

def audit(borderline_min: float) -> tuple[list[dict], list[dict], list[dict]]:
    con = sqlite3.connect(f"file:{db.DB_PATH}?mode=ro", uri=True, timeout=60)
    con.row_factory = sqlite3.Row
    cols = {r[1] for r in con.execute("PRAGMA table_info(channels)")}
    exsel = "excluded, excluded_reason" if "excluded" in cols else "0 AS excluded, NULL AS excluded_reason"
    chans = [dict(r) for r in con.execute(
        f"""SELECT channel_id, handle, name, school, content, category, region, kind, band, score, video_count, api_title,
                   api_country, api_video_count, pull_status, pulled_count, {exsel} FROM channels""")]
    titles, cats = collections.defaultdict(list), collections.defaultdict(list)
    for cid, t, cat in con.execute("SELECT channel_id, title, category_id FROM videos WHERE title IS NOT NULL "
                                   "AND title <> '' ORDER BY channel_id, published_at"):
        titles[cid].append(t)
        cats[cid].append(cat)
    con.close()
    labels = seed_labels()

    out = []
    for c in chans:
        r = dict(c)
        r["seed_name"] = labels.get(exc.hnorm(c["handle"]))
        r["handle_only"] = (c["name"] or "").startswith("@")
        r["title_mismatch"] = name_mismatch(c["name"], c["api_title"])
        r["seed_title_mismatch"] = name_mismatch(r["seed_name"], (c["api_title"] or "").lstrip("@")) \
            if r["seed_name"] else None
        reg, ac = (c["region"] or "global").lower(), (c["api_country"] or "").lower()
        reg = "gb" if reg == "uk" else reg
        r["country_mismatch"] = bool(ac and reg not in ("global", "multi", "") and ac != reg)
        vc = c["api_video_count"] if c["api_video_count"] is not None else c["video_count"]
        r["video_count_best"] = vc
        r["large"] = bool(vc and vc > LARGE and c["content"] not in MEDIA_CONTENT)
        ts = titles.get(c["channel_id"], [])
        r["pulled_titles"] = len(ts)
        r["screen"] = screen(ts, cats.get(c["channel_id"], [])) if len(ts) >= 10 else None
        r["sample_titles"] = samples(ts)

        s, why = 0.0, []
        if r["handle_only"]:
            s += 15
            why.append("名字只有 handle")
        if r["title_mismatch"]:          # weaker when the seed name still matches (localized / renamed titles)
            s += 5 if r["seed_title_mismatch"] is False else 15
            why.append(f"名字≠API 标题「{c['api_title']}」" + ("（种子名对得上）" if r["seed_title_mismatch"] is False else ""))
        if r["country_mismatch"]:
            s += 5
            why.append(f"国家 {reg}≠API {ac.upper()}")
        sc = r["screen"]
        if sc:
            off = max(sc["offtopic_ratio"], sc["category_offtopic_ratio"])
            low = 25 if sc["dharma_ratio"] < 0.1 else 15 if sc["dharma_ratio"] < 0.25 else 0
            # low dharma vocabulary alone mostly means an uncovered language or plain talk titles;
            # it only adds weight when an off-topic signal is there too
            s += 60 * sc["offtopic_ratio"] + 40 * sc["category_offtopic_ratio"] + low * min(1.0, off / 0.15)
            if off >= 0.1 or (sc["dharma_ratio"] < 0.25 and off >= 0.05):
                why.append(f"佛法 {sc['dharma_ratio']:.0%} / 离题 {sc['offtopic_ratio']:.0%}"
                           + (f"（{', '.join(t for t, _ in sc['offtopic_terms'][:3])}）" if sc["offtopic_terms"] else "")
                           + (f" / YouTube 分类离题 {sc['category_offtopic_ratio']:.0%}（"
                              + ", ".join(f"{k}×{v}" for k, v in sc["offtopic_categories"]) + "）"
                              if sc["category_offtopic_ratio"] >= 0.05 else "")
                           + (f"，{sc['no_hit_ratio']:.0%} 标题两边都没命中" if sc["no_hit_ratio"] >= 0.5 else ""))
        if r["large"]:
            s += 10 + (5 if vc > 20000 else 0)
            why.append(f"{vc:,} 条视频（非 T/U/V）")
        r["suspicion"] = round(s, 1)
        r["why"] = "；".join(why)

        auto = None
        if not c["excluded"]:
            if sc and sc["n"] >= 20 and sc["offtopic_ratio"] >= 0.4 and sc["dharma_ratio"] <= 0.1:
                auto = (f"G2 标题筛查：{sc['n']} 条里离题 {sc['offtopic_ratio']:.0%}"
                        f"（{', '.join(t for t, _ in sc['offtopic_terms'][:3])}）、佛法 {sc['dharma_ratio']:.0%}"
                        f"（channel_audit 自动）")
            elif r["handle_only"] and (r["seed_title_mismatch"] or r["country_mismatch"]) \
                    and not (sc and sc["dharma_ratio"] >= 0.3):
                auto = (f"G1 handle 撞名嫌疑：名字只有 handle，API 标题「{c['api_title']}」/国家 {ac.upper() or '—'}"
                        f" 与种子「{r['seed_name']}」/{reg} 不符（channel_audit 自动）")
        r["auto_exclude"] = auto
        out.append(r)

    out.sort(key=lambda r: (-r["suspicion"], -(r["pulled_titles"])))
    autos = [r for r in out if r["auto_exclude"]]
    border = [r for r in out if not r["excluded"] and not r["auto_exclude"] and r["suspicion"] >= borderline_min]
    return out, autos, border


# ───────────────────────── report ─────────────────────────

def fmt_row(r: dict, i: int | None = None) -> list[str]:
    sc = r["screen"] or {}
    head = (f"{'' if i is None else f'{i}. '}**{r['handle']}** · {r['name']} · {r['school'] or '综合'}/{r['band']} · 疑点 {r['suspicion']}"
            f" · 已拉 {r['pulled_titles']} / API {r['video_count_best'] if r['video_count_best'] is not None else '—'} 条")
    if sc:
        head += (f" · 佛法 {sc['dharma_ratio']:.2f} · 离题 {sc['offtopic_ratio']:.2f}"
                 f" · 分类离题 {sc['category_offtopic_ratio']:.2f}")
    L = [head, f"   - 原因：{r['auto_exclude'] or r['excluded_reason'] or r['why'] or '—'}"]
    if sc:
        L.append(f"   - 命中：佛法 {', '.join(f'{t}×{n}' for t, n in sc['dharma_terms']) or '—'}"
                 f" ｜ 离题 {', '.join(f'{t}×{n}' for t, n in sc['offtopic_terms']) or '—'}"
                 f" ｜ 分类 {', '.join(f'{t}×{n}' for t, n in sc['offtopic_categories']) or '—'}")
    L += [f"   - 「{t[:110]}」" for t in r["sample_titles"]]
    return L


def write_reports(rows, autos, border, applied: bool, top: int, borderline_min: float) -> None:
    excluded = [r for r in rows if r["excluded"]]
    screened = [r for r in rows if r["screen"]]
    L = ["# DharmaTube 频道审计（channel_audit.py）", "",
         f"生成：{db.now_iso()} · 只用库里已有数据，无网络、无付费调用。频道 {len(rows)} 个；"
         f"有 ≥10 条已拉视频、做了标题筛查的 {len(screened)} 个；有 API 标题/国家的 "
         f"{sum(1 for r in rows if r['api_title'])} 个。", "",
         "规则：自动排除只做两种明确情况：A1 ≥20 条且离题占比 ≥0.4、佛法占比 ≤0.1；"
         "A2 名字只有 handle 且 API 标题或国家与种子不符。其余疑点 ≥ "
         f"{borderline_min:g} 的列为「待定」，由维护者决定。疑点分 = 只有 handle 15 + 名字≠API 标题 15（种子名对得上则 5）+ 国家不符 5"
         " + 60×标题离题占比 + 40×YouTube 分类离题占比（体育/游戏/汽车/喜剧/宠物/节目）"
         " + 佛法占比低（<0.1 加 25，<0.25 加 15，只在有离题信号时按比例计）+ 大号（>5000 条且非 T/U/V，加 10，>2 万再加 5）。"
         "占比 = 标题里至少命中一个词的比例；不在词表里的语言会显得「两边都没命中」，"
         "这种只说明词表盖不到，不说明离题。", "",
         f"## 自动排除（{len(autos)}）{'— 已执行' if applied else '— 未执行（加 --apply）'}", ""]
    for r in autos:
        L += fmt_row(r)
    L += ["", f"## 已排除（库里 excluded=1，{len(excluded)}）", ""]
    L += [f"- **{r['handle']}** · {r['name']} · {r['school'] or '综合'}/{r['band']} · {r['excluded_reason']}" for r in excluded]
    L += ["", f"## 待定（{len(border)}，按疑点排序{f'，列前 {top} 个' if len(border) > top else ''}；全量见 channel_audit.json）", ""]
    for i, r in enumerate(border[:top], 1):
        L += fmt_row(r, i)
    big = sorted((r for r in rows if r["large"] and not r["excluded"]), key=lambda r: -(r["video_count_best"] or 0))
    L += ["", f"## 大号复核（>{LARGE} 条且不是 T/U/V 媒体类，{len(big)}）", "",
          "| handle | 名字 | 档 | 视频 | 已拉 | 佛法 | 离题 |", "|---|---|---|---|---|---|---|"]
    for r in big:
        sc = r["screen"] or {}
        L.append(f"| {r['handle']} | {r['name']} | {r['school'] or '综合'}/{r['band']} | {r['video_count_best']:,} | {r['pulled_titles']} | "
                 f"{sc.get('dharma_ratio', '—')} | {sc.get('offtopic_ratio', '—')} |")
    nm = [r for r in rows if r["title_mismatch"] and not r["excluded"]]
    L += ["", f"## 名字与 API 标题对不上（{len(nm)}）", "", "| handle | 名字 | API 标题 | 种子名 | 档 |", "|---|---|---|---|---|"]
    L += [f"| {r['handle']} | {r['name']} | {r['api_title']} | {r['seed_name'] or '—'} | {r['school'] or '综合'}/{r['band']} |" for r in nm]
    cm = [r for r in rows if r["country_mismatch"] and not r["excluded"]]
    L += ["", f"## 国家与 API 不符（{len(cm)}，弱信号：寺院和机构常把频道国家设在总部或海外分院）", "",
          "| handle | 名字 | 种子 | API | 档 |", "|---|---|---|---|---|"]
    L += [f"| {r['handle']} | {r['name']} | {r['region']} | {r['api_country']} | {r['school'] or '综合'}/{r['band']} |" for r in cm]
    OUT_MD.write_text("\n".join(L) + "\n", encoding="utf-8")

    keep = ["channel_id", "handle", "name", "seed_name", "api_title", "school", "content", "category", "band", "kind", "region",
            "api_country", "video_count_best", "pulled_titles", "pull_status", "excluded", "excluded_reason",
            "handle_only", "title_mismatch", "seed_title_mismatch", "country_mismatch", "large", "screen",
            "suspicion", "why", "auto_exclude", "sample_titles"]
    OUT_JSON.write_text(json.dumps({
        "generated_at": db.now_iso(), "applied": applied, "borderline_min": borderline_min,
        "auto_excluded": [r["channel_id"] for r in autos], "borderline": [r["channel_id"] for r in border],
        "channels": [{k: r[k] for k in keep} for r in rows]}, ensure_ascii=False, indent=1), encoding="utf-8")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="exclude the A1/A2 cases (DB + seed files + re-merge)")
    ap.add_argument("--borderline-min", type=float, default=10)
    ap.add_argument("--top", type=int, default=150)
    a = ap.parse_args(argv)
    rows, autos, border = audit(a.borderline_min)
    print(f"channels {len(rows)} | screened {sum(1 for r in rows if r['screen'])} | "
          f"already excluded {sum(1 for r in rows if r['excluded'])} | auto-exclude {len(autos)} | borderline {len(border)}")
    for r in autos:
        print(f"  AUTO {r['handle']} | {r['name']} | {r['school'] or '综合'}/{r['band']} | {r['auto_exclude']}")
    if a.apply and autos:
        exc.exclude([(r["channel_id"], r["auto_exclude"]) for r in autos], source="channel_audit")
        rows, autos2, border = audit(a.borderline_min)    # re-read so the report shows the new state
        done = {r["channel_id"] for r in autos}
        for r in rows:
            if r["channel_id"] in done:
                r["auto_exclude"] = r["excluded_reason"]
        autos = [r for r in rows if r["channel_id"] in done]
    write_reports(rows, autos, border, a.apply, a.top, a.borderline_min)
    print(f"wrote {OUT_MD.relative_to(db.ROOT)} and {OUT_JSON.relative_to(db.ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
