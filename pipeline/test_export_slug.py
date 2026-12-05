#!/usr/bin/env python3
"""Tests for export_d1.slugify() (Latin accents fold, marks of other scripts stay, NFC, 80-char cap) and
export_d1.majority_tradition() (teachers/texts outside the glossary take the tradition of >= 80 % of their videos).
Stdlib unittest; the export test runs on a throwaway synthetic database and glossary in a temp dir.

  python3 -I pipeline/test_export_slug.py
"""
from __future__ import annotations

import contextlib
import io
import json
import re
import shutil
import sqlite3
import sys
import tempfile
import unicodedata
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402
import export_d1  # noqa: E402
from export_d1 import majority_tradition, slugify  # noqa: E402

NFC = lambda s: unicodedata.normalize("NFC", s)  # noqa: E731
SRI = "\u0dc1\u0dca\u200d\u0dbb\u0dd3"  # ශ්‍රී: the ZWJ is part of the word
NFD = lambda s: unicodedata.normalize("NFD", s)  # noqa: E731


def old_slugify(name: str) -> str:
    """export_d1.slugify() as it was before 2026-11-20: Latin names must still come out exactly like this."""
    s = unicodedata.normalize("NFKD", name)
    s = "".join(ch for ch in s if not unicodedata.combining(ch)).lower()
    s = re.sub(r"[^\w]+", "-", s).strip("-_")
    return s[:80]


def is_mark(ch: str) -> bool:
    return unicodedata.category(ch)[0] == "M"


class SlugifyTest(unittest.TestCase):
    def test_latin_accents_fold(self):
        self.assertEqual(slugify("Thích Nhất Hạnh"), "thich-nhat-hanh")
        self.assertEqual(slugify("Pema Chödrön"), "pema-chodron")
        self.assertEqual(slugify("Bhikkhu Ñāṇamoli"), "bhikkhu-nanamoli")
        self.assertEqual(slugify("  Ven. Ṭhānissaro   Bhikkhu!! "), "ven-thanissaro-bhikkhu")
        self.assertEqual(slugify("S.N. Goenka (Vipassana)"), "s-n-goenka-vipassana")

    def test_vietnamese_d(self):
        self.assertEqual(slugify("Thích Đạo Thịnh"), "thich-dao-thinh")
        self.assertEqual(slugify("ĐỨC ĐẠT LAI LẠT MA"), "duc-dat-lai-lat-ma")
        self.assertEqual(slugify(NFD("Thích Đạo Thịnh")), "thich-dao-thinh")

    def test_latin_unchanged_from_before(self):
        names = ["Ajahn Chah", "Thích Nhất Hạnh", "Pema Chödrön", "Dzongsar Jamyang Khyentse Rinpoche", "a__b  _c_",
                 "ﬁve Ⅳ ²", "Ñāṇamoli—Bodhi", "Tenzin‍Palmo", "xःy", "İstanbul Sangha", "Æsir Ørsted Łódź ß",
                 "Ven. Dr. K. Sri Dhammananda Nayaka Maha Thera, Chief High Priest of Malaysia and Singapore (1919-2006)",
                 "Venerable Master Hsing Yun of Fo Guang Shan, founder of the Buddha's Light International Associat-ion x",
                 "-leading and trailing-", "Kṣitigarbha Bodhisattva Mūlapraṇidhāna Sūtra"]
        for n in names:
            self.assertEqual(slugify(n), old_slugify(n), n)
        long = "a" * 79 + " " + "b" * 10           # the old cut keeps a trailing '-' at 80: unchanged
        self.assertEqual(slugify(long), old_slugify(long))
        self.assertTrue(slugify(long).endswith("-"))

    def test_thai(self):
        self.assertEqual(slugify("อินทร์ถวาย สันตุสสโก"), "อินทร์ถวาย-สันตุสสโก")
        self.assertEqual(old_slugify("อินทร์ถวาย สันตุสสโก"), "อ-นทร-ถวาย-ส-นตสสโก")   # the bug
        self.assertEqual(slugify("หลวงพ่อชา สุภัทโท"), "หลวงพ่อชา-สุภัทโท")
        self.assertEqual(slugify("พระอาจารย์มั่น ภูริทตฺโต"), "พระอาจารย์มั่น-ภูริทตฺโต")

    def test_khmer(self):
        self.assertEqual(slugify("សម្តេច ព្រះមហាឃោសានន្ទ"), "សម្តេច-ព្រះមហាឃោសានន្ទ")

    def test_burmese(self):
        self.assertEqual(slugify("ဦးပဏ္ဍိတ ဆရာတော်"), NFC("ဦးပဏ္ဍိတ-ဆရာတော်"))
        self.assertEqual(slugify("မိုးကုတ် ဆရာတော်"), "မိုးကုတ်-ဆရာတော်")

    def test_tibetan(self):
        self.assertEqual(slugify("བསོད་ནམས་རྒྱ་མཚོ་"), "བསོད-ནམས-རྒྱ-མཚོ")   # tsheg separates, subjoined letters stay
        self.assertEqual(slugify("ཀླུ་སྒྲུབ"), "ཀླུ-སྒྲུབ")

    def test_devanagari_sinhala_bengali(self):
        self.assertEqual(slugify("आचार्य शान्तिदेव"), "आचार्य-शान्तिदेव")
        self.assertEqual(slugify("नागार्जुन"), "नागार्जुन")
        self.assertEqual(slugify(SRI + " ඥානාරාම හිමි"), SRI + "-ඥානාරාම-හිමි")   # the ZWJ in ශ්‍රී stays
        self.assertEqual(slugify("অতীশ দীপংকর"), "অতীশ-দীপংকর")

    def test_korean_nfc(self):
        self.assertEqual(slugify("틱낫한 스님"), "틱낫한-스님")
        self.assertEqual(slugify(NFD("틱낫한 스님")), "틱낫한-스님")
        s = slugify(NFD("법륜스님의 즉문즉설"))
        self.assertEqual(s, NFC(s))
        self.assertEqual(s, "법륜스님의-즉문즉설")
        self.assertNotEqual(old_slugify("틱낫한"), "틱낫한")                      # the bug: jamo

    def test_japanese_dakuten(self):
        self.assertEqual(slugify("ダライ・ラマ"), "ダライ-ラマ")
        self.assertEqual(slugify("ｶﾞﾝｼﾞｰ"), "ガンジー")                           # halfwidth folds, dakuten stays
        self.assertEqual(slugify("道元禅師"), "道元禅師")
        self.assertEqual(slugify(NFD("ブッダの言葉")), "ブッダの言葉")
        self.assertEqual(old_slugify("ブッダ"), "フッタ")                          # the bug

    def test_chinese(self):
        self.assertEqual(slugify("一行禅师"), "一行禅师")
        self.assertEqual(slugify("印光大師（淨土宗）"), "印光大師-淨土宗")
        self.assertEqual(slugify("《金剛經》講記"), "金剛經-講記")

    def test_mixed(self):
        self.assertEqual(slugify("Ajahn Chah (อาจารย์ชา)"), "ajahn-chah-อาจารย์ชา")
        self.assertEqual(slugify("Thích Nhất Hạnh 一行禪師"), "thich-nhat-hanh-一行禪師")
        self.assertEqual(slugify("Lama Zopa / ལྷ་མ"), "lama-zopa-ལྷ-མ")
        self.assertEqual(slugify("Ñāṇa ញាណ"), "nana-ញាណ")

    def test_cap_keeps_clusters(self):
        full = "ข" + "กิ" * 50                          # index 80 is a vowel sign: back off to the letter
        s = slugify(full)
        self.assertLessEqual(len(s), 80)
        self.assertTrue(full.startswith(s))
        self.assertFalse(is_mark(full[len(s)]))
        self.assertEqual(len(s), 79)
        full = "กิ่" * 40                                # three code points per cluster
        s = slugify(full)
        self.assertEqual(len(s) % 3, 0)
        self.assertEqual(s, "กิ่" * (len(s) // 3))
        self.assertEqual(slugify("가" * 100), "가" * 80)  # NFC syllables, not jamo, are counted
        full = "क" + " " + "कि" * 60
        s = slugify(full)
        self.assertLessEqual(len(s), 80)
        self.assertFalse(s.endswith("-"))
        for n in (SRI * 30, "ঐ" * 79 + "ক্ষি" * 3):
            s = slugify(n)
            self.assertLessEqual(len(s), 80)
            self.assertFalse(s.endswith("‍"))
            self.assertTrue(len(s) == len(n) or not is_mark(n[len(s)]) and n[len(s) - 1] != "‍")

    def test_nothing_left(self):
        self.assertEqual(slugify("—・—"), "")
        self.assertEqual(slugify("ิิ"), "")   # marks with no letter: separators, as before


class MajorityTraditionTest(unittest.TestCase):
    def test_rule(self):
        self.assertEqual(majority_tradition({"theravada": 8, "mahayana": 2}), "theravada")     # exactly 80 %
        self.assertIsNone(majority_tradition({"theravada": 7, "mahayana": 2}))                # 77.8 %
        self.assertEqual(majority_tradition({"theravada": 3}), "theravada")                   # 3 videos is enough
        self.assertIsNone(majority_tradition({"theravada": 2}))                               # 2 is not
        self.assertIsNone(majority_tradition({}))
        self.assertIsNone(majority_tradition({"pan": 9, "theravada": 1}))                     # 'pan' is never the answer
        self.assertEqual(majority_tradition({"vajrayana": 4, "pan": 1}), "vajrayana")        # but counts toward the total
        self.assertIsNone(majority_tradition({"vajrayana": 3, "pan": 1}))                     # 75 %
        self.assertEqual(majority_tradition({"vajrayana": 80, "mahayana": 19, "secular": 1}), "vajrayana")
        self.assertIsNone(majority_tradition({"vajrayana": 79, "mahayana": 21}))
        self.assertEqual(majority_tradition({"secular": 5}), "secular")


class ExportTraditionTest(unittest.TestCase):
    """End to end through export_d1.main() on a synthetic database: the rule applies to teachers and texts outside the
    glossary, glossary values win, topics stay NULL, non-Latin slugs reach video_entities intact."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="dt-slug-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_export(self):
        path, gl_dir, out = self.tmp / "t.db", self.tmp / "glossary", self.tmp / "seed"
        gl_dir.mkdir()
        (gl_dir / "teachers.jsonl").write_text(json.dumps(
            {"slug": "glossed-teacher", "names": {"en": "Glossed Teacher"}, "tradition": "vajrayana"}) + "\n", "utf-8")
        con = db.connect(path)
        chans = {"T": "theravada", "M": "mahayana", "P": None}
        for c, trad in chans.items():
            con.execute("INSERT INTO channels (channel_id, name, band, layer, pull_status, api_title, tradition, excluded) "
                        "VALUES (?,?,?,?,?,?,?,0)", (f"UC{c * 22}", f"Channel {c}", "主推", "core", "done", f"API {c}", trad))
        plan = {  # channel: [teachers/texts/topics per video]
            "T": [{"teachers": ["Ajahn Testa", "Mixed Teacher", "Two Videos", "Glossed Teacher"], "texts": ["Some Sutta"],
                   "topics": ["impermanence"]}] * 2
                 + [{"teachers": ["Ajahn Testa", "Mixed Teacher", "Glossed Teacher"], "texts": ["Some Sutta"],
                     "topics": ["impermanence"]}]
                 + [{"teachers": ["Ajahn Testa", "Glossed Teacher", "อินทร์ถวาย สันตุสสโก"], "topics": ["impermanence"]}],
            "M": [{"teachers": ["Ajahn Testa", "Mixed Teacher"]}, {"teachers": ["Mixed Teacher", "틱낫한"]}],
            "P": [{"teachers": ["Pan Teacher"]}] * 3,
        }
        k = 0
        for c, labels in plan.items():
            for lab in labels:
                vid = f"v{k:010d}"
                k += 1
                con.execute("""INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec,
                     privacy, detail_fetched, embeddable, live_broadcast) VALUES (?,?,?,?,?,1800,'public',1,1,'none')""",
                            (vid, f"UC{c * 22}", f"Talk {k}", "desc", f"2025-01-{k + 1:02d}T00:00:00Z"))
                con.execute("INSERT INTO labels (video_id, prompt_version, model, json, created_at) VALUES (?,?,?,?,?)",
                            (vid, "v1", "m", json.dumps({"dharma_relevance": 3, "is_commercial": False, **lab}),
                             "2026-01-01T00:00:00Z"))
        con.commit()
        con.close()
        argv = ["export_d1.py", "--db", str(path), "--out", str(out), "--glossary-dir", str(gl_dir)]
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(export_d1.main(), 0)
        mem = sqlite3.connect(":memory:")
        mem.execute("CREATE TABLE entities (type, slug, name, names, search, gloss_zh, gloss_en, note, tradition, school, "
                    "years, count, n_traditions, PRIMARY KEY (type, slug))")
        mem.execute("CREATE TABLE video_entities (type, slug, video_id, rank_score, PRIMARY KEY (type, slug, video_id))")
        mem.execute("CREATE TABLE entity_traditions (type, slug, tradition, count, PRIMARY KEY (type, slug, tradition))")
        for f in sorted(out.glob("*.sql")):
            if re.search(r"_(entities|video_entities|entity_traditions)\.sql$", f.name):
                mem.executescript(f.read_text("utf-8"))
        trad = {(t, s): tr for t, s, tr in mem.execute("SELECT type, slug, tradition FROM entities")}
        self.assertEqual(trad[("teacher", "ajahn-testa")], "theravada")       # 4 of 5
        self.assertIsNone(trad[("teacher", "mixed-teacher")])                 # 3 of 5
        self.assertIsNone(trad[("teacher", "two-videos")])                    # only 2 videos
        self.assertEqual(trad[("teacher", "glossed-teacher")], "vajrayana")   # the glossary wins over 4 of 4 theravada
        self.assertIsNone(trad[("teacher", "pan-teacher")])                   # 'pan' channels only
        self.assertEqual(trad[("text", "some-sutta")], "theravada")
        self.assertIsNone(trad[("topic", "impermanence")])                    # topics untouched
        self.assertIn(("teacher", "อินทร์ถวาย-สันตุสสโก"), trad)
        self.assertIn(("teacher", "틱낫한"), trad)
        ve = {(t, s) for t, s in mem.execute("SELECT type, slug FROM video_entities")}
        self.assertIn(("teacher", "อินทร์ถวาย-สันตุสสโก"), ve)
        n = dict(((t, s), c) for t, s, c in mem.execute("SELECT type, slug, sum(count) FROM entity_traditions GROUP BY 1, 2"))
        self.assertEqual(n[("teacher", "ajahn-testa")], 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
