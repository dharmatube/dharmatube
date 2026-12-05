"""Buddhist glossary: glossary/{teachers,texts,terms}.jsonl -> canonical slugs and multilingual names. Stdlib only.

The same teacher, text or term written in any language or spelling resolves to one slug:
  一行禅师 = Thích Nhất Hạnh = ティク・ナット・ハン = 틱낫한 -> thich-nhat-hanh

Formats (docs/BUILD-PLAN.md):
  terms.jsonl     {slug, skt, pali, bo, wylie, zh, zh_Hant, en, ja, ko, vi, th, es, gloss_zh, gloss_en, note}
  texts.jsonl     {slug, skt, pali, bo, zh, zh_Hant, en, ja, ko, vi, th, es, tradition, aliases[]}
  teachers.jsonl  {slug, names:{zh,zh_Hant,en,ja,ko,vi,th,my,si,bo,…}, aliases[], tradition, school, years}

Files may be missing, partial or still being written: unreadable lines are counted and skipped, and a value the
glossary does not know simply resolves to None (callers keep it as written).
"""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

GLOSSARY_DIR = Path(__file__).resolve().parent.parent / "glossary"
KIND_FILES = {"teacher": "teachers.jsonl", "text": "texts.jsonl", "term": "terms.jsonl"}
FIELD_KIND = {"teachers": "teacher", "texts": "text", "topics": "term", "practices": "term"}
NAME_KEYS = ("en", "zh", "zh_Hant", "ja", "ko", "vi", "th", "es", "skt", "pali", "bo", "wylie",
             "my", "si", "km", "lo", "hi", "ne", "bn", "id", "pt", "fr", "de", "it", "ru", "mn")
HONORIFIC = re.compile(r"^(?:ven(?:erable)?\.?|rev(?:erend)?\.?|dr\.?|prof(?:essor)?\.?|the)\s+", re.I)
SPLIT_ALT = re.compile(r"\s*[/／、;；|｜]\s*")
HINT_MIN_LATIN = 5                    # shorter Latin aliases ("chan", "zen") match inside unrelated words
HINT_MIN_OTHER = 2


def norm_key(s) -> str:
    """Lookup key: case, spacing, punctuation and Latin diacritics do not matter; marks in other scripts stay."""
    t = unicodedata.normalize("NFKC", str(s or "")).casefold().replace("đ", "d")
    out: list[str] = []
    for ch in unicodedata.normalize("NFD", t):
        if unicodedata.combining(ch) and out and out[-1] < "ɐ":
            continue
        out.append(ch)
    t = unicodedata.normalize("NFC", "".join(out))
    return "".join(ch for ch in t if ch.isalnum() or unicodedata.category(ch).startswith("M"))


def _strip_honorific(s: str) -> str:
    t = s.strip()
    while True:
        u = HONORIFIC.sub("", t)
        if u == t:
            return t
        t = u


def _variants(value) -> list[str]:
    """One field value can hold alternatives: "慈心/慈爱" -> both."""
    if isinstance(value, str):
        return [v for v in SPLIT_ALT.split(value.strip()) if v]
    if isinstance(value, (list, tuple)):
        return [v for x in value for v in _variants(x)]
    return []


def _names_of(entry: dict) -> dict[str, str]:
    """{lang: first spelling}, with 'zh_Hant' written 'zh-Hant' as the site does."""
    raw: dict = {}
    if isinstance(entry.get("names"), dict):
        raw.update(entry["names"])
    for k in NAME_KEYS:
        if k not in raw and entry.get(k):
            raw[k] = entry[k]
    out = {}
    for k, v in raw.items():
        vs = _variants(v)
        if vs:
            out["zh-Hant" if k in ("zh_Hant", "zh-hant", "zh_hant") else k] = vs[0]
    return out


class Glossary:
    def __init__(self, root: Path | None = GLOSSARY_DIR, entries: dict[str, list[dict]] | None = None):
        self.entries: dict[str, dict[str, dict]] = {k: {} for k in KIND_FILES}
        self.keys: dict[str, dict[str, str]] = {k: {} for k in KIND_FILES}
        self.conflicts: list[str] = []
        self.bad_lines = 0
        if root is not None:
            for kind, fname in KIND_FILES.items():
                self._load(kind, Path(root) / fname)
        for kind, rows in (entries or {}).items():
            for e in rows:
                self._add(kind, e)

    def _load(self, kind: str, path: Path) -> None:
        try:
            text = path.read_text("utf-8")
        except OSError:
            return
        for line in text.splitlines():
            if not line.strip():
                continue
            try:
                self._add(kind, json.loads(line))
            except json.JSONDecodeError:
                self.bad_lines += 1

    def _add(self, kind: str, e) -> None:
        slug = e.get("slug") if isinstance(e, dict) else None
        if not isinstance(slug, str) or not slug.strip():
            self.bad_lines += 1
            return
        slug = slug.strip()
        self.entries[kind].setdefault(slug, e)
        aliases = [slug]
        for k in NAME_KEYS:
            aliases += _variants(e.get(k))
        if isinstance(e.get("names"), dict):
            for v in e["names"].values():
                aliases += _variants(v)
        aliases += _variants(e.get("aliases"))
        for a in aliases:
            key = norm_key(a)
            if not key:
                continue
            prev = self.keys[kind].setdefault(key, slug)
            if prev != slug:
                self.conflicts.append(f"{kind}: {a!r} claimed by {prev} and {slug}; {prev} kept")

    def __bool__(self) -> bool:
        return any(self.entries[k] for k in self.entries)

    def resolve(self, field: str, value) -> str | None:
        """field: teachers | texts | topics | practices. Slug when the glossary knows the value, else None."""
        kind = FIELD_KIND.get(field)
        if not kind or not isinstance(value, str) or not value.strip():
            return None
        table = self.keys[kind]
        return table.get(norm_key(value)) or table.get(norm_key(_strip_honorific(value)))

    def entry(self, kind: str, slug: str) -> dict | None:
        return self.entries.get(kind, {}).get(slug)

    def names(self, kind: str, slug: str) -> dict[str, str]:
        e = self.entry(kind, slug)
        return _names_of(e) if e else {}

    def aliases(self, kind: str, slug: str) -> list[str]:
        e = self.entry(kind, slug)
        return _variants(e.get("aliases")) if e else []

    def field(self, kind: str, slug: str, key: str) -> str | None:
        e = self.entry(kind, slug)
        v = e.get(key) if e else None
        return v if isinstance(v, str) and v else None

    def hints(self, text: str, limit: int = 12) -> list[dict]:
        """Glossary entries whose names appear in `text` (title + description), longest match first, one per slug."""
        hay = norm_key(text)
        if not hay:
            return []
        hits: list[tuple[int, str, str]] = []
        for kind, table in self.keys.items():
            for key, slug in table.items():
                latin = key.isascii()
                if len(key) < (HINT_MIN_LATIN if latin else HINT_MIN_OTHER):
                    continue
                if key in hay:
                    hits.append((len(key), kind, slug))
        hits.sort(key=lambda h: (-h[0], h[1], h[2]))
        out, seen = [], set()
        for _, kind, slug in hits:
            if (kind, slug) in seen:
                continue
            seen.add((kind, slug))
            names = self.names(kind, slug)
            out.append({"kind": kind, "slug": slug, "zh": names.get("zh"), "en": names.get("en")})
            if len(out) >= limit:
                break
        return out


_cached: Glossary | None = None


def load(root: Path | None = None, *, fresh: bool = False) -> Glossary:
    """The glossary as of the first call (a labeling run should not change mid-way). root= gives an uncached one."""
    global _cached
    if root is not None:
        return Glossary(root)
    if _cached is None or fresh:
        _cached = Glossary()
    return _cached


if __name__ == "__main__":
    g = load()
    print({k: len(v) for k, v in g.entries.items()}, "bad lines", g.bad_lines, "alias conflicts", len(g.conflicts))
    for c in g.conflicts[:20]:
        print(" ", c)
