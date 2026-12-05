from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import insert

from server import cockpit_stock
from server.cockpit_archive import stamp
from server.framework_instances import instances, instance_changes
from server.store import Store


class CockpitStockTest(unittest.TestCase):
    symbol = "601398.SH"
    day = date(2026, 12, 2)
    known = datetime(2026, 12, 2, 7, 5, tzinfo=timezone.utc)
    version = "19dd82e5-1e51-4727-b910-0cd106f95a1c:7"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Store("sqlite:///" + (Path(folder.name) / "cockpit.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.market = {"tradeDate": self.day.isoformat(), "knownAt": stamp(self.known),
                       "dataVersion": self.version, "availableAt": stamp(self.known)}
        self.row = {"symbol": self.symbol, "tradeDate": self.day.isoformat(), "barSource": "tushare-fixture",
                    "barAvailableAt": stamp(self.known), "bar": {"open": "9.00", "high": "9.20", "low": "8.90",
                    "close": "9.10", "amountCny": "123456.78", "volumeLots": "12.34"}}
        self.page = {"dataVersion": self.version, "units": {"prices": "CNY", "amountCny": "CNY", "volumeLots": "lot"},
                     "rows": [self.row], "nextCursor": None, "availableAt": stamp(self.known),
                     "request": {"symbols": [self.symbol], "from": "2026-11-03", "to": self.day.isoformat(),
                                 "projection": "observed-bars-v1"}}
        self.head = self.enterContext(patch.object(cockpit_stock, "market_view", return_value=self.market))
        self.provider = self.enterContext(patch.object(cockpit_stock, "_read_monitor", return_value=self.page))

    def read(self, at=None, snapshot=None):
        return cockpit_stock.stock_observation(self.store, self.symbol, "tushare", self.day, at or self.known, snapshot)

    def test_stock_exact_economic_day_knowledge_watermark_and_units(self):
        value = self.read()
        self.assertEqual(value["daily"]["rows"], [{"date": "2026-12-02", "open": "9.00", "high": "9.20",
                         "low": "8.90", "close": "9.10", "volumeHands": "12.34", "amountYuan": "123456.78",
                         "source": "tushare-fixture", "availableAt": stamp(self.known)}])
        self.assertEqual(value["daily"]["from"], "2026-11-03")
        self.assertEqual(self.provider.call_args.args[2]["dataVersion"], self.version)
        self.head.assert_called_once_with(self.day, self.known)
        self.row["barAvailableAt"] = stamp(self.known + timedelta(microseconds=1))
        self.assertEqual(self.read()["daily"]["status"], "unavailable")
        earlier = self.known - timedelta(minutes=6)
        self.market.update(knownAt=stamp(earlier), availableAt=stamp(earlier))
        self.page["availableAt"] = stamp(earlier)
        self.row["barAvailableAt"] = stamp(earlier)
        self.assertEqual(self.read(earlier)["daily"]["status"], "unpublished")

    def test_snapshot_with_missing_or_expired_watermark_never_reads_latest(self):
        snapshot = {"asOf": self.day.isoformat(), "mode": "tushare", "knownAt": stamp(self.known),
                    "market": self.market, "portfolio": {"holdings": [], "watchlist": []}}
        with patch.object(cockpit_stock, "read_captured", return_value=snapshot):
            self.market["dataVersion"] = self.market["availableAt"] = None
            self.assertEqual(self.read(snapshot="x")["daily"]["status"], "unpublished")
            self.provider.assert_not_called()
            self.market.update(dataVersion=self.version, availableAt=stamp(self.known))
            self.provider.side_effect = HTTPException(503)
            self.assertEqual(self.read(snapshot="x")["daily"]["status"], "unavailable")
            self.assertEqual(self.provider.call_count, 1)
            before = self.known - timedelta(seconds=1)
            with self.assertRaises(HTTPException) as mismatch:
                self.read(before, snapshot="x")
            self.assertEqual(mismatch.exception.status_code, 409)
        self.head.assert_not_called()

    def test_only_enabled_instances_at_cutoff_and_minutes_bounded_by_epoch_and_watermark(self):
        definition = {"symbol": self.symbol, "frameworkId": "chanlun", "samplingPeriod": "1m"}
        with self.store._write() as conn:
            for key, delta in (("old", -1), ("new", 1)):
                conn.execute(insert(instances).values(id=key, symbol=self.symbol, enabled=True, definition=definition))
                conn.execute(insert(instance_changes).values(instance=key, enabled=True,
                             recorded_at=stamp(self.known + timedelta(seconds=delta))))
        view = {**definition, "stateId": "observed-state", "dataVersion": self.version, "asOf": self.day.isoformat(),
                "availableAt": stamp(self.known - timedelta(minutes=1)), "projectedAt": stamp(self.known),
                "ruleVersion": "test-rules", "summary": {"counts": {"bars": 1}}}
        with patch.object(cockpit_stock, "observation_at", return_value=view) as read:
            framework, = self.read()["frameworks"]
            self.assertEqual((framework["instanceId"], framework["status"], framework["observation"]["availableAt"]),
                             ("old", "observed", stamp(self.known)))
            self.assertEqual(read.call_args.args[-1], self.known)
            for unknown in (self.version[:-1] + "8", "other-epoch:1"):
                view["dataVersion"] = unknown
                self.assertEqual(self.read()["frameworks"][0]["status"], "unavailable")
            frozen = {"asOf": self.day.isoformat(), "mode": "tushare", "knownAt": stamp(self.known),
                      "market": self.market, "portfolio": {"holdings": [{"symbol": self.symbol, "frameworks": []}]}}
            with patch.object(cockpit_stock, "read_captured", return_value=frozen):
                self.assertEqual(self.read(snapshot="frozen")["frameworks"], [])

    def test_rejects_invalid_cutoff_stock_and_unit(self):
        for boundary in (self.known.replace(tzinfo=None), self.known - timedelta(days=1)):
            with self.assertRaises(HTTPException) as invalid:
                self.read(boundary)
            self.assertEqual(invalid.exception.status_code, 422)
        self.row["symbol"] = "000001.SZ"
        self.assertEqual(self.read()["daily"]["status"], "unavailable")
        self.row["symbol"] = self.symbol
        self.page["units"]["amountCny"] = "thousand_CNY"
        self.assertEqual(self.read()["daily"]["status"], "unavailable")
