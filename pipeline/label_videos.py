#!/usr/bin/env python3
"""C · label_videos.py — AI labels for DharmaTube videos. Python 3.14 stdlib only.

Per video the model gets: channel (name, tradition, school + category, content type, band, region, language), publish
date, duration, title, description (URLs shortened to their domain, then cut to 1500 chars), the first ~1200 words
of the transcript (original language, else English) when data/subs/<id>/<lang>.json.gz exists, and the glossary
terms found in the text. It returns one JSON label (schema in docs/LABELS.md), which is validated and normalised
(teachers, texts, topics, practices -> glossary slugs) before it is stored in `labels`. Summaries describe the
video from outside; a reply that speaks as the teacher or quotes one fails validation. An invalid reply gets one
repair call; still invalid -> row in `label_errors`.

Modes
  --mock (default)  no network. Labels are stored under prompt_version "<v>-mock" so they never block
                    or mix with real labels. --purge-mock removes them.
  --live            calls a paid model. Refuses to start unless --provider, --sample N, --max-usd X,
                    --price-in and --price-out are given and the provider env vars are set. Stops
                    dispatching before the running cost (+ in-flight worst case) would pass --max-usd.

Examples
  python3 pipeline/label_videos.py --status
  python3 pipeline/label_videos.py --sample 200                                  # mock-label the sample
  python3 pipeline/label_videos.py --sample 200 --estimate --price-in 0.10 --price-out 0.50
  python3 pipeline/label_videos.py --show-prompt VIDEO_ID
  python3 pipeline/label_videos.py --live --provider anthropic --sample 200 --max-usd 1 \\
      --price-in 0.10 --price-out 0.50 --concurrency 4 --rate 60

Resumable: rows already in `labels` (and in `label_errors`, unless --retry-errors) for the prompt version
are skipped. Ctrl-C stops dispatching, saves finished work, and exits; re-run to continue.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import random
import re
import shutil
import statistics
import sys
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as dtdb  # noqa: E402
import taxonomy  # noqa: E402
import glossary as gloss  # noqa: E402
import llm  # noqa: E402
import script_lang  # noqa: E402

PROMPTS_DIR = Path(__file__).resolve().parent / "prompts"
DESC_CHARS = 1500
TRANSCRIPT_WORDS = 1200
TRANSCRIPT_CJK_CHARS = 1500          # CJK has no spaces; ~1500 chars ≈ the token cost of 1200 English words
ASSUMED_OUT_TOKENS = 450
MAX_LIST = 10
GLOSSARY_HINT_CHARS = 800             # title + start of description scanned for glossary terms
GLOSSARY_HINTS = 12
ELIGIBLE = ("v.is_short=0 AND v.is_live=0 AND v.detail_fetched=1 AND COALESCE(v.privacy,'') != 'missing' "   # missing = gone, data cleared
            "AND v.channel_id NOT IN (SELECT channel_id FROM channels WHERE excluded=1)")
BAND_EN = {"主推": "featured", "收录": "listed", "候补": "waitlist"}

CONTENT_TYPES = ("teaching", "commentary", "guided-meditation", "chanting", "qa", "retreat", "lecture", "interview",
                 "documentary", "story", "ritual", "news", "other")
CONTENT_TYPE_ALIASES = {"meditation": "guided-meditation", "guided": "guided-meditation", "q&a": "qa", "q-a": "qa",
                        "q-and-a": "qa", "talk": "teaching", "dharma-talk": "teaching", "dhamma-talk": "teaching",
                        "sermon": "teaching", "chant": "chanting", "puja": "ritual", "ceremony": "ritual"}
SCORE_FIELDS = ("dharma_relevance", "evergreen", "quality", "essence", "level")
LIST_FIELDS = ("teachers", "texts", "topics", "practices")
LABEL_KEYS = ("content_type", "is_commercial", *SCORE_FIELDS, "restricted", "orig_lang", "title_zh", "title_en",
              "summary_en", "summary_zh", *LIST_FIELDS)     # series and series_part are optional, default null
TITLE_MAX_CHARS = 200

# ---------------------------------------------------------------- canonicalisation

_LANG_RE = re.compile(r"[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*")
# Summaries describe the video from outside. These catch the model speaking as the teacher or inventing a quote.
# 我 alone is common in doctrine (无我, 自我, 我执, 人我), so only first-person uses are matched.
_EN_FIRST_PERSON = re.compile(r"\b(?:I(?:'m| am| was| will| have| think| believe| teach| want| say)|[Ww]e|[Oo]urs?|[Mm]y|[Mm]ine)\b")
_ZH_FIRST_PERSON = re.compile(r"我们|我們|咱们|咱們|贫僧|貧僧|老衲|^我(?![执執见見慢爱愛所相空法])|(?<![无無自真假小大人法非忘])我(?=[想要会會认認觉覺说說讲講教希])")
_QUOTED = re.compile(r"[\"“「『]([^\"”」』]+)[\"”」』]")


def norm_orig_lang(v) -> str | None:
    """ISO code of the spoken language, primary subtag only (zh-Hant -> zh, en-US -> en); None if it is not a code."""
    if not isinstance(v, str) or not _LANG_RE.fullmatch(v.strip()):
        return None
    return re.split(r"[-_]", v.strip().lower(), maxsplit=1)[0]


def voice_errors(field: str, text: str) -> list[str]:
    """Why a summary reads as the teacher speaking or as an invented quote."""
    errs = []
    if field == "summary_en":
        if _EN_FIRST_PERSON.search(text):
            errs.append("summary_en must describe the video from outside, not in the first person")
        if any(len(q.split()) >= 4 for q in _QUOTED.findall(text)):
            errs.append("summary_en must not quote the teacher; say what the video covers")
    else:
        if _ZH_FIRST_PERSON.search(text):
            errs.append("summary_zh must describe the video from outside, not in the first person")
        if any(len(q) >= 8 for q in _QUOTED.findall(text)):
            errs.append("summary_zh must not quote the teacher; say what the video covers")
    return errs


def _clean_list(val, fn=None):
    out, seen = [], set()
    for x in val:
        if not isinstance(x, str):
            continue
        x = re.sub(r"\s+", " ", x).strip().strip(".,;")
        if not x:
            continue
        if fn:
            x = fn(x)
        k = x.casefold()
        if k not in seen:
            seen.add(k)
            out.append(x)
    return out[:MAX_LIST]


def _cjk_count(s: str) -> int:
    return sum(1 for ch in s if "぀" <= ch <= "ヿ" or "㐀" <= ch <= "鿿"
               or "가" <= ch <= "힯" or "豈" <= ch <= "﫿")


def extract_json(text: str):
    t = (text or "").strip()
    t = re.sub(r"<think>.*?</think>", "", t, flags=re.DOTALL).strip()  # Qwen3 thinking, if any leaks through
    t = re.sub(r"^```(?:json)?\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        pass
    i, j = t.find("{"), t.rfind("}")
    if i >= 0 and j > i:
        return json.loads(t[i:j + 1])
    raise json.JSONDecodeError("no JSON object found", t, 0)


def _normalize_entities(val: list, field_name: str, glossary) -> tuple[list[str], list[str]]:
    """Values -> glossary slugs where the glossary knows them; unknown ones stay as written and are reported."""
    unknown: list[str] = []

    def one(x: str) -> str:
        slug = glossary.resolve(field_name, x) if glossary else None
        if slug:
            return slug
        unknown.append(x)
        return x
    out = _clean_list(val, one)
    return out, [u for u in dict.fromkeys(unknown) if u in out]


def validate_label(obj, glossary=None, summaries: bool = True) -> tuple[dict | None, list[str], dict]:
    """Return (clean_label, errors, notes). errors non-empty -> invalid (repair or reject).
    notes may hold unknown_entities: {field: [values the glossary does not know yet]}.
    summaries=False (batch v2): summary_en/summary_zh are not asked for; they are stored as None and the site
    writes a summary when someone opens the video."""
    if not isinstance(obj, dict):
        return None, ["reply is not a JSON object"], {}
    errs: list[str] = []
    notes: dict = {}
    glossary = gloss.load() if glossary is None else glossary
    missing = [k for k in LABEL_KEYS if k not in obj and (summaries or not k.startswith("summary_"))]
    if missing:
        errs.append("missing keys: " + ", ".join(missing))

    def bad(k: str, msg: str):           # a missing key is reported once above, not again per field
        if k in obj:
            errs.append(msg)

    def as_bool(k: str):
        v = obj.get(k)
        if isinstance(v, str) and v.strip().lower() in ("true", "false"):
            v = v.strip().lower() == "true"
        if not isinstance(v, bool):
            bad(k, f"{k} must be true or false, got {obj.get(k)!r}")
        return v
    out: dict = {}
    ct = obj.get("content_type")
    if isinstance(ct, str):
        ct = re.sub(r"[\s_]+", "-", ct.strip().lower())
        ct = CONTENT_TYPE_ALIASES.get(ct, ct)
    if ct not in CONTENT_TYPES:
        bad("content_type", f"content_type must be one of {'|'.join(CONTENT_TYPES)}, got {obj.get('content_type')!r}")
    out["content_type"] = ct
    out["is_commercial"] = as_bool("is_commercial")
    for k in SCORE_FIELDS:
        v = obj.get(k)
        if isinstance(v, str) and v.strip().isdigit():
            v = int(v.strip())
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 3:
            bad(k, f"{k} must be an integer 0-3, got {obj.get(k)!r}")
        out[k] = v
    out["restricted"] = as_bool("restricted")
    ol = norm_orig_lang(obj.get("orig_lang"))
    if ol is None:
        bad("orig_lang", f"orig_lang must be an ISO language code, got {obj.get('orig_lang')!r}")
    out["orig_lang"] = ol
    for k in ("title_zh", "title_en"):
        v = obj.get(k)
        v = re.sub(r"\s+", " ", v).strip() if isinstance(v, str) else v
        if not isinstance(v, str) or not v:
            bad(k, f"{k} must be a non-empty string")
        elif len(v) > TITLE_MAX_CHARS:
            errs.append(f"{k} has {len(v)} characters, max {TITLE_MAX_CHARS}")
        out[k] = v
    if isinstance(out.get("title_zh"), str) and out["title_zh"] and _cjk_count(out["title_zh"]) == 0:
        errs.append("title_zh must be written in Simplified Chinese")
    if not summaries:
        out["summary_en"] = out["summary_zh"] = None
    else:
        se = obj.get("summary_en")
        se = re.sub(r"\s+", " ", se).strip() if isinstance(se, str) else se
        if not isinstance(se, str) or not se:
            bad("summary_en", "summary_en must be a non-empty string")
        else:
            if len(se.split()) > 60:
                errs.append(f"summary_en has {len(se.split())} words, max 60")
            errs += voice_errors("summary_en", se)
        out["summary_en"] = se
        sz = obj.get("summary_zh")
        sz = sz.strip() if isinstance(sz, str) else sz
        if not isinstance(sz, str) or not sz:
            bad("summary_zh", "summary_zh must be a non-empty string")
        else:
            n = len(re.sub(r"\s", "", sz))
            if n > 80:
                errs.append(f"summary_zh has {n} characters, max 80")
            if _cjk_count(sz) == 0:
                errs.append("summary_zh must be written in Simplified Chinese")
            errs += voice_errors("summary_zh", sz)
        out["summary_zh"] = sz
    unknown: dict[str, list[str]] = {}
    for k in LIST_FIELDS:
        v = obj.get(k)
        if v is None:
            v = []
        if not isinstance(v, list):
            errs.append(f"{k} must be a JSON array of strings")
            v = []
        out[k], miss = _normalize_entities(v, k, glossary)
        if miss:
            unknown[k] = miss
    if unknown:
        notes["unknown_entities"] = unknown
    series = obj.get("series")
    series = re.sub(r"\s+", " ", series).strip() if isinstance(series, str) else series
    if series in ("", None):
        series = None
    elif not isinstance(series, str):
        errs.append(f"series must be a string or null, got {series!r}")
    elif len(series) > TITLE_MAX_CHARS:
        errs.append(f"series has {len(series)} characters, max {TITLE_MAX_CHARS}")
    out["series"] = series
    part = obj.get("series_part")
    if isinstance(part, str) and part.strip().isdigit():
        part = int(part.strip())
    if isinstance(part, float) and part.is_integer():
        part = int(part)
    if part in ("", None, 0) or isinstance(part, bool):
        part = None
    elif not isinstance(part, int) or part < 0:
        errs.append(f"series_part must be a positive integer or null, got {part!r}")
    out["series_part"] = part if series else None
    return (None if errs else out), errs, notes


def parse_label(text: str, glossary=None):
    try:
        obj = extract_json(text)
    except json.JSONDecodeError as e:
        return None, [f"reply is not valid JSON ({e.msg})"], {}
    return validate_label(obj, glossary)


def repair_prompt(user: str, raw: str, errors: list[str]) -> str:
    return (f"{user}\n\n{llm.MockAdapter.REPAIR_MARKER}: {'; '.join(errors)}.\n"
            f"Previous reply (truncated):\n{(raw or '')[:1500]}\n\nReply again with only the corrected JSON object.")


# ---------------------------------------------------------------- prompt + inputs

class Prompt:
    def __init__(self, version: str):
        self.version = version
        self.path = PROMPTS_DIR / f"label_{version}.md"
        if not self.path.exists():
            sys.exit(f"prompt file not found: {self.path}")
        text = self.path.read_text("utf-8")
        m = re.search(r"^=== SYSTEM ===[ \t]*\n(.*?)^=== USER ===[ \t]*\n(.*)\Z", text, re.M | re.S)
        if not m:
            sys.exit(f"{self.path}: needs '=== SYSTEM ===' and '=== USER ===' lines")
        self.system = m.group(1).strip()
        self.user_tpl = m.group(2).strip()

    def render(self, slots: dict) -> str:
        return re.sub(r"\{\{(\w+)\}\}", lambda m: str(slots[m.group(1)]), self.user_tpl)


def est_tokens(s: str) -> int:
    """The spec's rough estimate: characters / 4."""
    return math.ceil(len(s) / 4)


def est_tokens_script(s: str) -> int:
    """Script-aware estimate: CJK ≈ 1 token/char, other non-Latin ≈ 0.5, the rest chars/4 (more honest for ja/ko/zh/ar)."""
    cjk = _cjk_count(s)
    other = sum(1 for ch in s if ord(ch) > 0x24F) - cjk
    return math.ceil((len(s) - cjk - other) / 4 + cjk + other * 0.5)


def school_name(slug: str | None) -> str:
    """English school name from pipeline/taxonomy.py; NULL = no single school."""
    return taxonomy.SCHOOLS[slug][2] if slug in taxonomy.SCHOOLS else "general (no single school)"


def content_name(slug: str | None) -> str:
    return taxonomy.CONTENTS.get(slug or "teaching", (slug, slug))[1]


URL_RE = re.compile(r"https?://(?:www\.)?([^/\s?#]+)\S*")


def clean_description(d: str | None) -> str:
    d = URL_RE.sub(lambda m: f"[{m.group(1)}]", d or "")
    d = re.sub(r"[ \t]+", " ", d)
    d = re.sub(r"\n\s*\n\s*\n+", "\n\n", d).strip()
    if len(d) > DESC_CHARS:
        d = d[:DESC_CHARS].rstrip() + " …"
    return d or "(none)"


def primary_lang(lang: str | None) -> str | None:
    p = (lang or "").replace("_", "-").split("-")[0].lower()
    return None if p in ("", "und", "zxx", "multi", "mul") else p


def declared_hint(default_audio: str | None, default_lang: str | None, title: str | None, desc: str | None) -> tuple[str | None, str | None]:
    """(declared language passed to the model, or None; the script's language when it overrode the hint, else None).
    Uploaders often leave the channel default (en) as every video's default audio language; on a Thai, Tibetan,
    Burmese, Korean, Khmer, Sinhala or Japanese title the label then followed it (audit 2026-11-26 F2: 18/18 wrong).
    Such a hint is dropped, and the script's language stands in for it when choosing a transcript."""
    declared = default_audio or default_lang
    over = script_lang.overrides(declared, title, desc)
    return (None, over) if over else (declared, None)


def fmt_duration(sec) -> str:
    if not sec:
        return "?"
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


@dataclass
class Ctx:
    con: object
    db_path: Path
    subs_dir: Path
    base: Path
    sample_path: Path | None = None
    glossary: object = None


def _resolve(p: str, ctx: Ctx) -> Path | None:
    path = Path(p)
    cands = [path] if path.is_absolute() else [dtdb.ROOT / path, ctx.base / path, ctx.subs_dir / path, ctx.db_path.parent / path]
    for c in cands:
        if c.exists():
            return c
    return None


def find_transcript(ctx: Ctx, vid: str, orig: str | None):
    cands: dict[str, tuple[Path, int | None]] = {}
    for r in ctx.con.execute("SELECT lang, path, is_auto FROM subtitles WHERE video_id=? AND status='ok'", (vid,)):
        p = _resolve(r["path"], ctx) if r["path"] else None
        p = p or _resolve(str(ctx.subs_dir / vid / f"{r['lang']}.json.gz"), ctx)
        if p:
            cands[r["lang"]] = (p, r["is_auto"])
    d = ctx.subs_dir / vid
    if d.is_dir():
        for f in d.glob("*.json.gz"):
            cands.setdefault(f.name[:-len(".json.gz")], (f, None))

    def rank(lang, is_auto):
        pl = primary_lang(lang)
        if orig and lang.lower() == orig:
            base = 0
        elif orig and pl == orig:
            base = 1
        elif pl == "en":
            base = 2
        elif not orig:
            base = 3
        else:
            return None
        return (base, 1 if is_auto else 0, len(lang), lang)

    ranked = sorted((rank(l, a), l) for l, (_, a) in cands.items() if rank(l, a) is not None)
    if not ranked:
        return None
    lang = ranked[0][1]
    return lang, cands[lang][0]


def read_transcript(path: Path) -> tuple[str, bool | None]:
    with gzip.open(path, "rt", encoding="utf-8") as f:
        data = json.load(f)
    text = " ".join(str(l.get("t", "")).strip() for l in data.get("lines") or [] if l.get("t"))
    return re.sub(r"\s+", " ", text).strip(), data.get("is_auto")


@dataclass
class Job:
    vid: str
    user: str
    meta: dict
    stratum: str


VIDEO_SQL = """SELECT v.video_id, v.channel_id, v.title, v.description, v.published_at, v.duration_sec, v.default_language,
  v.default_audio_language, c.name AS channel_name, c.api_title, c.school, c.content, c.band, c.region, c.language AS channel_language,
  c.tradition, c.category, c.layer
FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?"""


def glossary_hits(glossary, title: str | None, desc: str) -> list[dict]:
    if not glossary:
        return []
    return glossary.hints(f"{title or ''} {desc[:GLOSSARY_HINT_CHARS]}", GLOSSARY_HINTS) or []


def glossary_line(h: dict) -> str:
    return f"{h['kind']} {h['slug']} = {h.get('zh') or '?'} / {h.get('en') or '?'}"


def glossary_slot(glossary, title: str | None, desc: str) -> str:
    hits = glossary_hits(glossary, title, desc)
    return "\n".join(glossary_line(h) for h in hits) if hits else "(none)"


@dataclass
class Slots:
    """Everything one video contributes to a prompt. label_batch.py packs several of these per request."""
    vid: str
    row: object
    slots: dict
    meta: dict
    stratum: str
    hints: list


def build_job(ctx: Ctx, prompt: Prompt, vid: str) -> Job | None:
    s = build_slots(ctx, vid)
    if s is None:
        return None
    user = prompt.render(s.slots)
    s.meta["prompt_chars"] = len(prompt.system) + len(user)
    return Job(vid, user, s.meta, s.stratum)


def build_slots(ctx: Ctx, vid: str) -> Slots | None:
    r = ctx.con.execute(VIDEO_SQL, (vid,)).fetchone()
    if not r:
        return None
    declared, script_over = declared_hint(r["default_audio_language"], r["default_language"], r["title"], r["description"])
    orig = script_over or primary_lang(r["default_audio_language"]) or primary_lang(r["default_language"]) \
        or primary_lang(r["channel_language"])
    meta: dict = {"orig_lang": orig, "transcript_lang": None}
    if script_over:
        meta["declared_lang_dropped"] = r["default_audio_language"] or r["default_language"]
    transcript, tinfo = "", "not available"
    found = find_transcript(ctx, vid, orig)
    if found:
        lang, path = found
        try:
            text, is_auto = read_transcript(path)
        except (OSError, ValueError, EOFError) as e:
            text, is_auto = "", None
            meta["transcript_error"] = f"{type(e).__name__}: {e}"[:200]
        if text:
            kind = "auto" if is_auto else ("manual" if is_auto is False else "")
            if _cjk_count(text) > 0.3 * len(text):
                transcript = text[:TRANSCRIPT_CJK_CHARS]
                total, used, unit = len(text), len(transcript), "chars"
            else:
                words = text.split()
                transcript = " ".join(words[:TRANSCRIPT_WORDS])
                total, used, unit = len(words), min(len(words), TRANSCRIPT_WORDS), "words"
            span = f"first {used} of {total} {unit}" if used < total else f"all {total} {unit}"
            tinfo = ", ".join(x for x in (lang, kind, span) if x)
            meta.update(transcript_lang=lang, transcript_auto=is_auto, transcript_used=used,
                        transcript_total=total, transcript_unit=unit)
    desc = clean_description(r["description"])
    band = r["band"] or "?"
    hits = glossary_hits(ctx.glossary, r["title"], desc)
    slots = {
        "channel_name": r["channel_name"] or r["api_title"] or "?",
        "school_name": school_name(r["school"]),
        "content_name": content_name(r["content"]),
        "tradition": r["tradition"] or "?",
        "category": r["category"] or "?",
        "band": f"{band}/{BAND_EN[band]}" if band in BAND_EN else band,
        "region": r["region"] or "?",
        "language": r["channel_language"] or "?",
        "published": (r["published_at"] or "?")[:10],
        "duration": fmt_duration(r["duration_sec"]),
        "declared_lang": declared or "not set",
        "title": re.sub(r"\s+", " ", r["title"] or "").strip() or "(untitled)",
        "description": desc,
        "transcript_info": tinfo,
        "transcript": transcript,
        "glossary": "\n".join(glossary_line(h) for h in hits) if hits else "(none)",
    }
    meta["desc_chars"] = len(desc)
    return Slots(vid, r, slots, meta, f"{band}/{r['school'] or 'general'}", hits)


# ---------------------------------------------------------------- db helpers

def has_table(con, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def migrate(con) -> list[str]:
    """Schema additions owned by component C (to be merged into db.py)."""
    done = []
    cols = {r[1] for r in con.execute("PRAGMA table_info(labels)")}
    if "input_meta" not in cols:
        con.execute("ALTER TABLE labels ADD COLUMN input_meta TEXT")   # JSON: transcript lang/words, unknown entities
        done.append("labels.input_meta")
    if not has_table(con, "label_errors"):
        con.execute("""CREATE TABLE label_errors (
            video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT,
            error TEXT, raw TEXT, in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
            PRIMARY KEY (video_id, prompt_version))""")
        done.append("label_errors")
    con.commit()
    return done


def not_done_sql(con, retry_errors: bool) -> str:
    s = "NOT EXISTS (SELECT 1 FROM labels l WHERE l.video_id=v.video_id AND l.prompt_version=:pv)"
    if not retry_errors and has_table(con, "label_errors"):
        s += " AND NOT EXISTS (SELECT 1 FROM label_errors e WHERE e.video_id=v.video_id AND e.prompt_version=:pv)"
    return s


def filter_todo(con, ids: list[str], pv: str, retry_errors: bool) -> list[str]:
    keep = set()
    nd = not_done_sql(con, retry_errors)
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        ph = ",".join(f":id{j}" for j in range(len(chunk)))
        params = {"pv": pv, **{f"id{j}": x for j, x in enumerate(chunk)}}
        for (vid,) in con.execute(f"SELECT v.video_id FROM videos v WHERE v.video_id IN ({ph}) AND {ELIGIBLE} AND {nd}",
                                  params):
            keep.add(vid)
    return [x for x in ids if x in keep]


# ---------------------------------------------------------------- sample

def build_sample(con, n: int, seed: int) -> tuple[list[str], dict]:
    rows = con.execute(f"""SELECT v.video_id, COALESCE(c.band,'?'), COALESCE(c.school,'general') FROM videos v
        LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} ORDER BY v.video_id""").fetchall()
    strata: dict[tuple, list[str]] = defaultdict(list)
    for vid, band, school in rows:
        strata[(band, school)].append(vid)
    rng = random.Random(seed)
    keys = sorted(strata)
    n = min(n, len(rows))
    alloc = {k: 0 for k in keys}
    if n < len(keys):                       # fewer slots than strata: one each from n random strata
        for k in rng.sample(keys, n):
            alloc[k] = 1
    else:                                   # one per stratum, the rest proportional (largest remainder)
        for k in keys:
            alloc[k] = 1
        rest = n - len(keys)
        cap = {k: len(strata[k]) - 1 for k in keys}
        while rest > 0:
            live = [k for k in keys if cap[k] > 0]
            capsum = sum(cap[k] for k in live)
            if not capsum:
                break
            quota = {k: rest * cap[k] / capsum for k in live}
            give = {k: min(cap[k], int(quota[k])) for k in live}
            if not sum(give.values()):
                for k in sorted(live, key=lambda k: (-(quota[k] - int(quota[k])), k))[:rest]:
                    give[k] = 1
            for k, g in give.items():
                alloc[k] += g
                cap[k] -= g
            rest -= sum(give.values())
    ids = []
    for k in keys:
        ids += rng.sample(strata[k], alloc[k])
    rng.shuffle(ids)    # a budget stop part-way still leaves a spread across strata
    info = {f"{b}/{t}": [alloc[(b, t)], len(strata[(b, t)])] for (b, t) in keys}
    return ids, info


def load_or_build_sample(con, path: Path, n: int, seed: int, resample: bool, db_path: Path) -> list[str]:
    if path.exists() and not resample:
        d = json.loads(path.read_text("utf-8"))
        avail = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE}").fetchone()[0]
        if d.get("n_requested") == n and d.get("seed") == seed and len(d["video_ids"]) >= min(n, avail):
            built_from = d.get("eligible_at_creation") or 0
            n_strata = sum(1 for v in (d.get("strata") or {}).values() if v and v[0])
            print(f"sample: reusing {len(d['video_ids'])} ids ({n_strata} band/school strata) from {path}"
                  f" (created {d.get('created_at')} from {built_from:,} eligible)")
            if avail > 2 * max(built_from, 1):
                print(f"  NOTE: {avail:,} videos are eligible now, more than twice the pool this sample was drawn"
                      f" from. Add --resample for a fresh, wider sample (the old file is kept as a backup).")
            return d["video_ids"]
        print(f"sample: {path} has n={d.get('n')} of {d.get('n_requested')} requested, seed={d.get('seed')}"
              f" ({avail:,} eligible now); building a new one")
    if path.exists():
        backup = path.with_name(f"{path.stem}.prev-{time.strftime('%Y%m%d-%H%M%S')}.json")
        shutil.copy2(path, backup)
        print(f"sample: previous file kept as {backup}")
    ids, info = build_sample(con, n, seed)
    if not ids:
        print("sample: no eligible videos yet (videos table empty or no detail_fetched=1); nothing written")
        return []
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "created_at": dtdb.now_iso(), "seed": seed, "n_requested": n, "n": len(ids), "db": str(db_path),
        "eligible_at_creation": sum(v[1] for v in info.values()),
        "strata": info, "video_ids": ids}, ensure_ascii=False, indent=1), "utf-8")
    print(f"sample: {len(ids)} ids across {sum(1 for v in info.values() if v[0])} band/school strata -> {path}")
    return ids


# ---------------------------------------------------------------- run machinery

def usd(in_t: float, out_t: float, pin: float | None, pout: float | None) -> float:
    return ((in_t * (pin or 0)) + (out_t * (pout or 0))) / 1e6


class Budget:
    """Reserve worst-case cost before each call, settle with real usage after. With max_usd set, a call is
    refused when spent + reserved + this call's worst case would exceed it, so the cap is never crossed."""

    def __init__(self, max_usd, pin, pout):
        self.max_usd, self.pin, self.pout = max_usd, pin, pout
        self.spent = self.reserved = 0.0
        self.exhausted = False
        self._lock = threading.Lock()

    def reserve(self, est_in: int, max_out: int):
        amt = usd(est_in * 1.25, max_out, self.pin, self.pout)
        with self._lock:
            if self.max_usd is not None and self.spent + self.reserved + amt > self.max_usd:
                self.exhausted = True
                return None
            self.reserved += amt
            return amt

    def settle(self, amt: float, in_t: int, out_t: int):
        with self._lock:
            self.reserved -= amt
            self.spent += usd(in_t, out_t, self.pin, self.pout)

    def release(self, amt: float):
        with self._lock:
            self.reserved -= amt


class RateLimiter:
    def __init__(self, per_min: float | None):
        self.interval = 60.0 / per_min if per_min else 0.0
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self):
        if not self.interval:
            return
        with self._lock:
            now = time.monotonic()
            t = max(now, self._next)
            self._next = t + self.interval
        if t > now:
            time.sleep(t - now)


@dataclass
class Result:
    vid: str
    status: str                       # ok | invalid | api_error | fatal | budget
    label: dict | None = None
    raw: str | None = None
    error: str | None = None
    in_t: int = 0
    out_t: int = 0
    calls: int = 0
    notes: dict = field(default_factory=dict)


def label_one(adapter, system: str, job: Job, max_tokens: int, budget: Budget, limiter: RateLimiter, glossary=None) -> Result:
    res = Result(job.vid, "invalid")
    errors: list[str] = []
    for attempt in range(2):
        user = job.user if attempt == 0 else repair_prompt(job.user, res.raw, errors)
        hold = budget.reserve(est_tokens_script(system + user), max_tokens)
        if hold is None:
            if attempt == 0:
                res.status = "budget"
            else:
                res.error = "; ".join(errors) + " (repair skipped: budget)"
            return res
        limiter.wait()
        try:
            text, i, o = adapter.complete(system, user, max_tokens)
        except llm.LLMError as e:
            budget.release(hold)
            res.status, res.error = ("fatal" if e.status in (401, 403) else "api_error"), str(e)
            return res
        except Exception as e:  # noqa: BLE001 — keep the run alive, report it
            budget.release(hold)
            res.status, res.error = "api_error", llm.scrub(f"{type(e).__name__}: {e}")
            return res
        budget.settle(hold, i, o)
        res.in_t += i
        res.out_t += o
        res.calls += 1
        label, errors, notes = parse_label(text, glossary)
        if not errors:
            res.status, res.label, res.notes, res.raw = "ok", label, notes, None
            return res
        res.raw = text
    res.error = "; ".join(errors)
    return res


def save_result(con, res: Result, store_pv: str, model: str, meta: dict):
    now = dtdb.now_iso()
    if res.status == "ok":
        m = dict(meta, calls=res.calls, **res.notes)
        con.execute("""INSERT OR REPLACE INTO labels (video_id, prompt_version, model, json, in_tokens, out_tokens,
                       created_at, input_meta) VALUES (?,?,?,?,?,?,?,?)""",
                    (res.vid, store_pv, model, json.dumps(res.label, ensure_ascii=False), res.in_t, res.out_t, now,
                     json.dumps(m, ensure_ascii=False)))
        con.execute("DELETE FROM label_errors WHERE video_id=? AND prompt_version=?", (res.vid, store_pv))
    elif res.status == "invalid":
        con.execute("""INSERT OR REPLACE INTO label_errors (video_id, prompt_version, model, error, raw, in_tokens,
                       out_tokens, created_at) VALUES (?,?,?,?,?,?,?,?)""",
                    (res.vid, store_pv, model, (res.error or "")[:1000], (res.raw or "")[:4000], res.in_t,
                     res.out_t, now))


def run(ctx: Ctx, args, prompt: Prompt, adapter, ids: list[str], store_pv: str, budget: Budget):
    limiter = RateLimiter(args.rate)
    log_path = ctx.base / "label.log"
    log = log_path.open("a", encoding="utf-8")
    counts: Counter = Counter()
    tok_in = tok_out = 0
    consecutive_api = 0
    stop_reason = None
    total = len(ids)
    it = iter(ids)
    inflight: dict = {}
    metas: dict = {}
    last_print = 0.0
    pool = ThreadPoolExecutor(max_workers=args.concurrency)
    print(f"run: {total} videos · {adapter.name} · prompt {prompt.version} -> labels.prompt_version={store_pv!r}"
          f" · concurrency {args.concurrency} · rate {args.rate or '∞'}/min"
          + (f" · cap ${args.max_usd}" if args.max_usd is not None else ""))

    def progress(force=False):
        nonlocal last_print
        if not force and time.monotonic() - last_print < 3:
            return
        last_print = time.monotonic()
        done = sum(counts.values())
        cost = f" · ${budget.spent:.4f}" + (f" / ${args.max_usd}" if args.max_usd is not None else "") \
            if (args.price_in is not None or args.price_out is not None) else ""
        print(f"  [{done}/{total}] ok {counts['ok']} · invalid {counts['invalid']} · api {counts['api_error']}"
              f" · in {tok_in:,} out {tok_out:,}{cost}", flush=True)

    try:
        while True:
            while stop_reason is None and len(inflight) < args.concurrency * 2 and not budget.exhausted:
                vid = next(it, None)
                if vid is None:
                    break
                job = build_job(ctx, prompt, vid)
                if job is None:
                    counts["missing"] += 1
                    continue
                metas[vid] = job.meta
                inflight[pool.submit(label_one, adapter, prompt.system, job, args.max_tokens, budget, limiter, ctx.glossary)] = vid
            if not inflight:
                break
            done, _ = wait(inflight, return_when=FIRST_COMPLETED)
            for fut in done:
                vid = inflight.pop(fut)
                res: Result = fut.result()
                counts[res.status] += 1
                tok_in += res.in_t
                tok_out += res.out_t
                save_result(ctx.con, res, store_pv, adapter.name, metas.pop(vid, {}))
                log.write(f"{dtdb.now_iso()} {store_pv} {vid} {res.status} in={res.in_t} out={res.out_t} "
                          f"calls={res.calls}{' ' + llm.scrub(res.error)[:300] if res.error else ''}\n")
                if res.status == "api_error":
                    consecutive_api += 1
                    print(f"  api error {vid}: {(res.error or '')[:200]}", flush=True)
                    if consecutive_api >= 5 and stop_reason is None:
                        stop_reason = "5 API errors in a row"
                elif res.status == "fatal":
                    stop_reason = stop_reason or f"auth/permission error: {(res.error or '')[:200]}"
                else:
                    consecutive_api = 0
            ctx.con.commit()
            log.flush()
            if budget.exhausted and stop_reason is None:
                stop_reason = f"budget: next call could pass --max-usd {args.max_usd}"
            progress()
    except KeyboardInterrupt:
        stop_reason = "interrupted (Ctrl-C)"
        for f in inflight:
            f.cancel()
        print("\n  interrupted: waiting for calls already running (Ctrl-C again to abort)…", flush=True)
        try:
            for fut in list(inflight):
                if fut.cancelled():
                    continue
                res = fut.result()
                counts[res.status] += 1
                tok_in += res.in_t
                tok_out += res.out_t
                save_result(ctx.con, res, store_pv, adapter.name, metas.pop(inflight[fut], {}))
        except KeyboardInterrupt:
            pass
        ctx.con.commit()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
        log.close()
    progress(force=True)
    print(f"done{(' — stopped: ' + stop_reason) if stop_reason else ''}. "
          f"ok {counts['ok']} · invalid→label_errors {counts['invalid']} · api errors {counts['api_error']}"
          f" · budget-skipped {counts['budget']} · log {log_path}")
    if budget.pin is not None or budget.pout is not None:
        print(f"cost: ${budget.spent:.4f} for in {tok_in:,} + out {tok_out:,} tokens")
    return 1 if stop_reason and stop_reason.startswith("auth") else 0


# ---------------------------------------------------------------- commands

def cmd_status(ctx: Ctx, args):
    con = ctx.con
    q = lambda sql, *p: con.execute(sql, p).fetchone()[0]  # noqa: E731
    print(f"db: {ctx.db_path}")
    print(f"videos: {q('SELECT COUNT(*) FROM videos'):,} total · {q(f'SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE}'):,}"
          f" eligible (long, not live, details fetched)")
    rows = con.execute("""SELECT prompt_version, COUNT(*), COALESCE(SUM(in_tokens),0), COALESCE(SUM(out_tokens),0),
        GROUP_CONCAT(DISTINCT model) FROM labels GROUP BY prompt_version ORDER BY prompt_version""").fetchall()
    if not rows:
        print("labels: none yet")
    for pv, n, ti, to, models in rows:
        print(f"labels {pv}: {n:,} rows · in {ti:,} · out {to:,} tok · avg {ti // max(n, 1):,}/{to // max(n, 1):,}"
              f" · models {models}")
        ct = con.execute("""SELECT json_extract(json,'$.content_type') c, COUNT(*) FROM labels WHERE prompt_version=?
            GROUP BY c ORDER BY 2 DESC""", (pv,)).fetchall()
        com = q("SELECT AVG(json_extract(json,'$.is_commercial')) FROM labels WHERE prompt_version=?", pv) or 0
        print("   types: " + ", ".join(f"{c} {k}" for c, k in ct) + f" · commercial {com:.0%}")
    if has_table(con, "label_errors"):
        for pv, n, ti, to in con.execute("""SELECT prompt_version, COUNT(*), COALESCE(SUM(in_tokens),0),
                COALESCE(SUM(out_tokens),0) FROM label_errors GROUP BY prompt_version"""):
            print(f"label_errors {pv}: {n:,} rows · in {ti:,} · out {to:,} tok (re-run with --retry-errors)")
    for pv in (args.prompt_version, args.prompt_version + "-mock"):
        left = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE} AND {not_done_sql(con, False)}",
                           {"pv": pv}).fetchone()[0]
        print(f"remaining for {pv}: {left:,}")
    sp = ctx.sample_path
    if sp.exists():
        d = json.loads(sp.read_text("utf-8"))
        print(f"sample file: {sp} · n={d.get('n')} seed={d.get('seed')} created {d.get('created_at')}")


def cmd_estimate(ctx: Ctx, args, prompt: Prompt):
    con = ctx.con
    if args.sample:
        ids = load_or_build_sample(con, ctx.sample_path, args.sample, args.seed, args.resample, ctx.db_path)
        scope = f"sample of {len(ids)}"
    else:
        ids = [r[0] for r in con.execute(
            f"SELECT v.video_id FROM videos v WHERE {ELIGIBLE} AND {not_done_sql(con, False)}", {"pv": args.prompt_version})]
        scope = f"all {len(ids):,} eligible not yet labeled {args.prompt_version}"
    per: dict[str, list] = defaultdict(list)
    ins, ins_s, has_tr = [], [], 0
    for i, vid in enumerate(ids):
        job = build_job(ctx, prompt, vid)
        if not job:
            continue
        text = prompt.system + job.user
        a, b = est_tokens(text), est_tokens_script(text)
        ins.append(a)
        ins_s.append(b)
        per[job.stratum].append((a, b))
        has_tr += bool(job.meta.get("transcript_lang"))
        if len(ids) > 5000 and i % 5000 == 0:
            print(f"  …{i:,}/{len(ids):,}", flush=True)
    if not ins:
        print("estimate: no eligible videos (videos table empty or nothing with detail_fetched=1).")
        return
    out = args.assume_out
    n = len(ins)
    sys_t = est_tokens(prompt.system)
    print(f"estimate · prompt {prompt.version} · system prompt ≈{sys_t:,} tok · output assumed {out} tok/video")
    print(f"{scope}: transcripts {has_tr}/{n} ({has_tr / n:.0%})")
    print(f"  input tok/video (chars/4)   mean {statistics.mean(ins):,.0f} · median {statistics.median(ins):,.0f}"
          f" · min {min(ins):,} · max {max(ins):,}")
    print(f"  input tok/video (script-aware) mean {statistics.mean(ins_s):,.0f}")
    tin, tout, tin_s = sum(ins), n * out, sum(ins_s)
    price = args.price_in is not None and args.price_out is not None

    def money(i, o):
        return f" ≈ ${usd(i, o, args.price_in, args.price_out):,.4f}" if price else ""
    print(f"  totals: in {tin:,} + out {tout:,} tok{money(tin, tout)}"
          f"   (script-aware in {tin_s:,}{money(tin_s, tout)})")
    if args.sample:
        params = {"pv": args.prompt_version}
        rows = con.execute(f"""SELECT COALESCE(c.band,'?') || '/' || COALESCE(c.school,'general') s, COUNT(*) FROM videos v
            LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} AND {not_done_sql(con, False)}
            GROUP BY s""", params).fetchall()
        mean_all = (statistics.mean(ins), statistics.mean(ins_s))
        ei = es = cnt = 0
        for s, k in rows:
            vals = per.get(s)
            ma = (statistics.mean(v[0] for v in vals), statistics.mean(v[1] for v in vals)) if vals else mean_all
            ei += ma[0] * k
            es += ma[1] * k
            cnt += k
        eo = cnt * out
        print(f"extrapolated to {cnt:,} eligible videos not yet labeled {args.prompt_version} (stratified by band×school):")
        print(f"  in {ei:,.0f} + out {eo:,} tok{money(ei, eo)}   (script-aware in {es:,.0f}{money(es, eo)})")
    if not price:
        print("  (add --price-in and --price-out, USD per 1M tokens, to see cost)")
    print("  not included: repair calls (≤1 extra call per invalid reply) and any thinking/reasoning tokens"
          " the model bills as output.")


def cmd_show_prompt(ctx: Ctx, prompt: Prompt, vid: str):
    job = build_job(ctx, prompt, vid)
    if not job:
        sys.exit(f"video {vid} not found")
    print("=== SYSTEM ===\n" + prompt.system + "\n=== USER ===\n" + job.user)
    t = prompt.system + job.user
    print(f"\n--- {len(t):,} chars · ≈{est_tokens(t):,} tok (chars/4) · ≈{est_tokens_script(t):,} tok (script-aware)"
          f" · meta {json.dumps(job.meta, ensure_ascii=False)}")


def live_preflight(args):
    need = []
    if not args.provider:
        need.append("--provider openai-compat|anthropic")
    if not args.sample:
        need.append("--sample N (live runs only on the saved sample)")
    if args.max_usd is None or args.max_usd <= 0:
        need.append("--max-usd X (> 0)")
    if args.price_in is None or args.price_out is None:
        need.append("--price-in and --price-out (USD per 1M tokens) so the running cost can be enforced")
    if args.limit or args.all:
        need.append("no --limit/--all with --live")
    if args.provider:
        miss = llm.missing_env(args.provider)
        if miss:
            need.append("env vars set: " + ", ".join(miss))
    if need:
        print("refusing --live. Needed:\n  - " + "\n  - ".join(need), file=sys.stderr)
        sys.exit(2)


def main(argv=None):
    ap = argparse.ArgumentParser(description="DharmaTube AI labeling (component C). Default --mock.",
                                 formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__.split("Examples")[1])
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--mock", action="store_true", help="offline fake labels (default)")
    mode.add_argument("--live", action="store_true", help="call a paid model (strict preconditions)")
    ap.add_argument("--provider", choices=("openai-compat", "anthropic"), help="live provider")
    ap.add_argument("--sample", type=int, metavar="N", help="stratified sample of N (saved, reused if same N+seed)")
    ap.add_argument("--seed", type=int, default=20261103)
    ap.add_argument("--resample", action="store_true", help="rebuild the sample file even if N+seed match")
    ap.add_argument("--limit", type=int, metavar="N", help="mock: label the first N eligible by channel priority")
    ap.add_argument("--all", action="store_true", help="mock: label every eligible video")
    ap.add_argument("--estimate", action="store_true", help="token/cost estimate only, no API calls")
    ap.add_argument("--price-in", type=float, metavar="USD", help="USD per 1M input tokens")
    ap.add_argument("--price-out", type=float, metavar="USD", help="USD per 1M output tokens")
    ap.add_argument("--assume-out", type=int, default=ASSUMED_OUT_TOKENS, help="output tokens/video for --estimate")
    ap.add_argument("--max-usd", type=float, metavar="X", help="hard spend cap (required for --live)")
    ap.add_argument("--concurrency", type=int, default=4, metavar="K")
    ap.add_argument("--rate", type=float, metavar="N", help="max calls per minute (live default 60, mock unlimited)")
    ap.add_argument("--max-tokens", type=int, default=900, help="max output tokens per call")
    ap.add_argument("--prompt-version", default="v1")
    ap.add_argument("--retry-errors", action="store_true", help="also retry videos in label_errors")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--show-prompt", metavar="VIDEO_ID", help="print the exact prompt for one video")
    ap.add_argument("--purge-mock", action="store_true", help="delete mock labels (prompt_version *-mock)")
    ap.add_argument("--db", metavar="PATH", help=f"SQLite file (default {dtdb.DB_PATH})")
    ap.add_argument("--subs-dir", metavar="PATH", help="subtitle dir (default data/subs, or <db dir>/subs with --db)")
    ap.add_argument("--sample-file", metavar="PATH", help="default data/label_sample.json, or <db dir>/… with --db")
    ap.add_argument("--mock-bad-every", type=int, default=0, metavar="N", help=argparse.SUPPRESS)
    ap.add_argument("--glossary-dir", metavar="PATH", help="default glossary/; missing or partial files are fine")
    args = ap.parse_args(argv)

    db_path = Path(args.db).expanduser().resolve() if args.db else dtdb.DB_PATH
    default_db = db_path == dtdb.DB_PATH.resolve()
    base = dtdb.DATA if default_db else db_path.parent
    con = dtdb.connect(db_path)
    ctx = Ctx(con=con, db_path=db_path, base=base,
              subs_dir=Path(args.subs_dir).expanduser() if args.subs_dir else (dtdb.SUBS_DIR if default_db else base / "subs"),
              sample_path=Path(args.sample_file).expanduser() if args.sample_file else base / "label_sample.json",
              glossary=gloss.load(Path(args.glossary_dir).expanduser()) if args.glossary_dir else gloss.load())
    prompt = Prompt(args.prompt_version)
    if "{{videos}}" in prompt.user_tpl:
        sys.exit(f"prompt {args.prompt_version} is a batch prompt (several videos per request): "
                 f"use pipeline/label_batch.py")

    if args.status:
        return cmd_status(ctx, args)
    if args.show_prompt:
        return cmd_show_prompt(ctx, prompt, args.show_prompt)
    if args.estimate:
        return cmd_estimate(ctx, args, prompt)
    if args.purge_mock:
        if has_table(con, "label_errors"):
            con.execute("DELETE FROM label_errors WHERE prompt_version LIKE '%-mock'")
        n = con.execute("DELETE FROM labels WHERE prompt_version LIKE '%-mock'").rowcount
        con.commit()
        print(f"purged {n} mock label rows")
        return 0

    if args.live:
        live_preflight(args)
    elif not (args.sample or args.limit or args.all):
        ap.error("choose what to label: --sample N, --limit N or --all (or use --status / --estimate)")
    added = migrate(con)
    if added:
        print("schema: added " + ", ".join(added))
    store_pv = args.prompt_version if args.live else args.prompt_version + "-mock"
    if args.sample:
        ids = load_or_build_sample(con, ctx.sample_path, args.sample, args.seed, args.resample, db_path)
        todo = filter_todo(con, ids, store_pv, args.retry_errors)
        print(f"sample: {len(ids)} ids · {len(ids) - len(todo)} already done for {store_pv} · {len(todo)} to label")
    else:
        sql = (f"SELECT v.video_id FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} "
               f"AND {not_done_sql(con, args.retry_errors)} ORDER BY {dtdb.channel_priority_sql()}, v.published_at DESC")
        if args.limit:
            sql += f" LIMIT {int(args.limit)}"
        todo = [r[0] for r in con.execute(sql, {"pv": store_pv})]
    if not todo:
        print("nothing to label.")
        return 0

    if args.live:
        args.rate = 60 if args.rate is None else args.rate
        try:
            adapter = llm.make_adapter(args.provider)
        except llm.LLMError as e:
            sys.exit(f"refusing --live: {e}")
        jobs_est = [build_job(ctx, prompt, v) for v in todo]
        est_in = sum(est_tokens_script(prompt.system + j.user) for j in jobs_est if j)
        est = usd(est_in, len(todo) * args.assume_out, args.price_in, args.price_out)
        print(f"pre-flight: {len(todo)} videos · ≈{est_in:,} in + {len(todo) * args.assume_out:,} out tok"
              f" ≈ ${est:.4f} (cap ${args.max_usd})")
    else:
        adapter = llm.MockAdapter(bad_every=args.mock_bad_every)
    budget = Budget(args.max_usd, args.price_in, args.price_out)
    return run(ctx, args, prompt, adapter, todo, store_pv, budget)


if __name__ == "__main__":
    sys.exit(main() or 0)
