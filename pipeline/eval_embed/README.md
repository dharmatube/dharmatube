# Embedding model comparison

Re-run this whenever a newer embedding model is worth a look (check at least once a quarter, and when Workers AI adds one).

`run.py` samples 2,500 videos from the local database by language, embeds them with each model, runs the
queries in `queries.json` (12 languages, one unrelated query to find the score floor) and writes `results.json`
with the top 8 per query. Needs `CF_AI_TOKEN`. Costs under $0.01. Run it from a scratch directory: it writes
its sample and vectors next to itself.

2026-11-15: bge-m3 1024 vs qwen3-embedding-0.6b cut to 256. qwen3 better on 9 queries, bge-m3 on 5, 10 even;
Sinhala was qwen3's weak spot. Judged by reading the top 5, no native-speaker check.
