"""Check that every observer follows a broker credit across independent ICBC strategy sessions."""

import tempfile
import unittest
from datetime import UTC, date, datetime
from pathlib import Path

from fastapi import HTTPException

from server.cockpit_portfolio import portfolio_section
from server.market_collection import SHANGHAI
from server.portfolio import Fill, record_fill
from server.portfolio_distributions import DistributionInput, record_distribution
from server.portfolio_sessions import monitor_at, read_monitors, session_trades, set_monitor
from server.position_disclosures import held_symbols
from server.position_risk import _load_positions
from server.research_cycles import read_cycle
from server.store import Store


class DistributionObservationTest(unittest.TestCase):
    symbol = "601398.SH"

    def setUp(self):
        work = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store("sqlite:///" + (Path(work) / "research.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.day = datetime.now(SHANGHAI).date()

    def trade(self, strategy, side, day, qty, price, mode="offline"):
        trade = Fill(
            mode=mode,
            symbol=self.symbol,
            strategy=strategy,
            side=side,
            date=day,
            time="10:00",
            quantity=qty,
            price=price,
            fees=0,
        )
        return record_fill(self.store, f"{side}/{strategy}/{day}", trade)

    def receipt(self, mode="offline"):
        # A hypothetical, delayed stock-and-cash receipt, separate from ICBC's published cash dividend.
        data = DistributionInput(
            mode=mode,
            symbol=self.symbol,
            recordDate="2025-07-11",
            creditDate="2025-07-16",
            cashAmount="49.37",
            bonusShares=9,
            reference="isolated-demo",
        )
        return record_distribution(self.store, "demo", data)

    def cycle(self, session):
        with self.store.db.connect() as conn:
            return read_cycle(conn, session)

    def test_source_cash_and_credited_shares_follow_different_sessions(self):
        source = self.trade("A", "buy", "2025-07-10", 100, 8.08)
        other = self.trade("B", "buy", "2025-07-10", 200, 8.08)
        sold = self.trade("A", "sell", "2025-07-14", 100, 7.84)
        reopened = self.trade("A", "buy", "2025-07-15", 30, 7.8)
        before = datetime.now(UTC)
        event = self.receipt()

        for fill, quantity, dividend, trade_ids, strategy in [
            (source, 0, 16.46, [source["id"], sold["id"]], "A"),
            (reopened, 33, 0, [reopened["id"]], "A"),
            (other, 206, 32.91, [other["id"]], "B"),
        ]:
            sid = fill["sessionId"]
            current = session_trades(self.store, sid, self.day)
            self.assertEqual(
                (current["stockQuantity"], current["sessionQuantity"]), (239, quantity)
            )
            self.assertEqual([r["id"] for r in current["trades"]], trade_ids)
            self.assertEqual(
                [r["strategy"] for r in current["distributions"][0]["allocations"]], [strategy]
            )
            previous = session_trades(self.store, sid, self.day, before)
            self.assertEqual((previous["stockQuantity"], previous["distributions"]), (230, []))
            self.assertFalse(session_trades(self.store, sid, date(2025, 7, 15))["distributions"])
            review = self.cycle(sid)
            metrics = review["metrics"]
            self.assertEqual(metrics["tradeIds"], trade_ids)
            self.assertEqual(metrics["distributionIds"], [event["id"]])
            self.assertEqual(metrics["totals"]["dividendCash"], dividend)
            self.assertEqual(metrics["totals"]["quantity"], quantity)
            self.assertEqual(review["evidence"]["distributions"], current["distributions"])

        original = self.cycle(source["sessionId"])["metrics"]["totals"]
        self.assertEqual((original["realized"], original["netCashFlow"]), (-7.54, -7.54))
        after = monitor_at(self.store, "offline", self.symbol, self.day, datetime.now(UTC))
        self.assertEqual(
            (after["quantity"], set(after["sessionIds"])),
            (239, {reopened["sessionId"], other["sessionId"]}),
        )

    def test_stock_received_after_archiving_opens_a_traceable_monitored_position(self):
        source = self.trade("A", "buy", "2025-07-10", 100, 8.08, "tushare")
        self.trade("A", "sell", "2025-07-14", 100, 7.84, "tushare")
        self.store.archive_session(source["sessionId"])
        set_monitor(self.store, "tushare", self.symbol, False)
        event = self.receipt("tushare")
        owner = event["allocations"][0]
        sid = owner["creditSessionId"]
        self.assertNotEqual(sid, source["sessionId"])
        now = datetime.now(UTC)
        with self.store.db.connect() as conn:
            position = _load_positions(conn, "tushare", [self.symbol], self.day, now)[
                (self.symbol, "A")
            ]
        self.assertEqual(
            (position["verified"], position["quantity"], position["cycle"], position["session"]),
            (True, 9, owner["creditCycleId"], sid),
        )
        self.assertEqual(
            (position["openingDate"], position["openingDistributionId"]),
            ("2025-07-16", event["id"]),
        )
        self.assertEqual(held_symbols(self.store, now), [self.symbol])
        monitor = read_monitors(self.store, "tushare")["monitors"][0]
        self.assertEqual(
            (monitor["quantity"], monitor["enabled"], monitor["required"], monitor["sessionIds"]),
            (9, True, True, [sid]),
        )
        with self.assertRaises(HTTPException):
            self.store.archive_session(sid)
        with self.assertRaises(HTTPException):
            set_monitor(self.store, "tushare", self.symbol, False)
        item = portfolio_section(self.store, "tushare", self.day, now)["holdings"][0]["strategies"][
            0
        ]
        self.assertEqual(
            (
                item["sessionId"],
                item["sessionLinkReason"],
                item["openingTradeId"],
                item["openingDistributionId"],
            ),
            (sid, "distribution", None, event["id"]),
        )

        unrelated = self.trade("B", "buy", "2025-07-17", 100, 8.00, "tushare")
        self.assertNotIn(unrelated["sessionId"], [sid, source["sessionId"]])
        sale = self.trade("A", "sell", "2025-07-17", 9, 8.00, "tushare")
        self.assertEqual(sale["sessionId"], sid)
        self.assertEqual(self.store.archive_session(sid)["id"], sid)
