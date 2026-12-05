#!/usr/bin/env python3
"""label_batch.py — v2 labels for DharmaTube through a batch API. Python 3.14 stdlib only.

Same inputs, validation and glossary normalisation as label_videos.py (imported, not copied), but cheaper:
  · a batch API (half price), 10 videos per request, one system prompt per request (pipeline/prompts/label_v2.md);
    each channel profile, glossary hint and shared description line written once per request, not per video
  · short output keys in a JSON array, keys left out when false/empty, titles already in the target language not
    repeated, thinking off or at its minimum
Replies are expanded to the v1 field names, validated with label_videos.validate_label and stored in `labels`
with prompt_version 'v2' (never mixed with v1 or mock rows); invalid or missing ones go to `label_errors`.

Providers (thin adapters: request body, submit, poll, download, result lines, prices):
  vertex     (default) Vertex AI batch prediction: request JSONL uploaded to Cloud Storage, a batchPredictionJob
             on publishers/google/models/<model>, predictions JSONL read back from Cloud Storage.
             --gcp-project / DHARMATUBE_GCP_PROJECT, --gcs-bucket / DHARMATUBE_GCS_BUCKET, --location (global).
             Token: GOOGLE_ACCESS_TOKEN, else `gcloud auth print-access-token` (never printed).
  anthropic  Claude Message Batches (ANTHROPIC_API_KEY).

  python3 pipeline/label_batch.py --status
  python3 pipeline/label_batch.py --estimate                                       # free: all models, core + all
  python3 pipeline/label_batch.py --submit --requests 20 --dry-run                 # free: write request JSONL only
  python3 pipeline/label_batch.py --submit --requests 5000 --max-usd 10 [--layer core] [--model M]
  python3 pipeline/label_batch.py --submit --sample 200 --model gemini-3.1-flash-lite --max-usd 1   # A/B run
  python3 pipeline/label_batch.py --ab-report --sample 200                         # side-by-side review file
  python3 pipeline/label_batch.py --collect [--wait]                               # fetch ended jobs into the DB
  python3 pipeline/label_batch.py --ingest RESULTS.jsonl [--requests-file REQ.jsonl] --db /tmp/t.db
  python3 pipeline/label_batch.py --submit --measure-channels 200 --max-usd 10 [--dry-run]   # measuring batch
  python3 pipeline/label_batch.py --measure-report [--out PATH]                    # price / speed / quality report
  python3 pipeline/label_batch.py --forget pending:...                             # drop an unknown submission row
  (the full run is pipeline/label_run.py, which uses --collect's and --submit's code paths)

Order: channels by layer core > major > listed > watch (then band, score, subscribers), newest video first; same
eligibility as label_videos.py (long, not live, details fetched, channel not excluded). Skips videos already
labelled, in label_errors (unless --retry-errors), or in a submitted batch not yet collected — per prompt version.
A/B runs (--sample N) use a stratified sample (same seed -> same videos for every model) and store under
prompt_version 'v2-ab-<model>' (labels' key is (video_id, prompt_version), so two models can't share 'v2').
Measuring batch (--measure-channels N): N channel slots split over (channel language x layer) in proportion to the
videos still to label (languages under 0.5% pooled as "other", at least 10 channels); channels drawn by video count
(--seed); 100 consecutive videos per channel in the real run's order from a random start. Stored as real 'v2'
labels (kept: the full run skips them), batch kind 'measure'; --measure-report reads it back.
Money guard (one function, money_guard, used by --submit and label_run.py): refuses when spent + the worst case of
batches not yet collected + the worst case of this submission (input estimate x --worst-in-x + every request using
its full output limit, videos x --max-out-per-video) would pass --max-usd. --submit counts spent as 0 (a per-run
fence); label_run.py counts every collected batch (a cumulative fence).
Building reads the database read-only; only submit/collect/ingest write (small tracking rows, labels).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import re
import shutil
import sqlite3
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as dtdb  # noqa: E402
import glossary as gloss  # noqa: E402
import label_videos as lv  # noqa: E402
import llm  # noqa: E402

PROMPT_VERSION = "v2"
WORST_IN_X = 1.5                    # money guard: input estimate error + cache-write premiums
PER_REQUEST = 10
MAX_OUT_PER_VIDEO = 400             # output limit = videos x this; a reply cut short only loses its last videos
GLOSSARY_MAX = 40
EXTRAPOLATE = {"core": 1_002_000, "all": 1_790_000}   # 2026-11-13: core pulled, rest estimated
LAYERS = ("core", "major", "listed", "watch")
MEASURE_PER_CHANNEL = 100           # measuring batch: consecutive videos per drawn channel
OTHER = "other"
OTHER_SHARE = 0.005                 # languages under this share of eligible videos are pooled as "other"
OTHER_MIN_CHANNELS = 10
READ_MIN_SHARE = 0.01               # reading sample: languages with at least this share of the library
READ_PER_LANG = 5
ESSENCE_TARGET = 0.045              # essence tier the product expects: ≈84k videos, 4.5% of the library
STOP_STATES = {"FAILED", "CANCELLED", "CANCELED", "EXPIRED"}   # job states label_run.py stops on
TODO_ORDER = f"{dtdb.channel_priority_sql()}, v.channel_id, v.published_at DESC, v.video_id"

# USD per 1M tokens at batch rates: (input, output, cached input as a multiple of the batch input price).
# Vertex: global batch prices; implicit-cache reads are 90% off the standard price, which for 2.5 does not stack
# with the batch discount (= 20% of the batch price) and for 3.x does (95% off = 10% of the batch price).
VERTEX_PRICES = {
    "gemini-2.5-flash-lite": (0.05, 0.20, 0.20),
    "gemini-3.1-flash-lite": (0.125, 0.75, 0.10),
    "gemini-3.5-flash-lite": (0.15, 1.25, 0.10),
}
ANTHROPIC_PRICES = {"claude-haiku-5-5": (0.05, 0.25, 0.10)}   # half of $0.10 / $0.50; cache writes 1.25x

SHORT = {"ct": "content_type", "dr": "dharma_relevance", "ev": "evergreen", "q": "quality", "es": "essence",
         "lv": "level", "ol": "orig_lang", "tz": "title_zh", "te": "title_en",
         "tc": "teachers", "tx": "texts", "tp": "topics", "pr": "practices", "sr": "series", "sp": "series_part",
         "cm": "is_commercial", "rs": "restricted"}
_INT03 = {"type": "INTEGER", "minimum": 0, "maximum": 3}
_STRS = {"type": "ARRAY", "items": {"type": "STRING"}, "maxItems": 10}
RESPONSE_SCHEMA = {"type": "ARRAY", "items": {
    "type": "OBJECT",
    "properties": {"n": {"type": "INTEGER"}, "ct": {"type": "STRING", "enum": list(lv.CONTENT_TYPES)},
                   "dr": _INT03, "ev": _INT03, "q": _INT03, "es": _INT03, "lv": _INT03,
                   "cm": {"type": "INTEGER"}, "rs": {"type": "INTEGER"}, "ol": {"type": "STRING"},
                   "tz": {"type": "STRING"}, "te": {"type": "STRING"},
                   "tc": _STRS, "tx": _STRS, "tp": _STRS, "pr": _STRS, "sr": {"type": "STRING"}, "sp": {"type": "INTEGER"}},
    "required": ["n", "ct", "dr", "ev", "q", "es", "lv", "ol", "tz", "te"],
    "propertyOrdering": ["n", "ct", "dr", "ev", "q", "es", "lv", "cm", "rs", "ol", "tz", "te",
                         "tc", "tx", "tp", "pr", "sr", "sp"]}}

# What v2 reply objects look like for three typical videos (English talk, Traditional-Chinese sutra lecture, Pali
# chanting). --estimate measures these to justify the output assumption.
OUT_EXAMPLES = [
    '{"n":1,"ct":"teaching","dr":3,"ev":3,"q":2,"es":2,"lv":1,"ol":"en","tz":"如何与困难的情绪相处","te":"Meeting Difficult Emotions",'
    '"tc":["thich-nhat-hanh"],"tp":["mindfulness","anger","emotions"],"pr":["anapanasati"]}',
    '{"n":2,"ct":"commentary","dr":3,"ev":3,"q":3,"es":3,"lv":2,"ol":"zh","tz":"金刚经讲记 第十二讲","te":"Lectures on '
    'the Diamond Sutra, Part 12","tc":["sheng-yen"],"tx":["diamond-sutra"],"tp":["emptiness","non-attachment",'
    '"bodhisattva-path"],"sr":"金剛經講記","sp":12}',
    '{"n":3,"ct":"chanting","dr":3,"ev":3,"q":2,"es":1,"lv":0,"ol":"pi","tz":"晚课诵经","te":"Evening Chanting",'
    '"tp":["triple-gem","impermanence"]}',
]
OUT_MARGIN = 1.5    # chars-based counts undercount JSON punctuation and short keys; tokenizers differ


def assumed_out_tokens() -> int:
    m = statistics.mean(lv.est_tokens_script(x) for x in OUT_EXAMPLES)
    return int(math.ceil(m * OUT_MARGIN / 10) * 10)


def rid(pv: str, user: str) -> str:
    """Request id = hash of prompt version + request text. Vertex output lines carry no id but echo the request,
    so the id is recomputed from the echoed text; Anthropic echoes it as custom_id."""
    return "r" + hashlib.sha1(f"{pv}\n{user}".encode("utf-8")).hexdigest()[:24]


def ab_pv(model: str) -> str:
    return f"{PROMPT_VERSION}-ab-{model}"


# ---------------------------------------------------------------- provider adapters

@dataclass
class Reply:
    """One result line, provider-neutral. usage keys: in (uncached input), cache_w, cache_r, out (incl. thinking)."""
    custom_id: str | None
    ok: bool
    text: str = ""
    usage: dict = field(default_factory=dict)
    stop: str | None = None
    model: str | None = None
    error: str | None = None


@dataclass
class Prices:
    pin: float
    pout: float
    cwx: float = 1.0
    crx: float = 1.0

    def usd(self, u: dict) -> float:
        return (u.get("in", 0) * self.pin + u.get("cache_w", 0) * self.pin * self.cwx
                + u.get("cache_r", 0) * self.pin * self.crx + u.get("out", 0) * self.pout) / 1e6

    def worst(self, est_in: int, max_tokens: int, in_x: float = WORST_IN_X) -> float:
        return (est_in * in_x * self.pin + max_tokens * self.pout) / 1e6

    def expected(self, est_in: int, n_videos: int, out_per_video: int) -> float:
        return (est_in * self.pin + n_videos * out_per_video * self.pout) / 1e6


class Provider:
    name = "?"
    default_model = ""
    price_table: dict = {}
    cache_write_x = 1.0
    max_batch_requests = 2000
    max_batch_bytes = 200_000_000

    def __init__(self, args=None):
        self.args = args

    def prices(self, model: str) -> Prices | None:
        p = self.price_table.get(model)
        return Prices(p[0], p[1], self.cache_write_x, p[2]) if p else None

    def extra_in_tokens(self) -> int:
        """Input tokens each request carries besides system + user (e.g. a response schema)."""
        return 0

    def body(self, custom_id: str, system: str, user: str, max_tokens: int, model: str) -> dict:
        raise NotImplementedError

    def submit(self, bodies: list[dict], model: str, tag: str) -> tuple[str, str]:
        """Create a batch. Returns (batch_id, status)."""
        raise NotImplementedError

    def poll(self, batch_id: str) -> tuple[bool, str, dict]:
        """Returns (ended, status text, info passed on to download)."""
        raise NotImplementedError

    def download(self, batch_id: str, info: dict, dest: Path) -> Path:
        raise NotImplementedError

    def parse(self, rec: dict, pv: str) -> Reply:
        """One line of the provider's results file -> Reply."""
        raise NotImplementedError

    def times(self, info: dict) -> tuple[str | None, str | None]:
        """(started, ended) as the provider reports them in the poll info, when it does."""
        return None, None

    def job_info(self, info: dict) -> dict:
        """The parts of the poll info worth keeping (counts, error) for --measure-report."""
        return {}


def is_quota(e: Exception) -> bool:
    """429 / quota / queue-full errors: not a failure, try again later."""
    return getattr(e, "status", None) == 429 or bool(
        re.search(r"RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests", str(e), re.I))


class AnthropicBatches(Provider):
    """Claude Message Batches (REST via urllib). Shapes from FashionTube's label_batch.py and anthropic-sdk 2.6.0."""
    name = "anthropic"
    default_model = "claude-haiku-5-5"
    price_table = ANTHROPIC_PRICES
    cache_write_x = 1.25
    URL = "https://api.anthropic.com/v1/messages/batches"
    VERSION = "2026-10-21"              # what anthropic-sdk-python 2.6.0 sends

    def _headers(self, **extra) -> dict:
        key = os.environ.get("ANTHROPIC_API_KEY", "").strip()
        if not key:
            sys.exit("ANTHROPIC_API_KEY is not set")
        return {"x-api-key": key, "anthropic-version": self.VERSION, "content-type": "application/json", **extra}

    def _get(self, url: str, dest: Path | None = None, timeout: float = 120):
        req = urllib.request.Request(url, headers=self._headers(**({"accept": "application/binary"} if dest else {})))
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if dest is None:
                    return json.loads(r.read().decode("utf-8"))
                tmp = dest.with_name(dest.name + ".part")
                with tmp.open("wb") as f:
                    shutil.copyfileobj(r, f, 1 << 20)
                tmp.replace(dest)
                return dest
        except urllib.error.HTTPError as e:
            raise llm.LLMError(f"GET {url}: HTTP {e.code}: {llm._read_error_body(e)[:400]}", status=e.code) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise llm.LLMError(f"GET {url}: {e}", retryable=True) from None

    def body(self, custom_id, system, user, max_tokens, model):
        return {"custom_id": custom_id, "params": {
            "model": model, "max_tokens": max_tokens,
            "system": [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
            "thinking": {"type": "disabled"}, "output_config": {"effort": "low"},
            "messages": [{"role": "user", "content": user}]}}

    def submit(self, bodies, model, tag):
        b = llm.post_json(self.URL, self._headers(), {"requests": bodies}, label="batches.create", timeout=600,
                          max_retries=0)    # never retried: a lost response could mean a second, paid batch
        return b["id"], b.get("processing_status") or "?"

    def poll(self, batch_id):
        b = self._get(f"{self.URL}/{batch_id}")
        st = b.get("processing_status") or "?"
        return st == "ended" and bool(b.get("results_url")), f"{st} {json.dumps(b.get('request_counts') or {})}", b

    def download(self, batch_id, info, dest):
        return self._get(info["results_url"], dest, timeout=900)

    def parse(self, rec, pv):
        res = rec.get("result") or {}
        if res.get("type") != "succeeded":
            err = ((res.get("error") or {}).get("error") or {}).get("message", "")
            return Reply(rec.get("custom_id"), False, error=f"{res.get('type')}: {err}"[:300])
        msg = res.get("message") or {}
        u = msg.get("usage") or {}
        return Reply(rec.get("custom_id"), True,
                     text="".join(b.get("text", "") for b in msg.get("content") or [] if b.get("type") == "text"),
                     usage={"in": int(u.get("input_tokens") or 0), "cache_w": int(u.get("cache_creation_input_tokens") or 0),
                            "cache_r": int(u.get("cache_read_input_tokens") or 0), "out": int(u.get("output_tokens") or 0)},
                     stop=msg.get("stop_reason"), model=msg.get("model"))

    def times(self, info):
        return None, info.get("ended_at")

    def job_info(self, info):
        return {"request_counts": info.get("request_counts"), "created_at": info.get("created_at")}


class VertexBatches(Provider):
    """Vertex AI batch prediction for Gemini via Cloud Storage (REST via urllib).
    Input line {"request": GenerateContentRequest}; output line {"status", "processed_time", "request", "response"}
    (docs: batch-prediction-from-cloud-storage). No id field exists, so the id is rid() of the echoed request text."""
    name = "vertex"
    default_model = "gemini-3.1-flash-lite"   # 2.5 returns 404 on this project (2026-11-12)
    price_table = VERTEX_PRICES
    max_batch_requests = 20000          # docs: up to 200,000 requests and 1 GB per job
    max_batch_bytes = 900_000_000
    TERMINAL = {"JOB_STATE_SUCCEEDED", "JOB_STATE_PARTIALLY_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED",
                "JOB_STATE_EXPIRED"}
    GCS = "https://storage.googleapis.com"

    def __init__(self, args=None):
        super().__init__(args)
        a = args or argparse.Namespace()
        self.project = getattr(a, "gcp_project", None) or os.environ.get("DHARMATUBE_GCP_PROJECT", "").strip() or None
        self.bucket = getattr(a, "gcs_bucket", None) or os.environ.get("DHARMATUBE_GCS_BUCKET", "").strip() or None
        self.location = getattr(a, "location", None) or "global"
        self._tok: str | None = None

    @property
    def host(self) -> str:
        return "https://aiplatform.googleapis.com" if self.location == "global" else \
            f"https://{self.location}-aiplatform.googleapis.com"

    def _need_config(self):
        miss = [x for x, v in (("--gcp-project / DHARMATUBE_GCP_PROJECT", self.project),
                               ("--gcs-bucket / DHARMATUBE_GCS_BUCKET", self.bucket)) if not v]
        if miss:
            sys.exit("vertex needs " + " and ".join(miss))

    def _token(self) -> str:
        if self._tok:
            return self._tok
        t = os.environ.get("GOOGLE_ACCESS_TOKEN", "").strip()
        if not t:
            if not shutil.which("gcloud"):
                sys.exit("no Google access token: set GOOGLE_ACCESS_TOKEN, or install the gcloud CLI and run "
                         "`gcloud auth login` (see docs/LABELS.md, Vertex setup)")
            r = None
            for attempt in range(5):                # gcloud sometimes hangs; one hang must not kill a long run
                try:
                    r = subprocess.run(["gcloud", "auth", "print-access-token"], capture_output=True, text=True,
                                       timeout=60)
                    break
                except subprocess.TimeoutExpired:
                    time.sleep(10 * (attempt + 1))
            if r is None:
                sys.exit("`gcloud auth print-access-token` timed out 5 times; check the network and gcloud")
            t = r.stdout.strip()
            if r.returncode != 0 or not t:
                sys.exit("`gcloud auth print-access-token` failed (exit %d); run `gcloud auth login` first"
                         % r.returncode)            # stderr is not echoed: it can contain account details
        self._tok = t
        return t

    def _http(self, method: str, url: str, data: bytes | None = None, ctype: str | None = None,
              dest: Path | None = None, timeout: float = 300):
        headers = {"Authorization": f"Bearer {self._token()}"}
        if ctype:
            headers["Content-Type"] = ctype
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if dest is not None:
                    with dest.open("ab") as f:
                        shutil.copyfileobj(r, f, 1 << 20)
                    return dest
                body = r.read().decode("utf-8")
                return json.loads(body) if body.strip() else {}
        except urllib.error.HTTPError as e:
            msg = llm._read_error_body(e)[:500].replace(self._tok or "\0", "***")
            raise llm.LLMError(f"{method} {url.split('?')[0]}: HTTP {e.code}: {msg}", status=e.code) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise llm.LLMError(f"{method} {url.split('?')[0]}: {e}", retryable=True) from None

    def extra_in_tokens(self) -> int:
        return lv.est_tokens(json.dumps(RESPONSE_SCHEMA, separators=(",", ":")))

    @staticmethod
    def generation_config(model: str, max_tokens: int) -> dict:
        g = {"maxOutputTokens": max_tokens, "responseMimeType": "application/json", "responseSchema": RESPONSE_SCHEMA}
        if model.startswith("gemini-2.5"):
            g["temperature"] = 0.2
            g["thinkingConfig"] = {"thinkingBudget": 0}          # docs: 0 turns thinking off on 2.5 Flash-Lite
        elif model.startswith("gemini-3"):
            g["thinkingConfig"] = {"thinkingLevel": "MINIMAL"}    # docs: lowest level; thinking_budget deprecated
        return g                                                  # (temperature left at the Gemini 3 default)

    def body(self, custom_id, system, user, max_tokens, model):
        return {"request": {"systemInstruction": {"parts": [{"text": system}]},
                            "contents": [{"role": "user", "parts": [{"text": user}]}],
                            "generationConfig": self.generation_config(model, max_tokens)}}

    def submit(self, bodies, model, tag):
        self._need_config()
        tag = re.sub(r"[^a-z0-9-]+", "-", tag.lower()).strip("-")[:100]
        obj = f"dharmatube/batch-in/{tag}.jsonl"
        data = ("\n".join(json.dumps(b, ensure_ascii=False, separators=(",", ":")) for b in bodies) + "\n").encode("utf-8")
        try:
            self._http("POST", f"{self.GCS}/upload/storage/v1/b/{self.bucket}/o?uploadType=media&name="
                       f"{urllib.parse.quote(obj, safe='')}", data, "application/jsonl", timeout=900)
        except llm.LLMError as e:
            e.no_job = True             # the upload failed: no job can exist, safe to try again
            raise
        job = self._http("POST", f"{self.host}/v1/projects/{self.project}/locations/{self.location}/batchPredictionJobs",
                         json.dumps({"displayName": f"dharmatube-{tag}", "model": f"publishers/google/models/{model}",
                                     "inputConfig": {"instancesFormat": "jsonl",
                                                     "gcsSource": {"uris": [f"gs://{self.bucket}/{obj}"]}},
                                     "outputConfig": {"predictionsFormat": "jsonl", "gcsDestination": {
                                         "outputUriPrefix": f"gs://{self.bucket}/dharmatube/batch-out/{tag}/"}}}).encode(),
                         "application/json")
        return job["name"], job.get("state") or "?"

    def poll(self, batch_id):
        job = self._http("GET", f"{self.host}/v1/{batch_id}")
        st = job.get("state") or "?"
        extra = json.dumps(job.get("completionStats") or {})
        if job.get("error"):
            extra += " error: " + str((job["error"] or {}).get("message", ""))[:300]
        return st in self.TERMINAL, f"{st} {extra}", job

    def download(self, batch_id, info, dest):
        out = (info.get("outputInfo") or {}).get("gcsOutputDirectory") or \
            ((info.get("outputConfig") or {}).get("gcsDestination") or {}).get("outputUriPrefix") or ""
        m = re.match(r"gs://([^/]+)/(.*)", out)
        if not m:
            raise llm.LLMError(f"{batch_id}: no Cloud Storage output location in the job")
        bucket, prefix = m.group(1), m.group(2)
        names, token = [], None
        while True:
            q = f"prefix={urllib.parse.quote(prefix, safe='')}" + (f"&pageToken={urllib.parse.quote(token)}" if token else "")
            page = self._http("GET", f"{self.GCS}/storage/v1/b/{bucket}/o?{q}")
            names += [i["name"] for i in page.get("items") or [] if i["name"].endswith(".jsonl")]
            token = page.get("nextPageToken")
            if not token:
                break
        tmp = dest.with_name(dest.name + ".part")
        tmp.write_bytes(b"")
        for n in sorted(names):
            self._http("GET", f"{self.GCS}/storage/v1/b/{bucket}/o/{urllib.parse.quote(n, safe='')}?alt=media",
                       dest=tmp, timeout=900)
            with tmp.open("ab") as f:
                f.write(b"\n")
        tmp.replace(dest)
        return dest

    def parse(self, rec, pv):
        req = rec.get("request") or {}
        try:
            user = req["contents"][0]["parts"][0]["text"]
        except (KeyError, IndexError, TypeError):
            user = None
        cid = rid(pv, user) if user is not None else None
        resp = rec.get("response") or {}
        cands = resp.get("candidates") or []
        if rec.get("status") or not cands:
            return Reply(cid, False, error=str(rec.get("status") or "no candidates in response")[:300])
        c0 = cands[0]
        text = "".join(p.get("text", "") for p in (c0.get("content") or {}).get("parts") or [] if not p.get("thought"))
        u = resp.get("usageMetadata") or {}
        cached = int(u.get("cachedContentTokenCount") or 0)
        think = int(u.get("thoughtsTokenCount") or 0)
        return Reply(cid, True, text=text,
                     usage={"in": max(0, int(u.get("promptTokenCount") or 0) - cached), "cache_w": 0, "cache_r": cached,
                            "out": int(u.get("candidatesTokenCount") or 0) + think, "think": think},
                     stop=c0.get("finishReason"), model=resp.get("modelVersion"))

    def times(self, info):
        return info.get("startTime"), info.get("endTime")

    def job_info(self, info):
        return {k: info.get(k) for k in ("state", "createTime", "startTime", "endTime", "completionStats", "error")
                if info.get(k) is not None}


PROVIDERS = {"vertex": VertexBatches, "anthropic": AnthropicBatches}


def resolve_prices(args, prov: Provider, model: str, need: bool) -> Prices | None:
    p = prov.prices(model)
    pin = args.price_in if args.price_in is not None else (p.pin if p else None)
    pout = args.price_out if args.price_out is not None else (p.pout if p else None)
    if pin is None or pout is None:
        if need:
            sys.exit(f"no prices known for {prov.name}:{model}: pass --price-in and --price-out (USD per 1M, batch)")
        return None
    return Prices(pin, pout, args.cache_write_x if args.cache_write_x is not None else prov.cache_write_x,
                  args.cache_read_x if args.cache_read_x is not None else (p.crx if p else 1.0))


# ---------------------------------------------------------------- db

def connect_ro(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=30)
    con.row_factory = sqlite3.Row
    return con


BATCHES_DDL = """CREATE {temp}TABLE label_batches (
        batch_id TEXT PRIMARY KEY, provider TEXT, pv TEXT, model TEXT, created_at TEXT, n_requests INTEGER,
        n_videos INTEGER, est_usd REAL, worst_usd REAL, status TEXT, requests_file TEXT, results_file TEXT,
        collected_at TEXT, cost REAL, in_tok INTEGER, cache_w INTEGER, cache_r INTEGER, out_tok INTEGER,
        ok INTEGER, invalid INTEGER, failed INTEGER)"""
REQS_DDL = "CREATE {temp}TABLE label_batch_reqs (custom_id TEXT PRIMARY KEY, batch_id TEXT, video_ids TEXT)"
EVENTS_DDL = "CREATE {temp}TABLE label_events (at TEXT, source TEXT, batch_id TEXT, kind TEXT, detail TEXT)"
# Added 2026-11-17 (ALTER TABLE on first use, nullable, so rows from before keep working):
#   label_batches.kind       'measure' | 'run' (label_run.py) | 'ab' | 'submit' ; NULL for older rows
#   label_batches.started_at / ended_at   the provider's own job times (speed in --measure-report)
#   label_batches.job_info   JSON: completion counts and job error from the last poll
#   label_batches.checked    label_run.py: 1 = passed its stop checks, -1 = stopped the run
#   label_batch_reqs.*       per request: estimate at submit, usage / cost / finish reason / state at collect
BATCH_COLS = {"kind": "TEXT", "started_at": "TEXT", "ended_at": "TEXT", "job_info": "TEXT", "checked": "INTEGER"}
REQ_COLS = {"est_in": "INTEGER", "max_tokens": "INTEGER", "state": "TEXT", "in_tok": "INTEGER", "cache_r": "INTEGER",
            "out_tok": "INTEGER", "think_tok": "INTEGER", "cost": "REAL", "stop": "TEXT", "error": "TEXT"}


def _exists(con, name: str, kind: str = "table") -> bool:
    """In main or temp: label_run.py --dry-run shadows the batch tables with temp copies on a read-only connection."""
    return con.execute("SELECT 1 FROM sqlite_temp_master WHERE type=? AND name=? UNION ALL "
                       "SELECT 1 FROM sqlite_master WHERE type=? AND name=?", (kind, name, kind, name)).fetchone() is not None


def _cols(con, table: str) -> set[str]:
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}     # temp first, like every unqualified name


def migrate(con) -> None:
    lv.migrate(con)
    for name, ddl in (("label_batches", BATCHES_DDL), ("label_batch_reqs", REQS_DDL), ("label_events", EVENTS_DDL)):
        if not _exists(con, name):
            con.execute(ddl.format(temp=""))
    for table, cols in (("label_batches", BATCH_COLS), ("label_batch_reqs", REQ_COLS)):
        have = _cols(con, table)
        for c, t in cols.items():
            if c not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {c} {t}")
    if not _exists(con, "idx_label_batch_reqs_batch", "index") and con.execute(
            "SELECT 1 FROM sqlite_temp_master WHERE name='label_batch_reqs'").fetchone() is None:
        con.execute("CREATE INDEX idx_label_batch_reqs_batch ON label_batch_reqs(batch_id)")
    con.commit()


def event(con, source: str, batch_id: str | None, kind: str, detail: str) -> None:
    """A row in label_events (submit/poll errors, label_run.py decisions); --measure-report lists them."""
    if _exists(con, "label_events"):
        con.execute("INSERT INTO label_events (at, source, batch_id, kind, detail) VALUES (?,?,?,?,?)",
                    (dtdb.now_iso(), source, batch_id, kind, llm.scrub(detail)[:1000]))
        con.commit()


def spent_usd(con) -> float:
    """Actual cost of every collected batch (all prompt versions): what label_run.py's cumulative fence counts."""
    if not _exists(con, "label_batches"):
        return 0.0
    return float(con.execute("SELECT COALESCE(SUM(cost),0) FROM label_batches WHERE collected_at IS NOT NULL").fetchone()[0])


def pending_ids(con, pv: str) -> set[str]:
    if not _exists(con, "label_batch_reqs"):
        return set()
    out: set[str] = set()
    for (ids,) in con.execute("""SELECT r.video_ids FROM label_batch_reqs r JOIN label_batches b USING(batch_id)
                                 WHERE b.pv=? AND b.collected_at IS NULL""", (pv,)):
        out.update(json.loads(ids))
    return out


def inflight_worst(con) -> tuple[int, float]:
    if not _exists(con, "label_batches"):
        return 0, 0.0
    n, w = con.execute("""SELECT COUNT(*), COALESCE(SUM(worst_usd),0) FROM label_batches
                          WHERE collected_at IS NULL""").fetchone()
    return n, float(w)


def layer_sql(layers: list[str] | None) -> str:
    return f" AND c.layer IN ({','.join(repr(x) for x in layers)})" if layers else ""


def todo_ids(con, pv: str, limit: int, layers: list[str] | None, retry_errors: bool) -> list[str]:
    skip = pending_ids(con, pv)
    sql = (f"SELECT v.video_id FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id "
           f"WHERE {lv.ELIGIBLE} AND {lv.not_done_sql(con, retry_errors)}{layer_sql(layers)} ORDER BY {TODO_ORDER}")
    out = []
    for (vid,) in con.execute(sql, {"pv": pv}):
        if vid not in skip:
            out.append(vid)
            if len(out) >= limit:
                break
    return out


def sample_ids(con, n: int, seed: int) -> list[str]:
    """Stratified sample (label_videos.build_sample, in memory), ordered by channel so requests pack like a real run."""
    ids, _ = lv.build_sample(con, n, seed)
    pos = {}
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        for vid, ch, pub in con.execute(f"SELECT video_id, channel_id, published_at FROM videos WHERE video_id IN "
                                        f"({','.join('?' * len(chunk))})", chunk):
            pos[vid] = (ch or "", "~" if pub is None else pub)
    return sorted(ids, key=lambda v: (pos.get(v, ("", ""))[0], [-ord(c) for c in pos.get(v, ("", ""))[1]]))


# ---------------------------------------------------------------- measuring batch (plan 2026-11-17 §1.1)

def lang_buckets(counts: dict[str, int], min_share: float = OTHER_SHARE) -> dict[str, str]:
    """Language -> itself, or OTHER when it has less than min_share of all the videos counted."""
    total = sum(counts.values())
    return {k: (k if total and n >= min_share * total else OTHER) for k, n in counts.items()}


def apportion(weights: dict, total: int, mins: dict | None = None, caps: dict | None = None) -> dict:
    """Split `total` slots in proportion to weights (largest remainder), each key at least mins[k] and at most
    caps[k]. Keys pinned at a minimum or cap are set aside and the rest re-split until nothing more is pinned."""
    mins, caps = mins or {}, caps or {}
    keys = sorted(k for k in weights if weights[k] > 0)
    cap = {k: caps.get(k, math.inf) for k in keys}
    lo = {k: min(mins.get(k, 0), cap[k]) for k in keys}
    fixed: dict = {}
    while True:
        free = [k for k in keys if k not in fixed]
        left = total - sum(fixed.values())
        w = sum(weights[k] for k in free)
        if not free or left <= 0:
            break
        pin = {}
        for k in free:
            q = left * weights[k] / w
            if q < lo[k]:
                pin[k] = lo[k]
            elif q > cap[k]:
                pin[k] = cap[k]
        if not pin:
            break
        fixed.update(pin)
    out = {k: 0 for k in weights}
    out.update(fixed)
    free = [k for k in keys if k not in fixed]
    left = max(0, total - sum(fixed.values()))
    if free:
        w = sum(weights[k] for k in free)
        q = {k: left * weights[k] / w for k in free}
        give = {k: int(q[k]) for k in free}
        for k in sorted(free, key=lambda k: (-(q[k] - give[k]), k))[:left - sum(give.values())]:
            give[k] += 1
        for k in free:
            out[k] = max(give[k], lo[k])
    return out


def channel_counts(con, pv: str, layers: list[str] | None, retry_errors: bool) -> dict[str, list]:
    """channel_id -> [channel language, layer, videos still to label] (videos in uncollected batches left out)."""
    out = {r[0]: [r[1], r[2], r[3]] for r in con.execute(
        f"""SELECT v.channel_id, COALESCE(NULLIF(TRIM(c.language),''),'?'), COALESCE(c.layer,'?'), COUNT(*)
            FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id
            WHERE {lv.ELIGIBLE} AND {lv.not_done_sql(con, retry_errors)}{layer_sql(layers)} GROUP BY v.channel_id""",
        {"pv": pv})}
    skip = list(pending_ids(con, pv))
    for i in range(0, len(skip), 500):
        chunk = skip[i:i + 500]
        for (cid,) in con.execute(f"SELECT channel_id FROM videos WHERE video_id IN ({','.join('?' * len(chunk))})", chunk):
            if cid in out:
                out[cid][2] -= 1
    return {k: v for k, v in out.items() if v[2] > 0}


def channel_todo(con, cid: str, pv: str, retry_errors: bool, skip: set) -> list[str]:
    """One channel's videos still to label, in the order todo_ids (the real run) takes them."""
    return [r[0] for r in con.execute(
        f"SELECT v.video_id FROM videos v WHERE v.channel_id=:cid AND {lv.ELIGIBLE} AND "
        f"{lv.not_done_sql(con, retry_errors)} ORDER BY v.published_at DESC, v.video_id", {"pv": pv, "cid": cid})
        if r[0] not in skip]


def measure_ids(con, pv: str, n_channels: int, per_channel: int, seed: int, layers: list[str] | None = None,
                retry_errors: bool = False, per_request: int = PER_REQUEST) -> tuple[list[str], dict]:
    """The measuring batch. n_channels slots over (language bucket x layer): first over buckets in proportion to the
    videos still to label (each bucket >= 1 so every language gets a price, OTHER >= OTHER_MIN_CHANNELS, never more
    than the bucket has channels), then within a bucket over layers the same way. Inside a stratum channels are
    drawn without replacement, weighted by their video count (Efraimidis-Spirakis keys, one seeded RNG); each gives
    per_channel consecutive videos of its real-run order from a random start. A channel with fewer gives what it
    has and the next drawn channel of the same stratum tops up. Returns (ids in the real run's order, info)."""
    chans = channel_counts(con, pv, layers, retry_errors)
    lang_n: Counter = Counter()
    for lang, _, n in chans.values():
        lang_n[lang] += n
    bucket = lang_buckets(lang_n)
    strata: dict[tuple, list] = defaultdict(list)
    for cid in sorted(chans):
        lang, layer, n = chans[cid]
        strata[(bucket[lang], layer)].append((cid, n))
    b_videos: Counter = Counter()
    b_chans: Counter = Counter()
    for (b, _), cs in strata.items():
        b_videos[b] += sum(n for _, n in cs)
        b_chans[b] += len(cs)
    b_alloc = apportion(dict(b_videos), n_channels, {b: OTHER_MIN_CHANNELS if b == OTHER else 1 for b in b_videos},
                        dict(b_chans))
    alloc: dict = {}
    for b, k in b_alloc.items():
        keys = [s for s in strata if s[0] == b]
        alloc.update(apportion({s: sum(n for _, n in strata[s]) for s in keys}, k, None,
                               {s: len(strata[s]) for s in keys}))
    rng = random.Random(seed)
    skip = pending_ids(con, pv)
    picked: dict[str, list[str]] = {}
    info: dict = {}
    for s in sorted(strata):
        cs = strata[s]
        keyed = sorted(((math.log(1.0 - rng.random()) / n, cid) for cid, n in cs), reverse=True)
        need = alloc.get(s, 0) * per_channel
        got_v = got_c = 0
        for _, cid in keyed:
            if need <= 0:
                break
            vids = channel_todo(con, cid, pv, retry_errors, skip)
            if not vids:
                continue
            take = min(len(vids), per_channel, -(-need // per_request) * per_request)
            off = rng.randint(0, len(vids) - take)
            picked[cid] = vids[off:off + take]
            need -= take
            got_v += take
            got_c += 1
        info[s] = {"slots": alloc.get(s, 0), "channels": got_c, "videos": got_v, "short": max(0, need),
                   "available": sum(n for _, n in cs), "n_channels": len(cs)}
    order: list[str] = []
    if picked:
        order = [r[0] for r in con.execute(
            f"SELECT channel_id FROM channels WHERE channel_id IN ({','.join('?' * len(picked))}) "
            f"ORDER BY {dtdb.channel_priority_sql()}, channel_id", list(picked))]
        order += sorted(set(picked) - set(order))
    ids = [v for cid in order for v in picked[cid]]
    others = sorted((x for x in lang_n if bucket[x] == OTHER), key=lambda x: -lang_n[x])
    return ids, {"strata": info, "to_label": sum(lang_n.values()), "other_langs": others,
                 "bucket_videos": dict(b_videos), "channels": len(picked)}


def print_measure_table(info: dict) -> None:
    st = info["strata"]
    layers = [x for x in LAYERS if any(lay == x for _, lay in st)] + sorted({lay for _, lay in st} - set(LAYERS))
    bv = info["bucket_videos"]
    rows = sorted(bv, key=lambda b: (b == OTHER, -bv[b]))
    hdr = f"{'language':<9} {'to label':>9} {'share':>6} | " + " | ".join(f"{x:>13}" for x in layers) + \
          f" | {'videos':>7} {'ch':>4} {'v-share':>7}"
    print("measuring batch: videos (channels) per channel language x layer; v-share = share of the batch")
    print(hdr + "\n" + "-" * len(hdr))
    tot_v = sum(v["videos"] for v in st.values()) or 1
    col: Counter = Counter()
    for b in rows:
        cells, vv, cc = [], 0, 0
        for x in layers:
            c = st.get((b, x))
            v, ch = (c["videos"], c["channels"]) if c else (0, 0)
            cells.append(f"{f'{v:,} ({ch})' if v else '-':>13}")
            vv, cc = vv + v, cc + ch
            col[x] += v
        print(f"{b:<9} {bv[b]:>9,} {bv[b] / max(1, info['to_label']):>6.1%} | " + " | ".join(cells)
              + f" | {vv:>7,} {cc:>4} {vv / tot_v:>7.1%}")
    print("-" * len(hdr))
    print(f"{'total':<9} {info['to_label']:>9,} {'':>6} | " + " | ".join(f"{col[x]:>13,}" for x in layers)
          + f" | {tot_v:>7,} {info['channels']:>4}")
    short = sum(v["short"] for v in st.values())
    if info["other_langs"]:
        print(f"other = {', '.join(info['other_langs'])}")
    if short:
        print(f"note: {short:,} videos short of the slots (strata with too few channels/videos)")


# ---------------------------------------------------------------- requests (provider-neutral)

def shared_desc_lines(parts: list) -> dict[str, list[str]]:
    """Description lines (links, monastery address, hashtags) that every video of a channel in this request has.
    They are written once on the channel line instead of once per video. Lossless: only lines all of them share."""
    by: dict[str, list[list[str]]] = defaultdict(list)
    for s in parts:
        d = s.slots["description"]
        by[s.row["channel_id"] or s.slots["channel_name"]].append(
            [x.strip() for x in d.split("\n") if len(x.strip()) >= 4] if d != "(none)" else [])
    out = {}
    for key, descs in by.items():
        if len(descs) >= 2:
            common = set(descs[0]).intersection(*map(set, descs[1:]))
            out[key] = [x for x in dict.fromkeys(descs[0]) if x in common]
    return out


def build_request(ctx: lv.Ctx, prompt: lv.Prompt, ids: list[str], max_out: int) -> dict | None:
    """One request for up to PER_REQUEST videos: {user, max_tokens, video_ids, est_in, est_in4, layers, has_tr}.
    The system prompt is prompt.system for every request. None when no video could be built."""
    parts = [s for s in (lv.build_slots(ctx, v) for v in ids) if s is not None]
    if not parts:
        return None
    chans: dict[str, int] = {}
    chan_lines, gl, vlines = [], {}, []
    shared = shared_desc_lines(parts)
    for i, s in enumerate(parts, 1):
        sl = s.slots
        key = s.row["channel_id"] or sl["channel_name"]
        if key not in chans:
            chans[key] = len(chans) + 1
            chan_lines.append(f"c{chans[key]}: {sl['channel_name']} | tradition {sl['tradition']} | school "
                              f"{sl['school_name']} ({sl['category']}) | channel type {sl['content_name']} | "
                              f"band {sl['band']} | region {sl['region']} | lang {sl['language']}")
            if shared.get(key):
                chan_lines.append("  in every description below: " + " / ".join(shared[key]))
        for h in s.hints:
            gl.setdefault((h["kind"], h["slug"]), h)
        o = {"n": i, "c": chans[key], "pub": sl["published"], "dur": sl["duration"]}
        if sl["declared_lang"] != "not set":
            o["al"] = sl["declared_lang"]
        o["title"] = sl["title"]
        desc = sl["description"] if sl["description"] != "(none)" else ""
        if shared.get(key):
            drop = set(shared[key])
            desc = re.sub(r"\n{3,}", "\n\n", "\n".join(x for x in desc.split("\n") if x.strip() not in drop)).strip()
        if desc:
            o["desc"] = desc
        if sl["transcript"]:
            o["tr"], o["transcript"] = sl["transcript_info"], sl["transcript"]
        vlines.append(json.dumps(o, ensure_ascii=False, separators=(",", ":")))
    glossary = "\n".join(lv.glossary_line(h) for h in list(gl.values())[:GLOSSARY_MAX]) or "(none)"
    user = prompt.render({"channels": "\n".join(chan_lines), "glossary": glossary, "count": len(parts),
                          "videos": "\n".join(vlines)})
    text = prompt.system + user
    return {"user": user, "max_tokens": len(parts) * max_out, "video_ids": [s.vid for s in parts],
            "est_in": lv.est_tokens_script(text), "est_in4": lv.est_tokens(text),
            "layers": [s.row["layer"] for s in parts], "has_tr": sum(1 for s in parts if s.meta.get("transcript_lang"))}


# ---------------------------------------------------------------- replies (provider-neutral)

def parse_reply(text: str) -> tuple[dict[int, dict], dict]:
    """Every complete JSON object with an "n" in the reply, wherever it sits (array, lines, code fence, pretty
    printed, cut off by the output limit). Returns (objects by n, unparseable fragments by n or None)."""
    got: dict[int, dict] = {}
    bad: dict = defaultdict(list)
    dec = json.JSONDecoder()

    def num(v):
        if isinstance(v, bool):
            return None
        if isinstance(v, int):
            return v
        return int(v) if isinstance(v, str) and v.strip().isdigit() else None

    def take(o):
        if isinstance(o, dict):
            if num(o.get("n")) is not None:
                got.setdefault(num(o["n"]), o)
            else:                                   # a wrapper object: look inside
                for v in o.values():
                    take(v)
        elif isinstance(o, list):
            for x in o:
                take(x)

    t, i = text or "", 0
    while (j := t.find("{", i)) >= 0:
        try:
            o, end = dec.raw_decode(t, j)
        except ValueError:
            k = t.find("{", j + 1)
            frag = t[j:k if k >= 0 else len(t)].strip().rstrip(",[]` \n")
            m = re.search(r'"n"\s*:\s*"?(\d+)', frag)
            bad[int(m.group(1)) if m else None].append(frag[:2000])
            if k < 0:
                break
            i = k
            continue
        take(o)
        i = end
    return got, bad


def _flag(v):
    if v in (None, 0, False, "", "0", "false"):
        return False
    if v in (1, True, "1", "true"):
        return True
    return v                                  # anything else: validate_label reports it


def expand(obj: dict, title: str) -> tuple[dict, list[str], list[str]]:
    """Short keys -> v1 field names. Fills defaults for left-out keys. Returns (full, errors, copied titles)."""
    full = {SHORT[k]: v for k, v in obj.items() if k in SHORT and v not in (None, "", [])}   # "" / null = left out
    full["is_commercial"] = _flag(obj.get("cm"))
    full["restricted"] = _flag(obj.get("rs"))
    for k in lv.LIST_FIELDS:
        full.setdefault(k, [])
    full.setdefault("series", None)
    full.setdefault("series_part", None)
    errs, copied = [], []
    t = re.sub(r"\s+", " ", title or "").strip()
    letters = [ch for ch in t if ch.isalpha()]
    if "title_zh" not in full:
        if re.search(r"[぀-ヿ가-힯]", t):
            errs.append("tz left out but the title is Japanese or Korean")
        full["title_zh"] = t
        copied.append("title_zh")
    if "title_en" not in full:
        if letters and sum(1 for ch in letters if ord(ch) > 0x24F) > 0.3 * len(letters):
            errs.append("te left out but the title is not English")
        full["title_en"] = t
        copied.append("title_en")
    return full, errs, copied


def store_reply(con, pv: str, model: str, vids: list[str], text: str, usage: dict, stop: str | None,
                glossary, ref: str) -> Counter:
    got, bad = parse_reply(text)
    titles = {r[0]: r[1] for r in con.execute(
        f"SELECT video_id, title FROM videos WHERE video_id IN ({','.join('?' * len(vids))})", vids)}
    n = max(1, len(vids))
    share_in = sum(int(usage.get(k) or 0) for k in ("in", "cache_w", "cache_r")) // n
    share_out = int(usage.get("out") or 0) // n
    stray = " | ".join(bad.get(None, []))
    c: Counter = Counter()
    for i, vid in enumerate(vids, 1):
        obj = got.get(i)
        label, notes, meta = None, {}, {"ref": ref, "n": i}
        if obj is None:
            if i in bad:
                err, raw = f"reply object is not valid JSON (stop={stop})", " | ".join(bad[i])
            else:
                err, raw = f"missing in reply (stop={stop})", stray
        else:
            full, errs, copied = expand(obj, titles.get(vid) or "")
            label, verrs, notes = lv.validate_label(full, glossary, summaries=False)
            errs += verrs
            if errs:
                label = None
            err, raw = "; ".join(errs), json.dumps(obj, ensure_ascii=False)
            if copied:
                meta["copied"] = copied
        res = lv.Result(vid, "ok" if label else "invalid", label=label, raw=raw, error=err if not label else None,
                        in_t=share_in, out_t=share_out, calls=1, notes=notes)
        lv.save_result(con, res, pv, model, meta)
        c["ok" if label else "invalid"] += 1
    return c


def ingest(con, glossary, prov: Provider, results_path: Path, mapping: dict[str, list[str]], pv: str,
           prices: Prices, model: str | None, ref: str, count_missing: bool = False,
           say=print) -> tuple[Counter, Counter, float]:
    """Feed a provider results file (one result per line) into labels / label_errors under prompt version pv.
    Per-request usage, cost and outcome go to label_batch_reqs (when it has those columns). With count_missing
    (mapping = one batch), requests with no result line count as failed ('request_missing'): their videos are not
    in any table, so the next submit picks them up again."""
    stats: Counter = Counter()
    tok: Counter = Counter()
    cost = 0.0
    seen: set[str] = set()
    per_req = _exists(con, "label_batch_reqs") and "state" in _cols(con, "label_batch_reqs")
    with results_path.open("r", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            r = prov.parse(json.loads(line), pv)
            vids = mapping.get(r.custom_id)
            if vids is None:
                stats["unknown_request"] += 1
                continue
            if r.custom_id in seen:          # a result line twice: store and bill it once
                stats["duplicate_line"] += 1
                continue
            seen.add(r.custom_id)
            if not r.ok:          # errored / canceled / expired / bad row: left unlabelled, the next submit retries
                stats["request_failed"] += len(vids)
                say(f"  {r.custom_id}: {llm.scrub(r.error or '')[:200]}")
                if per_req:
                    con.execute("UPDATE label_batch_reqs SET state='failed', error=? WHERE custom_id=?",
                                (llm.scrub(r.error or "")[:300], r.custom_id))
                continue
            c = prices.usd(r.usage)
            cost += c
            tok.update(r.usage)
            if per_req:
                u = r.usage
                con.execute("""UPDATE label_batch_reqs SET state='ok', in_tok=?, cache_r=?, out_tok=?, think_tok=?,
                               cost=?, stop=?, error=NULL WHERE custom_id=?""",
                            (int(u.get("in", 0)) + int(u.get("cache_w", 0)), int(u.get("cache_r", 0)),
                             int(u.get("out", 0)), int(u.get("think", 0)), c, r.stop, r.custom_id))
            stats.update(store_reply(con, pv, f"{prov.name}:{r.model or model or '?'}", vids, r.text, r.usage, r.stop,
                                     glossary, ref=f"{ref}:{r.custom_id}"))
            con.commit()
    if count_missing:
        gone = [cid for cid in mapping if cid not in seen]
        stats["request_missing"] = sum(len(mapping[cid]) for cid in gone)
        if per_req and gone:
            con.executemany("UPDATE label_batch_reqs SET state='missing' WHERE custom_id=?", [(c,) for c in gone])
        con.commit()
    return stats, tok, cost


# ---------------------------------------------------------------- commands

def plan(ctx, prompt, args, todo: list[str], out_path: Path, prices: Prices | None, pv: str, extra_in: int) -> dict:
    """Pass 1: build every request, stream it to out_path as provider-neutral JSONL
    ({custom_id, video_ids, max_tokens, est_in_tokens, worst_usd, user}; the system prompt is label_v2.md's)."""
    t = Counter()
    est = worst = 0.0
    out_per = args.assume_out or assumed_out_tokens()
    in_x = getattr(args, "worst_in_x", None) or WORST_IN_X
    every = max(1, int(getattr(args, "sim_every", 1) or 1))    # label_run.py --dry-run only: build 1 in `every`
    built_in = built = 0
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as f:
        for idx, k in enumerate(range(0, len(todo), args.per_request)):
            ids = todo[k:k + args.per_request]
            if every > 1 and idx % every and built:      # dry run: a stand-in at the mean of the built requests
                e = round(built_in / built * len(ids) / args.per_request)
                r = {"user": f"(dry run: not built, est {e} tok)\n{len(ids)} videos:\n{' '.join(ids)}", "video_ids": ids,
                     "max_tokens": len(ids) * args.max_out_per_video, "est_in": e - extra_in, "has_tr": 0}
                t["not_built"] += 1
            else:
                r = build_request(ctx, prompt, ids, args.max_out_per_video)
                if r is None:
                    continue
                built_in += (r["est_in"] + extra_in) * args.per_request / len(r["video_ids"])
                built += 1
            est_in = r["est_in"] + extra_in
            w = prices.worst(est_in, r["max_tokens"], in_x) if prices else None
            f.write(json.dumps({"custom_id": rid(pv, r["user"]), "video_ids": r["video_ids"],
                                "max_tokens": r["max_tokens"], "est_in_tokens": est_in,
                                "worst_usd": round(w, 6) if w is not None else None, "user": r["user"]},
                               ensure_ascii=False, separators=(",", ":")) + "\n")
            t["requests"] += 1
            t["videos"] += len(r["video_ids"])
            t["est_in"] += est_in
            t["transcripts"] += r["has_tr"]
            if prices:
                est += prices.expected(est_in, len(r["video_ids"]), out_per)
                worst += w
    return {**t, "est_usd": est, "worst_usd": worst, "out_per_video": out_per}


def money_guard(max_usd: float, spent: float, open_worst: float, this_worst: float) -> tuple[bool, float]:
    """THE money guard (--submit and label_run.py both come through here): spent so far + worst case of batches not
    yet collected + worst case of this submission must stay within max_usd. Returns (ok, that total)."""
    total = spent + open_worst + this_worst
    return total <= max_usd, total


def submit_planned(ctx, prompt, args, prov: Provider, model: str, pv: str, todo: list[str], out_path: Path, *,
                   spent: float, n_open: int, open_worst: float, kind: str, con_w=None, db_path: Path | None = None,
                   dry_run: bool = False, per_batch: int | None = None, say=print) -> dict:
    """Plan `todo` (write the requests file), run money_guard, and unless refused or a dry run, send it as one or
    more jobs (per_batch requests or the provider's byte limit each). Each job is first written as a 'pending:'
    row carrying its worst case, so a submission whose outcome is unknown (network error, crash) still counts
    against the fence. Returns {status: dry-run|refused|sent|error, plan, total, batches, error, quota, definite}."""
    prices = resolve_prices(args, prov, model, need=not dry_run)
    p = plan(ctx, prompt, args, todo, out_path, prices, pv, prov.extra_in_tokens())
    res = {"status": None, "plan": p, "total": None, "batches": [], "error": None, "quota": False, "definite": True,
           "retryable": False, "requests_file": out_path}
    money = (f" · expected ≈${p['est_usd']:.4f} · worst case ${p['worst_usd']:.4f}" if prices
             else " · add --price-in/--price-out for $")
    say(f"plan: {prov.name}:{model} -> prompt_version {pv} · {p['requests']:,} requests · {p['videos']:,} videos · "
        f"transcripts {p['transcripts']:,} · ≈{p['est_in']:,} input tok{money}"
        + (f" · {p['not_built']:,} requests extrapolated" if p.get("not_built") else ""))
    say(f"      batches not yet collected: {n_open} · their worst case ${open_worst:.4f}"
        + (f" · spent so far ${spent:.4f}" if spent else ""))
    say(f"      requests file: {out_path}")
    ok = True
    if prices and args.max_usd is not None:
        ok, res["total"] = money_guard(args.max_usd, spent, open_worst, p["worst_usd"])
        say(f"guard: {f'${spent:.4f} spent + ' if spent else ''}${open_worst:.4f} in flight + ${p['worst_usd']:.4f} "
            f"this submission = ${res['total']:.4f} vs --max-usd {args.max_usd} -> {'OK' if ok else 'REFUSED'}")
    if dry_run:
        res["status"] = "dry-run"
        return res
    if not ok or prices is None or args.max_usd is None:
        res["status"] = "refused"
        return res
    if con_w is None:
        con_w = dtdb.connect(db_path)
    migrate(con_w)
    stamp = time.strftime("%Y%m%d-%H%M%S")

    def send(group: list[dict], k: int) -> bool:
        n_vid = sum(len(g["video_ids"]) for g in group)
        w = sum(g["worst_usd"] for g in group)
        e = sum(prices.expected(g["est_in_tokens"], len(g["video_ids"]), p["out_per_video"]) for g in group)
        tag = f"{pv}-{stamp}-{k}-{group[0]['custom_id'][1:9]}"     # unique per content: GCS in/out paths never shared
        hold = f"pending:{tag}"
        con_w.execute("""INSERT OR REPLACE INTO label_batches(batch_id, provider, pv, model, created_at, n_requests,
                         n_videos, est_usd, worst_usd, status, requests_file, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                      (hold, prov.name, pv, model, dtdb.now_iso(), len(group), n_vid, e, w, "SUBMITTING",
                       str(out_path), kind))
        con_w.commit()
        try:
            bodies = [prov.body(g["custom_id"], prompt.system, g["user"], g["max_tokens"], model) for g in group]
            bid, status = prov.submit(bodies, model, tag)
        except llm.LLMError as ex:
            quota = is_quota(ex)
            definite = bool(getattr(ex, "no_job", False)) or (ex.status is not None and 400 <= ex.status < 500)
            if definite:
                con_w.execute("DELETE FROM label_batches WHERE batch_id=?", (hold,))
            else:
                con_w.execute("UPDATE label_batches SET status='UNKNOWN' WHERE batch_id=?", (hold,))
            con_w.commit()
            event(con_w, "submit", None if definite else hold, "quota" if quota else "error",
                  f"HTTP {ex.status}: {ex}" if ex.status else str(ex))
            res.update(error=llm.scrub(str(ex))[:400], quota=quota, definite=definite, retryable=bool(ex.retryable))
            say(f"stopped: {res['error']}" + ("" if definite else
                f"\n  outcome unknown: row {hold} keeps its worst case ${w:.4f} in flight. Check the provider console "
                f"for a job named dharmatube-{tag}; if there is none, remove the row with label_batch.py --forget {hold}"))
            return False
        con_w.execute("UPDATE label_batches SET batch_id=?, status=?, created_at=? WHERE batch_id=?",
                      (bid, status, dtdb.now_iso(), hold))
        con_w.executemany("""INSERT OR REPLACE INTO label_batch_reqs(custom_id, batch_id, video_ids, est_in, max_tokens)
                             VALUES (?,?,?,?,?)""",
                          [(g["custom_id"], bid, json.dumps(g["video_ids"]), g["est_in_tokens"], g["max_tokens"])
                           for g in group])
        con_w.commit()
        res["batches"].append(bid)
        say(f"submitted {bid}: {len(group)} requests, {n_vid} videos, worst case ${w:.4f}")
        return True

    group: list[dict] = []
    size = k = 0
    cap = min(per_batch or args.per_batch, prov.max_batch_requests)
    sys_len = len(prompt.system.encode("utf-8")) + 2000          # system prompt + generation config per line
    with out_path.open("r", encoding="utf-8") as f:
        for line in f:
            g = json.loads(line)
            if group and (len(group) >= cap or size + len(line.encode("utf-8")) + sys_len > prov.max_batch_bytes):
                if not send(group, k):
                    res["status"] = "error"
                    return res
                group, size, k = [], 0, k + 1
            group.append(g)
            size += len(line.encode("utf-8")) + sys_len
    res["status"] = "sent" if not group or send(group, k) else "error"
    return res


def cmd_submit(args, ctx, prompt, db_path: Path, out_dir: Path) -> int:
    prov = PROVIDERS[args.provider](args)
    model = args.model or prov.default_model
    if args.sample and args.measure_channels:
        sys.exit("--sample (A/B, stored as v2-ab-<model>) and --measure-channels (stored as v2) are different runs")
    pv = ab_pv(model) if args.sample else PROMPT_VERSION
    if not args.dry_run and (args.max_usd is None or args.max_usd <= 0):
        sys.exit("refusing --submit: --max-usd X (> 0) is required (or add --dry-run)")
    per_batch = args.per_batch
    if args.sample:
        kind = "ab"
        skip = pending_ids(ctx.con, pv)
        todo = [v for v in lv.filter_todo(ctx.con, sample_ids(ctx.con, args.sample, args.seed), pv, args.retry_errors)
                if v not in skip]
    elif args.measure_channels:
        kind = "measure"
        todo, info = measure_ids(ctx.con, pv, args.measure_channels, args.measure_per_channel, args.seed, args.layers,
                                 args.retry_errors, args.per_request)
        print_measure_table(info)
        per_batch = max(per_batch, -(-len(todo) // args.per_request))   # one job, like one wave of the real run
    else:
        kind = "submit"
        todo = todo_ids(ctx.con, pv, args.requests * args.per_request, args.layers, args.retry_errors)
    if not todo:
        print(f"nothing to label for {pv}.")
        return 0
    out_path = Path(args.out).expanduser() if args.out else \
        out_dir / f"{pv}{'-measure' if kind == 'measure' else ''}-{time.strftime('%Y%m%d-%H%M%S')}.requests.jsonl"
    n_open, open_worst = inflight_worst(ctx.con)
    res = submit_planned(ctx, prompt, args, prov, model, pv, todo, out_path, spent=0.0, n_open=n_open,
                         open_worst=open_worst, kind=kind, db_path=db_path, dry_run=args.dry_run, per_batch=per_batch)
    if res["status"] == "dry-run":
        print(f"      requests file size {out_path.stat().st_size / 1e6:,.1f} MB (user text only; each line sent to "
              f"the provider also carries the system prompt and generation config)")
        print("dry run: nothing sent, nothing written to the database.")
        return 0
    if res["status"] == "refused":
        sys.exit(f"refused: worst case ${res['total']:.4f} would pass --max-usd {args.max_usd}")
    return 0 if res["status"] == "sent" else 1


def batch_mapping(con, batch_id: str | None = None) -> dict[str, list[str]]:
    if not _exists(con, "label_batch_reqs"):
        return {}
    sql = "SELECT custom_id, video_ids FROM label_batch_reqs" + (" WHERE batch_id=?" if batch_id else "")
    return {cid: json.loads(v) for cid, v in con.execute(sql, (batch_id,) if batch_id else ())}


def collect_once(con, args, out_dir: Path, glossary, say=print) -> dict:
    """One pass over the batches not yet collected (the --collect code path; label_run.py calls it every round):
    poll each; download and ingest the ended ones. Returns {collected: [batch rows' ids], waiting, unknown}.
    'pending:' rows (submission outcome unknown) are reported, never polled."""
    migrate(con)
    out = {"collected": [], "waiting": 0, "unknown": []}
    for row in con.execute("""SELECT batch_id, provider, pv, model FROM label_batches WHERE collected_at IS NULL
                              ORDER BY created_at""").fetchall():
        bid = row["batch_id"]
        if bid.startswith("pending:"):
            out["unknown"].append(bid)
            say(f"{bid}: submission outcome unknown (its worst case stays counted in flight). Check the provider "
                f"console for that job; if there is none: label_batch.py --forget {bid}")
            continue
        prov = PROVIDERS[row["provider"]](args)
        prices = resolve_prices(args, prov, row["model"], need=True)
        try:
            ended, status, info = prov.poll(bid)
            con.execute("UPDATE label_batches SET status=? WHERE batch_id=?", (status.split()[0], bid))
            con.commit()
            if not ended:
                say(f"{bid}: {status}")
                out["waiting"] += 1
                continue
            out_dir.mkdir(parents=True, exist_ok=True)
            dest = prov.download(bid, info, out_dir / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', bid)}.results.jsonl")
        except llm.LLMError as e:
            say(f"{bid}: {llm.scrub(str(e))[:300]}")
            event(con, "collect", bid, "quota" if is_quota(e) else "poll_error", str(e))
            out["waiting"] += 1
            continue
        stats, tok, cost = ingest(con, glossary, prov, dest, batch_mapping(con, bid), row["pv"], prices,
                                  row["model"], ref=f"batch:{bid}", count_missing=True, say=say)
        started, ended_at = prov.times(info)
        con.execute("""UPDATE label_batches SET collected_at=?, cost=?, in_tok=?, cache_w=?, cache_r=?, out_tok=?,
                       ok=?, invalid=?, failed=?, results_file=?, started_at=?, ended_at=?, job_info=?
                       WHERE batch_id=?""",
                    (dtdb.now_iso(), cost, tok["in"], tok["cache_w"], tok["cache_r"], tok["out"], stats["ok"],
                     stats["invalid"], stats["request_failed"] + stats["request_missing"], str(dest), started,
                     ended_at or dtdb.now_iso(), json.dumps(prov.job_info(info), ensure_ascii=False)[:4000], bid))
        con.commit()
        out["collected"].append(bid)
        say(f"{bid}: {status.split()[0]} · collected {dict(stats)} · tokens {dict(tok)} · ${cost:.4f}")
    return out


def cmd_collect(args, db_path: Path, out_dir: Path, glossary) -> int:
    con = dtdb.connect(db_path)
    while True:
        r = collect_once(con, args, out_dir, glossary)
        if not (r["collected"] or r["waiting"] or r["unknown"]):
            print("no batches in flight.")
            return 0
        if not (args.wait and r["waiting"]):
            return 0
        time.sleep(60)


def cmd_forget(db_path: Path, bid: str) -> int:
    """Remove a 'pending:' row (a submission whose outcome was unknown) after checking the provider console."""
    con = dtdb.connect(db_path)
    migrate(con)
    row = con.execute("SELECT worst_usd FROM label_batches WHERE batch_id=? AND collected_at IS NULL", (bid,)).fetchone()
    if not bid.startswith("pending:") or row is None:
        sys.exit("--forget only removes uncollected 'pending:...' rows (submissions whose outcome was unknown)")
    con.execute("DELETE FROM label_batches WHERE batch_id=?", (bid,))
    con.commit()
    event(con, "forget", bid, "forget", f"removed by hand; its worst case ${row[0] or 0:.4f} no longer in flight")
    print(f"removed {bid} (worst case ${row[0] or 0:.4f} no longer counted in flight)")
    return 0


def cmd_ingest(args, db_path: Path, glossary) -> int:
    prov = PROVIDERS[args.provider](args)
    model = args.model or prov.default_model
    pv = ab_pv(model) if args.sample else PROMPT_VERSION
    prices = resolve_prices(args, prov, model, need=True)
    con = dtdb.connect(db_path)
    migrate(con)
    if args.requests_file:
        with Path(args.requests_file).expanduser().open("r", encoding="utf-8") as f:
            mapping = {g["custom_id"]: g["video_ids"] for g in map(json.loads, f)}
    else:
        mapping = batch_mapping(con)
    path = Path(args.ingest).expanduser()
    stats, tok, cost = ingest(con, glossary, prov, path, mapping, pv, prices, model, ref=f"file:{path.name}")
    print(f"ingested {path} as {pv}: {dict(stats)} · tokens {dict(tok)} · ${cost:.6f} at {prov.name}:{model} batch prices")
    return 0


def cmd_status(con, args) -> int:
    for pv, n in con.execute("""SELECT prompt_version, COUNT(*) FROM labels WHERE prompt_version LIKE 'v2%'
                                GROUP BY 1 ORDER BY 1""").fetchall() or [(PROMPT_VERSION, 0)]:
        e = con.execute("SELECT COUNT(*) FROM label_errors WHERE prompt_version=?", (pv,)).fetchone()[0] \
            if lv.has_table(con, "label_errors") else 0
        print(f"labels {pv}: {n:,} · label_errors {e:,}")
    rows = con.execute(f"""SELECT COALESCE(c.layer,'?'), COUNT(*) FROM videos v LEFT JOIN channels c
        ON c.channel_id=v.channel_id WHERE {lv.ELIGIBLE} AND {lv.not_done_sql(con, False)} GROUP BY 1""",
                       {"pv": PROMPT_VERSION}).fetchall()
    order = {k: i for i, k in enumerate(LAYERS)}
    print(f"not yet labelled {PROMPT_VERSION}: "
          + " · ".join(f"{k} {n:,}" for k, n in sorted(rows, key=lambda r: order.get(r[0], 9))))
    print(f"in submitted, uncollected batches: {len(pending_ids(con, PROMPT_VERSION)):,} videos ({PROMPT_VERSION}) · "
          f"worst case of all ${inflight_worst(con)[1]:.4f}")
    if not lv.has_table(con, "label_batches"):
        print("batches: none yet")
        return 0
    for s in con.execute("""SELECT provider || ':' || model, COUNT(*), COALESCE(SUM(cost),0), COALESCE(SUM(ok+invalid),0),
            COALESCE(SUM(in_tok+cache_w+cache_r),0), COALESCE(SUM(out_tok),0), COALESCE(SUM(cache_r),0)
            FROM label_batches WHERE collected_at IS NOT NULL GROUP BY 1"""):
        n = max(1, s[3])
        print(f"collected {s[0]}: {s[1]} batches · ${s[2]:.4f} · {s[3]:,} videos answered · per video ${s[2] / n:.6f}, "
              f"in {s[4] / n:,.0f} tok (cached {s[6] / n:,.0f}), out {s[5] / n:,.0f} tok (incl. thinking)")
    for b in con.execute("SELECT * FROM label_batches ORDER BY created_at DESC LIMIT 15"):
        nz = lambda v: "-" if v is None else v  # noqa: E731
        print(f"  {b['provider']}:{b['model']} {b['pv']} {b['batch_id']} {b['status'] or '?'} · req {b['n_requests']} "
              f"vid {b['n_videos']} worst ${b['worst_usd'] or 0:.4f} · ok {nz(b['ok'])} invalid {nz(b['invalid'])} "
              f"failed {nz(b['failed'])} · cost {('$%.4f' % b['cost']) if b['cost'] is not None else '-'}")
    return 0


def cmd_ab_report(args, ctx, base: Path) -> int:
    """Side-by-side review file for the A/B sample: every v2-ab-<model> (and v2) label or error per video."""
    con = ctx.con
    ids = sample_ids(con, args.sample, args.seed)
    pvs = [r[0] for r in con.execute("""SELECT DISTINCT prompt_version FROM labels WHERE prompt_version LIKE ?
                                        OR prompt_version=? ORDER BY 1""", (ab_pv("%"), PROMPT_VERSION))]
    path = Path(args.out).expanduser() if args.out else base / f"label_ab-{time.strftime('%Y%m%d-%H%M')}.md"
    has_err = lv.has_table(con, "label_errors")
    lines = [f"# A/B review · {len(ids)} sampled videos (seed {args.seed}) · {', '.join(pvs) or 'no labels yet'}", ""]
    counts = Counter()
    for vid in ids:
        r = con.execute("SELECT v.title, c.name FROM videos v LEFT JOIN channels c USING(channel_id) WHERE video_id=?",
                        (vid,)).fetchone()
        lines += [f"## {r[0] if r else vid}", f"`{vid}` · {r[1] if r else '?'} · https://youtu.be/{vid}", ""]
        for pv in pvs:
            row = con.execute("SELECT json, model FROM labels WHERE video_id=? AND prompt_version=?", (vid, pv)).fetchone()
            if row:
                d = json.loads(row[0])
                counts[pv, "ok"] += 1
                scores = "/".join(str(d.get(k)) for k in lv.SCORE_FIELDS)
                flags = " ".join(x for x, k in (("commercial", "is_commercial"), ("restricted", "restricted")) if d.get(k))
                ents = " · ".join(f"{k}: {', '.join(d[k])}" for k in lv.LIST_FIELDS if d.get(k))
                ser = f" · series {d['series']} #{d.get('series_part')}" if d.get("series") else ""
                lines += [f"- **{pv}** ({row[1]}) · {d.get('content_type')} · dr/ev/q/es/lv {scores} · {d.get('orig_lang')}"
                          f"{' · ' + flags if flags else ''}{ser}",
                          f"  - {d.get('title_zh')} | {d.get('title_en')}",
                          *[f"  - {d[k]}" for k in ("summary_en", "summary_zh") if d.get(k)]]
                if ents:
                    lines.append(f"  - {ents}")
                continue
            e = con.execute("SELECT error FROM label_errors WHERE video_id=? AND prompt_version=?",
                            (vid, pv)).fetchone() if has_err else None
            counts[pv, "error" if e else "none"] += 1
            lines.append(f"- **{pv}**: " + (f"error: {e[0][:200]}" if e else "(not labelled)"))
        lines.append("")
    summary = [f"- {pv}: ok {counts[pv, 'ok']} · errors {counts[pv, 'error']} · not labelled {counts[pv, 'none']}"
               for pv in pvs]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines[:2] + summary + [""] + lines[2:]), "utf-8")
    print(f"A/B review: {path}\n" + "\n".join(summary))
    return 0


def _ts(s: str | None) -> datetime | None:
    """ISO / RFC 3339 time (Z, offsets, up to nanoseconds) -> aware datetime."""
    if not s:
        return None
    s = re.sub(r"(\.\d{6})\d+", r"\1", s.strip().replace("Z", "+00:00"))
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def pctl(xs: list[float], q: float) -> float:
    """Nearest-rank percentile."""
    if not xs:
        return 0.0
    s = sorted(xs)
    return s[min(len(s) - 1, max(0, math.ceil(q * len(s)) - 1))]


def library_counts(con, pv: str) -> dict[tuple[str, str], list[int]]:
    """(channel language, layer) -> [eligible videos, of which not yet labelled pv]."""
    return {(r[0], r[1]): [r[2], r[3] or 0] for r in con.execute(
        f"""SELECT COALESCE(NULLIF(TRIM(c.language),''),'?'), COALESCE(c.layer,'?'), COUNT(*),
                   SUM(CASE WHEN {lv.not_done_sql(con, False)} THEN 1 ELSE 0 END)
            FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {lv.ELIGIBLE} GROUP BY 1, 2""",
        {"pv": pv})}


def _pct(n: float, d: float) -> str:
    return f"{n / d:.1%}" if d else "-"


def cmd_measure_report(args, ctx, base: Path) -> int:
    """Price, speed and quality of the measuring batch (kind 'measure'), from what --collect stored. Writes the
    report and a reading sample (READ_PER_LANG videos per language with >= READ_MIN_SHARE of the library)."""
    con = ctx.con
    if not (_exists(con, "label_batches") and "kind" in _cols(con, "label_batches")
            and "state" in _cols(con, "label_batch_reqs")):
        sys.exit("no measuring batch recorded (submit with --measure-channels, then --collect)")
    jobs = con.execute("SELECT * FROM label_batches WHERE kind='measure' ORDER BY created_at").fetchall()
    done = [j for j in jobs if j["collected_at"]]
    if not done:
        sys.exit("measuring batch not collected yet: run --collect --wait first" if jobs else
                 "no measuring batch recorded (submit with --measure-channels, then --collect)")
    reqs = con.execute("""SELECT r.* FROM label_batch_reqs r JOIN label_batches b USING(batch_id)
                          WHERE b.kind='measure' AND b.collected_at IS NOT NULL""").fetchall()
    req_ids = {r["custom_id"]: json.loads(r["video_ids"]) for r in reqs}
    vids = [v for ids in req_ids.values() for v in ids]
    meta: dict[str, sqlite3.Row] = {}
    labels: dict[str, dict] = {}
    errors: dict[str, str] = {}
    for i in range(0, len(vids), 500):
        ch = vids[i:i + 500]
        ph = ",".join("?" * len(ch))
        for r in con.execute(f"""SELECT v.video_id, v.title, v.channel_id, COALESCE(c.name, c.api_title, '?') AS cname,
                COALESCE(NULLIF(TRIM(c.language),''),'?') AS lang, COALESCE(c.layer,'?') AS layer
                FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE v.video_id IN ({ph})""", ch):
            meta[r["video_id"]] = r
        for vid, js in con.execute(f"SELECT video_id, json FROM labels WHERE prompt_version=? AND video_id IN ({ph})",
                                   [PROMPT_VERSION, *ch]):
            labels[vid] = json.loads(js)
        if lv.has_table(con, "label_errors"):
            for vid, err in con.execute(f"SELECT video_id, error FROM label_errors WHERE prompt_version=? AND "
                                        f"video_id IN ({ph})", [PROMPT_VERSION, *ch]):
                errors[vid] = err or ""
    lib = library_counts(con, PROMPT_VERSION)
    lang_lib: Counter = Counter()
    for (lang, _), (n, _) in lib.items():
        lang_lib[lang] += n
    bmap = lang_buckets(lang_lib)
    bkt = lambda lang: bmap.get(lang, OTHER)  # noqa: E731
    lib_b: Counter = Counter()
    left_b: Counter = Counter()
    lib_bl: Counter = Counter()
    for (lang, layer), (n, left) in lib.items():
        lib_b[bkt(lang)] += n
        left_b[bkt(lang)] += left
        lib_bl[bkt(lang), layer] += n
    per: dict[str, Counter] = defaultdict(Counter)
    chans: dict[str, set] = defaultdict(set)
    out_pv, ratios, ok_reqs = [], [], []
    for r in reqs:
        ids = req_ids[r["custom_id"]]
        n = max(1, len(ids))
        st = r["state"] or "missing"
        for v in ids:
            m = meta.get(v)
            b = bkt(m["lang"] if m else "?")
            chans[b].add(m["channel_id"] if m else "?")
            c = per[b]
            c["videos"] += 1
            if st == "ok":
                c["answered"] += 1
                c["est"] += (r["est_in"] or 0) / n
                c["act"] += ((r["in_tok"] or 0) + (r["cache_r"] or 0)) / n
                c["out"] += (r["out_tok"] or 0) / n
                c["think"] += (r["think_tok"] or 0) / n
                c["cost"] += (r["cost"] or 0) / n
                c["ok" if v in labels else ("invalid" if v in errors else "unstored")] += 1
            else:
                c["failed"] += 1
        if st == "ok":
            ok_reqs.append(r)
            out_pv.append((r["out_tok"] or 0) / n)
            if r["est_in"]:
                ratios.append(((r["in_tok"] or 0) + (r["cache_r"] or 0)) / r["est_in"])
    tot: Counter = sum(per.values(), Counter())
    mean_usd = tot["cost"] / tot["answered"] if tot["answered"] else 0.0
    usd_b = {b: (per[b]["cost"] / per[b]["answered"] if per[b]["answered"] else mean_usd) for b in lib_b}
    proj_all = sum(lib_b[b] * usd_b[b] for b in lib_b)
    proj_left = sum(left_b[b] * usd_b[b] for b in lib_b)
    n_lib = sum(lib_b.values()) or 1
    baseline = proj_all / n_lib
    fence = args.max_usd or 280.0
    j0 = done[0]
    prov = PROVIDERS[j0["provider"]](args)
    prices = resolve_prices(args, prov, j0["model"], need=False)

    def worst_pv(in_x: float, max_out: int) -> float:
        if not prices or not ok_reqs:
            return 0.0
        w = sum(prices.worst(r["est_in"] or 0, len(req_ids[r["custom_id"]]) * max_out, in_x) for r in ok_reqs)
        return w / sum(len(req_ids[r["custom_id"]]) for r in ok_reqs)

    MIN_V = 100
    big = {b: per[b]["act"] / per[b]["est"] for b in per if per[b]["answered"] >= MIN_V and per[b]["est"]}
    max_b = max(big, key=big.get) if big else None
    max_ratio = big[max_b] if max_b else (tot["act"] / tot["est"] if tot["est"] else 1.0)
    p999 = pctl(out_pv, 0.999)
    sug_x = math.ceil(max_ratio * 1.1 * 100) / 100
    sug_out = max(200, math.ceil(p999 * 1.25))
    w_def, w_sug = worst_pv(WORST_IN_X, MAX_OUT_PER_VIDEO), worst_pv(sug_x, sug_out)
    n_v = tot["videos"] or 1
    bad = tot["invalid"] + tot["failed"] + tot["unstored"]
    es = Counter(int(d.get("essence", -1)) for d in labels.values() if d.get("essence") is not None)
    es3 = es[3] / max(1, sum(es.values()))
    lang_of = lambda v: meta[v]["lang"] if v in meta else "?"  # noqa: E731
    es3_n: Counter = Counter(bkt(lang_of(v)) for v, d in labels.items() if d.get("essence") == 3)
    es3_b = {b: es3_n[b] / per[b]["ok"] for b in per if per[b]["ok"]}
    es3_proj = sum(lib_b[b] * es3_b.get(b, es3) for b in lib_b)
    rows_b = sorted(per, key=lambda b: (b == OTHER, -lib_b.get(b, 0)))
    stamp = time.strftime("%Y%m%d-%H%M")
    path = Path(args.out).expanduser() if args.out else base / f"label_measure-{stamp}.md"
    read_path = path.with_name(path.stem + ".reading.md")

    L = [f"# Measuring batch report · {time.strftime('%Y-%m-%d %H:%M %Z')}", "",
         f"{len(done)} job(s) collected{f' ({len(jobs) - len(done)} still in flight, not in this report)' if len(jobs) > len(done) else ''}"
         f" · {n_v:,} videos in {len(reqs):,} requests from {len(set().union(*chans.values())) if chans else 0} channels"
         f" · model {j0['provider']}:{j0['model']} · library {n_lib:,} eligible videos ({sum(left_b.values()):,} not yet labelled)",
         f"Reading sample: `{read_path}`", "",
         "## Verdict inputs", "",
         f"- **Projected whole library: ${proj_all:,.2f}** (remaining, without this batch: ${proj_left:,.2f}) vs fence "
         f"${fence:,.0f} -> **{'within' if proj_all <= fence else 'OVER'}**",
         f"- **Invalid + failed: {_pct(bad, n_v)}** (invalid {_pct(tot['invalid'], n_v)}, failed {_pct(tot['failed'], n_v)}"
         + (f", answered but not stored {_pct(tot['unstored'], n_v)}" if tot["unstored"] else "") + "); the driver stops a job above 3%",
         f"- **essence = 3: {es3:.1%}** of labelled videos (product target ≈ {ESSENCE_TARGET:.1%}, "
         f"{es3 / ESSENCE_TARGET:.1f}x) -> ≈{es3_proj:,.0f} videos across the library",
         "", "## 1. Price", "",
         "Token counts per video are the request's numbers divided by its videos. est = the chars-based estimate the money "
         "guard uses (incl. response schema); actual in = prompt tokens Vertex billed (cached included).", "",
         "| language | library | measured | channels | est in/video | actual in/video | actual/est | out/video (thinking) | $/video | projected $ |",
         "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for b in rows_b + [b for b in lib_b if b not in per]:
        c = per.get(b, Counter())
        a = c["answered"] or 0
        L.append(f"| {b} | {lib_b.get(b, 0):,} | {c['videos']:,} | {len(chans.get(b, ()))} | "
                 + (f"{c['est'] / a:,.0f} | {c['act'] / a:,.0f} | {c['act'] / c['est'] if c['est'] else 0:.2f} | "
                    f"{c['out'] / a:,.0f} ({c['think'] / a:,.0f}) | ${c['cost'] / a:.6f}" if a else "- | - | - | - | (mean)")
                 + f" | ${lib_b.get(b, 0) * usd_b.get(b, mean_usd):,.2f} |")
    a = tot["answered"] or 1
    L += [f"| **all** | {n_lib:,} | {n_v:,} | | {tot['est'] / a:,.0f} | {tot['act'] / a:,.0f} | "
          f"{tot['act'] / tot['est'] if tot['est'] else 0:.2f} | {tot['out'] / a:,.0f} ({tot['think'] / a:,.0f}) | "
          f"${mean_usd:.6f} | **${proj_all:,.2f}** |", "",
          f"Other = {', '.join(sorted(l for l in lang_lib if bmap[l] == OTHER)) or '-'}.", "",
          "Projected by layer (each language at its own measured price), cumulative in the run's order:", "",
          "| up to layer | videos | projected $ |", "|---|---:|---:|"]
    cum_v = cum_usd = 0.0
    for layer in [*LAYERS, *sorted({x for _, x in lib_bl} - set(LAYERS))]:
        lv_n = sum(n for (b, x), n in lib_bl.items() if x == layer)
        if not lv_n:
            continue
        cum_v += lv_n
        cum_usd += sum(n * usd_b.get(b, mean_usd) for (b, x), n in lib_bl.items() if x == layer)
        L.append(f"| {layer} | {cum_v:,.0f} | ${cum_usd:,.2f} |")

    L += ["", "## 2. Speed", "", "| job | state | created | started | ended | queue min | run min | total min | videos | videos/hour |",
          "|---|---|---|---|---|---:|---:|---:|---:|---:|"]
    infos = []
    for j in jobs:
        c, s, e = _ts(j["created_at"]), _ts(j["started_at"]), _ts(j["ended_at"])
        mins = lambda x, y: f"{(y - x).total_seconds() / 60:,.1f}" if x and y else "-"  # noqa: E731
        vph = f"{j['n_videos'] / ((e - c).total_seconds() / 3600):,.0f}" if c and e and e > c else "-"
        L.append(f"| `{j['batch_id'].rsplit('/', 1)[-1]}` | {j['status']} | {j['created_at'] or '-'} | {j['started_at'] or '-'} | "
                 f"{j['ended_at'] or '-'} | {mins(c, s)} | {mins(s, e)} | {mins(c, e)} | {j['n_videos']:,} | {vph} |")
        if j["job_info"]:
            infos.append(f"- `{j['batch_id'].rsplit('/', 1)[-1]}`: {j['job_info'][:400]}")
    L += ["", *infos] if infos else []
    t0, t1 = min(j["created_at"] for j in jobs), max(j["collected_at"] or dtdb.now_iso() for j in jobs)
    evs = con.execute("SELECT at, source, batch_id, kind, detail FROM label_events WHERE at BETWEEN ? AND ? ORDER BY at",
                      (t0, t1)).fetchall() if _exists(con, "label_events") else []
    fails = Counter((r["error"] or r["state"] or "?")[:120] for r in reqs if (r["state"] or "missing") != "ok")
    L += ["", f"Quota / queue / poll errors recorded between submit and collect: {len(evs)}"]
    L += [f"- {e['at']} {e['source']} {e['kind']}: {(e['detail'] or '')[:200]}" for e in evs[:20]]
    L += [f"Requests without a usable result: {sum(fails.values())}"] + [f"- {n} x {m}" for m, n in fails.most_common(10)]

    L += ["", "## 3. Quality", "", "| language | measured | ok | invalid | failed | essence=3 |", "|---|---:|---:|---:|---:|---:|"]
    for b in rows_b:
        c = per[b]
        L.append(f"| {b} | {c['videos']:,} | {_pct(c['ok'], c['videos'])} | {_pct(c['invalid'], c['videos'])} | "
                 f"{_pct(c['failed'], c['videos'])} | {_pct(es3_b.get(b, 0) * c['ok'], c['ok'])} |")
    n_ok = len(labels) or 1
    ct = Counter(d.get("content_type") for d in labels.values())
    L += ["", f"content_type over {len(labels):,} labelled videos:", "", "| content_type | videos | share |", "|---|---:|---:|"]
    L += [f"| {k} | {n:,} | {n / n_ok:.1%} |" for k, n in ct.most_common()]
    L += ["", f"**essence = 3: {es[3]:,} of {sum(es.values()):,} = {es3:.1%}** (target ≈ {ESSENCE_TARGET:.1%} of the library)", "",
          "| score | 0 | 1 | 2 | 3 |", "|---|---:|---:|---:|---:|"]
    for f in lv.SCORE_FIELDS:
        cnt = Counter(d.get(f) for d in labels.values())
        L.append(f"| {f} | " + " | ".join(_pct(cnt[k], n_ok) for k in range(4)) + " |")
    L += ["", f"is_commercial {_pct(sum(1 for d in labels.values() if d.get('is_commercial')), n_ok)} · restricted "
          f"{_pct(sum(1 for d in labels.values() if d.get('restricted')), n_ok)} · dharma_relevance <= 1 (dropped from "
          f"the site) {_pct(sum(1 for d in labels.values() if (d.get('dharma_relevance') or 0) <= 1), n_ok)}"]
    reasons = Counter(re.sub(r"\d+", "#", e.strip())[:120] for err in errors.values() for e in err.split("; ") if e.strip())
    if reasons:
        L += ["", "Why labels were invalid (top 10):"] + [f"- {n} x {m}" for m, n in reasons.most_common(10)]

    L += ["", "## 4. For the driver (label_run.py)", "",
          f"- max over languages with >= {MIN_V} measured videos of actual / estimated input: **{max_ratio:.3f}**"
          f" ({max_b or 'all'}; per-request 99th percentile {pctl(ratios, 0.99):.3f})",
          f"- 99.9th percentile of output tokens per video (incl. thinking, over {len(out_pv):,} requests): **{p999:,.0f}**"
          f" (max {max(out_pv) if out_pv else 0:,.0f})",
          f"- suggested: `--worst-in-x {sug_x:.2f}` (max ratio + 10%) · `--max-out-per-video {sug_out}` (p99.9 + 25%, "
          f"at least 200) · `--baseline-usd-per-video {baseline:.6f}` (library-weighted measured $/video)",
          f"- worst case per video: default (x{WORST_IN_X}, {MAX_OUT_PER_VIDEO}) ${w_def:.6f} -> ≈{fence / w_def if w_def else 0:,.0f} "
          f"videos in flight under ${fence:,.0f}; with the suggested flags ${w_sug:.6f} -> ≈{fence / w_sug if w_sug else 0:,.0f}",
          ""]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(L) + "\n", "utf-8")

    rng = random.Random(args.seed)
    R = [f"# Measuring batch · reading sample · {READ_PER_LANG} per language with >= {READ_MIN_SHARE:.0%} of the library "
         f"(seed {args.seed})", ""]
    for b in [b for b in rows_b if b != OTHER and lib_b.get(b, 0) >= READ_MIN_SHARE * n_lib]:
        pool = sorted(v for v in labels if v in meta and bkt(lang_of(v)) == b)
        R += [f"## {b} ({len(pool):,} labelled)", ""]
        for k, v in enumerate(rng.sample(pool, min(READ_PER_LANG, len(pool))), 1):
            d, m = labels[v], meta[v]
            R += [f"### {k}. {m['title']}", f"{m['cname']} · {m['layer']} · https://youtu.be/{v}", "",
                  "| ct | dr | ev | q | es | lv | commercial | restricted | orig_lang |", "|---|---|---|---|---|---|---|---|---|",
                  f"| {d.get('content_type')} | " + " | ".join(str(d.get(f)) for f in lv.SCORE_FIELDS)
                  + f" | {d.get('is_commercial')} | {d.get('restricted')} | {d.get('orig_lang')} |", "",
                  f"- title_zh: {d.get('title_zh')}", f"- title_en: {d.get('title_en')}"]
            R += [f"- {f}: {', '.join(d.get(f) or []) or '-'}" for f in lv.LIST_FIELDS]
            if d.get("series"):
                R.append(f"- series: {d['series']} #{d.get('series_part')}")
            R.append("")
    read_path.write_text("\n".join(R) + "\n", "utf-8")
    print("\n".join(L[:10]))
    print(f"report: {path}\nreading sample: {read_path}")
    return 0


def estimate_groups(con, n_requests: int, per: int, seed: int) -> list[list[str]]:
    """Stratified seeds (band x school, label_videos.build_sample), each grown into a request the way --submit packs
    them: the seed and the next older videos of the same channel."""
    seeds, _ = lv.build_sample(con, n_requests, seed)
    groups = []
    for vid in seeds:
        ch, pub = con.execute("SELECT channel_id, published_at FROM videos WHERE video_id=?", (vid,)).fetchone()
        ids = [r[0] for r in con.execute(
            f"""SELECT v.video_id FROM videos v WHERE v.channel_id=? AND {lv.ELIGIBLE}
                ORDER BY (v.published_at > ?), v.published_at DESC LIMIT ?""", (ch, pub or "", per))]
        groups.append(ids or [vid])
    return groups


def cmd_estimate(args, ctx, prompt) -> int:
    con = ctx.con
    groups = estimate_groups(con, args.estimate_requests, args.per_request, args.seed)
    if not groups:
        print("estimate: no eligible videos.")
        return 0
    v1 = lv.Prompt("v1")
    sys_t = lv.est_tokens_script(prompt.system)
    out_ex = [lv.est_tokens_script(x) for x in OUT_EXAMPLES]
    out_per = args.assume_out or assumed_out_tokens()
    per_layer: dict[str, list] = defaultdict(lambda: [0, 0])          # layer -> [input tok, videos]
    tin = tin4 = nv = nreq = tr = v1_in = 0
    for ids in groups:
        r = build_request(ctx, prompt, ids, args.max_out_per_video)
        if r is None:
            continue
        nreq += 1
        k = len(r["video_ids"])
        nv += k
        tin += r["est_in"]
        tin4 += r["est_in4"]
        tr += r["has_tr"]
        for lay in r["layers"]:
            per_layer[lay or "?"][0] += r["est_in"] / k
            per_layer[lay or "?"][1] += 1
        for vid in r["video_ids"]:
            v1_in += lv.est_tokens_script(v1.system + lv.build_job(ctx, v1, vid).user)
    in_v = tin / nv
    core_v = (lambda x: x[0] / x[1] if x[1] else in_v)(per_layer.get("core", [0, 0]))
    sys_v = sys_t * nreq / nv
    print(f"estimate · prompt {PROMPT_VERSION} · token counts are chars-based like label_videos.py (script-aware; each "
          f"provider's tokenizer differs)")
    print(f"sample: {nreq} requests / {nv:,} videos (stratified seeds, packed like --submit) · transcripts {tr}/{nv} · "
          f"layers {', '.join(f'{k} {v[1]}' for k, v in per_layer.items())}")
    print(f"input: {in_v:,.0f} tok/video incl. system prompt share {sys_v:,.0f} (chars/4: {tin4 / nv:,.0f}); Gemini adds "
          f"the response schema ≈{VertexBatches().extra_in_tokens()} tok/request")
    print(f"output: assumed {out_per} tok/video = schema examples {out_ex} tok (chars-based, mean "
          f"{statistics.mean(out_ex):.0f}) x{OUT_MARGIN} for JSON punctuation / tokenizer differences, rounded up; "
          f"thinking off (2.5, Haiku) or MINIMAL (3.x: any thinking tokens are billed as output and come on top)")
    rows = [(f"vertex:{m}", p, VertexBatches().extra_in_tokens()) for m, p in VERTEX_PRICES.items()]
    rows += [(f"anthropic:{m}", p, 0) for m, p in ANTHROPIC_PRICES.items()]
    if args.price_in is not None and args.price_out is not None:
        rows.append(("custom (--price-in/--price-out)", (args.price_in, args.price_out, args.cache_read_x or 1.0), 0))
    v1_v = (v1_in / nv * ANTHROPIC_PRICES["claude-haiku-5-5"][0] + lv.ASSUMED_OUT_TOKENS
            * ANTHROPIC_PRICES["claude-haiku-5-5"][1]) / 1e6
    hdr = f"{'model':<34} {'$/1M in/out':>12} {'e-6 $/video':>12} {f'core ≈{EXTRAPOLATE["core"] // 1000:,}k':>11} {f'all ≈{EXTRAPOLATE["all"] / 1e6:.2f}M':>11} {'all, out x1.5':>14}"
    print(hdr + "\n" + "-" * len(hdr))
    for name, (pin, pout, crx), extra in rows:
        def per_video(iv, out=out_per):
            return ((iv + extra / args.per_request) * pin + out * pout) / 1e6      # no cache hits assumed
        core, allv = EXTRAPOLATE["core"] * per_video(core_v), EXTRAPOLATE["all"] * per_video(in_v)
        pess = EXTRAPOLATE["all"] * per_video(in_v, out_per * OUT_MARGIN)
        print(f"{name:<34} {f'{pin:g}/{pout:g}':>12} {per_video(in_v) * 1e6:>12.1f} {f'${core:,.0f}':>11} "
              f"{f'${allv:,.0f}':>11} {f'${pess:,.0f}':>14}")
    print(f"(no cache hits assumed; if the system prompt is billed as cached input, each model saves "
          f"≈{sys_v:,.0f} tok/video x (1 - its cache multiple) at its input price, roughly 5-10%.)")
    print(f"reference: v1 per-video labeler at Haiku batch prices ≈ ${v1_v * 1e6:.1f}e-6/video (in {v1_in / nv:,.0f} + "
          f"out {lv.ASSUMED_OUT_TOKENS} tok) -> core ${EXTRAPOLATE['core'] * v1_v:,.0f} · all ${EXTRAPOLATE['all'] * v1_v:,.0f}")
    left = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {lv.ELIGIBLE} AND {lv.not_done_sql(con, False)}",
                       {"pv": PROMPT_VERSION}).fetchone()[0]
    print(f"eligible now, not yet labelled {PROMPT_VERSION}: {left:,} videos")
    print("money guard: worst case = input estimate x1.5 + every request using its full output limit "
          f"({args.per_request} x {args.max_out_per_video} tok); --max-usd must cover that, about 2-3x the expected cost.")
    print("not included: transcripts not fetched yet (each adds ≈1,300-1,600 input tok), re-runs of label_errors.")
    return 0


def add_common_args(ap: argparse.ArgumentParser) -> None:
    """Flags label_run.py shares with this script (same names, same defaults)."""
    ap.add_argument("--provider", choices=sorted(PROVIDERS), default="vertex")
    ap.add_argument("--model", help="default: gemini-3.1-flash-lite (vertex) / claude-haiku-5-5 (anthropic)")
    ap.add_argument("--gcp-project", help="default env DHARMATUBE_GCP_PROJECT")
    ap.add_argument("--gcs-bucket", help="default env DHARMATUBE_GCS_BUCKET")
    ap.add_argument("--location", default="global", help="Vertex location (global, or a region like us-central1)")
    ap.add_argument("--per-request", type=int, default=PER_REQUEST, metavar="K", help="videos per request")
    ap.add_argument("--layer", metavar="L[,L]", help=f"only these channel layers ({', '.join(LAYERS)})")
    ap.add_argument("--max-usd", type=float, metavar="X", help="required to submit (see the money guard above)")
    ap.add_argument("--worst-in-x", type=float, default=WORST_IN_X, metavar="X",
                    help=f"money guard: input estimate x this (default {WORST_IN_X}; --measure-report suggests one)")
    ap.add_argument("--max-out-per-video", type=int, default=MAX_OUT_PER_VIDEO, metavar="TOK",
                    help=f"output limit per request = videos x this; also the money guard's output (default "
                         f"{MAX_OUT_PER_VIDEO}). A reply cut off there loses only its last videos (-> label_errors)")
    ap.add_argument("--price-in", type=float, metavar="USD", help="per 1M input tokens, batch rate (default: model's)")
    ap.add_argument("--price-out", type=float, metavar="USD", help="per 1M output tokens, batch rate (default: model's)")
    ap.add_argument("--cache-read-x", type=float, metavar="X", help="cached input price as a multiple of input price")
    ap.add_argument("--cache-write-x", type=float, metavar="X", help="cache write price as a multiple of input price")
    ap.add_argument("--assume-out", type=int, metavar="TOK", help="output tok/video for estimates (default from schema)")
    ap.add_argument("--seed", type=int, default=20261112)
    ap.add_argument("--db", metavar="PATH", help=f"SQLite file (default {dtdb.DB_PATH})")
    ap.add_argument("--subs-dir", metavar="PATH")
    ap.add_argument("--out-dir", metavar="PATH", help="where request/result files go (default <data>/label_batches)")
    ap.add_argument("--glossary-dir", metavar="PATH")


def resolve_paths(args, ap) -> tuple[Path, Path, Path, Path]:
    """(db_path, base dir for reports/logs, out_dir, subs_dir); also sets args.layers."""
    args.layers = [x.strip() for x in args.layer.split(",") if x.strip()] if args.layer else None
    if args.layers and set(args.layers) - set(LAYERS):
        ap.error(f"--layer must be from {', '.join(LAYERS)}")
    db_path = Path(args.db).expanduser().resolve() if args.db else dtdb.DB_PATH
    default_db = db_path == dtdb.DB_PATH.resolve()
    base = dtdb.DATA if default_db else db_path.parent
    out_dir = Path(args.out_dir).expanduser() if args.out_dir else base / "label_batches"
    subs = Path(args.subs_dir).expanduser() if args.subs_dir else (dtdb.SUBS_DIR if default_db else base / "subs")
    return db_path, base, out_dir, subs


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog=__doc__.split("\n", 2)[2])
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--estimate", action="store_true", help="free: token counts of built requests + $ for every model")
    ap.add_argument("--submit", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="with --submit: write the request JSONL, send nothing")
    ap.add_argument("--collect", action="store_true", help="fetch ended batches, store labels")
    ap.add_argument("--wait", action="store_true", help="with --collect: poll every 60 s until all have ended")
    ap.add_argument("--ingest", metavar="RESULTS_JSONL", help="store a local results file (request ids from "
                    "--requests-file, else from label_batch_reqs)")
    ap.add_argument("--ab-report", action="store_true", help="with --sample N: write the side-by-side review file")
    ap.add_argument("--sample", type=int, metavar="N", help="A/B run on a stratified sample; stores as v2-ab-<model>")
    ap.add_argument("--measure-channels", type=int, metavar="N",
                    help="with --submit: the measuring batch over N channel slots (stored as real v2 labels)")
    ap.add_argument("--measure-per-channel", type=int, default=MEASURE_PER_CHANNEL, metavar="K",
                    help=f"consecutive videos per drawn channel (default {MEASURE_PER_CHANNEL})")
    ap.add_argument("--measure-report", action="store_true", help="price / speed / quality report of the measuring "
                    "batch (+ a reading sample next to it); --out PATH")
    ap.add_argument("--forget", metavar="BATCH_ID", help="remove a 'pending:...' row (submission outcome unknown) "
                    "after checking the provider console")
    ap.add_argument("--requests-file", metavar="PATH")
    ap.add_argument("--out", metavar="PATH", help="requests JSONL / A/B report / measuring report path")
    ap.add_argument("--requests", type=int, default=100, metavar="N", help="requests to build/submit (default 100)")
    ap.add_argument("--per-batch", type=int, default=2000, metavar="N", help="max requests per batch / job")
    ap.add_argument("--retry-errors", action="store_true", help="also re-submit videos in label_errors")
    ap.add_argument("--estimate-requests", type=int, default=200, metavar="N")
    add_common_args(ap)
    args = ap.parse_args(argv)
    db_path, base, out_dir, subs = resolve_paths(args, ap)
    glossary = gloss.load(Path(args.glossary_dir).expanduser()) if args.glossary_dir else gloss.load()
    if args.forget:
        return cmd_forget(db_path, args.forget)
    if args.collect:
        return cmd_collect(args, db_path, out_dir, glossary)
    if args.ingest:
        return cmd_ingest(args, db_path, glossary)
    ctx = lv.Ctx(con=connect_ro(db_path), db_path=db_path, base=base, glossary=glossary, subs_dir=subs)
    prompt = lv.Prompt(PROMPT_VERSION)
    if args.status:
        return cmd_status(ctx.con, args)
    if args.estimate:
        return cmd_estimate(args, ctx, prompt)
    if args.measure_report:
        return cmd_measure_report(args, ctx, base)
    if args.ab_report:
        if not args.sample:
            ap.error("--ab-report needs --sample N (the same N and --seed as the A/B submits)")
        return cmd_ab_report(args, ctx, base)
    if args.submit:
        return cmd_submit(args, ctx, prompt, db_path, out_dir)
    ap.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
