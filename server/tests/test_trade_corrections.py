import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import select, update

from server.portfolio import Fill, fills, portfolio, record_fill, stored_snapshot
from server.portfolio_cash import CashMovement, record_movement
from server.portfolio_corrections import CorrectTrade, correct_trade, trade_history
from server.portfolio_sessions import monitor_at, read_monitors, session_trades, set_monitor, trade_links
from server.store import Store


class TradeCorrectionTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "ledger.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.fill = Fill(mode="offline", symbol="601398.SH", strategy="A", date="2026-11-16", time="10:00",
                         side="buy", quantity=100, price="5", fees="1")
        self.day = date(2026, 11, 20)
        self.buy = record_fill(self.store, "buy", self.fill)

    def changed_fill(self, **changes):
        return Fill.model_validate({**self.fill.model_dump(), **changes})

    def change(self, key, expected, replacement, trade=None):
        return correct_trade(self.store, trade or self.buy["id"], key, CorrectTrade(
            expectedRevision=expected, reason="以交割单核实", replacement=replacement))

    def read(self, known=None, day=None):
        return portfolio(self.store, "offline", day or self.day, known_at=known)

    def test_restatement_revalues_later_sale_and_preserves_other_sleeve_and_frozen_reads(self):
        record_movement(self.store, "fund", CashMovement(mode="offline", kind="opening", amount="5000",
                                                        date=self.fill.date, note="测试账户期初"))
        record_fill(self.store, "other", self.changed_fill(strategy="B", price="7"))
        record_fill(self.store, "sell", self.changed_fill(date="2026-11-17", side="sell", quantity=20, price="8"))
        before = self.read()
        cutoff = datetime.now(timezone.utc)
        changed = self.changed_fill(price="6", fees="2")
        response = self.change("amend", 1, changed)
        current = self.read()
        a, b = current["strategyPositions"]
        self.assertEqual((a["quantity"], a["cost"], a["realized"]), (80, 481.6, 38.6))
        self.assertEqual(b, before["strategyPositions"][1])
        self.assertEqual(current["account"]["cash"], before["account"]["cash"] - 101)
        self.assertEqual((response["revision"], response["previous"]["price"], response["replacement"]["price"]), (2, 5, 6))
        self.assertEqual(self.read(cutoff)["account"]["cash"], before["account"]["cash"])
        self.assertEqual(stored_snapshot(self.store, before["snapshotId"]), before)
        self.assertEqual(trade_history(self.store, self.buy["id"], known_at=cutoff)["revision"], 1)
        self.assertEqual(trade_history(self.store, self.buy["id"])["corrections"], [response])
        stamped = datetime.fromisoformat(response["recordedAt"])
        self.assertEqual(self.read(stamped)["trades"][0]["price"], 6)
        with self.assertRaises(HTTPException):
            trade_history(self.store, self.buy["id"],
                          known_at=datetime.fromisoformat(self.buy["recordedAt"]) - timedelta(microseconds=1))
        self.assertEqual(record_fill(self.store, "buy", self.fill), self.buy)

    def test_backdated_replacement_void_receipts_and_exact_date_boundaries(self):
        # The new Nov 13 execution was first recorded as a Nov 16 buy.
        moved = self.changed_fill(date="2026-11-13")
        cutoff = datetime.now(timezone.utc)
        corrected = self.change("move", 1, moved)
        day = date(2026, 11, 13)
        self.assertEqual(self.read(cutoff, day)["trades"], [])
        self.assertEqual(self.read(day=day)["trades"][0]["date"], day.isoformat())
        void = self.change("cancel", 2, None)
        today = self.read(day=day)
        self.assertEqual((today["trades"], today["positions"]), ([], []))
        audit = today["voidedTrades"][0]
        self.assertEqual((audit["id"], audit["revision"], audit["date"], audit["correctedAt"]),
                         (self.buy["id"], 3, day.isoformat(), void["recordedAt"]))
        sid = self.buy["sessionId"]
        session = session_trades(self.store, sid, day)
        self.assertEqual((session["sessionQuantity"], session["voidedTrades"]), (0, [audit]))
        earlier = session_trades(self.store, sid, day, datetime.fromisoformat(corrected["recordedAt"]))
        self.assertEqual((earlier["sessionQuantity"], earlier["voidedTrades"]), (100, []))
        self.assertEqual([m["type"] for m in earlier["messages"]], ["trade.corrected"])
        messages = session_trades(self.store, sid, self.day)["messages"]
        self.assertEqual([m["type"] for m in messages], ["trade.recorded", "trade.corrected", "trade.voided"])
        self.assertEqual([m["recordedAt"] for m in messages],
                         [self.buy["recordedAt"], corrected["recordedAt"], void["recordedAt"]])
        self.assertIn("2026-11-16", messages[0]["text"])
        self.assertIn("2026-11-13", messages[1]["text"])
        self.assertEqual(trade_history(self.store, self.buy["id"])["corrections"], [corrected, void])
        self.assertEqual(self.change("move", 1, moved), corrected)
        self.assertEqual(self.change("cancel", 2, None), void)
        with self.assertRaises(HTTPException):
            self.change("cancel twice", 3, None)
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(fills.c.payload))["date"], "2026-11-16")

    def test_selling_and_concurrent_expected_revisions(self):
        record_fill(self.store, "sell", self.changed_fill(date="2026-11-17", side="sell", quantity=60))
        for replacement in (None, self.changed_fill(quantity=59), self.changed_fill(date="2026-11-17"),
                            self.changed_fill(strategy="B"), self.changed_fill(symbol="000001.SZ"),
                            self.changed_fill(sessionId="other"), self.fill):
            with self.subTest(replacement=replacement), self.assertRaises(HTTPException):
                self.change("rejected", 1, replacement)
        self.assertEqual(trade_history(self.store, self.buy["id"])["revision"], 1)

        def amend(key):
            try:
                return self.change(str(key), 1, self.changed_fill(price=10 + key))["revision"]
            except HTTPException as exc:
                return exc.status_code
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(amend, (1, 2))), [2, 409])
        retry = ("concurrent", 2, self.changed_fill(price=14))
        with ThreadPoolExecutor(2) as pool:
            a, b = list(pool.map(lambda _: self.change(*retry), (1, 2)))
        self.assertEqual(a, b)
        with self.assertRaises(HTTPException) as conflict:
            self.change("concurrent", 3, self.changed_fill(price=15))
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(trade_history(self.store, self.buy["id"])["revision"], 3)

    def test_reopening_reenables_monitor_and_cross_session_inventory_is_rejected(self):
        symbol = self.fill.symbol
        sale = self.changed_fill(side="sell", date="2026-11-17")
        close = record_fill(self.store, "close", sale)
        set_monitor(self.store, "offline", symbol, False)
        flat = datetime.now(timezone.utc)
        response = self.change("short-sale", 1, self.changed_fill(side="sell", date="2026-11-17", quantity=90), close["id"])
        self.assertTrue(read_monitors(self.store, "offline")["monitors"][0]["required"])
        earlier = monitor_at(self.store, "offline", symbol, date.today(), flat)
        self.assertEqual((earlier["quantity"], earlier["enabled"]), (0, False))
        recent = monitor_at(self.store, "offline", symbol, date.today(), datetime.now(timezone.utc))
        self.assertEqual((recent["quantity"], recent["enabled"]), (10, True))
        self.assertEqual(self.change("flatten", response["revision"], sale, close["id"])["revision"], 3)
        record_fill(self.store, "new cycle", self.changed_fill(date="2026-11-18"))
        with self.assertRaises(HTTPException) as error:
            self.change("cross", 3, None, close["id"])
        self.assertEqual(error.exception.status_code, 409)

    def test_void_precedes_opening_capital_and_archived_session_can_correct_cost(self):
        sale = self.changed_fill(side="sell", date="2026-11-17")
        close = record_fill(self.store, "flat", sale)
        self.store.archive_session(self.buy["sessionId"])
        self.change("edit archived terms", 1, self.changed_fill(price=6))
        with self.assertRaises(HTTPException):
            self.change("open archived position", 1, None, close["id"])
        other = record_fill(self.store, "voidable", self.changed_fill(symbol="000001.SZ", date="2026-11-12"))
        self.change("void earlier", 1, None, other["id"])
        opening = record_movement(self.store, "fund", CashMovement(mode="offline", kind="opening", amount="5000",
                                                                  date=self.fill.date, note="测试账户期初"))
        self.assertEqual(opening["date"], "2026-11-16")

    def test_historical_legacy_buy_becomes_verifiable_when_its_replacement_is_recorded(self):
        with self.store._write() as conn:
            conn.execute(update(trade_links).where(trade_links.c.trade == self.buy["id"]).values(recorded_at=None))
        early = datetime.now(timezone.utc)
        receipt = self.change("legacy", 1, self.changed_fill(price=6))
        known = datetime.fromisoformat(receipt["recordedAt"])
        self.assertIsNone(self.read(early)["totals"]["cost"])
        with self.assertRaises(HTTPException):
            trade_history(self.store, self.buy["id"], known_at=early)
        view = self.read(known)
        self.assertEqual(view["totals"]["cost"], 601)
        self.assertEqual(view["account"]["unknownRecordedAtCount"], 0)
        self.assertIsNone(view["trades"][0]["recordedAt"])
        self.assertEqual(trade_history(self.store, self.buy["id"], known_at=known)["revision"], 2)
        self.assertEqual([m["type"] for m in session_trades(self.store, self.buy["sessionId"], self.day, known)["messages"]],
                         ["trade.corrected"])
