"""Excluded teachers (channels/excluded-teachers.jsonl): which videos are their talks, for export_d1.py and
fixup_sync.py (audit 2026-11-26 F6). Excluding a teacher's own channel does not catch his talks re-uploaded on other
channels, or the teacher page the labels build for him; this does.

One JSON object per line:
  name             display name
  entities         [[type, slug], ...] the teacher pages to drop (every link to them goes too)
  speaker_re       title names him as the speaker: enough on its own
  desc_speaker_re  description names him as the speaker ("voice of", "dialogue with", "#name"): only on a video the
                   labels also link to one of his pages
  name_re          any mention (counted for the report, never enough to drop a video: "based on the insights of",
                   a lineage list, a film's cast list are not his talks)
  not_re           veto: another person of the same name, a reading of his book by someone else
  reason, since    why, and from when

Channels matching PROTECTED_CHANNEL (channels the maintainers keep whatever the teacher rules find) are never touched.
Stdlib only.
"""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

PATH = Path(__file__).resolve().parent.parent / "channels" / "excluded-teachers.jsonl"
PROTECTED_CHANNEL = re.compile(r"(?i)example protected channel")


def load(path: Path = PATH) -> list[dict]:
    out = []
    if not path.exists():
        return out
    for line in path.read_text("utf-8").splitlines():
        if line.strip() and not line.lstrip().startswith("//"):
            t = json.loads(line)
            for k in ("speaker_re", "desc_speaker_re", "name_re", "not_re"):
                t[k + "_c"] = re.compile(t[k]) if t.get(k) else None
            out.append(t)
    return out


def entity_keys(teachers: list[dict]) -> dict[tuple[str, str], str]:
    """(type, slug) -> teacher name, for every page of every excluded teacher."""
    return {(e[0], e[1]): t["name"] for t in teachers for e in t["entities"]}


def nfc(s: str | None) -> str:
    """Titles and descriptions as the rules are written: NFC. About 4% of the Korean titles in D1 are decomposed
    (conjoining jamo, as some uploaders' systems send them), which no precomposed 스님 pattern would match."""
    return unicodedata.normalize("NFC", s) if s else ""


def match(t: dict, title: str | None, desc: str | None, linked: bool) -> str | None:
    """Why this video is a talk of teacher t, or None (see the module docstring)."""
    title, desc = nfc(title), nfc(desc)
    text = f"{title}\n{desc}"
    if t["not_re_c"] and t["not_re_c"].search(text):
        return None
    if t["speaker_re_c"] and t["speaker_re_c"].search(title or ""):
        return "title names him as speaker" + (" + linked" if linked else "")
    if linked and t["desc_speaker_re_c"] and t["desc_speaker_re_c"].search(desc or ""):
        return "linked + description names him as speaker"
    return None


def talk_of(teachers: list[dict], title: str | None, desc: str | None, linked_names: set[str],
            channel_name: str | None = None) -> tuple[str, str] | None:
    """(teacher name, why) for the first excluded teacher whose talk this is, else None."""
    if channel_name and PROTECTED_CHANNEL.search(channel_name):
        return None
    for t in teachers:
        why = match(t, title, desc, t["name"] in linked_names)
        if why:
            return t["name"], why
    return None
