"""Three small data rules shared by export_d1.py and fixup_final.py (audit 2026-11-26 F9, F10), so a later full
export gives what the 2026-11-28 fix-up gave the seeded D1:

  teacher_slug(slug)      None for a bare title stored as a teacher ("sayadaw", "luang-por": the label named the
                          title, not the person; the link is dropped), the merged slug for a known alias of one person
                          (Ajahn Maha Bua's spellings, 见辉 -> 见辉法师), else the slug itself.
  detach_series(...)      True for a series whose name only says what kind of video it is ("Dharma Talk", "法会",
                          "Pháp thoại", "Q&A": generic_series) and that is not one session in parts or a numbered run:
                          the label model reused such names for unrelated talks, so they are not shown as a series
                          (the videos stay, as plain videos).
  si_all_night_sermon()   the Sinhala all-night sermon exemption of export_d1.capped_essence's 6 h rule.

Stdlib only.
"""
from __future__ import annotations

import re
import unicodedata
from datetime import datetime

# Bare titles and placeholders stored as teacher pages (audit F9: the 16 it lists plus monk / bhikshu; 4,163 links on
# the 2026-11-28 D1). Not here on purpose: toto (Bhante Toto of Baan Suan Dhamma, a person) and the titles below.
BARE_TITLE_TEACHERS = frozenset({
    "sayadaw", "luang-por", "geshe", "sunim", "khenpo", "rinpoche", "ajahn", "lama", "bhikkhu", "bhante", "bhikkhuni",
    "luang-pu", "老和尚", "法师", "unknown", "various", "monk", "bhikshu",
})
# Also bare titles, not yet decided by the maintainers (reported by fixup_final.py entities, left alone).
MORE_TITLES = ("mae-chee", "shifu", "hoa-thuong", "jetsunma", "khenchen", "khen-rinpoche", "acharya", "lopon", "thera",
               "guru", "tulku", "thuong-toa", "roshi", "luang-ta", "dai-duc", "sensei", "上人", "ani")

# alias slug -> the one teacher page (hand-checked on the 2026-11-28 D1: every alias's videos are his talks, read-outs
# of his books or talks about him, on his monastery's channels).
TEACHER_MERGE = {
    # Luang Ta Maha Bua Ñāṇasampanno (Wat Pa Baan Taad): 13 aliases, 2,075 links
    **dict.fromkeys((
        "maha-bua", "maha-bua-nanasampanno", "มหาบัว-ญาณสัมปันโน", "maha-boowa-nanasampanno", "maha-bua-yannasampanno",
        "มหาบัว-ญาณสมฺปนฺโน", "maha-booa-nanasampanno", "luang-pu-maha-bua", "พระมหาบัว-ญาณสัมปันโน", "luang-maha-bua",
        "maha-bua-yanasampanno", "phra-achan-maha-bua", "luang-por-maha-bua"), "ajahn-maha-bua"),
    # Ven. Jianhui (channels 見輝法師閱藏居 and 寶嚴國際佛學研修院, the Baoyan International Buddhist Institute)
    "见辉": "见辉法师",
}
# Left alone on purpose: "มหาบัว" and "พระมหาบัว" (Wat Pa Kok Sathon talks of 2026: the speaker is a living monk of that
# temple, not Luang Ta), and the other spellings of 见辉 (見輝法師, 見輝, jianhui, jian-hui, jianhui-fashi, 見輝法师,
# 释见辉): same person, not in the decision of 2026-11-28.


def teacher_slug(slug: str) -> str | None:
    if slug in BARE_TITLE_TEACHERS:
        return None
    return TEACHER_MERGE.get(slug, slug)


# Series names that name a format or an occasion, not a subject. Compared after series_key(): NFKC, casefold,
# punctuation / symbols / spaces folded to one space. A name with a number stays a series ("Winter Retreat 2019" is
# one retreat's talks; "Winter Retreat" alone gathers every year's).
GENERIC_SERIES = frozenset({
    # English
    "dharma talk", "dharma talks", "dhamma talk", "dhamma talks", "dharma talk series", "dhamma talk series",
    "dharma talks series", "dhamma talks series", "dharma teaching", "dharma teachings", "dhamma teaching",
    "dhamma teachings", "teaching", "teachings", "talk", "talks", "sermon", "sermons", "dhamma sermon", "dhamma sermons",
    "dharma sermon", "dharma sermons", "dharma deshana", "dhamma deshana", "dhamma desana", "lecture", "lectures",
    "dharma lecture", "dharma lectures", "sunday dharma talk", "sunday dhamma talk", "daily dharma talk",
    "daily dhamma talk", "weekly dharma talk", "morning dharma talk", "morning dhamma talk", "evening dharma talk",
    "evening dhamma talk", "dharma discussion", "dhamma discussion", "q a", "dharma q a", "dhamma q a",
    "questions and answers", "question and answer", "guided meditation", "guided meditations", "meditation",
    "meditations", "retreat", "retreats", "retreat teachings", "meditation retreat", "online retreat", "winter retreat",
    "summer retreat", "live", "live stream", "livestream", "live streaming", "podcast", "chanting", "interview",
    "interviews", "satsang", "sesshin",
    # occasions
    "asalha puja", "vesak", "vesak celebration", "magha puja", "kathina", "ullambana",
    # Vietnamese
    "pháp thoại", "vấn đáp", "vấn đáp phật pháp", "phật pháp vấn đáp", "giảng pháp", "bài giảng", "thuyết pháp", "khóa tu",
    "khóa tu mùa hè", "kinh tụng", "vu lan", "đại lễ vu lan", "an cư kiết hạ",
    # Chinese
    "开示", "開示", "佛法开示", "佛法開示", "法会", "法會", "讲座", "講座", "佛学讲座", "佛學講座", "佛法讲座", "佛法講座",
    "问答", "問答", "佛法问答", "佛法問答", "佛学问答", "佛學問答", "共修", "法语", "法語", "说法", "說法", "直播", "早课",
    "早課", "晚课", "晚課", "浴佛法会", "浴佛法會",
    # Korean, Japanese
    "법문", "법회", "일요법회", "정기법회", "초하루법회", "초하루 법문", "설법", "생방송", "法話", "説法",
    # Thai, Khmer, Sinhala, Burmese
    "พระธรรมเทศนา", "ธรรมเทศนา", "ธรรมบรรยาย", "บรรยายธรรม", "แสดงธรรม", "เทศน์", "ธรรมะ", "สนทนาธรรม", "ฟังธรรม",
    "ไลฟ์สด", "ធម្មទេសនា", "ទេសនា", "ධර්ම දේශනා", "ධර්ම දේශනාව", "බණ", "တရားတော်", "တရားတော်များ",
    # other languages
    "charla", "charlas", "palestra", "palestras", "enseignement", "enseignements", "vortrag", "vorträge", "лекция",
    "лекции", "ceramah", "ceramah dhamma",
})


def series_key(name: str | None) -> str:
    s = unicodedata.normalize("NFKC", name or "").casefold().replace("‍", "").replace("‌", "")
    s = "".join(" " if unicodedata.category(ch)[0] in "PSZC" else ch for ch in s)
    return " ".join(s.split())


def generic_series(name: str | None) -> bool:
    return series_key(name) in GENERIC_SERIES


SESSION_DAYS = 7         # a generic-named series whose videos all came out within a week is one session in parts
NUMBERED_SHARE = 0.8     # ... or, from the label, a numbered run: this share of its videos carry distinct part numbers


def within_days(first: str | None, last: str | None, days: int) -> bool:
    """Both ISO timestamps known and at most `days` apart."""
    try:
        a, b = (datetime.fromisoformat((x or "").replace("Z", "+00:00")) for x in (first, last))
    except ValueError:
        return False
    return abs((b - a).total_seconds()) <= days * 86400


def detach_series(name: str | None, n_videos: int, first: str | None, last: str | None, distinct_parts: int,
                  from_playlist: bool) -> bool:
    """A series named only for its format ("Dharma Talk") is not shown as a series, unless it holds one session or
    event in parts ("Sunday Dharma Talk (1/2), (2/2)", all within SESSION_DAYS) or, when the label made it, a numbered
    run (NUMBERED_SHARE of its videos with distinct parts). A playlist's positions are not part numbers. On the
    2026-11-28 D1, 20 random generic-named series without the two exceptions: 14 not a series; 20 random detached
    series with them (fixup_final.py series' sample.tsv): 19 not a series."""
    if not generic_series(name):
        return False
    if n_videos < 2:
        return True
    if within_days(first, last, SESSION_DAYS):
        return False
    return from_playlist or distinct_parts < NUMBERED_SHARE * n_videos


# Sinhala all-night sermons (audit F1 follow-up): exempt from export_d1's 6 h cap. A Sinhala talk (orig_lang si) the
# label calls teaching / lecture / story, whose title calls it a sermon or names the night. "Live Stream" and Poya-day
# programme titles do not qualify; pirith chanting stays capped by its type.
SI_ALL_NIGHT_TYPES = ("teaching", "lecture", "story")
SI_ALL_NIGHT = re.compile(
    r"දේශනා|දේශනය|දෙසුම"                         # deshana / desuma: sermon
    r"|සර්ව\s*ර[ාැ]?ත්රික"                        # sarva-rathrika: all night
    r"|තුන්\s*ය[ාැ]?ම"                              # tun-yama: the three watches of the night
    r"|(රාත්රිය|රැය)(ක්)?\s*(පු|පූ)රා"             # the whole night
    r"|(?i:sermon|deshana|all[- ]?night|overnight)")


def si_all_night_sermon(content_type: str | None, title: str | None, lang: str | None) -> bool:
    if lang != "si" or content_type not in SI_ALL_NIGHT_TYPES:
        return False
    return bool(SI_ALL_NIGHT.search((title or "").replace("‍", "").replace("‌", "")))
