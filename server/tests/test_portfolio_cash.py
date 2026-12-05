import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import select, update

from server.portfolio import Fill, portfolio, record_fill, snapshots
from server.portfolio_cash import CashMovement, record_movement
from server.portfolio_sessions import trade_links
from server.store import Store


class PortfolioCashTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Store("sqlite:///" + (Path(folder.name) / "account.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.day = date(2026, 12, 2)

    def movement(self, key, kind, amount, day="2026-11-16"):
        return record_movement(self.store, key, CashMovement(mode="offline", kind=kind, amount=amount, date=day, note="样例"))

    def trade(self, key, side, day, quantity, price):
        return record_fill(self.store, key, Fill(mode="offline", symbol="601398.SH", strategy="A",
                           side=side, date=day, time="10:00", quantity=quantity, price=price, fees=1, judgment="样例"))

    def test_external_flows_and_separate_strategies_reconcile(self):
        balance = lambda: portfolio(self.store, "offline", self.day)["account"]
        self.assertIsNone(balance()["cash"])
        opening = self.movement("opening", "opening", 1000)
        self.assertEqual(self.movement("opening", "opening", 1000), opening)
        for key, kind in [("opening2", "opening"), ("opening", "deposit")]:
            with self.assertRaises(HTTPException):
                self.movement(key, kind, 1000)
        self.movement("deposit", "deposit", "50.25")
        self.movement("out", "withdrawal", "20.15")
        self.trade("buy", "buy", "2026-11-16", 100, 8)
        self.assertEqual(balance()["cash"], 229.1)
        self.assertIsNone(balance()["totalAssets"])
        self.trade("sell", "sell", "2026-11-17", 100, 9)
        self.assertEqual(balance()["totalAssets"], 1128.1)
        self.assertEqual(len(balance()["cashFlows"]), 3)
        self.assertIsNone(portfolio(self.store, "tushare", self.day)["account"]["cash"])
        with self.assertRaises(HTTPException):
            self.trade("too-early", "buy", "2026-11-13", 10, 5)

    def test_unrecorded_legacy_buy_makes_historical_inventory_and_cash_unknown(self):
        self.movement("start", "opening", 1000)
        buy = self.trade("buy", "buy", "2026-11-16", 100, 5)
        self.trade("sell", "sell", "2026-11-17", 10, 6)
        with self.store._write() as conn:
            conn.execute(update(trade_links).where(trade_links.c.trade == buy["id"]).values(recorded_at=None))
        cutoff = datetime.now(timezone.utc)
        current = portfolio(self.store, "offline", self.day, known_at=cutoff)
        self.assertEqual(current["account"]["unknownRecordedAtCount"], 1)
        self.assertIsNone(current["totals"]["cost"])
        self.assertIsNone(current["account"]["cash"])
        self.assertIsNone(current["strategyPositions"][0]["quantity"])
        earlier = portfolio(self.store, "offline", self.day, known_at=cutoff - timedelta(days=600))
        self.assertEqual(earlier["positions"], [])
        with self.store.db.connect() as conn:
            self.assertIsNone(conn.scalar(select(snapshots.c.id)))
