"""Exercise durable scheduling and packet verification against simulated local market responses."""

import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

from sqlalchemy import select

from server import dragon_disclosures as archive, dragon_sync as sync
from server.store import Store


class DragonSyncTest(unittest.TestCase):
    stock = "601398.SH"
    end = date(2026, 12, 2)

    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store("sqlite:///" + (Path(temp) / "sync.sqlite").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.now = datetime.fromisoformat("2026-12-02T18:01:00+08:00")
        self.calls = []
        self.mutate = lambda method, dataset, result: result

    def state(self):
        with self.store.db.connect() as conn:
            return conn.scalar(select(sync.jobs.c.state))

    def schedule(self, **kwargs):
        with self.store._write() as conn:
            return sync.schedule(conn, self.stock, self.end, self.now, **kwargs)

    def call(self, method, endpoint, params):
        self.calls.append((method, endpoint, params.copy()))
        if endpoint == "daily-bars":
            start = date.fromisoformat(params["from"])
            dates = [start + timedelta(days=i) for i in range((self.end - start).days + 1)]
            return self.mutate(
                method,
                "calendar",
                {
                    "dataVersion": "fixture",
                    "rows": [
                        {"exchange": "SSE", "cal_date": str(d), "is_open": int(d.weekday() < 5)}
                        for d in dates
                    ],
                },
            )
        dataset, d = params["dataset"], params["tradeDate"]
        result = {
            "state": "queued",
            "symbol": self.stock,
            "dataset": dataset,
            "requestId": "dragon-20261202T10",
            "from": d,
            "to": d,
        }
        if method == "GET":
            self.assertEqual(params["requestId"], result["requestId"])
            rows = []
            if d == str(self.end) and dataset == "top_list":
                rows = [
                    {
                        "ts_code": self.stock,
                        "trade_date": "20261202",
                        "reason": "样例原因",
                        "net_amount": 300,
                    }
                ]
            result.update(
                state="complete",
                rows=rows,
                source="测试行情源",
                dataVersion=sync._digest(rows),
                availableAt=self.now.isoformat(),
            )
        return self.mutate(method, dataset, result)

    def tick(self):
        return sync.sync_one(self.store, call=self.call, now=lambda: self.now)

    def test_pending_requests_resume_by_original_id_after_restart(self):
        self.assertEqual(self.schedule()["state"], "queued")
        self.assertTrue(self.tick())
        self.assertEqual(self.state()["state"], "running")
        self.assertFalse(self.tick())
        self.assertEqual(
            sum(1 for m, e, p in self.calls if m == "POST" and e == "dragon-disclosures"), 10
        )
        self.store.db.dispose()
        self.now += timedelta(seconds=6)
        self.tick()
        self.assertEqual(self.state()["completedDays"], 9)
        self.now += timedelta(seconds=6)
        self.tick()
        completed = self.state()
        self.assertEqual((completed["state"], completed["completedDays"]), ("complete", 10))
        self.assertFalse(self.tick())
        self.assertEqual(sum(1 for m, e, p in self.calls if e == "daily-bars"), 1)
        with self.store.db.connect() as conn:
            view = archive.get_snapshot(conn, completed["stateId"])
            self.assertEqual(view["summary"]["lastListedObservation"]["seatCoverage"], "empty")
            self.assertEqual(len(view["snapshot"]["sourceRef"]["receipts"]), 11)
            with self.assertRaises(KeyError):
                archive.get_snapshot(
                    conn, completed["stateId"], known_at=self.now - timedelta(seconds=1)
                )
        # A later corrupted refresh cannot replace the published receipt with fabricated emptiness.
        self.now += timedelta(hours=2)
        self.schedule()
        self.tick()
        self.now += timedelta(seconds=6)
        self.mutate = (
            lambda m, d, r: {**r, "dataVersion": "tampered"}
            if m == "GET" and d == "top_list"
            else r
        )
        self.tick()
        self.assertEqual(self.state()["state"], "failed")
        with self.store.db.connect() as conn:
            self.assertEqual(
                [x["stateId"] for x in archive.states(conn, self.stock)["states"]],
                [completed["stateId"]],
            )

    def test_unknown_list_cannot_be_empty_and_missing_seats_are_partial(self):
        self.mutate = (
            lambda m, d, r: {"state": "unavailable", "reason": "permission"}
            if d == "top_list"
            else r
        )
        self.schedule()
        self.tick()
        self.assertEqual(self.state()["state"], "unavailable")
        self.mutate = (
            lambda m, d, r: {"state": "unavailable", "reason": "no_authorized_account"}
            if d == "top_inst"
            else r
        )
        self.schedule(manual=True)
        self.tick()
        self.now += timedelta(seconds=6)
        self.tick()
        final = self.state()
        self.assertEqual(final["state"], "partial")
        with self.store.db.connect() as conn:
            view = archive.get_snapshot(conn, final["stateId"])
        self.assertEqual(view["summary"]["coverage"], "listed")
        self.assertEqual(view["snapshot"]["raw"]["missingSeatDays"], [str(self.end)])
        self.assertEqual(view["summary"]["lastListedObservation"]["seatCoverage"], "unavailable")

    def test_bad_calendar_and_early_requests(self):
        with self.assertRaises(ValueError), self.store._write() as conn:
            sync.schedule(conn, self.stock, self.end, self.now - timedelta(minutes=2))
        self.mutate = lambda m, d, r: {**r, "rows": r["rows"][:-1]} if d == "calendar" else r
        self.schedule()
        self.tick()
        self.assertEqual(self.state()["state"], "failed")
        self.assertEqual(len(self.calls), 1)
