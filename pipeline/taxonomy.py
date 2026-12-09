"""Two-line taxonomy (decision of 2026-11-05): school (lineage and school) + content (content type), plus four layers.

Replaces the A–Z tiers. `category` stays as the fine-grained internal tag; `school` and `content` are what the site
shows. `layer` is a working value of the pipeline that orders lists; it is never shown and never published
(docs/STANDARD.md, "How talks are placed").

school may be None: the channel belongs to its tradition but not to one school ("General"; 综合 in Chinese).
The per-group files still carry the old `tier` letter; it is only a fallback input here. The merged list
(channels/channels-v1.jsonl) has no tier, and a row that already has school/content keeps them.
"""
from __future__ import annotations

# The traditions, in display order. "pan" (across traditions) holds what belongs to no one tradition. The site's copy of
# this file is site/src/lib/taxonomy.ts; site/src/lib/taxonomy.test.mjs fails when the two disagree.
TRADITIONS: tuple[str, ...] = ("theravada", "mahayana", "vajrayana", "secular", "pan")

# slug: (tradition, zh, en)
SCHOOLS: dict[str, tuple[str, str, str]] = {
    # Theravada
    "thai-forest": ("theravada", "泰国森林传承", "Thai Forest"),
    "thai-lao": ("theravada", "泰国与老挝", "Thailand & Laos"),
    "myanmar": ("theravada", "缅甸内观与阿毗达摩", "Myanmar: Insight & Abhidhamma"),
    "sri-lanka": ("theravada", "斯里兰卡", "Sri Lanka"),
    "cambodia": ("theravada", "柬埔寨", "Cambodia"),
    "south-asia": ("theravada", "孟加拉与印度南传", "Bangladesh & India"),
    "theravada-global": ("theravada", "各地南传", "Theravada worldwide"),
    "insight": ("theravada", "西方内观", "Western Insight"),
    # Chinese Mahayana
    "chan": ("mahayana", "汉传禅", "Chinese Chan"),
    "pure-land": ("mahayana", "汉传净土", "Chinese Pure Land"),
    "chinese-doctrinal": ("mahayana", "教下与律", "Tiantai, Huayan, Yogācāra & Vinaya"),
    "humanistic": ("mahayana", "人间佛教与综合道场", "Humanistic Buddhism"),
    # Japan
    "japanese-zen": ("mahayana", "日本禅", "Japanese Zen"),
    "japanese-pure-land": ("mahayana", "日本净土与真宗", "Jōdo & Shin"),
    "shingon-tendai": ("mahayana", "真言、天台与奈良诸宗", "Shingon, Tendai & Nara schools"),
    "nichiren": ("mahayana", "日莲系", "Nichiren"),
    # Korea, Vietnam
    "korean": ("mahayana", "韩国佛教", "Korean Buddhism"),
    "won": ("mahayana", "圆佛教", "Won Buddhism"),
    "plum-village": ("mahayana", "梅村", "Plum Village"),
    "vietnamese": ("mahayana", "越南佛教", "Vietnamese Buddhism"),
    # Tibetan
    "nyingma": ("vajrayana", "宁玛", "Nyingma"),
    "kagyu": ("vajrayana", "噶举", "Kagyu"),
    "sakya": ("vajrayana", "萨迦", "Sakya"),
    "gelug": ("vajrayana", "格鲁", "Gelug"),
    "jonang-rime": ("vajrayana", "觉囊与利美", "Jonang & Rimé"),
    "bon": ("vajrayana", "苯教", "Bön"),
    "himalaya": ("vajrayana", "尼泊尔与喜马拉雅", "Nepal & Himalaya"),
    # other
    "navayana": ("pan", "新乘佛教", "Navayana"),
    "new-regions": ("pan", "新兴地区", "Emerging regions"),
    "secular": ("secular", "世俗佛法", "Secular Dharma"),
    "cross": ("pan", "跨传承", "Across traditions"),
}

# slug: (zh, en)
CONTENTS: dict[str, tuple[str, str]] = {
    "teaching": ("开示与讲经", "Teachings"),
    "meditation": ("禅修指引", "Guided meditation"),
    "canon": ("经典与翻译", "Texts & translation"),
    "academic": ("学术与佛学院", "Scholarship"),
    "science": ("身心科学", "Mind science"),
    "media": ("媒体与电视台", "Media"),
    "talk": ("纪录片、访谈与播客", "Films, interviews & podcasts"),
    "chant": ("诵经与梵呗", "Chanting"),
    "art": ("艺术与朝圣", "Art & pilgrimage"),
    "beginner": ("入门与少儿", "Beginners & children"),
    "care": ("临终关怀与宗教师", "End-of-life care & chaplaincy"),
}

LAYERS = ("core", "major", "listed", "watch")  # best first
LAYER_ZH = {"core": "核心", "major": "重要", "listed": "收录", "watch": "观察"}
LAYER_BOOST = {"core": 100, "major": 40, "listed": 0, "watch": -40}  # compared within one tradition only

CAT_SCHOOL: dict[str, str] = {
    **dict.fromkeys("thai-forest suan-mokkh".split(), "thai-forest"),
    **dict.fromkeys(
        "thai-monk thai-vipassana thai-theravada thai-mindfulness thai-mahasi thai-lay thai-esan royal-temple "
        "thai-royal-temple thai-samatha thai-narration thai-lanna lanna payutto dhammayut wat-paknam "
        "wat-luang-phor-sodh wat-thai-overseas mae-chee thai-nuns ruesi teean pramote phra-suchart panyananda "
        "lao lao-theravada lao-monk".split(),
        "thai-lao",
    ),
    **dict.fromkeys(
        "burmese-monk mahasi pa-auk mogok goenka burmese-teacher burmese-theravada burmese-forest shwegyin "
        "thabarwa theinngu mingun gandhayon myanmar theravada-burmese shan rakhine mon tai-khamti".split(),
        "myanmar",
    ),
    **dict.fromkeys("sri-lanka sri-lanka-forest mahamevnawa".split(), "sri-lanka"),
    **dict.fromkeys("cambodia khmer khmer-krom".split(), "cambodia"),
    **dict.fromkeys("bangladesh chakma india-theravada telugu-theravada tamil-theravada india".split(), "south-asia"),
    **dict.fromkeys(
        "theravada-global us-theravada germany-theravada canada-theravada australia malaysia singapore "
        "theravada-chinese theravada-kr vietnam-theravada nam-tong twim dhammaduta".split(),
        "theravada-global",
    ),
    **dict.fromkeys("insight vipassana".split(), "insight"),
    "chan": "chan",
    **dict.fromkeys("pure-land".split(), "pure-land"),
    **dict.fromkeys("tiantai huayan huayen yogacara madhyamaka".split(), "chinese-doctrinal"),
    **dict.fromkeys("humanistic general".split(), "humanistic"),
    **dict.fromkeys("soto rinzai obaku zen sanbo obc".split(), "japanese-zen"),
    **dict.fromkeys("jodo shin yuzu-nembutsu".split(), "japanese-pure-land"),
    **dict.fromkeys("shingon tendai shugen kegon hosso ritsu".split(), "shingon-tendai"),
    "nichiren": "nichiren",
    **dict.fromkeys("seon taego gwaneum jungto kwan-um jingak".split(), "korean"),
    "won": "won",
    "plum-village": "plum-village",
    **dict.fromkeys("thien truc-lam tinh-do khat-si luat mat-tong".split(), "vietnamese"),
    **dict.fromkeys("nyingma dzogchen".split(), "nyingma"),
    "kagyu": "kagyu",
    "sakya": "sakya",
    "gelug": "gelug",
    **dict.fromkeys("jonang rime shambhala".split(), "jonang-rime"),
    "bon": "bon",
    **dict.fromkeys("nepal tamang newar ladakh".split(), "himalaya"),
    **dict.fromkeys("navayana hindi-dhamma".split(), "navayana"),
    **dict.fromkeys("russia indonesia latin-america buddhayana".split(), "new-regions"),
    **dict.fromkeys("secular recovery".split(), "secular"),
    **dict.fromkeys("pan cross-sect".split(), "cross"),
}

CAT_CONTENT: dict[str, str] = {
    **dict.fromkeys("meditation guided".split(), "meditation"),
    **dict.fromkeys("canon pali translation publisher abhidhamma abhidharma agama pariyatti".split(), "canon"),
    "academic": "academic",
    **dict.fromkeys("science psychology buddhist-psychology".split(), "science"),
    "media": "media",
    **dict.fromkeys("documentary interview podcast".split(), "talk"),
    "chant": "chant",
    **dict.fromkeys("art pilgrimage archive".split(), "art"),
    **dict.fromkeys("beginner children".split(), "beginner"),
    **dict.fromkeys("hospice chaplaincy".split(), "care"),
}

# A–R tiers say who the channel is; S–Z say what it posts. Used only when category is silent.
TIER_SCHOOL = {
    "A": "thai-lao", "B": "myanmar", "D": "chan", "E": "pure-land", "F": "chinese-doctrinal",
    "G": "humanistic", "H": "nyingma", "I": "kagyu", "J": "sakya", "K": "gelug", "L": "jonang-rime",
    "M": "japanese-zen", "O": "korean", "P": "vietnamese", "Q": "insight",
}
TIER_CONTENT = {
    "S": "academic", "T": "canon", "U": "media", "V": "talk", "W": "chant", "X": "art",
    "Y": "beginner", "Z": "meditation",
}
# national schools only, when neither category nor tier says
LANG_SCHOOL = {
    ("theravada", "th"): "thai-lao", ("theravada", "lo"): "thai-lao", ("theravada", "my"): "myanmar",
    ("theravada", "si"): "sri-lanka", ("theravada", "km"): "cambodia", ("theravada", "bn"): "south-asia",
    ("mahayana", "ko"): "korean", ("mahayana", "vi"): "vietnamese",
}


def school_of(ch: dict) -> str | None:
    """category first, then the legacy tier letter, then language (national schools), then pan/secular, else None."""
    cat, tier, trad = ch.get("category"), ch.get("tier"), ch.get("tradition")
    if "school" in ch and not tier:      # already classified (merged list): keep it
        return ch["school"]
    if cat in CAT_SCHOOL:
        return CAT_SCHOOL[cat]
    if tier == "R":
        return "new-regions" if trad == "pan" or trad == "mahayana" else LANG_SCHOOL.get((trad, ch.get("language")), "south-asia")
    if tier == "C" or tier not in TIER_SCHOOL:
        s = LANG_SCHOOL.get((trad, ch.get("language")))
        if s:
            return s
        if tier == "C":
            return "theravada-global"
        if trad == "pan":
            return "cross"
        if trad == "secular":
            return "secular"
        return None
    return TIER_SCHOOL[tier]


def content_of(ch: dict) -> str:
    cat, tier = ch.get("category"), ch.get("tier")
    if ch.get("content") and not tier:   # already classified (merged list): keep it
        return ch["content"]
    return CAT_CONTENT.get(cat) or TIER_CONTENT.get(tier) or "teaching"


def layer_of(ch: dict) -> str:
    """Band 主推 (featured) → core; 收录 (listed) with score ≥ 85 → major; other 收录 → listed; 候补 (reserve) → watch.
    `cap` (set by review, e.g. "listed, not major") lowers the ceiling. kind = archive (unofficial compilation) is capped at listed."""
    band, score = ch.get("band"), ch.get("score") or 0
    layer = {"主推": "core", "候补": "watch"}.get(band) or ("major" if score >= 85 else "listed")
    cap = ch.get("layer_cap") or ("listed" if ch.get("kind") == "archive" else None)
    if cap and LAYERS.index(layer) < LAYERS.index(cap):
        layer = cap
    return layer


def classify(ch: dict) -> dict:
    ch["school"] = school_of(ch)
    ch["content"] = content_of(ch)
    ch["layer"] = layer_of(ch)
    return ch


if __name__ == "__main__":
    import collections, json, sys

    path = sys.argv[1] if len(sys.argv) > 1 else "channels/channels-v1.jsonl"
    rows = [classify(json.loads(l)) for l in open(path, encoding="utf-8")]
    for key in ("school", "content", "layer"):
        c = collections.Counter(r[key] for r in rows)
        print(key, len(c), dict(c.most_common()))
    mism = [r for r in rows if r["school"] and SCHOOLS[r["school"]][0] not in (r["tradition"], "pan")]
    print("tradition mismatch", len(mism), collections.Counter((r["tradition"], r["school"]) for r in mism).most_common(10))
