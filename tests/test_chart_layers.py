import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import insert
from server.store import Store, tasks, price_series
from server.chart_layers import ChartSettings, read_view, write_view


class ChartLayersTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "db").as_posix())
        self.addCleanup(self.store.db.dispose)
        with self.store.db.begin() as conn:
            conn.execute(insert(tasks).values(id="task", status="succeeded", input={}))
            conn.execute(insert(price_series).values(task="task", seq=4, snapshot={
                "evidence":"e1", "symbol":"600519.SH", "priceBasis":"unadjusted",
                "bars":[{"date":"2026-11-16", "open":10, "high":12, "low":9, "close":11}, {"date":"2026-11-17", "open":11, "high":12, "low":9, "close":10}]}))
        self.scope = ("task", "e1", "day", "raw")
        self.view = ChartSettings(layers=[{"id":"a", "type":"note", "label":"观察", "points":[{"date":"2026-11-16", "price":10}]}])

    def test_round_trip_is_bound_to_immutable_snapshot_and_concurrent_edits_detected(self):
        self.assertEqual(read_view(self.store, *self.scope)["revision"], 0)
        saved = write_view(self.store, *self.scope, self.view)
        self.assertEqual(read_view(self.store, *self.scope), saved)
        self.assertEqual(saved["researchId"], "task")
        self.assertEqual(saved["symbol"], "600519.SH")
        with self.assertRaises(HTTPException) as caught:
            write_view(self.store, *self.scope, self.view)
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(write_view(self.store, *self.scope, ChartSettings(revision=1))["revision"], 2)
        self.assertEqual(read_view(self.store, "task", "e1", "week", "raw")["revision"], 0)

    def test_unknown_scope_missing_basis_or_non_observed_anchor_rejected(self):
        for args, status in [
            (("task", "absent", "day", "raw"), 404),
            (("task", "e1", "day", "qfq"), 422),
            (("task", "e1", "week", "raw"), 422)]:
            with self.assertRaises(HTTPException) as caught:
                write_view(self.store, *args, self.view)
            self.assertEqual(caught.exception.status_code, status)

