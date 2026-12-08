#!/usr/bin/env python3
"""Tests for db.seed_channels on a channel list without working values (the published list carries no band and no
score: docs/STANDARD.md): every channel is loaded alike, and a list that has them keeps its own. No network.

  python3 -I pipeline/test_seed_even.py
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import export_d1  # noqa: E402
import taxonomy  # noqa: E402

# The published shape: descriptive fields only (fictional channels).
PUBLISHED = [
    {"handle": "@example-monastery", "channel_id": "UC" + "a" * 22, "name": "Example Monastery", "category": "thai-forest",
     "language": "th", "region": "th", "tradition": "theravada", "kind": "official", "why": "A monastery's own talks",
     "school": "thai-forest", "content": "teaching"},
    {"handle": "@example-archive", "channel_id": "UC" + "b" * 22, "name": "示例道场", "category": "chan",
     "language": "zh", "region": "tw", "tradition": "mahayana", "kind": "archive", "why": "Talks kept by students",
     "school": "chan", "content": "teaching"},
    {"handle": "@example-creator", "channel_id": "UC" + "c" * 22, "name": "Example Creator", "category": "insight",
     "language": "en", "region": "us", "tradition": "theravada", "kind": "creator", "why": "Guided meditation",
     "school": "insight", "content": "meditation"},
]


class SeedEvenTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.con = db.init_db(self.dir / "pipeline.db")

    def tearDown(self) -> None:
        self.con.close()
        self.tmp.cleanup()

    def seed(self, rows: list[dict]) -> dict[str, tuple]:
        path = self.dir / "channels.jsonl"
        path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
        self.assertEqual(db.seed_channels(self.con, path), len(rows))
        return {r["channel_id"]: (r["band"], r["layer"], r["score"])
                for r in self.con.execute("SELECT channel_id, band, layer, score FROM channels")}

    def test_published_list_loads_every_channel_alike(self):
        got = self.seed(PUBLISHED)
        self.assertEqual(set(got.values()), {(db.EVEN_BAND, db.EVEN_LAYER, None)})
        # what the export and the site then read is the same for every channel: no bonus tells them apart
        self.assertEqual({export_d1.BAND_RANK.get(b, 3) for b, _, _ in got.values()}, {0})
        self.assertEqual({taxonomy.LAYER_BOOST[layer] for _, layer, _ in got.values()}, {taxonomy.LAYER_BOOST[db.EVEN_LAYER]})

    def test_working_list_keeps_its_values(self):
        row = {**PUBLISHED[0], "band": "收录", "score": 70, "layer": "listed"}
        got = self.seed([row])
        self.assertEqual(got[row["channel_id"]], ("收录", "listed", 70))

    def test_reseeding_the_published_list_over_a_working_one(self):
        """A database seeded from the working list and then from the published one ends with every channel alike."""
        self.seed([{**PUBLISHED[0], "band": "候补", "score": 50, "layer": "watch"}])
        got = self.seed(PUBLISHED)
        self.assertEqual(set(got.values()), {(db.EVEN_BAND, db.EVEN_LAYER, None)})


if __name__ == "__main__":
    unittest.main()
