from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from fastapi import HTTPException

from server.research_comparison import compare
from server.store import Store


class ResearchComparisonTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.store = Store("sqlite:///" + (Path(temporary.name) / "compare.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))

    def test_reports_remain_separate_and_only_appear_after_their_own_publication(self):
        inputs = {"symbol": "601398.SH", "mode": "offline", "date": "2026-11-18", "question": "首次研究"}
        left = self.store.enqueue(inputs, {"workflow": {"id": "general"}}, "left")
        first = self.store.claim()
        self.store.finish(first["id"], first["lease"], report={"title": "最初判断", "text": "记录甲", "sources": ["旧观察"]})
        right = self.store.enqueue({**inputs, "date": "2026-12-02", "question": "后续研究"},
                                   {"workflow": {"id": "general"}}, "right")
        cutoff = datetime.now(timezone.utc)
        second = self.store.claim()
        self.store.finish(second["id"], second["lease"], report={"parts": [
            {"kind": "paragraph", "runs": [{"text": "修订后的看法" * 1000}]}], "sources": ["新观察"]})
        old = compare(self.request, left["id"], right["id"], cutoff)
        self.assertEqual(old["left"]["report"]["excerpt"], "记录甲")
        self.assertIsNone(old["right"]["report"])
        latest = compare(self.request, left["id"], right["id"])
        self.assertEqual(latest["left"]["report"]["sources"], ["旧观察"])
        self.assertEqual(latest["right"]["report"]["sources"], ["新观察"])
        self.assertTrue(latest["right"]["report"]["truncated"])
        self.assertEqual(len(latest["right"]["report"]["excerpt"]), 4000)
        self.assertNotEqual(latest["left"]["sessionId"], latest["right"]["sessionId"])

    def test_invalid_selection_and_cutoff_are_reported(self):
        for args, status in [(("a", "a", None), 422), (("a", "b", datetime(2025, 1, 1)), 422),
                             (("a", "b", datetime.now(timezone.utc) + timedelta(days=1)), 422),
                             (("a", "b", None), 404)]:
            with self.subTest(args=args), self.assertRaises(HTTPException) as error:
                compare(self.request, *args)
            self.assertEqual(error.exception.status_code, status)
