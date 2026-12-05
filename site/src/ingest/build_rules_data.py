#!/usr/bin/env python3
"""The pipeline's rules as data for the Worker's daily ingest -> site/src/ingest/rules-data.ts (generated, committed).

    python3 -I site/src/ingest/build_rules_data.py            # write the file, print its size
    python3 -I site/src/ingest/build_rules_data.py --check    # build and compare, write nothing (exit 1 when stale)

Everything here is read from the pipeline's own modules and files, so the Worker applies the very rules the export
applies (pipeline/export_d1.py and what it imports) and labels with the very prompt label_batch.py sends:
  prompt          pipeline/prompts/label_v2.md (label_videos.Prompt: system part, user template)
  label schema    label_videos.CONTENT_TYPES, CONTENT_TYPE_ALIASES, BAND_EN; taxonomy.SCHOOLS / CONTENTS names
  glossary        glossary.Glossary(): the lookup keys per kind exactly as norm_key() built them (first slug wins a
                  key, as in Glossary._add), and per entry its names (Glossary.names order), aliases and the fields
                  the export copies onto an entity page (tradition, school, years, gloss_zh, gloss_en, note)
  data rules      data_rules.BARE_TITLE_TEACHERS, TEACHER_MERGE, GENERIC_SERIES; taxonomy.LAYER_BOOST
  exclusions      channels/excluded-teachers.jsonl (Python patterns turned into JavaScript ones; a pattern this
                  script cannot translate stops the build), and the channels that may be ingested at all:
                  channels/channels-v1.jsonl, the curated list that exclude_channels.py removes a channel from
Re-run after a change to any of them (glossary edits, a new exclusion, a new channel) and deploy.
Stdlib only (Python 3.14).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "pipeline"))
import data_rules  # noqa: E402
import excluded_teachers  # noqa: E402
import glossary  # noqa: E402
import label_videos as lv  # noqa: E402
import taxonomy  # noqa: E402

OUT = Path(__file__).resolve().parent / "rules-data.ts"
FIELDS = ("tradition", "school", "years", "gloss_zh", "gloss_en", "note")


def js_regex(src: str | None) -> list[str] | None:
    """A Python pattern from excluded-teachers.jsonl as [source, flags] for new RegExp(). Only a leading (?i) is
    translated (to the i flag); every other inline flag or Python-only syntax stops the build."""
    if not src:
        return None
    flags = "u"
    if src.startswith("(?i)"):
        src, flags = src[4:], "iu"
    # a scoped (?i:...) with no group inside: the same group with each ASCII letter as a two-case class (JavaScript
    # has no scoped flags); escapes stay as they are, a class with letters stops the build below
    def _unscope(text: str) -> str:
        out, i = [], 0
        while True:
            k = text.find("(?i:", i)
            if k < 0:
                return "".join(out) + text[i:]
            toks = re.findall(r"\\.|\[[^\]]*\]|\(\?[:=!]|\(\?<[=!]|.", text[k + 4 :], re.S)
            depth, body, used = 1, [], 0
            for tok in toks:
                used += len(tok)
                if tok.startswith("(") and len(tok) > 1 or tok == "(":
                    depth += 1
                elif tok == ")":
                    depth -= 1
                    if depth == 0:
                        break
                if len(tok) == 1 and tok.isascii() and tok.isalpha():
                    tok = f"[{tok.upper()}{tok.lower()}]"
                elif tok.startswith("[") and re.search(r"[A-Za-z]", tok):
                    return text  # a class with letters: not translated, the build stops below
                body.append(tok)
            if depth:
                return text
            out.append(text[i:k] + "(?:" + "".join(body) + ")")
            i = k + 4 + used

    src = _unscope(src)
    if re.search(r"\(\?[aiLmsux]|\(\?P|\\[AZ]|\(\?#", src):
        sys.exit(f"excluded-teachers.jsonl: cannot translate {src!r} to JavaScript; edit build_rules_data.py")
    return [src, flags]


def build() -> str:
    prompt = lv.Prompt("v2")
    g = glossary.load(fresh=True)
    keys = {kind: [[k, s] for k, s in table.items()] for kind, table in g.keys.items()}
    entries: dict[str, dict[str, dict]] = {}
    for kind, rows in g.entries.items():
        out = {}
        for slug in rows:
            e: dict = {"n": [[k, v] for k, v in g.names(kind, slug).items()]}
            al = g.aliases(kind, slug)
            if al:
                e["a"] = al
            f = {k: g.field(kind, slug, k) for k in FIELDS if g.field(kind, slug, k)}
            if f:
                e["f"] = f
            out[slug] = e
        entries[kind] = out
    teachers = []
    for t in excluded_teachers.load():
        teachers.append({"name": t["name"], "entities": t["entities"], "speaker": js_regex(t.get("speaker_re")),
                         "desc_speaker": js_regex(t.get("desc_speaker_re")), "not": js_regex(t.get("not_re"))})
    channels = []
    for line in (ROOT / "channels" / "channels-v1.jsonl").read_text("utf-8").splitlines():
        if line.strip():
            cid = json.loads(line).get("channel_id")
            if isinstance(cid, str) and cid.startswith("UC"):
                channels.append(cid)
    data = {
        "prompt_system": prompt.system,
        "prompt_user": prompt.user_tpl,
        "content_types": list(lv.CONTENT_TYPES),
        "content_type_aliases": lv.CONTENT_TYPE_ALIASES,
        "band_en": lv.BAND_EN,
        "school_names": {k: v[2] for k, v in taxonomy.SCHOOLS.items()},
        "content_names": {k: v[1] for k, v in taxonomy.CONTENTS.items()},
        "layer_boost": taxonomy.LAYER_BOOST,
        "bare_title_teachers": sorted(data_rules.BARE_TITLE_TEACHERS),
        "teacher_merge": data_rules.TEACHER_MERGE,
        "generic_series": sorted(data_rules.GENERIC_SERIES),
        "excluded_teachers": teachers,
        "channels": sorted(set(channels)),
    }
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    gkeys = json.dumps(keys, ensure_ascii=False, separators=(",", ":"))
    gents = json.dumps(entries, ensure_ascii=False, separators=(",", ":"))
    version = hashlib.sha1((blob + gkeys + gents).encode()).hexdigest()[:10]
    # single-quoted literals: JSON's own double quotes need no escape (half the size of a JSON-encoded string)
    lit = lambda s: "'" + s.replace("\\", "\\\\").replace("'", "\\'") + "'"  # noqa: E731
    return (
        "// GENERATED by site/src/ingest/build_rules_data.py from the pipeline's modules and files. Do not edit; re-run it.\n"
        "// Parsed on first use (rules.ts), so a request that never ingests does not pay for it.\n"
        f"export const RULES_VERSION = {lit(version)}\n"
        f"export const RULES_JSON = {lit(blob)}\n"
        f"export const GLOSSARY_KEYS_JSON = {lit(gkeys)}\n"
        f"export const GLOSSARY_ENTRIES_JSON = {lit(gents)}\n"
    )


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="exit 1 when rules-data.ts is not what this build gives")
    args = ap.parse_args()
    text = build()
    if args.check:
        same = OUT.exists() and OUT.read_text("utf-8") == text
        print("rules-data.ts is current" if same else "rules-data.ts is STALE: re-run build_rules_data.py")
        return 0 if same else 1
    OUT.write_text(text, "utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({len(text.encode()) / 1024:.0f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
