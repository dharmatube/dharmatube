"""Subtitle helpers: YouTube json3 and SRT/VTT → sentence-ish lines, language codes, the .json.gz writer.

Used by fetch_subtitles.py and transcripts.py. Pure stdlib, no network.
Output line format: {"s": start_ms, "d": duration_ms, "t": text}.

json3 shapes handled:
- manual / translated tracks: one event per cue, text in segs[].utf8 (may contain "\n").
- auto (ASR) tracks: word-level segs with tOffsetMs; events overlap in time (rolling window) and
  "\n" append events (aAppend=1) separate lines; window-definition events have no segs.
- roll-up captions (live-captioned uploads, some converted tracks): each cue repeats the previous
  line(s) before adding new words -> deduped so every word appears once.

SRT and WebVTT go through the same merge after cue parsing, so every source ends up in one format.

Self-test: python3 pipeline/subs_util.py --selftest
"""
from __future__ import annotations

import gzip
import html
import json
import os
import re
from collections import deque
from pathlib import Path

LINE_MIN_MS = 3000       # prefer lines at least this long
LINE_MAX_MS = 12000      # hard cap per line
LINE_MAX_CHARS = 200     # hard cap per line
PAUSE_MS = 1500          # a silence this long always ends a line (if line >= 1 s)

_CJK = re.compile("[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u3000-\u303f\uff01-\uff60]")  # kana, han, CJK punctuation (Hangul uses spaces)
_SENT_END = re.compile(r"[.!?。！？…‼⁉][\"'”’)\]」』）】]*$")
_SOFT_END = re.compile(r"[,;:，、；：—–-][\"'”’)\]」』）】]*$")
_TAG = re.compile(r"</?[A-Za-z][^>]{0,40}>")
_NOISE = re.compile(r"^\s*(\[[^\]]{1,40}\]|［[^］]{1,40}］|[♪♫♬\s]+)\s*$")   # [Music] [音楽] ♪
_NORM_TOK = re.compile(r"[^\w]+")

LANG_ALIASES = {"iw": "he", "in": "id", "jw": "jv", "fil": "tl"}


def base_lang(code: str | None) -> str | None:
    """'en-US' -> 'en', 'zh-Hans' -> 'zh', 'a.en' / 'en-orig' -> 'en', 'iw' -> 'he'. None/'multi'/'' -> None."""
    if not code:
        return None
    c = code.strip().lower()
    for p in ("a.", "a-", "."):
        if c.startswith(p):
            c = c[len(p):]
    c = re.split(r"[-_.]", c, maxsplit=1)[0]
    if not c or c in ("multi", "und", "zxx", "mul", "-"):
        return None
    return LANG_ALIASES.get(c, c)


def is_cjk_char(ch: str) -> bool:
    return bool(ch) and bool(_CJK.match(ch))


def _clean(text: str) -> str:
    return _TAG.sub("", text).replace("​", "")


def _normalize_ws(text: str) -> str:
    """Newlines between CJK chars vanish; any other whitespace run becomes one space."""
    def repl(m: re.Match) -> str:
        s, a, b = m.group(0), m.string[m.start() - 1:m.start()], m.string[m.end():m.end() + 1]
        if "\n" in s and is_cjk_char(a) and is_cjk_char(b):
            return ""
        return " "
    return re.sub(r"\s+", repl, text).strip()


def _join(a: str, b: str) -> str:
    """Join two caption pieces from different cues with a space unless either side is CJK."""
    if not a:
        return b
    if not b:
        return a
    if a[-1].isspace() or b[0].isspace():
        return a + b
    if is_cjk_char(a[-1]) or is_cjk_char(b[0]):
        return a + b
    return a + " " + b


# ---------------------------------------------------------------- events -> cues

def _cues(events: list) -> list[dict]:
    """Text-bearing events -> cues {start, end, parts:[[start_ms, text]], text}. Drops noise-only parts."""
    cues = []
    for ev in events or []:
        segs = ev.get("segs")
        if not segs:
            continue
        start = int(ev.get("tStartMs") or 0)
        end = start + int(ev.get("dDurationMs") or 0)
        parts: list[list] = []
        for sg in segs:
            t = _clean(sg.get("utf8") or "")
            if not t:
                continue
            ps = start + int(sg.get("tOffsetMs") or 0)
            if parts and parts[-1][0] == ps:       # styling runs without offsets -> one part
                parts[-1][1] += t
            else:
                parts.append([ps, t])
        parts = [p for p in parts if p[1].strip() and not _NOISE.match(p[1])]
        if not parts:
            continue
        text = "".join(p[1] for p in parts)
        if not text.strip():
            continue
        cues.append({"start": start, "end": max(end, parts[-1][0]), "parts": parts, "text": text})
    cues.sort(key=lambda c: c["start"])
    return cues


def _use_char_tokens(cues: list[dict]) -> bool:
    sample = "".join(c["text"] for c in cues[:200])
    letters = [ch for ch in sample if not ch.isspace()]
    if not letters:
        return False
    return sum(1 for ch in letters if is_cjk_char(ch)) / len(letters) > 0.3


def _tokens(text: str, chars: bool) -> list[str]:
    return [ch for ch in text if not ch.isspace()] if chars else text.split()


def _norm(tok: str) -> str:
    return _NORM_TOK.sub("", tok.casefold())


def _drop_leading_tokens(parts: list[list], k: int, chars: bool) -> list[list]:
    """Remove the first k tokens (words or non-space chars) from a cue's parts, keeping part timing."""
    out = []
    for ps, t in parts:
        if k <= 0:
            out.append([ps, t])
            continue
        toks = _tokens(t, chars)
        if len(toks) <= k:
            k -= len(toks)
            continue
        if chars:
            n, i = 0, 0
            while i < len(t) and n < k:
                if not t[i].isspace():
                    n += 1
                i += 1
            rest = t[i:]
        else:
            rest = " " + " ".join(t.split()[k:])
        k = 0
        if rest.strip():
            out.append([ps, rest])
    return out


def dedupe_cues(cues: list[dict]) -> list[dict]:
    """Remove roll-up repetition: a cue that starts by repeating the previous cue's (last) line,
    or that is a time-overlapping exact repeat. Genuine repeats (lyrics, "no, no") are kept."""
    if not cues:
        return cues
    chars = _use_char_tokens(cues)
    big = 12 if chars else 6
    hist: deque[str] = deque(maxlen=120)
    out: list[dict] = []
    prev = None
    for c in cues:
        toks = _tokens(c["text"], chars)
        ntoks = [_norm(t) for t in toks]
        k = 0
        if prev is not None and hist:
            h = list(hist)
            for kk in range(min(len(ntoks), len(h)), 0, -1):
                if h[-kk:] == ntoks[:kk]:
                    k = kk
                    break
        if k:
            prev_full = len(_tokens(prev["text"], chars))
            prev_last = len(_tokens(prev["text"].rstrip().split("\n")[-1], chars))
            if k < len(ntoks):
                drop = k >= big or k in (prev_full, prev_last)
            else:
                overlapping = c["start"] < prev["end"] or (c["end"] - c["start"]) < 150
                drop = overlapping and (k >= 3 or k == prev_full)
                if drop:
                    prev["end"] = max(prev["end"], min(c["end"], c["start"] + 1))
                    continue
            if drop:
                c = dict(c, parts=_drop_leading_tokens(c["parts"], k, chars))
                if not c["parts"]:
                    continue
                c["start"] = c["parts"][0][0]
                c["text"] = "".join(p[1] for p in c["parts"])
                ntoks = ntoks[k:]
        hist.extend(ntoks)
        out.append(c)
        prev = c
    return out


# ---------------------------------------------------------------- cues -> lines

def _pieces(cues: list[dict]) -> list[dict]:
    """Flatten cues into timed pieces {s, e, t, new_cue}; ends clipped so pieces never overlap."""
    ps = []
    for c in cues:
        parts = c["parts"]
        for i, (s, t) in enumerate(parts):
            if i + 1 < len(parts):
                e = parts[i + 1][0]
            elif len(parts) > 1:
                # word-level (ASR) event: its window stays on screen long after the last word is spoken,
                # so estimate the last word's real end to keep pauses visible
                e = min(c["end"], s + min(1500, 250 + 80 * len(t.strip())))
            else:
                e = c["end"]
            ps.append({"s": s, "e": max(e, s), "t": t, "new_cue": i == 0})
    for i in range(len(ps) - 1):
        nxt = ps[i + 1]["s"]
        if ps[i]["s"] <= nxt < ps[i]["e"]:
            ps[i]["e"] = nxt
    return ps


def _text_of(buf: list[dict]) -> str:
    out = ""
    for p in buf:
        out = _join(out, p["t"]) if p["new_cue"] else out + p["t"]
    return out


def _best_split(buf: list[dict]) -> int:
    """Index j (1..len-1) to split buf before, preferring sentence end > clause punct > longest pause,
    keeping the head >= LINE_MIN_MS when possible."""
    best_j, best_score = len(buf) - 1, -1.0
    s0 = buf[0]["s"]
    for j in range(1, len(buf)):
        head_t = buf[j - 1]["t"].rstrip()
        dur = buf[j - 1]["e"] - s0
        gap = buf[j]["s"] - buf[j - 1]["e"]
        score = min(gap, 2000) / 2000.0
        if _SENT_END.search(head_t):
            score += 3
        elif _SOFT_END.search(head_t):
            score += 2
        if dur < LINE_MIN_MS:
            score -= 2.5
        score += j / (10.0 * len(buf))          # tie-break toward later splits (fuller lines)
        if score > best_score:
            best_j, best_score = j, score
    return best_j


def merge_pieces(pieces: list[dict]) -> list[dict]:
    lines: list[dict] = []
    buf: list[dict] = []

    def flush(upto: int) -> None:
        nonlocal buf
        head, buf = buf[:upto], buf[upto:]
        if buf:
            buf[0] = dict(buf[0], new_cue=True)
        text = _normalize_ws(_text_of(head))
        if text:
            s = head[0]["s"]
            lines.append({"s": s, "d": max(1, head[-1]["e"] - s), "t": text})

    for p in pieces:
        if buf:
            text = _text_of(buf).rstrip()
            dur = buf[-1]["e"] - buf[0]["s"]
            gap = p["s"] - buf[-1]["e"]
            sent = bool(_SENT_END.search(text))
            if (sent and dur >= LINE_MIN_MS) or (sent and gap >= 600) \
                    or (gap >= PAUSE_MS and dur >= 1000) \
                    or (gap >= 700 and dur >= LINE_MIN_MS) \
                    or (_SOFT_END.search(text) and dur >= 6000) \
                    or (dur >= 6000 and gap >= 300):
                flush(len(buf))
        if buf and (p["e"] - buf[0]["s"] > LINE_MAX_MS or len(_text_of(buf)) + len(p["t"]) > LINE_MAX_CHARS):
            flush(_best_split(buf) if len(buf) > 1 else 1)
            # the remainder might still be over the cap (one long piece); flush it whole
            while buf and (p["e"] - buf[0]["s"] > LINE_MAX_MS or len(_text_of(buf)) + len(p["t"]) > LINE_MAX_CHARS):
                flush(_best_split(buf) if len(buf) > 1 else 1)
        buf.append(p)
    if buf:
        flush(len(buf))
    return lines


def json3_to_lines(data: dict) -> list[dict]:
    """YouTube json3 dict -> [{"s","d","t"}] deduped and merged into ~3–12 s / <=200-char lines."""
    cues = dedupe_cues(_cues((data or {}).get("events") or []))
    return merge_pieces(_pieces(cues))


# ---------------------------------------------------------------- SRT / WebVTT -> lines

_TIMESTAMP = r"(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,:](\d{1,3}))?"
_TIMING = re.compile(rf"^\s*{_TIMESTAMP}\s*-->\s*{_TIMESTAMP}")
_INLINE_TS = re.compile(r"<\d[\d:.]*>")          # WebVTT karaoke timing: word<00:00:01.200><c> word</c>
_ASS_TAG = re.compile(r"\{\\[^}]*\}")            # {\an8} in SRT files converted from ASS


def _ms(h, m, s, frac) -> int:
    return (int(h or 0) * 3600 + int(m) * 60 + int(s)) * 1000 + int((frac or "0").ljust(3, "0")[:3])


def parse_timed_text(text: str) -> list[tuple[int, int, str]]:
    """SRT or WebVTT text -> [(start_ms, duration_ms, cue text)]. Ignores the WEBVTT header, NOTE/STYLE/REGION
    blocks, cue identifiers, numeric indexes and cue settings; strips tags and entities. Tolerates BOM, CRLF,
    a comma or dot before the milliseconds, missing hours and missing blank lines between cues."""
    cues: list[tuple[int, int, str]] = []
    cur: list | None = None         # [start, end, [text lines]]
    for raw in text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        m = _TIMING.match(raw)
        if m:
            if cur:
                if cur[2] and cur[2][-1].strip().isdigit():     # the next cue's index, when blank lines are missing
                    cur[2].pop()
                cues.append(tuple(cur[:2]) + ("\n".join(cur[2]),))
            start, end = _ms(*m.groups()[:4]), _ms(*m.groups()[4:8])
            cur = [start, max(0, end - start), []]
        elif cur is not None:
            if raw.strip():
                cur[2].append(raw)
            else:
                cues.append(tuple(cur[:2]) + ("\n".join(cur[2]),))
                cur = None
    if cur:
        cues.append(tuple(cur[:2]) + ("\n".join(cur[2]),))
    out = []
    for start, dur, body in cues:
        t = html.unescape(_ASS_TAG.sub("", _INLINE_TS.sub("", _clean(body))))
        t = "\n".join(x.strip() for x in t.split("\n") if x.strip())
        if t:
            out.append((start, dur, t))
    return out


def cues_to_lines(cues: list[tuple[int, int, str]]) -> list[dict]:
    """[(start_ms, duration_ms, text)] -> [{"s","d","t"}], through the same dedupe + merge as json3."""
    events = [{"tStartMs": s, "dDurationMs": d, "segs": [{"utf8": t}]} for s, d, t in sorted(cues, key=lambda c: c[0])]
    return json3_to_lines({"events": events})


def timed_text_to_lines(text: str) -> list[dict]:
    return cues_to_lines(parse_timed_text(text))


def decode_text(data: bytes, encoding: str | None = None) -> str:
    """Bytes of a subtitle file -> str. UTF-8 and UTF-16 by BOM or content, then GB18030 (older Chinese files)."""
    if encoding:
        return data.decode(encoding)
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return data.decode("utf-16")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("gb18030")


def write_subs_gz(path: Path, obj: dict) -> None:
    """Atomic write of one data/subs/<video_id>/<lang>.json.gz document."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8", compresslevel=6) as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


# ---------------------------------------------------------------- self-test

def _selftest() -> None:
    # 1) ASR word-level, overlapping windows, "\n" append events, [Music] noise. No word may be lost.
    words = "so today we are looking at the heart sutra which is a really short text " \
            "because it brings together the whole teaching on emptiness and honestly i did not expect that".split()
    events = [{"tStartMs": 0, "dDurationMs": 999999, "id": 1, "wpWinPosId": 1, "wsWinStyleId": 1},
              {"tStartMs": 0, "dDurationMs": 1500, "wWinId": 1, "segs": [{"utf8": "[Music]"}]}]
    t, i, ev_words = 2000, 0, 6
    while i < len(words):
        chunk = words[i:i + ev_words]
        segs = [{"utf8": (w if j == 0 else " " + w), "tOffsetMs": j * 320, "acAsrConf": 0} for j, w in enumerate(chunk)]
        events.append({"tStartMs": t, "dDurationMs": 4000, "wWinId": 1, "segs": segs})
        events.append({"tStartMs": t + len(chunk) * 320, "dDurationMs": 2000, "wWinId": 1, "aAppend": 1, "segs": [{"utf8": "\n"}]})
        t += len(chunk) * 320 + (1600 if i == 12 else 30)
        i += ev_words
    asr = json3_to_lines({"events": events})
    assert " ".join(l["t"] for l in asr).split() == words, asr
    assert all(l["d"] <= LINE_MAX_MS and len(l["t"]) <= LINE_MAX_CHARS for l in asr)
    # 2) Roll-up captions: each cue repeats the previous line, then adds one.
    rl = ["welcome back to the dharma hall", "today we read the first chapter", "where every verse is explained slowly",
          "and it takes about forty minutes", "to finish a single section."]
    roll = [{"tStartMs": 0, "dDurationMs": 2000, "segs": [{"utf8": rl[0]}]}]
    for j in range(1, len(rl)):
        roll.append({"tStartMs": j * 2000, "dDurationMs": 2000, "segs": [{"utf8": rl[j - 1] + "\n" + rl[j]}]})
    rr = json3_to_lines({"events": roll})
    assert " ".join(l["t"] for l in rr) == " ".join(rl), rr
    # 3) Japanese manual cues: no spaces inserted, newline inside cue removed, sentence merge.
    ja = {"events": [{"tStartMs": 0, "dDurationMs": 1800, "segs": [{"utf8": "今日は鎌倉の\nお寺に"}]},
                     {"tStartMs": 1800, "dDurationMs": 1700, "segs": [{"utf8": "来ています。"}]},
                     {"tStartMs": 3600, "dDurationMs": 2500, "segs": [{"utf8": "ご住職のお話を聞きます。"}]}]}
    jl = json3_to_lines(ja)
    assert jl[0]["t"] == "今日は鎌倉のお寺に来ています。" and jl[0]["s"] == 0, jl
    # 4) Genuine consecutive repeats (chanting) are kept.
    ly = {"events": [{"tStartMs": 0, "dDurationMs": 2000, "segs": [{"utf8": "Namo Amitabha, Namo Amitabha"}]},
                     {"tStartMs": 2000, "dDurationMs": 2000, "segs": [{"utf8": "Namo Amitabha, Namo Amitabha"}]}]}
    assert _normalize_ws(" ".join(l["t"] for l in json3_to_lines(ly))).count("Namo Amitabha, Namo Amitabha") == 2
    # 5) Exact overlapping duplicate (frozen roll-up frame) is dropped.
    dup = {"events": [{"tStartMs": 0, "dDurationMs": 3000, "segs": [{"utf8": "the four noble truths explained simply"}]},
                      {"tStartMs": 2900, "dDurationMs": 10, "segs": [{"utf8": "the four noble truths explained simply"}]}]}
    assert len(json3_to_lines(dup)) == 1
    assert base_lang("en-US") == "en" and base_lang("zh-Hans") == "zh" and base_lang("a.ja") == "ja" \
        and base_lang("en-orig") == "en" and base_lang("multi") is None and base_lang("iw") == "he"
    # 6) SRT: BOM, CRLF, index lines, comma milliseconds, tags, entities, two-line cue, [Music] noise, no blank line.
    srt = ("\ufeff1\r\n00:00:01,000 --> 00:00:03,500\r\n<i>Form is emptiness,</i>\r\nemptiness &amp; form.\r\n\r\n"
           "2\r\n00:00:04,000 --> 00:00:05,000\r\n[Music]\r\n\r\n"
           "3\r\n00:00:06,000 --> 00:00:09,250\r\n{\\an8}Sit quietly.\r\n4\r\n00:00:10,000 --> 00:00:12,000\r\nBreathe in.\r\n")
    sl = timed_text_to_lines(srt)
    assert sl[0] == {"s": 1000, "d": 2500, "t": "Form is emptiness, emptiness & form."}, sl
    assert [l["t"] for l in sl[1:]] == ["Sit quietly.", "Breathe in."] and sl[1]["s"] == 6000 and sl[1]["d"] == 3250, sl
    # 7) WebVTT: header, NOTE and STYLE blocks, cue id, settings, no hours, voice tags, karaoke timing, Chinese cues.
    vtt = ("WEBVTT - talk\nKind: captions\nLanguage: zh\n\nNOTE translated by volunteers\nsecond line\n\n"
           "STYLE\n::cue { color: lime }\n\ncue-1\n00:01.000 --> 00:03.000 align:start position:0%\n<v 主讲>色不异空，\n空不异色。\n\n"
           "00:00:04.000 --> 00:00:06.500\n受<00:00:04.500><c>想</c><00:00:05.000><c>行识。</c>\n")
    vl = timed_text_to_lines(vtt)
    assert [l["t"] for l in vl] == ["色不异空，空不异色。", "受想行识。"] and vl[0]["s"] == 1000 and vl[1]["s"] == 4000, vl
    assert decode_text("心经".encode("gb18030")) == "心经" and decode_text("心经".encode("utf-16")) == "心经" \
        and decode_text(b"\xef\xbb\xbfok") == "ok"
    print("selftest ok")
    print(json.dumps(asr, ensure_ascii=False, indent=0)[:600])


if __name__ == "__main__":
    import sys
    if "--selftest" in sys.argv:
        _selftest()
