"""Which language a title + description is written in, when the script alone says so (audit 2026-11-26, F2).

The label model takes YouTube's default_audio_language as a hint, and many uploaders leave the channel default (en)
on Thai, Tibetan, Burmese, Korean, Khmer, Sinhala and Japanese talks; the label then says en. These seven scripts are
each written for (nearly) one language, so a title and description in one of them name the spoken language with high
precision. Han (zh / ja / yue) and Cyrillic (ru / mn / bo interpreters) are left out on purpose: interpreted talks are
common there and the script does not decide the language.

  script_lang(title, description) -> 'th' | 'bo' | 'my' | 'ko' | 'km' | 'si' | 'ja' | None
  overrides(label_lang, title, description) -> the script language when label_lang is a Latin-script language and the
      script disagrees, else None (used by export_d1.spoken_lang, label_videos.build_slots and fixup_sync.py)

Stdlib only.
"""
from __future__ import annotations

import re
import unicodedata

# languages written in Latin script only: a label in one of them on a Thai-script talk is the default-audio hint talking
LATIN_LANGS = frozenset("en es pt fr de it id vi nl pl ms tl cs sv da no nb fi tr ro hu hr sk sl et lv lt ca eo af sq".split())
SCRIPT_LANG = {"THAI": "th", "TIBETAN": "bo", "MYANMAR": "my", "HANGUL": "ko", "KHMER": "km", "SINHALA": "si", "KANA": "ja"}
TITLE_MIN = 4        # letters of the script in the title
TITLE_SHARE = 0.7    # share of the title's letters (Han counts toward Kana for ja)
DESC_CHARS = 1500    # description read: what D1 stores (export_d1 --desc-max), so the export and fixup_sync.py agree
# A title that says the talk is (also) in English is left alone: an "English section", bilingual or interpreted talk.
TITLE_ENGLISH = re.compile(r"(?i)english|ภาษาอังกฤษ|영어|英語|英语|အင်္ဂလိပ်|ඉංග්‍රීසි|ඉංග්රීසි|អង់គ្លេស|\(en\)|\[en\]")
# The description vetoes only when it says the talk is given in English: "English subtitles" says nothing about the
# spoken language, and an English boilerplate description (links, channel blurb) is common on Tibetan or Khmer talks.
DESC_ENGLISH = re.compile(r"(?i)\bin english\b|\benglish (dhamma|dharma)? ?(talk|teaching|session|class|version|translation|interpret)"
                          r"|translated (in)?to english|ภาคภาษาอังกฤษ|บรรยายภาษาอังกฤษ|영어로|英語で|英文講|英语讲|英語講")


def _script(o: int) -> str | None:
    if o < 0x80:
        return "LATIN" if (65 <= o <= 90 or 97 <= o <= 122) else None
    if 0xC0 <= o <= 0x24F or 0x1E00 <= o <= 0x1EFF:
        return "LATIN"
    if 0x0E00 <= o <= 0x0E7F:
        return "THAI"
    if 0x0E80 <= o <= 0x0EFF:
        return "LAO"
    if 0x0F00 <= o <= 0x0FFF:
        return "TIBETAN"
    if 0x1000 <= o <= 0x109F or 0xA9E0 <= o <= 0xA9FF or 0xAA60 <= o <= 0xAA7F:
        return "MYANMAR"
    if 0xAC00 <= o <= 0xD7AF or 0x1100 <= o <= 0x11FF or 0x3130 <= o <= 0x318F:
        return "HANGUL"
    if 0x1780 <= o <= 0x17FF or 0x19E0 <= o <= 0x19FF:
        return "KHMER"
    if 0x0D80 <= o <= 0x0DFF:
        return "SINHALA"
    if 0x3040 <= o <= 0x30FF or 0x31F0 <= o <= 0x31FF or 0xFF66 <= o <= 0xFF9F:
        return "KANA"
    if 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF or 0xF900 <= o <= 0xFAFF:
        return "HAN"
    if 0x0400 <= o <= 0x04FF:
        return "CYRILLIC"
    return "OTHER"


def counts(text: str | None) -> dict[str, int]:
    """Letters and marks (Thai, Burmese, Sinhala ... write vowels as marks) per script; digits and symbols not."""
    out: dict[str, int] = {}
    for ch in text or "":
        cat = unicodedata.category(ch)
        if cat[0] not in "LM":
            continue
        s = _script(ord(ch))
        if s:
            out[s] = out.get(s, 0) + 1
    return out


def _dominant(c: dict[str, int]) -> tuple[str | None, int, float]:
    """(script, its letters, its share), Han counted with Kana when Kana is present (Japanese mixes them)."""
    total = sum(c.values())
    if not total:
        return None, 0, 0.0
    best = None
    for s in SCRIPT_LANG:
        n = c.get(s, 0) + (c.get("HAN", 0) if s == "KANA" and c.get("KANA", 0) >= 2 else 0)
        if n and (best is None or n > best[1]):
            best = (s, n)
    if best is None:
        return None, 0, 0.0
    return best[0], best[1], best[1] / total


def script_lang(title: str | None, description: str | None = None) -> str | None:
    """The language the title's script names: >= TITLE_SHARE of its letters and >= TITLE_MIN letters in one of the seven
    scripts, no English marker in the title, and no description saying the talk is in English. None otherwise."""
    s, n, share = _dominant(counts(title))
    if s is None or share < TITLE_SHARE or n < TITLE_MIN:
        return None
    if TITLE_ENGLISH.search(title or "") or DESC_ENGLISH.search((description or "")[:DESC_CHARS]):
        return None
    return SCRIPT_LANG[s]


def base(lang: str | None) -> str | None:
    if not lang or not isinstance(lang, str):
        return None
    return lang.strip().split("-")[0].split("_")[0].lower() or None


def overrides(label_lang: str | None, title: str | None, description: str | None = None) -> str | None:
    """The script's language when the label (or hint) is a Latin-script language the script contradicts, else None."""
    b = base(label_lang)
    if b not in LATIN_LANGS:
        return None
    return script_lang(title, description)
