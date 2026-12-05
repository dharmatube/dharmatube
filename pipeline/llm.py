"""LLM provider adapters for the DharmaTube labeler (component C). Stdlib only.

Every adapter has the same interface:

    adapter.complete(system: str, user: str, max_tokens: int) -> (text, in_tokens, out_tokens)
    adapter.name -> "provider:model" string stored in labels.model

Adapters
  MockAdapter          no network; returns a structurally valid label derived from the title
  OpenAICompatAdapter  POST {OPENAI_COMPAT_BASE_URL}/chat/completions (DeepSeek and other compatible APIs)
                       env: OPENAI_COMPAT_BASE_URL, OPENAI_COMPAT_API_KEY, OPENAI_COMPAT_MODEL
                       optional: OPENAI_COMPAT_JSON_MODE=0 (turn off response_format json_object),
                                 OPENAI_COMPAT_EXTRA_JSON='{"temperature":0.3}' (merged into the body)
  AnthropicAdapter     POST https://api.anthropic.com/v1/messages, anthropic-version 2023-06-01
                       env: ANTHROPIC_API_KEY, ANTHROPIC_MODEL
                       optional: ANTHROPIC_EXTRA_JSON='{"output_config":{"effort":"low"}}' (merged into the body)

Key values are read from the environment only, never logged, and scrubbed from every error message.
Retries: 429 / 5xx / 529 / network errors, exponential backoff with jitter, honours Retry-After.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import math
import os
import random
import re
import socket
import threading
import time
import urllib.error
import urllib.request

RETRY_STATUS = {408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529}
DEFAULT_TIMEOUT = float(os.environ.get("LLM_TIMEOUT", "120"))
DEFAULT_RETRIES = int(os.environ.get("LLM_MAX_RETRIES", "5"))

PROVIDER_ENV = {
    "openai-compat": ("OPENAI_COMPAT_BASE_URL", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL"),
    "anthropic": ("ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"),
}


class LLMError(Exception):
    """API failure after retries. `status` is the HTTP code (None for network errors)."""

    def __init__(self, msg: str, *, status: int | None = None, retryable: bool = False):
        super().__init__(scrub(msg))
        self.status = status
        self.retryable = retryable


def _secret_values() -> list[str]:
    out = []
    for k, v in os.environ.items():
        if v and len(v) >= 8 and (k.endswith("_KEY") or k.endswith("_TOKEN") or "SECRET" in k):
            out.append(v)
    return out


def scrub(s: str) -> str:
    """Remove any env secret value (and bearer/x-api-key echoes) from a string before it is shown or logged."""
    s = str(s)
    for v in _secret_values():
        s = s.replace(v, "***")
    s = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._\-]{8,}", r"\1***", s)
    s = re.sub(r"(?i)(x-api-key[\"':\s]+)[A-Za-z0-9._\-]{8,}", r"\1***", s)
    s = re.sub(r"\bsk-[A-Za-z0-9_\-]{8,}", "sk-***", s)
    return s


def missing_env(provider: str) -> list[str]:
    """Names (never values) of required env vars that are unset for this provider."""
    return [k for k in PROVIDER_ENV.get(provider, ()) if not os.environ.get(k)]


def _extra_json(var: str) -> dict:
    raw = os.environ.get(var, "").strip()
    if not raw:
        return {}
    try:
        val = json.loads(raw)
    except json.JSONDecodeError as e:
        raise LLMError(f"{var} is not valid JSON: {e}") from None
    if not isinstance(val, dict):
        raise LLMError(f"{var} must be a JSON object")
    return val


def _deep_merge(base: dict, extra: dict) -> dict:
    out = dict(base)
    for k, v in extra.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _backoff(attempt: int) -> float:
    return min(60.0, 2.0 * (2 ** attempt)) * (0.75 + random.random() * 0.5)


def _retry_after(e: urllib.error.HTTPError) -> float | None:
    v = e.headers.get("retry-after") if e.headers else None
    if not v:
        return None
    try:
        return min(120.0, max(0.5, float(v)))
    except ValueError:
        return None


def _read_error_body(e: urllib.error.HTTPError) -> str:
    try:
        return e.read().decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 — best effort only
        return ""


def post_json(url: str, headers: dict, payload: dict, *, label: str,
              timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES) -> dict:
    """POST JSON with retries. Raises LLMError; never includes headers in messages."""
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    attempt = 0
    while True:
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
            try:
                return json.loads(body)
            except json.JSONDecodeError:
                raise LLMError(f"{label}: response was not JSON: {body[:200]}") from None
        except urllib.error.HTTPError as e:
            body = _read_error_body(e)
            retryable = e.code in RETRY_STATUS
            if retryable and attempt < max_retries:
                time.sleep(_retry_after(e) or _backoff(attempt))
                attempt += 1
                continue
            raise LLMError(f"{label}: HTTP {e.code}: {body[:600]}", status=e.code, retryable=retryable) from None
        except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError,
                http.client.HTTPException) as e:
            if attempt < max_retries:
                time.sleep(_backoff(attempt))
                attempt += 1
                continue
            raise LLMError(f"{label}: network error after {attempt} retries: {e}", retryable=True) from None


class OpenAICompatAdapter:
    provider = "openai-compat"

    def __init__(self, timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES):
        miss = missing_env(self.provider)
        if miss:
            raise LLMError("missing env: " + ", ".join(miss))
        base = os.environ["OPENAI_COMPAT_BASE_URL"].strip().rstrip("/")
        self.url = base if base.endswith("/chat/completions") else base + "/chat/completions"
        self.model = os.environ["OPENAI_COMPAT_MODEL"].strip()
        self._key = os.environ["OPENAI_COMPAT_API_KEY"].strip()
        self.json_mode = os.environ.get("OPENAI_COMPAT_JSON_MODE", "1") != "0"
        self.extra = _extra_json("OPENAI_COMPAT_EXTRA_JSON")
        self.timeout, self.max_retries = timeout, max_retries
        self._lock = threading.Lock()

    @property
    def name(self) -> str:
        return f"{self.provider}:{self.model}"

    def __repr__(self) -> str:  # never show the key
        return f"<OpenAICompatAdapter {self.model} @ {self.url}>"

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        body = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "max_tokens": max_tokens,
        }
        if self.json_mode:
            body["response_format"] = {"type": "json_object"}
        body = _deep_merge(body, self.extra)
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {self._key}"}
        try:
            r = post_json(self.url, headers, body, label=self.name, timeout=self.timeout, max_retries=self.max_retries)
        except LLMError as e:
            # Some compatible servers reject response_format: drop JSON mode once and carry on.
            if e.status == 400 and self.json_mode and "response_format" in str(e).lower():
                with self._lock:
                    self.json_mode = False
                body.pop("response_format", None)
                r = post_json(self.url, headers, body, label=self.name, timeout=self.timeout,
                              max_retries=self.max_retries)
            else:
                raise
        try:
            msg = r["choices"][0]["message"]
        except (KeyError, IndexError, TypeError):
            raise LLMError(f"{self.name}: unexpected response shape: {json.dumps(r)[:300]}") from None
        usage = r.get("usage") or {}
        return (msg.get("content") or ""), int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)


class AnthropicAdapter:
    provider = "anthropic"
    URL = "https://api.anthropic.com/v1/messages"
    VERSION = "2023-06-01"

    def __init__(self, timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES):
        miss = missing_env(self.provider)
        if miss:
            raise LLMError("missing env: " + ", ".join(miss))
        self.model = os.environ["ANTHROPIC_MODEL"].strip()
        self._key = os.environ["ANTHROPIC_API_KEY"].strip()
        self.extra = _extra_json("ANTHROPIC_EXTRA_JSON")
        self.timeout, self.max_retries = timeout, max_retries

    @property
    def name(self) -> str:
        return f"{self.provider}:{self.model}"

    def __repr__(self) -> str:
        return f"<AnthropicAdapter {self.model}>"

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        body = _deep_merge(body, self.extra)
        headers = {"Content-Type": "application/json", "x-api-key": self._key, "anthropic-version": self.VERSION}
        r = post_json(self.URL, headers, body, label=self.name, timeout=self.timeout, max_retries=self.max_retries)
        blocks = r.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text")
        u = r.get("usage") or {}
        in_t = int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0) \
            + int(u.get("cache_read_input_tokens") or 0)
        return text, in_t, int(u.get("output_tokens") or 0)


# ---------------------------------------------------------------- mock

_MOCK_TYPES = [  # (keywords in lowercase title, content_type)
    (("guided", "meditation", "禅修引导", "冥想", "瞑想", "명상"), "guided-meditation"),
    (("chant", "诵经", "誦經", "梵呗", "梵唄", "声明", "독경", "สวดมนต์"), "chanting"),
    (("q&a", "questions", "问答", "問答", "질문"), "qa"),
    (("retreat", "禅修营", "禪修營", "禅七", "禪七", "安居"), "retreat"),
    (("lecture", "seminar", "symposium", "讲座", "講座", "学术", "學術"), "lecture"),
    (("interview", "in conversation", "访谈", "訪談", "インタビュー", "대담"), "interview"),
    (("documentary", "纪录片", "紀錄片", "ドキュメンタリー", "다큐"), "documentary"),
    (("jataka", "life of the buddha", "本生", "佛传", "佛傳", "story"), "story"),
    (("puja", "empowerment", "ceremony", "法会", "法會", "灌顶", "灌頂", "법회"), "ritual"),
    (("news", "新闻", "新聞", "ニュース", "뉴스"), "news"),
    (("sutra", "sutta", "commentary", "讲经", "講經", "经", "經", "論", "论", "お経", "경"), "commentary"),
    (("teaching", "dharma talk", "dhamma talk", "talk", "开示", "開示", "法話", "법문", "เทศน์"), "teaching"),
]
# Raw spellings the mock may emit; label_videos.py resolves them through the glossary (so the mock exercises that code too).
_MOCK_TEACHERS = ["Thich Nhat Hanh", "Thích Nhất Hạnh", "一行禅师", "一行禪師", "Ajahn Chah", "阿姜查", "Bhikkhu Bodhi", "菩提比丘",
                  "Dalai Lama", "达赖喇嘛", "達賴喇嘛", "Pema Chödrön", "Pema Chodron", "圣严法师", "聖嚴法師", "Mingyur Rinpoche", "Ledi Sayadaw"]
_MOCK_TEXTS = ["Heart Sutra", "心经", "心經", "般若心経", "반야심경", "Diamond Sutra", "金刚经", "金剛經", "금강경", "Lotus Sutra", "法华经", "法華經",
               "Dhammapada", "法句经", "法句經", "Satipatthana Sutta", "念处经", "念處經", "Bodhicaryavatara", "入菩萨行论", "入菩薩行論"]
_MOCK_TOPICS = {"emptiness": "emptiness", "空性": "emptiness", "bodhicitta": "bodhicitta", "菩提心": "bodhicitta",
                "four noble truths": "four-noble-truths", "四圣谛": "four-noble-truths", "四聖諦": "four-noble-truths",
                "impermanence": "impermanence", "无常": "impermanence", "無常": "impermanence",
                "compassion": "compassion", "慈悲": "compassion", "dependent origination": "dependent-origination", "缘起": "dependent-origination"}
_MOCK_PRACTICES = {"anapanasati": "anapanasati", "breath meditation": "anapanasati", "安般": "anapanasati", "metta": "metta", "慈心": "metta",
                   "tonglen": "tonglen", "自他交换": "tonglen", "念佛": "nianfo", "nembutsu": "nianfo", "shikantaza": "shikantaza", "只管打坐": "shikantaza",
                   "huatou": "huatou", "话头": "huatou", "話頭": "huatou"}
_RESTRICTED_WORDS = ("empowerment", "abhisheka", "tantra", "dzogchen", "mahamudra", "灌顶", "灌頂", "大圆满", "大圓滿", "大手印", "密法")
_SERIES_RE = re.compile(r"(?i)(?:part|pt\.?|ep(?:isode)?\.?|lesson|talk|session|lecture)\s*(\d{1,3})\b|第\s*(\d{1,3})\s*[集讲講课課回期部]")
_TITLE_SERIES_SPLIT = re.compile(r"\s*(?:[-–—|:：·]|part\b|第).*$", re.I)


class MockAdapter:
    """Offline stand-in. Deterministic per title. `bad_every=N` makes every Nth call return broken JSON
    (to exercise the repair path); a repair prompt always gets a valid answer."""

    provider = "mock"
    name = "mock"
    REPAIR_MARKER = "Your previous reply was not valid"

    def __init__(self, bad_every: int = 0, latency: float = 0.0):
        self.bad_every = bad_every
        self.latency = latency
        self._n = 0
        self._lock = threading.Lock()

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        with self._lock:
            self._n += 1
            n = self._n
        if self.latency:
            time.sleep(self.latency)
        m = re.search(r"^Title: (.*)$", user, re.M)
        title = m.group(1).strip() if m else ""
        in_tokens = math.ceil(len(system + user) / 4)
        if self.bad_every and n % self.bad_every == 0 and self.REPAIR_MARKER not in user:
            text = '{"content_type": "teaching", "summary_en": "truncated'  # deliberately invalid
        else:
            lang = re.search(r"\| lang ([A-Za-z-]+)", user)
            text = json.dumps(self.label_for(title, (lang.group(1).split("-")[0].lower() if lang else "en")), ensure_ascii=False)
        return text, in_tokens, math.ceil(len(text) / 4)

    @staticmethod
    def label_for(title: str, lang: str = "en") -> dict:
        h = hashlib.sha256(title.encode("utf-8")).digest()
        low = f" {title.lower()} "
        ctype = "other"
        for kws, ct in _MOCK_TYPES:
            if any(k in low for k in kws):
                ctype = ct
                break
        restricted = any(w in low for w in _RESTRICTED_WORDS)
        part = _SERIES_RE.search(title)
        series_part = int(part.group(1) or part.group(2)) if part else None
        series = _TITLE_SERIES_SPLIT.sub("", title).strip() if part else None
        return {
            "content_type": ctype,
            "is_commercial": "sponsored" in low or "discount code" in low,
            "dharma_relevance": 2 + h[0] % 2,
            "evergreen": 3 if ctype in ("commentary", "lecture", "story", "guided-meditation") else h[1] % 4,
            "quality": 1 + h[2] % 3,
            "essence": h[3] % 4,
            "level": 3 if restricted else h[4] % 3,
            "restricted": restricted,
            "orig_lang": lang,
            "title_zh": ("（模拟译名）" + title)[:100],
            "title_en": ("(mock) " + title)[:150],
            "summary_en": "Mock summary: covers the subject named in the title. Placeholder text for testing the pipeline.",
            "summary_zh": "模拟摘要：这段讲了标题里的主题，仅用于测试流程。",
            "teachers": [t for t in _MOCK_TEACHERS if t.lower() in low],
            "texts": [t for t in _MOCK_TEXTS if t.lower() in low],
            "topics": list(dict.fromkeys(v for k, v in _MOCK_TOPICS.items() if k in low)) or ["dharma-practice"],
            "practices": list(dict.fromkeys(v for k, v in _MOCK_PRACTICES.items() if k in low)),
            "series": series or None,
            "series_part": series_part if series else None,
        }


def make_adapter(provider: str, **kw):
    if provider == "mock":
        return MockAdapter(**kw)
    if provider == "openai-compat":
        return OpenAICompatAdapter()
    if provider == "anthropic":
        return AnthropicAdapter()
    raise ValueError(f"unknown provider {provider!r}")
