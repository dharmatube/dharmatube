#!/usr/bin/env python3
"""Check the DharmaTube glossary files. Python standard library only.

    python3 glossary/validate.py
    python3 glossary/validate.py --dir some/other/folder

Exit code is 0 when there are no errors. Warnings do not fail the run.
"""

import argparse
import json
import re
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path

TERM_KEYS = ["slug", "skt", "pali", "bo", "wylie", "zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "es",
             "gloss_zh", "gloss_en", "note", "aliases"]
TEXT_KEYS = ["slug", "skt", "pali", "bo", "zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "es",
             "tradition", "aliases"]
TEACHER_KEYS = ["slug", "names", "aliases", "tradition", "school", "years"]
NAME_KEYS = ["zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "my", "si", "bo"]

# Fields that hold a name for the thing, as opposed to an explanation of it.
TERM_NAMES = ["skt", "pali", "bo", "wylie", "zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "es"]
TEXT_NAMES = ["skt", "pali", "bo", "zh", "zh_Hant", "en", "ja", "ko", "vi", "th", "es"]

SPEC = {
    "terms.jsonl": {"keys": TERM_KEYS, "target": 400,
                    "required": ["zh", "zh_Hant", "en", "gloss_zh", "gloss_en"]},
    "texts.jsonl": {"keys": TEXT_KEYS, "target": 150, "required": ["tradition"]},
    "teachers.jsonl": {"keys": TEACHER_KEYS, "target": 200, "required": ["tradition"]},
}

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "pipeline"))
from taxonomy import TRADITIONS  # noqa: E402  (pipeline/taxonomy.py: the traditions of the library)
SLUG_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
SCHOOL_RE = SLUG_RE
ORDINAL = r"\d{1,2}(?:st|nd|rd|th)"
YEARS_RE = re.compile(
    rf"(?:c\.)?\d{{3,4}}-(?:(?:c\.)?\d{{3,4}})?"  # 1918-1992, 1945-, c.480-c.540
    rf"|\?-(?:c\.)?\d{{3,4}}"  # ?-866
    rf"|{ORDINAL}(?:-{ORDINAL})? c\."  # 5th c., 5th-6th c.
)

# Characters allowed besides the language's own script.
COMMON = r" 0-9\-.,()·"
SCRIPTS = {
    "bo": re.compile(r"[ༀ-࿿]+"),
    "th": re.compile(rf"[฀-๿{COMMON}]+"),
    "ko": re.compile(rf"[가-힣㄰-㆏A-Za-z{COMMON}]+"),
    "my": re.compile(rf"[က-႟ꧠ-꧿ꩠ-ꩿ{COMMON}]+"),
    "si": re.compile(rf"[඀-෿‍{COMMON}]+"),
    "wylie": re.compile(r"[A-Za-z0-9' +.\-~^]+"),
}
CJK = re.compile(r"[㐀-鿿\U00020000-\U0003FFFF]")


def norm(text):
    """The form two strings are compared in: same width, same case, single spaces."""
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def fold(text):
    """norm() with Latin accents removed, for catching near-collisions.

    Other scripts are left alone: in Tibetan or Thai a combining mark is a vowel, not an accent.
    """
    text = norm(text)
    if any(c.isalpha() and not ("LATIN" in unicodedata.name(c, "")) for c in text):
        return text
    decomposed = unicodedata.normalize("NFKD", text)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    return stripped.replace("đ", "d")


def load_jsonl(path):
    """Return (rows, errors). Each row is (line_number, object)."""
    rows, errors = [], []
    lines = Path(path).read_text(encoding="utf-8").split("\n")
    if lines and not lines[-1]:
        lines.pop()  # the newline that ends the last line
    for number, line in enumerate(lines, 1):
        if not line.strip():
            errors.append(f"line {number}: blank line")
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            errors.append(f"line {number}: not valid JSON ({exc.msg})")
            continue
        if not isinstance(obj, dict):
            errors.append(f"line {number}: not a JSON object")
            continue
        rows.append((number, obj))
    return rows, errors


def name_fields(filename, row):
    """Yield (field, value) for every filled name of a row."""
    if filename == "teachers.jsonl":
        names = row.get("names") if isinstance(row.get("names"), dict) else {}
        for key in NAME_KEYS:
            if names.get(key):
                yield f"names.{key}", names[key]
    else:
        for key in TERM_NAMES if filename == "terms.jsonl" else TEXT_NAMES:
            if row.get(key):
                yield key, row[key]


def check_script(field, value, where, errors):
    key = field.split(".")[-1]
    pattern = SCRIPTS.get(key)
    if isinstance(value, str) and value and pattern and not pattern.fullmatch(value):
        errors.append(f"{where}: {field} has characters outside its script: {value!r}")
    if key == "bo" and isinstance(value, str) and value and value[-1] in "་།༎༔":
        errors.append(f"{where}: {field} should not end in a tsheg or shad: {value!r}")
    if key in ("zh", "zh_Hant") and isinstance(value, str) and value and not CJK.search(value):
        errors.append(f"{where}: {field} has no Chinese characters: {value!r}")


def check_rows(filename, rows):
    """Check one file's rows. Return (errors, warnings)."""
    spec = SPEC[filename]
    errors, warnings = [], []
    slug_lines = {}
    alias_owners = defaultdict(set)
    name_owners = defaultdict(set)
    folded_owners = defaultdict(set)
    expected = set(spec["keys"])

    for number, row in rows:
        slug = row.get("slug")
        where = f"line {number} ({slug})"

        missing = expected - row.keys()
        extra = row.keys() - expected
        if missing:
            errors.append(f"{where}: missing fields {sorted(missing)}")
        if extra:
            errors.append(f"{where}: unknown fields {sorted(extra)}")

        if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
            errors.append(f"{where}: slug is not kebab-case")
            continue
        if slug in slug_lines:
            errors.append(f"{where}: slug already used on line {slug_lines[slug]}")
        slug_lines[slug] = number

        for key in spec["keys"]:
            if key in ("slug", "aliases", "names") or key not in row:
                continue
            value = row[key]
            if not isinstance(value, str):
                errors.append(f"{where}: {key} must be a string")
                continue
            if value != value.strip():
                errors.append(f"{where}: {key} has stray spaces")
            check_script(key, value, where, errors)

        for key in spec["required"]:
            if not row.get(key):
                errors.append(f"{where}: {key} is required")

        if "tradition" in spec["keys"] and row.get("tradition") and row["tradition"] not in TRADITIONS:
            errors.append(f"{where}: tradition {row['tradition']!r} not in {sorted(TRADITIONS)}")

        if filename == "teachers.jsonl":
            names = row.get("names")
            if not isinstance(names, dict):
                errors.append(f"{where}: names must be an object")
            else:
                unknown = names.keys() - set(NAME_KEYS)
                absent = set(NAME_KEYS) - names.keys()
                if unknown:
                    errors.append(f"{where}: unknown names keys {sorted(unknown)}")
                if absent:
                    errors.append(f"{where}: missing names keys {sorted(absent)}")
                if not any(names.values()):
                    errors.append(f"{where}: needs at least one name")
                for key, value in names.items():
                    if not isinstance(value, str):
                        errors.append(f"{where}: names.{key} must be a string")
                    else:
                        check_script(key, value, where, errors)
            if row.get("school") and not SCHOOL_RE.fullmatch(str(row["school"])):
                errors.append(f"{where}: school is not kebab-case: {row['school']!r}")
            if row.get("years") and not YEARS_RE.fullmatch(str(row["years"])):
                errors.append(f"{where}: years format not recognised: {row['years']!r}")
        elif not any(value for _, value in name_fields(filename, row)):
            errors.append(f"{where}: needs at least one name")

        aliases = row.get("aliases")
        if not isinstance(aliases, list) or not all(isinstance(a, str) and a.strip() for a in aliases):
            errors.append(f"{where}: aliases must be a list of non-empty strings")
            aliases = []

        for alias in aliases:
            alias_owners[norm(alias)].add(slug)
            folded_owners[fold(alias)].add(slug)
        for _, value in name_fields(filename, row):
            if isinstance(value, str):
                name_owners[norm(value)].add(slug)
                folded_owners[fold(value)].add(slug)

    for alias, owners in sorted(alias_owners.items()):
        if len(owners) > 1:
            errors.append(f"alias {alias!r} is on more than one slug: {sorted(owners)}")
        clash = name_owners.get(alias, set()) - owners
        if clash:
            errors.append(f"alias {alias!r} on {sorted(owners)} is a name of {sorted(clash)}")
    for name, owners in sorted(name_owners.items()):
        if len(owners) > 1:
            warnings.append(f"same name {name!r} on {sorted(owners)}")
    exact = {**name_owners, **alias_owners}
    for folded, owners in sorted(folded_owners.items()):
        if len(owners) > 1 and not any(folded == norm(key) and len(exact[key]) > 1 for key in exact):
            warnings.append(f"same once accents are removed {folded!r} on {sorted(owners)}")
    return errors, warnings


def coverage(filename, rows):
    """Return [(field, filled)] in display order."""
    objs = [obj for _, obj in rows]
    if filename == "teachers.jsonl":
        result = [(f"names.{key}", sum(1 for o in objs if (o.get("names") or {}).get(key))) for key in NAME_KEYS]
        return result + [(key, sum(1 for o in objs if o.get(key))) for key in ("aliases", "school", "years")]
    keys = [k for k in SPEC[filename]["keys"] if k != "slug"]
    return [(key, sum(1 for o in objs if o.get(key))) for key in keys]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dir", default=str(Path(__file__).resolve().parent))
    args = parser.parse_args()

    failed = False
    for filename, spec in SPEC.items():
        path = Path(args.dir) / filename
        print(f"== {filename}")
        if not path.exists():
            print(f"  ERROR: {path} not found")
            failed = True
            continue
        rows, errors = load_jsonl(path)
        more_errors, warnings = check_rows(filename, rows)
        errors += more_errors
        for message in errors:
            print(f"  ERROR: {message}")
        for message in warnings:
            print(f"  warning: {message}")
        total = len(rows)
        state = "ok" if total >= spec["target"] else "BELOW TARGET"
        print(f"  {total} entries (target {spec['target']}, {state}); {len(errors)} errors, {len(warnings)} warnings")
        if total:
            for field, filled in coverage(filename, rows):
                print(f"    {field:<14}{filled:>5}  {filled * 100 / total:5.1f}%")
        failed = failed or bool(errors)
    print("FAILED" if failed else "OK")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
