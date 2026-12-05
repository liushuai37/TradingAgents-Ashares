"""Verify stock-specific shared inputs, as-of membership and the persisted synchronization job."""

import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from server import sector_rotation as archive, sector_rotation_sync as sync
from server.store import Store


class SectorSyncTest(unittest.TestCase):
    symbol = "601398.SH"
    end = date(2026, 12, 2)
    version = "test-epoch:22"

    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store("sqlite:///" + (Path(tmp) / "sector.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.now = datetime(2026, 12, 2, 11, tzinfo=UTC)
        self.calls = []
        self.codes = [f"{801001 + i}.SI" for i in range(31)]
        self.mutate = lambda api, params, result: result

    def read(self, api, params):
        self.calls.append((api, params.copy()))
        if api == "daily-bars":
            self.assertEqual(params["symbols"], "000300.SH")
            start = date.fromisoformat(params["from"])
            dates = [start + timedelta(days=i) for i in range((self.end - start).days + 1)]
            rows = [
                {"exchange": "SSE", "cal_date": str(d), "is_open": int(d.weekday() < 5)}
                for d in dates
            ]
        else:
            self.assertEqual(params["dataVersion"], self.version)
            if api == "indices":
                rows = [{"indexCode": c, "kind": "sw_l1", "name": c[:6]} for c in self.codes]
            elif api == "industry-memberships":
                common = {
                    "symbol": self.symbol,
                    "classificationVersion": "tushare-index_member_all",
                }
                rows = [
                    {
                        **common,
                        "indexCode": self.codes[0],
                        "effectiveFrom": "2020-01-01",
                        "effectiveToExclusive": "2026-12-01",
                        "sourceIsNew": "N",
                    },
                    {
                        **common,
                        "indexCode": self.codes[2],
                        "effectiveFrom": "2026-12-01",
                        "effectiveToExclusive": None,
                        "sourceIsNew": "Y",
                    },
                ]
            else:
                start = date.fromisoformat(params["from"])
                dates = [start + timedelta(days=i) for i in range((self.end - start).days + 1)]
                dates = [str(d) for d in dates if d.weekday() < 5]
                self.assertEqual(len(dates), 11)
                if params["kind"] == "broad":
                    rows = [
                        {
                            "indexCode": "000300.SH",
                            "tradeDate": d,
                            "kind": "broad",
                            "priceUnit": "index_points",
                            "close": str(100 + i),
                        }
                        for i, d in enumerate(dates)
                    ]
                else:
                    rows = [
                        {
                            "indexCode": c,
                            "tradeDate": d,
                            "kind": "sw_l1",
                            "reportedPctChange": str(i - 10),
                            "close": str(100 + i),
                            "amount": "120.34",
                            "priceUnit": "index_points",
                            "amountUnit": "10000_CNY",
                        }
                        for d in dates
                        for i, c in enumerate(self.codes)
                    ]
        return self.mutate(
            api, params, {"dataVersion": self.version, "rows": rows, "nextCursor": None}
        )

    def test_one_shared_watermark_and_effective_interval_per_session(self):
        payload, ref = sync.collect(self.symbol, self.end, self.read)
        self.assertEqual(len(self.calls), 5)
        self.assertEqual(
            [r["industryCodes"] for r in payload["days"][-3:]],
            [[self.codes[0]], [self.codes[2]], [self.codes[2]]],
        )
        self.assertEqual(ref["receiptId"], sync.digest([self.version, payload]))
        self.assertEqual(payload["days"][-1]["pct"][0], -10)
        self.assertEqual(payload["days"][-1]["amount"][0], 120.34)
        with self.store._write() as conn:
            sync.queue.schedule(conn, self.symbol, self.end, self.now)
        self.assertTrue(sync.sync_one(self.store, read=self.read, now=lambda: self.now))
        with self.store.db.connect() as conn:
            state = sync.queue.status(conn, self.symbol, str(self.end))
            self.assertEqual(
                (state["state"], state["completedDays"], state["totalDays"]), ("complete", 11, 11)
            )
            snapshot = archive.get_snapshot(conn, state["stateId"])
            self.assertEqual(snapshot["summary"]["rank"], 29)
            self.assertAlmostEqual(snapshot["summary"]["relativePp"], -8 - (110 / 109 - 1) * 100)
            self.assertEqual(
                archive.states(conn, self.symbol, known_at=self.now - timedelta(seconds=1))[
                    "states"
                ],
                [],
            )
        self.assertFalse(sync.sync_one(self.store, read=self.read, now=lambda: self.now))
        self.now += timedelta(hours=2)
        with self.store._write() as conn:
            sync.queue.schedule(conn, self.symbol, self.end, self.now)
        self.mutate = (
            lambda api, p, r: {**r, "dataVersion": "test-epoch:23"}
            if api == "industry-memberships"
            else r
        )
        sync.sync_one(self.store, read=self.read, now=lambda: self.now)
        with self.store.db.connect() as conn:
            self.assertEqual(sync.queue.status(conn, self.symbol, str(self.end))["state"], "failed")
            self.assertEqual(len(archive.states(conn, self.symbol)["states"]), 1)

    def test_missing_values_memberships_and_calendar(self):
        def missing(api, p, r):
            if api == "industry-memberships":
                r["rows"][-1]["sourceIsNew"] = "N"
            if api == "index-daily-bars" and p["kind"] == "sw_l1":
                r["rows"][-1]["reportedPctChange"] = None
            return r

        self.mutate = missing
        payload, _ = sync.collect(self.symbol, self.end, self.read)
        self.assertEqual(payload["days"][-1]["industryCodes"], [])
        self.assertIsNone(payload["days"][-1]["pct"][-1])
        for api, error in (
            ("daily-bars", sync.MissingCoverage),
            ("indices", sync.MissingCoverage),
            ("index-daily-bars", sync.MissingCoverage),
        ):
            self.mutate = lambda name, p, r, target=api: {**r, "rows": []} if name == target else r
            with self.subTest(api=api), self.assertRaises(error):
                sync.collect(self.symbol, self.end, self.read)
        self.mutate = (
            lambda api, p, r: {**r, "nextCursor": "more"} if api == "industry-memberships" else r
        )
        with self.assertRaises(ValueError):
            sync.collect(self.symbol, self.end, self.read)

    def test_post_close_and_edition_boundary(self):
        with self.store._write() as conn, self.assertRaises(ValueError):
            sync.queue.schedule(conn, self.symbol, self.end, self.now - timedelta(minutes=16))
        with self.store._write() as conn, self.assertRaises(ValueError):
            sync.queue.schedule(conn, self.symbol, date(2017, 6, 1), self.now)
