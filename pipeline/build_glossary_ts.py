#!/usr/bin/env python3
"""glossary/*.jsonl -> site/src/ai/glossary-data.ts, the compact table the Worker matches subtitles against.

    python3 pipeline/build_glossary_ts.py            # write the file, print its size
    python3 pipeline/build_glossary_ts.py --check    # build and report only, write nothing

Tolerant by design: glossary/ is edited by people and agents, so missing files, blank lines, bad JSON, missing keys and
stray separators are warned about and skipped. Re-run it after any change to glossary/ and commit the generated file.

One row per entry, tab-separated, so a glossary change shows up as a small diff:

    slug  kind+flag  zh|zh-Hant|en|ja|ko|vi|th|es  skt  pali  nomatch|...  extra|...  gloss_en  gloss_zh

kind: t term, x text, p teacher. Flag "?": its note says the word has an ordinary sense or depends on context.
nomatch: renderings that are correct as output but unsafe as a source key (see KEY_OWNER below).
extra: other forms to match: aliases, Tibetan, Burmese, Sinhala. A "vi:", "ja:" or "es:" prefix means the key only counts
in lines of that language; the matching rules themselves live in site/src/ai/glossary.ts.

Left out on purpose: `note` (long, read from D1 when needed) and `wylie` (never heard in speech; `las` would also match
Spanish). The version is a hash of the content, stored with every cached translation.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GLOSSARY = ROOT / "glossary"
OUT = ROOT / "site" / "src" / "ai" / "glossary-data.ts"

LANGS = ["zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "es"]  # column order; zh_Hant is the UI language zh-Hant
TEACHER_EXTRA = ["my", "si", "bo"]  # names worth matching that are not UI languages

# Letters only Vietnamese uses among the languages we handle. Such keys compare with their marks: phật is not phát.
VI_MARKS = re.compile("[ảãạăằắẳẵặâầấẩẫậẻẽẹêềếểễệỉĩịỏõọôồốổỗộơờớởỡợủũụưừứửữựỳỷỹỵđ]", re.I)
NOTE_CONTEXT = re.compile("歧义|普通词|日常词|看上下文|按语境|也是|也指|同时指|不要反向|不一定")

# A key shared by entries that would render differently. Named here -> the owner keeps it, the others lose it as a key but
# keep it as a rendering (法师 is how sunim is rendered into Chinese, but 法师 in a Chinese line is fashi, not sunim).
# Not named here -> nobody gets it: a wrong hint repeats in every translation, a missing one costs nothing.
KEY_OWNER = {
    "法师": "fashi", "法師": "fashi", "师父": "shifu", "師父": "shifu", "大师": "dashi", "大師": "dashi", "和尚": "heshang", "大德": "bhante",
    "曹洞宗": "soto", "临济宗": "linji", "臨濟宗": "linji", "天台宗": "tiantai", "净土宗": "pure-land-school", "淨土宗": "pure-land-school",
    "dhamma": "dharma", "chánh niệm": "mindfulness", "nhất tâm": "ekagrata", "bồ tát": "bodhisattva",
    "喜": "priti", "དགའ་བ": "priti", "hỷ": "mudita", "노사": "jaramarana", "giới": "sila",
    "dalai lama": "dalai-lama", "达赖喇嘛": "dalai-lama", "達賴喇嘛": "dalai-lama", "ダライ・ラマ": "dalai-lama", "달라이 라마": "dalai-lama", "ดาไลลามะ": "dalai-lama",
    "律藏": "vinaya-pitaka", "율장": "vinaya-pitaka", "luật tạng": "vinaya-pitaka", "vinaya pitaka": "vinaya-pitaka", "พระวินัยปิฎก": "vinaya-pitaka",
    "mindfulness immersed in the body": "kayagatasati-sutta",
}
# Only in lines of one language: 老師 is the Zen title in Japanese and just "teacher" in Traditional Chinese.
GATED_KEYS = {"老師": ("roshi", "ja")}
# Ordinary words among the keys. Still matched, but they rank last and the prompt marks them "only if it fits":
# "the sun will shine" should not become zhi gnas just because a teacher's transcript once spelled it that way.
WEAK = set(
    "aspiration attention avarice aversion awakening becoming birth cause cessation clinging comma concentration condition "
    "conditioned confession consciousness contact craving delusion designation determination diligence doubt element "
    "empowerment envy faith feeling flood forbearance form fruition generosity grasping greed happiness hatred ignorance "
    "initiation instant knowledge lineage liberation malevolence mind mindful monastic morality offering ordination path "
    "patience perception rapture rebirth recollection refuge rejoicing remorse repentance resolve restlessness retreat seed "
    "shine suffering temple volition wisdom samantha mana nana llama rime mala dosa man son but tin sima tara "
    "รูป ชาติ ผล วัด ขณะ สัญญา เหตุ วิตก สุข กำหนด ฉายา มานะ ธาตุ".split()
)

warnings: list[str] = []


def warn(msg: str) -> None:
    warnings.append(msg)


def read_jsonl(name: str) -> list[dict]:
    path = GLOSSARY / name
    if not path.exists():
        warn(f"{name}: missing, skipped")
        return []
    rows = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as err:
            warn(f"{name}:{n}: bad JSON ({err.msg}), skipped")
            continue
        if not isinstance(row, dict) or not isinstance(row.get("slug"), str) or not row["slug"].strip():
            warn(f"{name}:{n}: no slug, skipped")
            continue
        rows.append(row)
    return rows


def clean(v: object) -> str:
    """One field: a string without our separators or line breaks."""
    if not isinstance(v, str):
        return ""
    return re.sub(r"[\t\r\n]+", " ", v).replace("|", "/").strip()


def is_latin(s: str) -> bool:
    return all(not c.isalpha() or unicodedata.name(c, "").startswith("LATIN") for c in s)


def match_form(s: str, strict: bool) -> str:
    """Same idea as matchForm() in glossary.ts: what two spellings must share to count as one key."""
    s = unicodedata.normalize("NFKC", s).strip().lower()
    if not is_latin(s):
        return s
    if not strict:
        s = "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn").replace("đ", "d")
    return " ".join(re.findall(r"[^\W_]+", s))


def collect(rows: list[dict], kind: str) -> list[dict]:
    out, seen = [], set()
    for row in rows:
        slug = clean(row["slug"])
        if (kind, slug) in seen:
            warn(f"duplicate {kind} slug {slug}, kept the first")
            continue
        seen.add((kind, slug))
        names = row.get("names") if isinstance(row.get("names"), dict) else {}
        src = names if kind == "p" else row
        renderings = [clean(src.get(k)) for k in LANGS]
        extra: list[str] = []
        if kind == "p":
            extra += [clean(names.get(k)) for k in TEACHER_EXTRA]
            extra += [clean(v) for k, v in names.items() if k not in LANGS and k not in TEACHER_EXTRA]
        elif clean(row.get("bo")):
            extra.append(clean(row.get("bo")))
        aliases = row.get("aliases") if isinstance(row.get("aliases"), list) else []
        extra += [clean(a) for a in aliases]
        flag = "?" if kind != "p" and NOTE_CONTEXT.search(row.get("note") or "") else ""
        out.append(
            {
                "slug": slug,
                "kind": kind,
                "flag": flag,
                "r": renderings,
                "skt": clean(row.get("skt")) if kind != "p" else "",
                "pali": clean(row.get("pali")) if kind != "p" else "",
                "extra": [x for x in extra if x],
                "gloss_en": clean(row.get("gloss_en")),
                "gloss_zh": clean(row.get("gloss_zh")),
                "nomatch": [],
            }
        )
    return out


def resolve_collisions(entries: list[dict]) -> list[str]:
    """Decide who keeps a key that several entries share. Returns the keys dropped outright, for the report."""
    # match form -> {slug: exact spellings}
    keys: dict[str, dict[str, set[str]]] = {}
    by_slug = {e["slug"]: e for e in entries}
    for e in entries:
        vi_index = LANGS.index("vi")
        forms = [(r, i == vi_index or bool(VI_MARKS.search(r))) for i, r in enumerate(e["r"]) if r]
        forms += [(x, bool(VI_MARKS.search(x))) for x in e["extra"]]
        forms += [(x, False) for x in (e["skt"], e["pali"]) if x]
        for text, strict in forms:
            keys.setdefault(match_form(text, strict), {}).setdefault(e["slug"], set()).add(text)

    def agrees(a: dict, b: dict) -> bool:
        return all(not x or not y or match_form(x, False) == match_form(y, False) for x, y in zip(a["r"], b["r"]))

    dropped = []
    for form, owners in sorted(keys.items()):
        if len(owners) < 2 or not form:
            continue
        slugs = sorted(owners)
        owner = KEY_OWNER.get(form)
        if owner not in owners:
            owner = None
        # the same thing listed twice (dalai-lama, dalai-lama-14): any of them renders correctly
        if owner is None and all(agrees(by_slug[slugs[0]], by_slug[s]) for s in slugs[1:]):
            owner = next((s for s in slugs if by_slug[s]["kind"] == "t"), slugs[0])
        if owner is None:
            dropped.append(f"{form} ({', '.join(slugs)})")
        for slug in slugs:
            if slug == owner:
                continue
            e = by_slug[slug]
            for text in owners[slug]:
                if text in e["r"] and text not in e["nomatch"]:
                    e["nomatch"].append(text)
                e["extra"] = [x for x in e["extra"] if x != text]
    return dropped


def apply_gates(entries: list[dict]) -> None:
    by_slug = {e["slug"]: e for e in entries}
    for text, (slug, gate) in GATED_KEYS.items():
        e = by_slug.get(slug)
        if e and text not in e["extra"]:
            e["extra"].append(f"{gate}:{text}")
            if text in e["r"] and text not in e["nomatch"]:
                e["nomatch"].append(text)
    vi_index = LANGS.index("vi")
    for e in entries:
        rendered = {r for i, r in enumerate(e["r"]) if r and i != vi_index}
        extra, seen = [], set()
        for x in e["extra"]:
            if x in seen or x in rendered or x == e["r"][vi_index] or x in (e["skt"], e["pali"]):
                continue
            seen.add(x)
            extra.append(f"vi:{x}" if VI_MARKS.search(x) and not x.startswith(("vi:", "ja:", "es:")) else x)
        e["extra"] = extra


def row_text(e: dict) -> str:
    return "\t".join(
        [e["slug"], e["kind"] + e["flag"], "|".join(e["r"]), e["skt"], e["pali"], "|".join(e["nomatch"]), "|".join(e["extra"]), e["gloss_en"], e["gloss_zh"]]
    )


def build() -> tuple[str, dict]:
    entries = collect(read_jsonl("terms.jsonl"), "t") + collect(read_jsonl("texts.jsonl"), "x") + collect(read_jsonl("teachers.jsonl"), "p")
    dropped = resolve_collisions(entries)
    apply_gates(entries)
    rows = [row_text(e) for e in entries]
    version = hashlib.sha256("\n".join(rows).encode()).hexdigest()[:10] if rows else "empty"
    weak = sorted(WEAK)
    lines = [
        "// GENERATED by pipeline/build_glossary_ts.py from glossary/*.jsonl. Do not edit; re-run the script.",
        f"export const GLOSSARY_VERSION = {json.dumps(version)}",
        f"export const WEAK_KEYS = {json.dumps(' '.join(weak), ensure_ascii=False)}",
        "export const GLOSSARY_ROWS: string[] = [",
        *[json.dumps(r, ensure_ascii=False) + "," for r in rows],
        "]",
        "",
    ]
    stats = {
        "version": version,
        "terms": sum(e["kind"] == "t" for e in entries),
        "texts": sum(e["kind"] == "x" for e in entries),
        "teachers": sum(e["kind"] == "p" for e in entries),
        "dropped": dropped,
    }
    return "\n".join(lines), stats


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="report only, write nothing")
    args = ap.parse_args()
    text, stats = build()
    raw = text.encode("utf-8")
    if not args.check:
        OUT.write_text(text, encoding="utf-8")
        print(f"wrote {OUT.relative_to(ROOT)}")
    import gzip

    print(
        f"version {stats['version']}: {stats['terms']} terms, {stats['texts']} texts, {stats['teachers']} teachers; "
        f"{len(raw) / 1024:.0f} KB raw, {len(gzip.compress(raw)) / 1024:.0f} KB gzipped"
    )
    if stats["dropped"]:
        print(f"{len(stats['dropped'])} shared keys matched nobody (add to KEY_OWNER if one entry should keep it):")
        for d in stats["dropped"]:
            print(f"  {d}")
    for w in warnings:
        print(f"warning: {w}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
